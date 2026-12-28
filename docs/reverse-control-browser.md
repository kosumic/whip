# Phone Use Browser and Device Tools

A Claude Code, Codex or OpenCode (v1 or v2) launch can opt into Phone Use in
the command launcher. The toggle starts off; unsupported agent commands do not offer it.
Open Browser appears for the
pane associated with that launch. Closing the browser hides its presentation;
it does not close its tabs. Terminal web links use the same controller when that
pane has Phone Use, and the same browser subsystem for ordinary previews.
The terminal link picker also offers Open browser when no web links were found,
opening a blank tab with editable site shortcuts.

## Ownership and transport

`HostRuntime` owns a Rust `ReverseControl` manager. It binds an HTTP MCP listener
to a random **phone loopback** port, then requests a random **remote loopback**
port using reverse TCP forwarding over the existing SSH connection. One listener
and forward are shared by opted-in agent launches on that host. No additional remote
executable, Node.js installation, temporary files or permanent configuration are
needed. The SSH server must permit reverse TCP forwarding (`AllowTcpForwarding`).

Each launch gets an unpredictable session id/token and configuration for
`http://127.0.0.1:<remote-port>/mcp/<session-id>`, with a per-launch Authorization
header. Claude Code receives an inline JSON [`--mcp-config`](https://code.claude.com/docs/en/cli-reference)
argument with an HTTP `whip` server, bearer headers and a 125-second tool timeout.
Its other MCP sources and normal tool permissions still apply; Whip does not add
`--strict-mcp-config` or permission overrides. User-supplied MCP config arguments,
launch options and literal prompts are preserved.

Codex receives inline `codex -c` overrides. OpenCode receives
`OPENCODE_CONFIG_CONTENT` through `env`, scoped to the launched process. Its
`whip` MCP entry uses the remote transport, bearer headers, disabled
OAuth and a 125-second tool timeout. Global/project configuration and integration
plugins still load normally; an existing inline environment override is replaced
for that process.

The agent also receives its host-side MCP URL, bearer authorization, session id,
and negotiated protocol version in the server's initialization instructions and
the `browser.list_tabs` tool description. Both include a shell-quoted `curl`
example so the agent can call `tools/list` and `tools/call` from scripts on the
SSH host using the already initialized session. Script requests share the
agent's authorization and lifetime; they must use unique ids for concurrent
calls and must not DELETE the shared session when a script finishes. These
credentials stay out of webpage JavaScript and are returned only to authenticated
clients with `Cache-Control: no-store`; the manager still stores only token hashes.

Rust detects `opencode --version` through the host login shell using the same
version parser as Chat View. V1 uses its normal local process. V2 receives
`--standalone` to create a server owned by that launch, ensuring its inline
configuration is applied and keeping credentials out of a shared service.
V2 normalizes the v1 MCP configuration shape into `mcp.servers`. Unknown versions
and attach/server options are rejected. Herdr's `agent.start` API has no
environment field, so OpenCode launches through shell-quoted pane input and
uses Herdr's normal OpenCode detection and installed integrations. Claude Code and
Codex keep the managed `agent.start` path. Session cleanup matches the launched agent kind
and original terminal identity.

All three agents speak Streamable HTTP MCP directly:

```text
Agent → remote loopback port → existing SSH connection
      → phone loopback HTTP MCP listener → browser controller → WebView
```

## Checked browser sequences

`browser.run_steps` executes 1–20 existing DOM/navigation actions in one MCP call
on Android and iOS. Rust runs the sequence through the same native WebView/WKWebView
adapters as standalone actions. The selected tab is captured at call arrival;
only the outer call accepts `tab_id`. The session's serialization lease stays held
through every action and expectation, so another agent call cannot interleave.
Selecting another tab in the UI does not redirect the batch.

For example, click a button, wait for its dialog, enter text, and verify the input:

```json
{
  "tab_id": "<owned tab from browser.list_tabs>",
  "timeout_ms": 15000,
  "steps": [
    {
      "action": "click",
      "arguments": { "target": { "role": "button", "name": "Compose" } },
      "expect": [{ "condition": "target", "target": { "role": "dialog" } }]
    },
    {
      "action": "type",
      "arguments": { "target": { "label": "Message" }, "text": "Hello" },
      "expect": [
        { "condition": "value", "target": { "label": "Message" }, "value": "Hello" },
        { "condition": "text", "text": "Draft saved" }
      ]
    }
  ]
}
```

Each `arguments` object uses the standalone tool's typed arguments. All steps and
expectations are validated before any action runs. Supported actions are
`navigate`, `snapshot`, `find`, `get`, `extract`, `click`, `type`, `keys`, `select`,
`check`, `uncheck`, `scroll`, `wait`, `back`, `forward`, and `reload`. Use standalone
tools for arbitrary JavaScript, screenshots, downloads and tab lifecycle actions;
nested sequences are rejected. Targets are resolved against the current DOM at
each step. Use unique semantic locators for later steps, since DOM changes can
invalidate refs observed earlier. Ambiguous writes never choose a target.
Typing reads the field back immediately after its input/change handlers run.
If the field was removed or its text differs, the action fails with
`input_rejected`, even without an explicit expectation, and later steps do not run.
The error does not expose the requested or retained value. Use a `value`
expectation when the page may update the value asynchronously.

`expect` is a combined list of up to four `browser.wait` arguments, without
`tab_id`. Conditions include `target` (exactly one rendered match), `target_absent`
(zero matches), `text`, `text_absent`, `value` (exact non-sensitive input value),
`selector`, `url` (substring), `url_change`, and `stable`. A `url_change`
expectation defaults to the URL **before that step's action**. Each wait allows
1–10,000 ms, default 5,000 ms; `stable_ms` allows 1–2,000 ms, default 300 ms.
An ambiguous target expectation fails immediately. A missing observed ref fails
with `stale_ref`, including in an absence check; use a semantic locator to wait
for disappearance.
Every expectation must hold on the same observed DOM state. Previously true
conditions are rechecked while other conditions are pending. Each condition's
timeout starts when the group starts; the first currently unmet condition to
expire stops the group. Reports retain the latest `expectation_outcomes` and
`wait_ms`, including which conditions were unmet on failure.
Text absence checks fail with `result_too_large` if the rendered text scan reaches
its 262,144-character bound; truncated text cannot prove absence.

Unexpected document or URL changes abort the batch, including navigation caused
by a click and navigation during a wait. An explicit `navigate`, `back`, `forward`
or `reload` action may establish a new document; subsequent expectations and
steps are pinned to that page. Split a navigation-triggering click and subsequent
page work into separate calls after observing the new page. A same-document route
change also stops the batch. Native view, driver, ownership and user-interaction
fences continue to apply.

Before every step after the first, Whip waits for 300 ms of DOM quiet, allowing
up to 1,500 ms within the total deadline. A page that keeps changing stops with
`unstable_page` before that action runs; `settle_ms` records the wait. A newly
visible DOM dialog must be identified by a positive `target`, `selector` or
`value` expectation referring to the dialog or a unique element inside it.
Unexpected dialogs stop with `unexpected_popup`, including when requested text
is visible behind them. Native JavaScript alert/confirm/prompt dialogs stop
pending Android and iOS reads/actions immediately; Whip never answers them for
the agent. The interrupted action may resume when the user answers the dialog,
so its outcome remains uncertain and it is never replayed.

A page with no rendered text or readable controls stops with `unreadable_page`;
empty or hidden UI cannot satisfy a disappearance assertion. Blank tabs can
still be navigated explicitly. Renderer/driver failures retain existing native
error codes and stop the batch. These checks cover Whip-owned page UI only.

The total execution deadline is 1–60,000 ms, default 60,000 ms, including actions
and expectations. Admission/setup has a separate bounded transport allowance.
Requests retain the 64 KiB browser input limit. The structured report contains
`steps` with zero-based `index`, `action`, optional `result`, successful
`expectations`, `failed_expectation` when applicable, `duration_ms` and `error`;
it also contains `completed_steps`, `total_steps`, total `duration_ms`, `tab_id`
and the last observed `final_page` public URL and native document `generation`.
This generation identifies the native document; extraction results keep their
separate DOM/content generation. Unexecuted steps are omitted.

The first failed action, expectation, page fence or deadline stops execution.
The MCP result sets `isError: true` and retains the partial structured report.
Accumulated observations have a 64 KiB budget within the usual 128 KiB result
limit. If an action would exceed that budget, its result is omitted and the batch
stops with `result_too_large`; that action may already have completed.

MCP cancellation, launch closure, tab closure, transport loss and adapter shutdown
revoke outstanding native effect permits and stop unexecuted steps. When an
active native request is externally aborted, its cancellation/error envelope
includes the latest partial report in `error.details.report` when available.
Cancellation while queued has no executed steps. An in-flight action may already
have changed the page even if its result is missing: no action is automatically
replayed and completed effects are not rolled back. Observe the current page
before deciding how to continue after any failure or cancellation. These tools
control only Whip-owned tabs and require no new platform permissions.

Checked execution is ported/adapted from [Mika by wangzan101](https://github.com/wangzan101/Mika),
copyright 2026 wangzan101, under Apache-2.0. The source pin is
[Mika f3bbbdf](https://github.com/wangzan101/Mika/blob/f3bbbdf92caeb4259d55922e12f61f6da11469fd/docs/dev/architecture.md),
in particular `BatchRunner.kt`, `UntilWait.kt`, and `ActionEffect.kt` in its core
module. Both designs bound batches, dispatch each action through the existing
execution path, verify locally and stop with partial results. Whip ports Mika's
automatic pre-step settling, combined conditions, input verification and
popup/unreadable-UI stops into its shared Rust engine and WebView adapters.
Upstream attribution, license and modifications are retained in the crate's
[NOTICE](../crates/agent-browser-control/NOTICE) and [LICENSE-APACHE](../crates/agent-browser-control/LICENSE-APACHE),
and are visible in Whip's Licenses screen.
Whip keeps its existing per-launch authorization and has no cross-app control.

## Browser downloads

`browser.download` fetches an absolute HTTP(S) URL using the selected tab's native
login session and uploads the file to that launch's SSH host over SFTP. For example:

```json
{"url":"https://example.com/export/report.csv","destination_path":"~/report.csv"}
```

The destination is an exact file path; relative paths and `~` resolve from the SSH
user's home, and its parent directory must exist. An existing file is replaced
after a successful transfer using the normal SFTP rollback mechanism. The result
contains only `tab_id`, `destination_path`, `bytes`, and `mime_type`. Cookies remain
inside the native adapter and never enter React Native, Rust, MCP results, host
commands, or logs. Android uses the mounted WebView's cookie profile and active
phone/SSH route. iOS starts a WebKit download in the current WebView context.
Redirects are bounded and cannot downgrade HTTPS to HTTP; cookies are selected
for each destination rather than forwarded across origins.

Downloads use GET, accept any file type, and allow up to 64 MiB. `max_bytes` can
lower that limit. The download and upload share a 120-second deadline. Cancellation,
SSH loss, HTTP errors, oversized responses, and incomplete bodies fail the call;
the native cache file is removed and the SFTP upload rolls back when possible.
HTTP failures do not write the host destination. Native files are staged in the
app's private cache and abandoned files expire after 125 seconds. `blob:` URLs,
POST exports, and custom request headers are unsupported.

The browser menu also has a personal **Downloads** library on Android and iOS.
These files stay on the phone across app restarts and are separate from MCP's
temporary downloads to the SSH host. The library shows transfer progress (bytes
and percentage when the server supplies a size), cancellation, failures and
interrupted transfers; completed files can be opened or deleted. Completion
and active transfer status also appear in a compact banner above the webpage,
with a direct Downloads button. Unknown sizes use indeterminate progress;
the saving phase remains active until the file and completion manifest are saved.
Failure messages distinguish HTTP status, size limits, timeouts, connection loss,
storage checks, save failures, cancellation, and browser/app interruption. Native
error descriptions and request URLs are never used as diagnostic strings.
Completion notifications open the library when tapped, subject to the system's notification
permission. Android also shows an ongoing progress notification. Android HTTP(S)
downloads use the tab's cookies and active SSH route; iOS retains the original
WebKit transfer, including POST exports and blob downloads. Personal downloads
have no fixed per-file size ceiling and stream directly to native files, without
buffering file contents in JavaScript. They must fit in the destination volume's
available storage while leaving 64 MiB free for the app and OS. Known sizes are
checked before saving; available storage is checked again during transfers
(including unknown-length responses) and at completion. Storage checks are best
effort, since other apps can consume space concurrently. Storage failures show an
explicit error and remove the partial file. Personal downloads have no overall
transfer deadline; Android retains its 15-second connection/read inactivity
timeouts. Cancellation, route changes, and app shutdown still interrupt transfers;
completed files and their manifests survive restarts. Agent/MCP downloads retain
their separate 64 MiB bound and 120-second deadline. Website file inputs use the system's
upload picker; agents cannot operate that picker.

The MCP URL, launch token and initialized session survive temporary SSH loss
within the same Whip process. Whip cancels outstanding calls without replaying
them, retains its phone HTTP listener, and rebinds the original remote port on
the replacement SSH connection after a fresh host snapshot validates surviving
agents and terminal identities. Calls during recovery fail; an interrupted
privileged command may already have executed and must not be blindly retried.
If the original port is unavailable, Whip retains authorization and retries
restoration during subsequent health checks. Explicit host disconnect, agent
exit, terminal replacement, and disabling Phone Use revoke old access.
For Claude Code and OpenCode, MCP DELETE also revokes the launch.

Codex `/new` and `/clear` create another thread inside the existing CLI process
and reuse its launch-time MCP URL and token. Whip keeps that launch authorized
across these conversation changes and returns 405 to Codex MCP DELETE requests;
Codex treats that response as supported client shutdown without deleting the
server endpoint. This also handles the old client's DELETE arriving after the
new client initializes. Initial resume verification still requires the intended
conversation ID, and recovery after Whip process death still validates the
latest confirmed conversation against a fresh host snapshot.

After process death, recovery is lazy: creating a host runtime does not open a
listener or connect to another host. Its first fresh snapshot loads that host's
private recovery record and validates the original pane, terminal, agent kind
and conversation ID. Missing conversation metadata waits for a later snapshot;
replaced or missing agents are discarded. A surviving launch restores the same
remote port, session ID, token hash and negotiated protocol, so its existing MCP
client can continue without restarting the agent or replaying interrupted calls.
Port conflicts remain retryable through the existing health checks.

Records are written atomically only when their contents change, contain no bearer
tokens or pending tool calls, and live in Android's `no_backup/reverse-control`
directory or an iOS Application Support directory excluded from backup. Agent
cards show Phone Use when connected, its recovery state while disconnected,
and an icon for focus. Launches predating recovery records need a new Phone Use
launch once before they can survive a full process restart.

One failed latency probe does not replace a still-live SSH connection. The
existing repeated health-failure policy handles persistently unresponsive
transports. Reconnect reasons and forwarding restoration outcomes are logged
to `WhipHostRuntime` and, on Android, private `no_backup/whip-runtime.log`.
The file rotates at 128 KiB with one previous file, survives React restarts,
and is excluded from backup. It contains lifecycle diagnostics, without MCP
tokens, tool arguments, or tool results.

Rust authenticates each request with a constant-time token-hash comparison and
checks the MCP session identity. It rejects browser Origin headers, unexpected
Host headers and ambiguous authorization/session headers. Body sizes, read
times, pending actions and concurrent connections are bounded. Initialize and
tool calls return JSON; notifications return 202, GET returns 405 (no SSE), and
authenticated DELETE terminates only the corresponding Claude Code or OpenCode
launch. Codex DELETE returns 405 so thread navigation can reuse its launch.
There are no server-initiated
MCP requests. RPC ids are scoped per launch, including concurrent calls from two
agents using the same JSON-RPC id.

`src/browser/registry.ts` binds the authorized launch to a `BrowserController`.
`BrowserSurface` under AppShell keeps WebViews mounted for all live tabs. Browser
UI actions and MCP actions use the same controller and WebView handles; changing
hosts or closing the browser surface does not swap the underlying browser.

AppShell supplies browser runtimes for both `connected` and `ready` SSH hosts.
Herdr snapshot refreshes temporarily change a connected host from `ready` to
`connected`; filtering on `ready` alone incorrectly called `closeHost`, hid the
browser, and recreated an empty tab when readiness returned. The browser surface
regression exercises this refresh with a visible YouTube tab and verifies that
its controller, driver, URL and visibility survive. Temporary SSH reconnects
retain launch-owned browser state; SSH browser proxies are blocked during the
outage and recreated after recovery. Explicit disconnect still disposes them.
This follows OpenMinis's stable ViewModel-owned browser pool and
separate sheet dismissal, inspected at commit
`b4c0661d5631ebab4d1a2e6f3fd4c805d4030a6c` in `ChatViewModel.kt` and
`ChatViewModelUiStateExt.kt`.

The shared Rust, controller, registry and DOM layers do not depend on Android.
`BrowserDriver` is the platform boundary. Android currently implements it using
`WhipBrowserModule`, which resolves a React Native WebView handle, evaluates the
fixed DOM program, draws a viewport screenshot and clears site data. iOS uses
`ios/HerdR/WhipBrowser.m` against the existing WKWebView, resolving the enclosing
Fabric view through React Native's view registry. Both adapters expose the same
JSON evaluation and bounded JPEG screenshot contract, enabling the existing
launch/UI capability gate without changes to the SSH/MCP protocol.

iOS retains the installed WebKit user agent for Mobile and its engine version
with a Mac platform for Desktop. Content-process termination first reloads the
existing WKWebView to preserve its back-forward history. A failed reload, a
second termination before a successful load, or the browser action timeout
falls back to the shared renderer replacement path. The WebKit-only App
Transport Security exemption allows user-selected HTTP websites and
SSH-forwarded previews; other networking retains
its existing ATS policy. See [Apple's web-content ATS documentation](https://developer.apple.com/documentation/bundleresources/information-property-list/nsapptransportsecurity/nsallowsarbitraryloadsinwebcontent).

Navigation uses the native WebView load operation, including from the address
bar. The address bar accepts search terms as well as URLs. Browser menu → Settings saves
the search engine (Google by default, DuckDuckGo, Bing or Brave). Only submitted
queries navigate to the provider; typing does not request search suggestions.
Search operators and Unicode/punctuation are encoded as query text. Blank input
does nothing, and unsafe/credential-bearing URLs are rejected rather than sent
to search. Agent `browser.navigate` retains its URL-only behavior.
The browser uses one bottom toolbar with a rounded address field, a QR scanner,
a tab-count button, and a three-dot menu. Tap the engine icon inside the address
field to change the search provider. The tab button opens the tab picker with
switch, close, and new-tab actions. The menu includes navigation and browser
settings, which open in place while retaining the page's renderer.
When viewing a website, the bar shows a site-controls icon and a single-line
address without its scheme. Tapping the address opens the search field with the
engine selector and QR scanner. The full URL is retained for editing and navigation.
The site button opens connection, cookies/site data, permissions and last-visit
rows. Native adapters read the current WebView's certificate and cookie policy;
HTTP pages, failed loads and unverified connections never show a secure label.
Android location is disabled in the browser; camera and microphone follow app
permissions. iOS permission details remain managed by the system. The permission
panel links to app settings. Clearing site data requires confirmation and checks
that the mounted view is still at the expected origin. Android uses
`WebStorageCompat.deleteBrowsingDataForSite` on that view's profile, including
the site's subdomains; iOS removes matching records from its website data store.
Scanning requests camera access and opens HTTP/HTTPS links in the selected tab
using the same URL and SSH-forwarding policy as typed addresses. Unsupported
QR payloads remain in the scanner with an error. Closing it, hiding the browser,
changing tabs, or backgrounding the app releases the camera; duplicate or stale
scan callbacks cannot navigate another tab.

The menu contains the current page's share/copy/edit actions. Focusing the bar shows
locally saved recent searches. Tap a search to run it with the current engine,
tap its arrow to edit it, or hold it to remove it. Rust maintains up to 50 unique
queries, newest first, with case-insensitive matching; the Rust Turso app-data store persists the
snapshot. Direct addresses, QR scans, and agent navigation do not populate search
history. The search panel's Clear action and browser Settings → Clear All remove
saved queries. Back dismisses the search panel before hiding the browser.

Bare domains receive HTTPS; bare localhost/private addresses receive HTTP.
The per-host Tunneling setting controls SSH routing for all HTTP/HTTPS traffic.
Unsupported schemes and credential-bearing URLs
are rejected. A new blank tab is usable immediately after its driver mounts;
actions do not depend on the UI loading indicator. Navigation waits for the new
document to become interactive rather than for every subresource to finish,
and checks document identity so an old blank-page completion cannot resolve it.
Driver attachment waits for native layout, because React effects can run before
the native WebView is mounted. Preparation failures wake waiting actions with a
recoverable renderer error; Reload retries preparation on the same tab.
WebView load errors and action timeouts are reported separately from cancellation.

## Device tools

The same authenticated MCP server also exposes phone tools to opted-in launches:

| Tool | Arguments | Result |
| --- | --- | --- |
| `device.info` | `{}` | Platform, OS version, model, manufacturer, app version, locale and time zone; no unique device identifiers. |
| `device.battery` | `{}` | `level` from 0 to 1 (or null when unknown), `state` (`unknown`, `unplugged`, `charging`, `full`), and `low_power_mode`. |
| `device.location` | `{}` | One fix with `latitude`, `longitude`, `accuracy_m`, and `timestamp_ms` (Unix milliseconds). |
| `device.capture_photo` | `{ "facing": "back" }` (optional) | Opens Whip's camera preview; returns the photo taken with the shutter as an MCP JPEG image, plus width, height, MIME type and facing. Supports `back` (default) and `front`. |
| `device.haptic` | `{ "style": "light" }` | One short haptic; styles are `light`, `medium`, `heavy`. The OS may suppress physical feedback. |
| `device.clipboard_read` | `{ "max_chars": 16384 }` (optional) | Foreground clipboard text and a `truncated` flag; read limits are 1–16384 characters. |
| `device.clipboard_write` | `{ "text": "..." }` | Replaces foreground clipboard text, up to 16384 characters. Empty text clears it. |
| `device.notify` | `{ "title": "Build finished", "body": "All checks passed" }` | One immediate local notification; returns `notification_id`. Title/body limits are 160/4096 characters. Tapping returns to the originating pane. |
| `device.speak` | `{ "text": "Build finished", "language": "en-US", "rate": 1 }` | Starts speech and returns `{started:true}`. Language is optional; rate defaults to 1 and accepts 0.5–2. Text is bounded to 2000 characters. |
| `device.stop_speaking` | `{}` | Stops only speech owned by this launch; returns whether speech was stopped. |
| `device.network` | `{}` | Connection type, connected, internet reachability, expensive/metered status and low-data mode. |
| `device.sensor_snapshot` | `{ "sensor": "accelerometer" }` | One accelerometer, gyroscope, magnetometer or barometer reading. Returns `sensor`, `timestamp_ms`, `unit` and `reading`. |

| `device.motion` | `{}` | One Expo DeviceMotion snapshot: orientation, attitude/rotation, rotation rate, acceleration, acceleration including gravity and timestamps. |
| `device.shizuku_status` | `{}` | Android Shizuku service status, live authorization, backend, uid (2000 shell or 0 root), and server version. No permission prompts. iOS reports unavailable. |
| `device.shizuku_exec` | `{ "argv": ["/system/bin/dumpsys", "battery"], "timeout_ms": 5000, "max_output_bytes": 8192 }` | Runs literal argv on the Android phone in an authorized Shizuku UserService. Returns uid, exit_code, stdout, stderr, truncated, timed_out. Commands may change device state. Requires pairing in More. |

Device calls return structured `{kind: "device.<tool>", value: ...}` content and
use the existing authorization, request quotas, 20-second deadline and MCP
cancellation path. They do not require a browser tab. Rust validates arguments
and results; React Native dispatches native operations. Device metadata uses
`expo-device`, with the existing `expo-application` and `expo-localization`
packages supplying app version, locale and time zone. The adapter preserves the
JSON field names and uses the iOS hardware model identifier for `model`. Battery
status uses the SDK-compatible `expo-battery` package. Location uses platform
APIs. Haptics use the existing Expo adapter.
Clipboard and notifications reuse existing packages; speech and networking use
platform APIs. Raw sensor snapshots and DeviceMotion share a TypeScript adapter
over the SDK-compatible `expo-sensors` package.

Photo capture also returns an MCP image content block, so the agent can inspect
the photo directly. Keep Whip foregrounded and tap **Take photo** to send it, or
**Cancel** to dismiss the preview. OS camera permission is requested when needed;
gallery access and Shizuku are not required. The image is bounded to 1600 pixels
per side and 1 MiB of JPEG data. Temporary camera files are deleted after capture;
file paths and EXIF fields are not included in the result. Only one photo preview
can be open at a time. Backgrounding Whip, cancelling the call or closing its
Phone Use session closes the preview and discards late captures. Photo capture
has a three-minute deadline to allow time for framing the shot.

Shizuku commands run on the Android phone as shell/root through a UserService.
See [Shizuku integration](shizuku.md#privileged-phone-use-tools) for
authorization, output limits, timeout behavior, and command examples.

Clipboard reads may show the platform's paste permission sheet. Clipboard text
is bounded without splitting surrogate pairs. Notifications request OS permission
when needed; a permission prompt requires Whip foregrounded, while posting with
an existing grant works in the background. Notifications use a separate ordinary
Android channel and the existing app presentation handler. Cancellation before
posting prevents delivery; if cancellation races delivery, Whip cancels/dismisses
that notification. An alert already seen cannot be undone.

Speech shares the native player with chat read-aloud and alerts, and waits for
ongoing playback. Another Phone Use launch cannot explicitly stop the owner's
speech. A completed utterance releases ownership; shake, explicit stop, and
session teardown also stop it. The text-length-based playback budget ranges from
sixty seconds to ten minutes, like chat read-aloud with a higher minimum. After
that budget, speech yields if another playback unit is waiting; with an empty
queue, it keeps reading until completion. Android waits for engine initialization
before acknowledging start, and cancellation during initialization prevents late
playback. See [speech playback](speech-playback.md) for shared queue behavior.

Network results expose no SSID, IP addresses or credentials. Android reports
internet reachability from the system's validated-network capability; iOS reports
null because a satisfied network path alone does not establish internet access.
Unsupported low-data-mode checks are null. Connection types include `offline`,
`wifi`, `cellular`, `ethernet`, `vpn`, `other`, `unknown`; iOS may classify VPN paths
by their underlying interface.

Sensor snapshots require the foreground, stop after the first sample, and time
out after five seconds. Backgrounding, cancellation and session closure remove
listeners. Missing hardware returns `sensor_unavailable`; denied permissions
return `permission_denied`. Vector readings contain `x`, `y`, `z`: accelerometer
specific force includes gravity in `m/s2`, gyroscope uses `rad/s`, and magnetometer
uses `uT`. Barometer readings contain `pressure` in `hPa`. The adapter converts
Expo acceleration from g and preserves the existing iOS axis signs; Expo already
normalizes pressure to hPa. iOS uses Expo's uncalibrated magnetometer to preserve
the former native measurement and checks motion permission before sampling
pressure. `timestamp_ms` is the Unix capture time. Each request removes only its
own listener and leaves shared sensor update intervals unchanged.

DeviceMotion uses `expo-sensors` and checks availability and OS motion permission
before subscribing. It waits for gravity and attitude fields to be populated, then
removes only its own subscription. Backgrounding, cancellation, timeout and session
closure also unsubscribe. It does not change the shared sensor update interval.
The result preserves Expo field names: `acceleration`, `accelerationIncludingGravity`,
`rotation`, `rotationRate`, `orientation`; unavailable optional components are null.
Acceleration uses `m/s2`, attitude uses radians, rotation rate uses degrees/second,
and screen orientation is 0, 90, 180 or -90 degrees. Component `timestamp` values
are seconds since boot; `timestamp_ms` is the Unix capture time. `interval_ms` is
normalized to milliseconds because Expo 57 emits seconds on iOS and milliseconds
on Android. These are Expo coordinate conventions, separate from the raw sensor
snapshot conventions.

Location requires Whip in the foreground and requests OS permission on first
use. Android requests coarse and fine access together and accepts approximate
access; iOS requests When In Use access and respects reduced accuracy. Denial
returns `permission_denied`; disabled/unavailable providers return
`location_unavailable`. A fix waits at most ten seconds (inside the overall MCP
deadline). Cancellation, session closure or backgrounding stops the native
request. There is no background location permission or continuous tracking.
Android queries Google Play services' fused current-location API when available,
alongside enabled platform fused/network/GPS providers. Recent platform fixes may
be reused only when at most ten seconds old (measured with the monotonic clock).
The Google request uses the same age limit. Devices without Google Play services
retain the platform fallback. Timeout errors identify the requested providers;
`WhipDevice` Android logs record provider, accuracy and fix age, without coordinates.
Battery and sensor success does not imply location availability: a position needs
a provider fix. If location times out, keep Whip visible, check Location Accuracy,
compare with a current Maps fix, or retry outdoors for GPS reception.
The launch toggle describes browser/device access, including location.

The MCP server is named `whip` in both agent launch configuration and server
initialization. `browser.*` and `device.*` are peer tool namespaces beneath it,
so agents display calls such as `whip browser.navigate` and `whip device.location`.
`tools/list` discovers both namespaces. Device APIs remain separate from page
JavaScript and `browser.eval`. Existing agent processes keep their launch-time
configuration; start a new Phone Use launch to pick up the server name.

Initialization instructions explain when to choose Whip, distinguish phone state
from SSH-host state, and give concrete browser/device examples. Each device tool
also describes its use case, foreground/permission requirements, input limits and
result contract. Motion guidance distinguishes fused DeviceMotion readings from
raw sensor snapshots.

Shared device tests cover strict arguments, result validation, session isolation,
cancellation and permission errors. React Native tests cover approximate/denied
permission, cancellation during the permission sheet, background cleanup and
launch authorization without browser tabs.

## Browser tools

Rust owns the public protocol in
`packages/react-native-whip-ssh/rust/src/reverse_control/browser/`: serde action,
argument, result, target and error types; request validation; session/tab checks;
per-session serialization; deadlines; navigation and wait polling; and generation
of fixed DOM programs. The existing UniFFI event callback carries typed low-level
operations as JSON. React Native resolves mounted WebViews and executes
`evaluate`, `document_state`, navigation/history, screenshot and tab primitives.
It also retains UI presentation, renderer lifecycle, global view admission and
SSH-preview mapping. No second automation stack or browser dependencies are added.

Available tools: `navigate`, `snapshot`, `find`, `get`, `extract`, `click`,
`type`, `keys`, `select`, `check`, `uncheck`, `scroll`, `wait`,
`screenshot`, `eval`, `back`, `forward`, `reload`, `list_tabs`,
`new_tab`, `close_tab`.

Use `snapshot/find → get/click/type → wait → snapshot/extract`.
`find` accepts `role`, `name`, `label`, `text`, `test_id`, optional
`css` fallback, `exact` and `limit`. Semantic properties take priority;
CSS fallback runs only if they match nothing. Targets for interactions and reads
use `{target:{role:"button",name:"Save"}}` or an observed
`{target:{ref:"..."}}`; the existing top-level `ref` shorthand still works.
Reads and writes reject ambiguous targets with compact candidates.

`snapshot` returns public URL, title, page generation, and up to 200 visible
interactive elements with compact refs, accessible names and relevant
checked/selected/disabled/editable state. `find` returns up to 50 rendered
matches without requiring a snapshot. Refs are shared between find and snapshot,
and annotated screenshots reuse current refs while allocating missing ones.
Navigation, SPA URL changes, DOM mutation, manual input, scrolling, writes and
subsequent snapshots invalidate earlier refs. `stale_ref` requires observing
again. In-flight operations keep a tab lease across Rust polling, so idle
suspension cannot discard their renderer.

`get` supports `text`, `value`, `attributes`, sanitized visible `html`,
page `title` and `url`, with `max_chars` (default 4,000, maximum 16,000).
Standard observations omit passwords, hidden DOM, arbitrary data attributes,
cookies and URL queries/fragments. `extract` prefers main, article, then body,
omits navigation/forms/scripts/styles, and emits headings, lists and readable
text. `chunk_size` defaults to 4,000 and is capped at 12,000 characters; collection
is capped at 262,144. Continue with `start:next_start` and the prior
`generation`; changed content returns `stale_content`. Cursors count Unicode
characters, so chunk boundaries do not split surrogate pairs.

`wait` accepts `condition`: `selector`, `target` (semantic locator),
`text`, `url` (substring), `url_change`, or `stable`.
`url_change` compares the complete URL, including query/fragment, without
exporting it. The baseline defaults to the URL at wait start; `previous_url`
can provide an explicit baseline. Stability defaults to 300 ms. Wait defaults
to 5 seconds and is capped at 10 seconds. Navigation can satisfy a wait in the
same owned tab. `keys` dispatches keyboard events and emulates common activation,
focus, selection and deletion defaults. Events remain untrusted browser events.
`select` supports a single-choice native select by unique option label/value;
`check/uncheck` are idempotent native checkbox operations, with radio checking
supported. To change a radio group, check another radio.

`screenshot({annotate:true})` returns a bounded JPEG and a ref legend.
Android Canvas and iOS image rendering overlay labels after capture without
mutating the page DOM. The controller and Rust runtime verify that the page and
refs remained valid through capture.

`eval({js,tab_id?})` is intentionally unrestricted **page-context JavaScript**,
including async expressions and statement bodies with an explicit return:

```js
await fetch('/api/data').then(r => r.json())
performance.getEntriesByType('resource')
  .filter(x => ['fetch', 'xmlhttprequest'].includes(x.initiatorType))
  .map(x => x.name)
localStorage.setItem('example', 'value'); return localStorage.getItem('example');
document.querySelector('button')?.click()
```

For data-heavy sites, use snapshot, discover relevant resource URLs with eval,
then fetch a small API page using eval. WebView cookies/session state naturally
apply to page fetches. Eval can read or mutate any browser state available to
the webpage, including hidden DOM and storage. Whip does not automatically
export cookies, passwords or credentials alongside results. Page scripts receive
no Whip native API or Phone Use message handler.

Rust starts async evaluation and polls the result through native evaluation;
no page-to-native callback is installed. Undefined results become JSON null.
Non-serializable/cyclic/BigInt results fail with `not_serializable`; page failures
return `eval_failed`; oversized results return `result_too_large`.
Eval JSON is capped at 65,536 UTF-8 bytes. Typed arguments are capped at 64 KiB;
text result payloads at 128 KiB; screenshot payloads at 2 MiB. Complete calls,
including queue time, have a Rust 20-second deadline. Cancellation prevents
further bridge work and ignores late replies. It cannot undo page side effects
or stop synchronous JavaScript already running in the WebView.

`tab_id` targets an explicit owned tab; omission captures the selected tab when
the call arrives. Tab count is unrestricted. A process-wide soft budget of nine
active WebViews suspends the least recently used inactive tabs before resuming
another. The visible tab and in-flight agent operations are protected; the budget
can temporarily be exceeded while all views are protected. Tab creation
selects the new tab. Zero tabs is valid; create a tab to continue.
Successes have a typed `kind` and structured MCP content; errors expose
`error.code`, `error.message` and optional `error.details`. Arguments and
page results are never logged. Page content remains untrusted.

Design reference: [OpenCLI browser skill](https://github.com/jackwener/OpenCLI/blob/main/skills/opencli-browser/SKILL.md),
semantic target resolver, DOM snapshot and content extraction source. Whip adapts
the observation/action loop and bounded envelopes to its WebView architecture;
refs fail closed instead of reidentifying a replacement write target.

## Lifetime and settings

Rust revokes authorization on explicit terminal close, pane removal/agent
disappearance, launch failure, or explicit host disconnect. Authenticated MCP
DELETE additionally revokes Claude Code and OpenCode launches; Codex client
shutdown keeps the launch available for `/new`, `/clear`, and `/resume`.
Pane close also revokes that pane's session. Outstanding requests are cancelled
and WebViews removed. An ordinary HTTP connection closing does not end a browser
session or cancel a tool call; MCP cancellation notifications cancel calls.
Temporary SSH loss suspends calls while retaining authorization. Process restart
restores only launches whose saved identity matches a fresh host snapshot.
A lost SSH connection closes active forwarded streams; the phone listener remains
alive within the same process and the original remote port is restored on recovery.
The last browser agent closing also stops the shared HTTP listener and cancels
the remote forward. Cancelled startup releases any late remote port allocation.

The browser menu's Settings screen fills the browser area. Browser settings are
no longer shown in the app's More screen. Android has a saved per-host Tunneling
toggle, keyed by the host profile ID. When enabled, a loopback SOCKS5 proxy sends
all HTTP and HTTPS connections through that host's SSH direct-tcpip channels,
including subresources. DNS resolution happens on the SSH host. URLs, origins,
cookies and end-to-end HTTPS certificate validation keep their original names;
localhost therefore means the SSH host. The toggle defaults off, using the phone's
connection, including for localhost. Terminal file previews keep their separate
forwarding behavior.

Android's proxy is process-wide. Route changes block and unload old documents,
close the previous proxy, then remount eligible tabs after the new route is ready.
Tabs from other hosts are paused while tunneling; a host with tunneling enabled
also remains paused when another host browses directly. Proxy failures and SSH
disconnects never fall back to a direct connection. Each tunneled host uses a
persistent WebView profile with its own cookies, storage and service workers.
Only the active profile's workers can load from the network; inactive workers
are paused before changing routes. Direct browsing retains the existing default
profile and its cookies. Cookie listing and clearing cover all these profiles.
The toggle is unavailable on iOS and WebViews without proxy and profile support.

The bottom address bar stays above Android's keyboard using measured overlap,
which also handles layouts where the window already resized. There is one
address field; Share, Copy and Edit are in the menu rather than a second page row.

For a public HTTPS page, **Open in app** in the browser menu asks the OS for
an associated app. If none is available, the page stays in Whip. The action
is disabled for local previews and SSH-tunneled pages. **Open in system browser**
remains available separately.

Tapping an app link on a page asks for confirmation before leaving Whip. On
Android, `intent:` links supply a destination and optional package for a fresh
browsable VIEW intent. If the app is missing, a public HTTPS fallback can open
in the same Whip tab. Rednote and Xiaohongshu note and video buttons can open
Rednote directly, including through its HTTPS handoff page.

One tap on the visible page authorizes one top-level request. Background tabs,
embedded frames and scripted clicks alone cannot launch an app. The address
bar and agent navigation still accept only HTTP(S) URLs.

Bookmarks and History have full-width screens in the browser menu. The start
page on about:blank seeds X, YouTube, Reddit, Hacker News, Wikipedia, Xiaohongshu
and Zhihu. Users can add shortcuts and long-press them to remove them.
Shortcut tiles display favicons from Google's favicon service,
with a globe fallback. Android icon requests use the active browser proxy;
private/local hostnames are not sent to the service. Icons are cached in memory.
Rust owns
validation, deduplication and bounded storage (500 visited pages, 100 bookmarks,
100 shortcuts); React Native persists snapshots. Clearing history preserves
bookmarks and shortcuts. QR scans and successful agent navigation also count as
page visits; failed loads and about:blank do not.

Browser Settings includes:

- A saved search engine for the combined address/search bar: Google, DuckDuckGo,
  Bing or Brave. An icon dropdown shows the current choice and marks the selected
  engine in its menu. The selector and menu use Whip's shared glass surface and
  follow the app's glass preference. The provider SVG icons are bundled locally;
  opening the menu makes no network requests. Selecting an engine saves it and
  closes the menu.
  Settings from before this field was added retain their previous
  browser preferences and default to Google.
- Mobile Chrome, Desktop Chrome and Custom profiles, with a preview for Custom.
  Chrome profiles use the installed engine's version. Mobile removes WebView
  branding rather than copying OpenMinis's fixed Chrome version.
- The default viewport automatically fills the available browser area for every
  user-agent profile and follows layout changes, including phone rotation.
  This differs from OpenMinis's fixed defaults at the user's request.
  The Custom editor has Phone, Phone Pro, Tablet, Laptop, Desktop and Full HD
  presets, dimension clamping from 200 to 4096 px, and UA mismatch warnings at
  the 768 px breakpoint. Unapplied dimensions remain a draft.
- An editable idle timeout from 1 to 240 minutes, default 15. The earlier Never
  setting migrates to one minute.
- A searchable visited-domain list, deletion by domain and a confirmed Clear
  All action. Native cookie values and attributes never leave native code.
  Android's public CookieManager can enumerate cookies matching a URL, not all
  paths for a domain. Domain deletion expires cookies on recorded visited paths,
  including Secure/HttpOnly and Domain cookies; Clear All removes all cookies
  and site data. Per-domain deletion requires GET_COOKIE_INFO support in the
  installed WebView. Visited locations are bounded and omit URL credentials,
  queries and fragments.
  iOS enumerates domains directly from WKHTTPCookieStore and deletes all cookies
  for the selected cookie domain, including unvisited paths and HttpOnly cookies.
  It does not keep a separate visited-location history. Parent-domain cookies are
  listed under their owning domain; deleting a subdomain does not delete its
  parent's or siblings' cookies.

Viewports scale to fit the available UI, retaining the requested page dimensions.
Clear All also clears caches and releases mounted renderers, clearing their
history, forms and session state. URLs remain available for an explicit Reload;
clearing data does not immediately reload pages and repopulate their storage.
Each platform's cookie store is shared by the browser tabs; per-launch isolation covers tool
identity, tab handles, refs and page state, **not a separate cookie profile**.

Loading and navigation updates do not rerender unrelated WebViews. Renderer
instances have their own generation, so late callbacks from an old instance
cannot detach or modify a restored one. Android renderer failure requires
replacing the dead WebView: the tab and URL stay in place, and Reload restores
that page in a new WebView. iOS first attempts an in-place reload, invalidating
old document references while retaining the view and native history; if that
fails, it uses the same replacement path. Idle suspension skips the
visible tab and in-flight actions. Reopening a suspended tab, or an agent action
on it, resumes it before observing the DOM. Suspension keeps native navigation
state in memory (Android `saveState`/`restoreState`, iOS `interactionState`) and
retains SSH preview tunnels referenced by that history. Restoring loads the
current page without replacing the back-forward list. These native snapshots
are released on tab close, data clearing, route changes and session disposal;
they are never persisted in recovery records. Android may reload page contents;
arbitrary DOM and unsaved form data are not guaranteed to survive suspension.
Renderer failure and missing snapshots fall back to reloading the saved address.

Page locations and the selected tab are saved for process-death recovery. After a
fresh launch, saved tabs return automatically without mounting WebViews or opening
the browser over the app. Opening the browser loads its last selected tab; other
tabs load when selected. Phone-network tabs are restored on startup, and host tabs
return when the original host reconnects. More → Browser also lists saved sessions
for explicit opening or forgetting. Recovery records preserve complete HTTP(S)
page URLs, including queries and fragments, so videos, searches and client-side
routes survive restart.
URLs with embedded credentials or unsupported schemes are rejected. Records contain
no MCP credentials, DOM or field values. Page-location restoration creates a user
browser; agent privileges are restored separately through the validated native
launch recovery record.
Normal session/host teardown removes its recovery record. UI hide/reopen retains
the same WebView immediately; it does not trigger suspension or cleanup.

Android's unused view-hierarchy saved state is removed before the activity's
Binder transaction; React already restores through its own stores and starts
the activity with null saved state. Browser WebViews also opt out of hierarchy
saving. This prevents large text/browser trees from causing
TransactionTooLargeException when leaving the activity.

The react-native-webview patch scopes pending source updates to each native
view and prevents iframe redirects from entering its top-level event/load
fallback. Native device tests exercise interleaved source transactions, iframe
navigation and saving an activity containing a large text editor.

## Limits and verification

The semantic observer currently handles the main document's visible DOM;
cross-origin frames and closed shadow DOM are not traversed. Canvas-only controls
and trusted native input requirements may need manual interaction. Screenshots
are a viewport fallback, not a coordinate-control interface. File picker uploads,
permission prompts and external app schemes are outside the MCP surface.
Continuous DOM mutation can make refs stale; take a new snapshot and retry.
Hidden active tabs retain a laid-out WebView, but Android may throttle page
timers while the app is backgrounded. Process recovery restores page locations,
not form input, scroll positions, history or the previous renderer's DOM.

Behavior tests cover launch gating/off routing, Open Browser visibility,
session/tab isolation and quotas, presentation lifetime, cancellation,
navigation generations, semantic refs and framework-compatible typing, and
preview cleanup.

iOS native tests use real WKWebView instances, the installed React Native export
headers, and a test tag registry. They cover adapter registration and nested view
lookup, stale handles, JSON evaluation and errors, visible and hidden viewport
screenshots, annotations that do not modify the DOM, native URL validation,
cookie metadata, per-domain deletion and Clear All. On macOS:

```sh
nix develop -c ruby scripts/test-ios-browser.rb
# Override WHIP_IOS_TEST_DESTINATION to select another arm64 iOS simulator.
# Full app build, after npm ci and pod install:
nix develop -c bash scripts/build-ios-app.sh --unsigned
```

The iOS adapter passed eight native WebKit tests on an arm64 iPhone simulator,
including the Rust-owned DOM runtime and asynchronous page results. The full
unsigned iOS Release app built successfully and its executable was verified as
thin arm64. The shared browser suite passed 97 tests; TypeScript and focused
ESLint passed. Physical-device installation has not been validated for this
change.

Shared behavior and Android validation:

```sh
nix develop -c npm test -- --runInBand
nix develop -c cargo test --manifest-path packages/react-native-whip-ssh/rust/Cargo.toml --lib
nix develop -c npx tsc --noEmit
nix develop -c npm run lint
nix develop -c bash scripts/build-android-rust.sh
nix develop -c android/gradlew -p android :app:assembleDebug -PreactNativeArchitectures=arm64-v8a
nix develop -c android/gradlew -p android :app:assembleRelease :app:assembleReleaseAndroidTest -PreactNativeArchitectures=arm64-v8a -Pwhip.skipR8=true -Pwhip.testBuildType=release
# Install the upload-signed APK in place, followed by its matching test APK.
nix develop -c adb install -r android/app/build/outputs/apk/release/app-release.apk
nix develop -c adb install -r android/app/build/outputs/apk/androidTest/release/app-release-androidTest.apk
nix develop -c adb shell am instrument -w -e class io.github.kaminarios.whip.BrowserWebViewTest,io.github.kaminarios.whip.BrowserSiteCookiesTest,io.github.kaminarios.whip.BrowserDownloadRequestTest,io.github.kaminarios.whip.BrowserDownloadFailureTest,io.github.kaminarios.whip.BrowserDownloadsTest io.github.kaminarios.whip.test/androidx.test.runner.AndroidJUnitRunner
```

Reference architecture inspected: OpenMinis BrowserTabPool/Registry,
BrowserUseManager, BrowserActionGuard, BrowserSheet/WebView, BrowserUseJS and
BrowserUseTool. Whip uses its own session authorization, existing russh channels,
semantic ref protocol and React Native presentation instead of their sandbox
browser CLI or implementation.

Transport tests use real HTTP requests and an in-process SSH server with remote
loopback listeners. They cover two-agent isolation with identical RPC ids,
authorization, Origin and protocol validation, cancellation, late allocations,
host disconnect, and removal of both ports after the last agent exits.
JavaScript regression coverage includes renderer recovery, stale renderer
callbacks, idle suspension, viewport/UA settings, recovery storage and hydration
races. Settings tests cover all six presets, profile previews, dimension limits,
draft warnings, idle clamping, domain filtering and cookie-clear confirmation.
The full JavaScript suite passed 169 suites / 1,828 tests. TypeScript and full
ESLint passed.
The subsequent automatic-fit change passed 19 relevant browser tests,
TypeScript, focused ESLint and the upload-signed arm64 release build. Its
viewport regression covers phone rotation, UA changes, fixed presets, and
returning to the automatically fitted browser area.
The address/search-bar update passed 83 browser, controller, settings and
preference tests, TypeScript, focused ESLint and the arm64 release build. Its
tests cover direct URL and SSH-preview routing, Unicode and search operators,
engine persistence and legacy settings migration, and rejection of unsafe URLs
without sending them to a search provider.
The icon dropdown passed 15 relevant settings/preferences tests, TypeScript,
focused ESLint and the arm64 release build. The settings interaction test covers
opening/closing the menu, provider icons, saving each choice and dismissing the
menu after selection.

Device validation: the upload-signed arm64 release and matching test APK were
installed in place on the connected Pixel 9 Pro. All five native instrumentation
tests passed, including Secure/HttpOnly/path-cookie deletion, preservation of
another site's cookies, rejection of unvisited domains, and sanitized domain
history recovery. Cookie tests use unique .invalid domains and never clear the
user's global cookie store. The temporary test APK was removed afterward.
The user manually tested the earlier tab fixes and reported that they worked.
The release build passed. The preceding transport implementation also passed
license checks and 464 Rust tests (two ignored); this settings update does not
change Rust or the MCP transport.

Settings reference: OpenMinis Android BrowserSettingsSheet and BrowserTabPool at
commit b4c0661d5631ebab4d1a2e6f3fd4c805d4030a6c. The controls, defaults, presets
and supported ranges follow that source, except the default viewport fits the
device instead of selecting a fixed size by UA. Chrome UA versions follow the
installed engine and domain deletion uses full cookie metadata instead of an
empty cookie.

Protocol references: [Codex HTTP MCP configuration](https://developers.openai.com/codex/mcp/),
[per-run CLI overrides](https://developers.openai.com/codex/config-advanced/),
[OpenCode inline configuration](https://opencode.ai/docs/config/),
[OpenCode remote MCP](https://opencode.ai/docs/mcp-servers/),
[OpenCode v2 standalone server](https://github.com/anomalyco/opencode/blob/7878744505/packages/cli/src/services/server-connection.ts),
[v2 MCP configuration normalization](https://github.com/anomalyco/opencode/blob/7878744505/packages/core/src/config/normalize.ts), and
[Streamable HTTP MCP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).

## Shared browser engine

The action schema, validation, DOM programs, bounded result encoding, execution
engine, cancellation/deadline control, and tab generation checks live in the
MIT-licensed [`agent-browser-control`](../crates/agent-browser-control/README.md)
crate, published on crates.io. The app uses a versioned dependency with a local
path for repository builds.

The app's `browser::operations` module remains the ownership adapter. Its global
session registry, FIFO admission/leases, route state, Phone Use permissions,
UniFFI effect permits, and SSH download delivery stay here because they depend on
Whip's launch/session authority. Native Android WebView and iOS WKWebView drivers
still receive and check the same permits. Generation-fence decisions delegate to
the shared crate; native records and lifecycle transitions remain app-owned.
