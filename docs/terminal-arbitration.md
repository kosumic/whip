# Terminal ownership and input admission

`HostRuntime` owns client-local takeover arbitration alongside terminal transport
recovery. This requires no Herdr protocol change or server lease.

Two consecutive deliberate displacements yield when no input is pending. A
successful reconnect preserves that count. Explicit input and manual resume reset
the displacement episode. EOF and other transport failures use native recovery
without counting as displacement. Automatic open, recovery, and forced resize
cannot reclaim a yielded terminal.

`TerminalAdmissionView` projects attached, yielded, opening/restoring, failed, or
closed state, input/reconnect generations, displacement count, and pending input
count. React supplies renderer identity/readiness, measured geometry, and
foreground/AFK eligibility; it holds no arbitration queue or displacement state.

Each input reserves a Rust `TerminalInputPermit` after the platform IME barrier.
Reservations serialize prepare, asynchronous encoding, and native dispatch. The
permit establishes a writable transport, applies the latest measured geometry,
and forces an unchanged resize when reclaiming. `write` and `paste` validate the
renderer generation at native dispatch. Composer submission permits also bind to
this admission so a late multipart submission cannot escape a replaced surface.
Accepted writes are never automatically replayed after an ambiguous failure.

The frontend retains IME barriers, xterm paste encoding, selection, gestures,
measurement, and WebView lifecycle. WebView input messages carry renderer
identity, and replacing the WebView also replaces the native input binding.
Terminal output continues through the native delivery mailbox.

Renderer detachment/replacement cancels its outstanding input reservations while
retaining process-owned Herdr terminals and displacement history. Background
suspension cancels pending input and releases the bridge while retaining that
history. Explicit logical close invalidates the admission generation and removes
the terminal. Direct SSH shells keep their existing transport behavior and use
the same ordered input permits without Herdr takeover policy.

Coverage lives in Rust `host_runtime::terminal` / `terminal_admission` tests and
the focused renderer, bridge lifetime, IME, and composer frontend tests.
