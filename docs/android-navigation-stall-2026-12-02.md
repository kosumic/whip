# Android navigation stall, December 2

Investigated the existing Whip 2.7.1 (253) release on a Pixel 9 Pro over wireless
ADB at `100.64.114.30:5555`. The process was kept alive while recording the
failure and recovery. Its APK SHA-256 matched the local release APK:
`7be04fcbad399ff4f621adb2fab72e42955d1d2dac867436abc4e65fa8668c1a`.
The generated source map also matched SessionScreen, NativeTranscriptService,
and TerminalRendererHost at capture time.

## Evidence

Whip consumed about 170% aggregate CPU while More was displayed. A subsequent
thread snapshot showed `mqt_v_js` at 103% CPU. The app recovered without a
restart. Native touch diagnostics recorded input delivery into the app.

The saved app log contains 857 `WHIP_TERMINAL_VISUAL` messages from
18:09:03.628 through 18:09:05.723. The terminal's maximum scrollback increased
from 4145 to 5000 during that burst. An earlier system-log capture also contains
a burst at 18:08:18. Each diagnostic crossed from the WebView to Hermes, parsed
JSON, constructed another diagnostic object, serialized it, and called
`console.info`.

The source explains this traffic: both xterm's scroll callback and native
scroll-metadata updates called `applyTerminalVisualInsets`. That function
measured the terminal surface and called `reportTerminalVisualState`. Only the
overlay's appearance was conditional on `visualHints`; sending the diagnostic
was unconditional. Changing the maximum scrollback defeated the signature
deduplication. A full history write could therefore cause thousands of layout
measurements and bridge messages, including when the terminal was retained
behind another page. The live burst's `remoteScroll: true` values implicate
native scroll-metadata updates; local xterm scrolling had the same amplification
defect.

A 25.4-second Hermes capture began after the large recorded diagnostic burst
and included navigation and the user's recovery. It contains 2,351 samples,
1,191 with only the root frame. Of the other 1,160 samples, 633 include
`renderRootSync`; 122 end in young-generation GC. Retained chat reconciliation,
native transcript decoding, browser reconciliation, and host-state projection
also appear. These observations establish additional presentation work during
recovery; they do not attribute the entire original stall to one function.

## Prevention

Terminal visual diagnostics now require the visual-hints preference before
measuring their layout, serializing their state, or sending a bridge message.
The React Native receiver also ignores diagnostic messages when hints are off.
Disabling hints still clears the overlay.

Terminal scroll callbacks now coalesce selection-handle updates, offline-scroll
reporting, and visual-inset application into one animation frame. A history
burst publishes its final state instead of every intermediate line. Explicit
gesture and native-inset updates retain their immediate behavior. Disposing a
terminal cancels its queued scroll callback.

Regression checks execute the generated Android and iOS WebView runtimes through
their public bridge and xterm events. They fill 5,000 scrollback lines, check
that disabled diagnostics send no messages or perform diagnostic layout reads,
check one final output-scroll diagnostic per frame when enabled, check that
remote scroll-metadata updates also respect disabled hints, and check cancellation
when the terminal closes. The terminal asset, resize, and boundary-scroll suites
passed all 150 checks; the additional remote-metadata regression passed on both
platforms. TypeScript and lint checks also passed.

A separate comparison executed the terminal asset extracted from the original
APK and the fixed runtime with the same 5,000 scroll events. With hints disabled,
the original emitted 5,000 diagnostic messages and performed 5,000 diagnostic
surface measurements; the fixed runtime emitted none and performed none. This
comparison isolates the event amplification defect; it does not reproduce or
time the complete live-device stall.

## Installed release

Built the GitHub-channel, upload-signed arm64 release with local-only R8 skipping
and installed it with `adb install -r`; the Whip app was never uninstalled. Its
certificate matched the existing upload-signed release. The packaged terminal
asset matched the generated fixed asset byte for byte. The installed APK and
the local APK had the same SHA-256:
`8fc783b82cf6260bba63c7a8a5f53204208d6881a9c84cfe9564222a2256ab5a`.

The device probe confirmed a return to Herd and an entry into Terminal. Another
application then became the foreground window, so the remainder of the planned
navigation and terminal-tab checks was interrupted. These observations are
smoke checks, not a controlled performance comparison. The post-install app log
contains no `WHIP_TERMINAL_VISUAL` messages. The temporary probe was removed,
and no Android Studio screen-mirroring process remained.

The confirmed terminal event flood is fixed. Because the original stall's onset
was not CPU-profiled, this incident does not prove that all future stalls have
the same cause. If it recurs, preserve the running process and capture Hermes
and a native trace during the actual unresponsive interval; compare React
render/commit work and transcript reconciliation separately from terminal
bridge traffic.

Raw captures, screenshots, profiles, and validation logs are under the ignored
`artifacts/unresponsive-20261202/` directory. Hermes sampling and touch
diagnostics were stopped, and Android Studio screen mirroring was terminated.
