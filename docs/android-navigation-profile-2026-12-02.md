# Pixel Herd / Terminal navigation investigation

Investigated the installed Whip 2.7.1 (253) release on the Pixel 9 Pro, PID
21097. Navigation and profiling commands used wireless ADB at
`100.64.114.30:5555`. USB was connected during the investigation and used for
faster artifact retrieval. The initial investigation used the existing install.

The installed JavaScript bytecode SHA-256 matches the local release APK:
`308269b2d9ed3a3490821e6ea0c1311063585566236125158e848a2e04699645`.
The matching generated source map's SessionScreen, NativeTranscriptService, and
HerdScreen sources also match the current files.

## Validated navigation

A temporary instrumentation APK injected real touchscreen events, located
controls by accessibility label, and verified the selected destination before
the next action. It excluded retained terminal controls while Herd remained
visible. Neither screen mirroring nor Hermes sampling ran during this timing
pass. Each direction has three observations; all requested destinations passed.

| Touch UP to expected accessibility state | Samples (ms) | Median (ms) |
| --- | --- | --- |
| Herd to Terminal | 1,460 / 1,069 / 1,187 | 1,187 |
| Terminal to Herd | 1,188 / 872 / 1,049 | 1,049 |

These intervals include accessibility-query overhead, up to 267 ms for an
individual query, and accessibility publication. They are not displayed-pixel
latency measurements.

A separate 25-second Perfetto pass completed three more validated cycles with
sampling off. It delayed accessibility queries for 1.5 seconds after each tap
to keep polling out of the transition. Those deliberately delayed observations
are not latency samples. The trace reported no nonzero error or data-loss
statistics.

All three enter-selection markers completed normally:

| Enter observation | Touch UP to JS selection (ms) | Selection to commit effect (ms) | Total (ms) |
| --- | --- | --- | --- |
| 1 | 7.8 | 289.4 | 297.2 |
| 2 | 19.1 | 260.3 | 279.3 |
| 3 | 21.4 | 303.7 | 325.1 |

The effect marker precedes confirmed display. The exit path has no equivalent
marker, so it cannot be assigned the same app-side endpoint.

Across the complete 25-second trace, RenderThread consumed 11.50 CPU seconds,
the main thread 5.64, and JavaScript 4.53. App traversal scopes totaled 8.55
seconds; nested draw scopes totaled 8.01, including 7.48 in `postAndWait`.
These nested durations overlap and must not be added. FrameTimeline contained
141 frames with an App Deadline Missed reason; the longest such frame was
127.4 ms. Full-screen BlurView drawing appeared only four times, totaling
5.6 ms, so those blur scopes do not explain the remaining sustained cost.

## JavaScript attribution

A separate Hermes capture repeated the destination-validated three-cycle flow.
Of 1,337 samples, 715 had only the root frame. Among the remaining 622 samples,
430 (69%) included `renderRootSync`, 91 (15%) had young-generation GC as the
leaf, and 57 (9%) ended in native Fabric `completeRoot`. These categories can
overlap; they are sample shares, not additive wall-clock measurements.
React context propagation, reconciliation, and NativeWind style interop were
prominent. No individual application function dominated this quiet flow.

Earlier exploratory passes included live host/transcript changes and rapid
coordinate taps. Some taps overtook the screen transition and hit an agent row
or terminal tab instead. Those passes are excluded from screen-switch latency
numbers. During that mixed workload, SessionScreen's retained-chat
reconciliation effect and NativeTranscriptService.readCurrentBinding were the
largest application-source hotspots, including synchronous UniFFI decoding of
chat projections. They were minor in the isolated flow: the reconciliation
effect appeared in only six samples. Full chat reads are an additional workload
cost, rather than a sufficient explanation of quiet screen switching.

## Diagnosis and next change

The confirmed bottleneck is local presentation work: synchronous React
rendering/commit followed by an expensive native frame pipeline. The selected
screen already spends roughly 280–325 ms reaching the app's enter-commit
marker. This capture does not establish network RTT or physically displayed
pixel latency, and it does not demonstrate a before/after speedup.

The native tree snapshot retained 2,519 views whose Android `isShown` was true,
including three chat layers with alpha zero and visibility VISIBLE. Alpha-zero
retention alone does not prove those descendants are all drawn. AppShell and
SessionScreen switch retained screen layout and activity contexts;
ScreenUpdates suppresses routine hidden-parent renders but deliberately renders
visibility changes and permits context propagation. The next focused change
should reduce the breadth of that presentation update and its Fabric commit
while preserving mounted viewports, input, and background transport ownership.

Secondary targets are constructing Herd's command-history picker only when
opened, and keeping all-retained-chat projection/decoding work off the urgent
visibility path while preserving authoritative binding checks. Measure each
change separately using the same validated flow; this investigation does not
attribute the whole delay to either one.

Artifacts, source-mapped profiles, probe output, SQL results, and both valid and
excluded captures are under the Git-ignored `artifacts/navigation-20261202/`.
The device-control tool restarted Android Studio mirroring during early gesture
calls, so the final passes used plain wireless ADB after stopping that tool and
its mirroring process. Sampling and touch diagnostics were disabled afterward,
and the temporary probe was removed at the end of the initial investigation.

