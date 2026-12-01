# Notification destination navigation (#547)

Agent notification taps claim the terminal destination before awaiting startup,
SSH, recovery, or remote registration verification. The previously selected
terminal stays visible and usable while a small in-app banner identifies the
pane being opened. The banner disappears when the destination opens, or shows
an error if it cannot open. Cancelling the banner or navigating elsewhere
invalidates the pending transition.

Rust connection admission remains shared by startup and interactive connections.
Notification navigation joins an admitted target-host attempt; it does not wait
for completion of the other startup hosts. A target known before startup receives
priority over the previously active host. A password-only target can proceed
without an unrelated host's key-protection prompt. New connection work uses the
existing credential, trust, jump-host, and biometric transaction with activation
disabled. Ordinary connection presentations and late startup presentations cannot
replace a newer destination or explicit navigation.

The warm path requires the exact attached runtime incarnation and its saved
connection identity, including the authenticated jump-host profiles. Pane data
must be ready, fresh, synchronized, and free of resync requirements. A cached pane
alone cannot take this path. Remote taps still verify the enabled registration
against the current runtime. A healthy warm tap does not select the saved host,
recover the transport, or request a snapshot. A missing pane in authoritative
state produces a target error.

Concurrent refresh consumers share the native runtime's synchronization operation
for the same connection generation. A later invalidation or replacement generation
can require another sync. The existing subscribe-before-snapshot reconciliation
still runs when subscriptions or pane membership actually change.

Repeated taps for the pending notification coalesce. A new tap, explicit tab or
pane navigation, or Android back invalidates the old UI completion. Concurrent
remote notification decoding also follows response order.

## Validation

Focused React integration tests exercise local and remote ready taps, stale state,
native recovery, disconnected authentication, joining startup admission, repeated
and different overlapping taps, explicit navigation, revoked registrations, and
runtime replacement. Navigation tests retain overlapping pane IDs across hosts
and reject unsynchronized cached panes.

Rust tests hold an unrelated startup host indefinitely while checking that the
target has finished, verify admission waiters and authenticated runtime identity,
and hold an older connection across a new notification destination. The legacy
SSH fixture holds a snapshot response while another consumer joins the refresh;
both consumers must receive the same synchronization generation and the fixture
must observe only one snapshot request.

Automated request-count assertions:

| Case | Generic connections caused by tap | Recovery calls | Snapshot refresh calls |
| --- | ---: | ---: | ---: |
| Healthy fresh local/remote session | 0 | 0 | 0 |
| Existing reconnecting runtime with stale state | 0 | 1 | 1 |
| Target already connecting during startup | 0 additional | 0 after readiness | 0 when startup state is fresh |
| Disconnected host | 1 authenticated transaction | 0 after successful connection | 0 additional when connection state is fresh |

These are controlled test counts, not device performance measurements. Native
recovery can itself restore fresh state, in which case the notification does not
request an additional refresh.

## Device timing procedure

Network diagnostics now emit `notification-navigation-started`,
`notification-destination-committed`, `notification-terminal-selected`, and
`notification-terminal-ready`, with notification/host/pane identity and elapsed
milliseconds. Terminal readiness is correlated with the exact runtime incarnation
and terminal attachment; an already connected terminal is recorded immediately.
The existing performance tracing switch also enables `Whip notification tap to
destination` and `Whip notification tap to terminal ready` sections. The baseline
begins when the authenticated notification target reaches the navigation handler,
so OS delivery and remote payload decoding occur before this interval.

On Android and iOS, capture warm local and remote taps, stale/recovering taps, and
cold launches with an intentionally unreachable unrelated saved host. Record both
elapsed intervals plus `host-runtime-connect-started`, recovery diagnostics, and
native `session.snapshot` request counts. Check the visible transition in a screen
recording. Repeat on the parent revision for a comparable baseline; the issue's
reported 1–2 second detour has not been independently timed.

During implementation, no Android device was attached. Mini reported physical
iOS devices as unavailable, and its persistent device checkout contained unrelated
uncommitted work. It was inspected without syncing or building over those changes.
Device transitions and before/after wall-clock timings therefore remain unverified.