## Follow-up on the Pixel

The subsequent comparison used the original installed APK and a locally built,
upload-signed arm64 GitHub-channel release. Each build used the same live
workspace and terminal. Wireless ADB injected touches and verified the
destination. Perfetto measured three entries per pass with polling delayed.
Another five round trips per pass measured when Android accessibility exposed
each destination. Host activity continued throughout.

The first revision removed unused animation subscriptions from static Herd
status icons, avoided synchronously reading animation clocks when hiding them,
deferred command-history rendering until the picker opens, and skipped a
native browser host snapshot when there are no local pane browsers to check.
Its two passes had median Terminal commit times of 407 and 453 ms. The final
revision also lets Herd keep its last props when hidden. Visibility context
still reaches mounted descendants, and reopening supplies current data and
handlers.

| Build and pass | Touch to Terminal commit | Terminal accessible | Herd accessible on return |
| --- | ---: | ---: | ---: |
| Original, first pass | 289 ms | 839 ms | 702 ms |
| First revision, first pass | 407 ms | 728 ms | 692 ms |
| First revision, repeat | 453 ms | 853 ms | 1,027 ms |
| Original, reinstalled | 618 ms | 1,133 ms | 1,104 ms |
| Final revision, first pass | 1,479 ms | 1,083 ms | 1,218 ms |
| Final revision, repeat | 425 ms | 1,085 ms | 1,358 ms |
| Original, restored after both revisions | 367 ms | 915 ms | 1,057 ms |

Each cell is a per-pass median. Across all observations, the median Terminal
commit was 427 ms on the original (nine entries), 430 ms on the first revision
(six entries), and 792 ms on the final revision (six entries).
In the slowest final-revision switch, the JS
handler started 69 ms after touch-up and its commit marker ended another
2,345 ms later. Multiple app worker threads were busy during that pass, and
their workload was not held constant. Attribution to a particular change is
uncertain. Neither revision demonstrated a repeatable navigation improvement.
The original APK was restored in place and its SHA-256 verified. The experimental
diff is preserved under `artifacts/navigation-20261202/optimization/experiment.patch`.

The next experiment should isolate the **first displayed destination frame**.
For warm switches, let the navigation container reveal the already-mounted
terminal or Herd viewport with its existing contents. Publish input and
accessibility ownership in that update. Separate host-driven list and tab
updates from route visibility, and reconcile inactive chat transcripts when
their host data changes or after the destination is displayed. Active input,
connection lifecycle, and transcript ownership still need to work during a
switch. Compare touch-up to a confirmed destination frame in both directions,
first with a quiet host and then while a host is streaming updates.

## Warm Herd and Terminal returns

The new implementation keeps the selected xterm canvas or ready chat rows
painted under the hidden terminal container while Herd owns touch and
accessibility. A warm return to the same destination gives the retained view
a frame to draw before refreshing the Herd projection or terminal tab rail,
checking retained chat bindings, and prewarming other terminal renderers.
The selected terminal can receive input immediately. First visits, changed
destinations, and returns through the lock screen take the normal refresh path.

For this comparison the Pixel used the same workspace and selected terminal
with live host updates. Each visual pass injected five round trips over
wireless ADB. For each tap, the probe sampled the central 80% of the display
and compared it with images from immediately before and after that switch.
It recorded the first screenshot in which more than 65% of the distinguishing,
high-contrast destination samples matched the destination more closely.
It also verified the resulting route through accessibility. These are times
to visually confirmed content, including screenshot overhead. The display can
change between successive captures.

| Median touch-up to visually confirmed content | Original APK | Installed warm-reveal APK |
| --- | ---: | ---: |
| Herd to Terminal | 723 ms | 774 ms |
| Terminal to Herd | 975 ms | 589 ms |

Each cell contains ten switches from two passes. Returning to Herd was about
40% faster in this workload. Entering Terminal was 51 ms slower. Separate
Perfetto runs recorded median touch-up to Terminal's React commit of 263 ms
on the original and 873 ms on the final build, with three observations each.
These results come from a single live workspace with varying host activity.
USB was attached for the original run and disconnected for the final run.
Both used wireless ADB for input. The installed arm64 release matched the local
APK SHA-256, and the temporary probe was removed afterward.

### Returning to a live chat

The previous release retained prepared chat rows, but the return to Terminal
immediately promoted the chat's transcript subscription in a layout effect.
Subscribing synchronously replays the latest cached transcript, which could
trigger another render before Android drew the selected conversation.

On a warm return the selected layer now exposes its parked list and accepts
touch while the foreground subscription and scroll restoration wait for the
frame callbacks. The fast path checks the last displayed viewport identity
and its cached transcript. A new binding, evicted viewport, or restarted
revision follows the normal preparation path. The regression test delivers a
new transcript while Herd is open, checks the retained revision on reveal,
and verifies that the same list catches up after the frame callbacks.

On the Pixel, ten wireless ADB round trips verified both the selected tab and
Chat mode on each return. Median time to visually confirmed chat content was
506 ms (437–629 ms). The reverse direction took 623 ms. An earlier run of the
previous release did not check the selected tab on every switch, and the
stricter baseline run was interrupted. These figures describe the installed
release without establishing a controlled speedup.
