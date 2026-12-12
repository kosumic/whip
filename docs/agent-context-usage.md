# Agent context usage (#603)

Whip shows the most recent inference-boundary context snapshot in each agent's
chat. This is separate from per-turn charges and lifetime session usage.
`AgentTranscriptInfo.context_usage` carries the source/session/model, token count,
optional effective window and compaction threshold, accuracy, observation time,
and invalidation state. Metadata-only updates use the existing `InfoChanged`
delta. No tokenizer, model download, extra inference request, polling loop, SSH
connection, or remote harness configuration is added.

The indicator shows used/limit and a percentage when the denominator is known;
otherwise it shows the count, or unavailable. Estimates and stale snapshots are
explicitly labeled. Disconnected, loading, and cached sessions are displayed as
stale until their existing transcript synchronization completes. Compaction and
model/branch changes invalidate old evidence. Fresh native usage replaces it.
File truncation/source replacement resets accounting with the adapter, old source
generations are rejected, and checkpoints are bound to their provider/session.
Fork-inherited Codex history cannot supply a child's occupancy.

## Accounting audit

| Existing adapter | Persisted evidence and calculation | Limits and accuracy |
| --- | --- | --- |
| Codex | JSONL `event_msg/token_count.info.last_token_usage.total_tokens`; cached input is already included. Never use `total_token_usage` for occupancy. Local recomputation has zero input/output and a nonzero total; classify it as estimated. | `info.model_context_window` is already effective: do not apply the upstream 95% factor again. Use the native 12,000-token baseline percentage formula. The auto-compaction setting/scope is separate and is not reliably persisted here, so its threshold stays unknown. |
| Claude Code | Latest main-session assistant `message.usage`: input + cache creation + cache read + output. Repeated blocks for the same provider response are snapshots, not additional occupancy. Sidechains and foreign sessions are excluded. | Estimated transcript snapshot. No model-name lookup or assumption that the runtime status-line/configuration is in the file. Window and compaction threshold remain unknown. Native status-line percentages have different output/budget semantics and are not reproduced. |
| OpenCode v1/v2 | Latest assistant `tokens.total` when supplied; otherwise non-cached input + output + reasoning + cache read + cache write. Provider normalization separates cache tokens and reasoning before persisting. Context comes from message snapshots, never session aggregate columns. | Native boundary count. Provider model catalogs and compaction reserve/output settings are runtime inputs, not part of the message records Whip reads. Window/threshold stay unknown. Completed compaction notices invalidate prior counts. |
| Pi | Valid assistant `usage.totalTokens` when positive; otherwise input + output + cacheRead + cacheWrite. Ignore failed/aborted/zero-usage responses. Invalidate on compaction, branch summaries, context edits, model and branch switches. | Native usage boundary count. Pi's live UI may additionally estimate trailing tool/user text; Whip deliberately retains the last inference snapshot. Runtime model limits/reserve settings are not persisted in the v3 transcript records. No denominator is invented. |
| Agy (Antigravity CLI) | Existing normalized planner-response usage. Public captures establish input + output only with explicit zero cache reads. Nonzero/missing cache-read semantics cannot establish a fresh context count. Checkpoints invalidate prior counts. | Estimated, count only. The harness implementation/accounting contract is not public and there is no verified effective limit. Unverified cache cases show unavailable or a stale last-known snapshot. |

Audited references:

- [Codex TokenUsage and percentage](https://github.com/openai/codex/blob/065e18b04021008e2e7d504db8dc50275f589f73/codex-rs/protocol/src/protocol.rs),
  [effective model window](https://github.com/openai/codex/blob/065e18b04021008e2e7d504db8dc50275f589f73/codex-rs/protocol/src/openai_models.rs),
  [post-compaction recomputation](https://github.com/openai/codex/blob/065e18b04021008e2e7d504db8dc50275f589f73/codex-rs/core/src/session/mod.rs),
  [compaction scope versus full window](https://github.com/openai/codex/blob/065e18b04021008e2e7d504db8dc50275f589f73/codex-rs/core/src/session/context_window.rs).
- [Claude context-window and cache fields](https://code.claude.com/docs/en/statusline#context-window-fields).
  Claude Code is closed source. The installed CLI is 2.1.332; current docs also
  describe the changed percentage denominator starting in 2.1.336. Neither is
  treated as evidence for an effective limit in an older transcript. Persisted
  cost/model-usage totals are billing summaries and do not establish an effective
  compaction denominator for this snapshot.
- [OpenCode normalization](https://github.com/anomalyco/opencode/blob/c69abee0c73253aebae65e87e4e1b9bfa8c38021/packages/opencode/src/session/session.ts),
  [TUI context count](https://github.com/anomalyco/opencode/blob/c69abee0c73253aebae65e87e4e1b9bfa8c38021/packages/tui/src/feature-plugins/sidebar/context.tsx),
  [compaction reserve](https://github.com/anomalyco/opencode/blob/c69abee0c73253aebae65e87e4e1b9bfa8c38021/packages/opencode/src/session/overflow.ts).
- [Pi native usage and trailing estimates](https://github.com/earendil-works/pi/blob/ddae3d4d00d1dc912275fd6a2f7daa1962fe808a/packages/coding-agent/src/core/compaction/compaction.ts),
  [post-compaction unknown state](https://github.com/earendil-works/pi/blob/ddae3d4d00d1dc912275fd6a2f7daa1962fe808a/packages/coding-agent/src/core/agent-session.ts).
- [Agy capture provenance and log lifecycle](agy-chat-view.md).

## Real-transcript evidence, 2026-12-11

Controlled local sessions ran the actual installed harnesses, read a harmless
fixture file, resumed for a second turn, and compacted where supported. The
table compares persisted native fields using the audited formulas at the same
inference boundaries. These initial measurements are separate from the direct
TUI comparisons below. Whip's offline regression tests assert each value.

| Harness/capture | Native/formula → Whip | Coverage and limitations |
| --- | --- | --- |
| Codex CLI 0.172.0, local | 16,943 → 16,943; 16,975 → 16,975; resumed 18,026 → 18,026; local compaction estimate 20,531 → 20,531 estimated; next response 17,182 → 17,182 native | Actual shell call/result, cache hits (12,032 and 16,768 cached input), resume and auto-compaction. Effective window 475,000; native used percentage 1%, 1%, 1%, 2%, 1%. Session cumulative usage ends at 69,126 and is never displayed as occupancy. Auto-compaction was lowered only for this controlled invocation; it is not an application/configuration change. |
| Claude Code 2.1.332, local configured provider (`gpt-6.1-sol`) | 13,067 → 13,067; 13,089 → 13,089 (12,928 cache reads); resumed 13,121 → 13,121; after `/compact` 16,298 → 16,298 (6,400 cache reads) | Actual Read tool/result, resume, manual compaction boundary/summary, then new usage. Old usage is stale at the boundary. Tiny-session summarization increased the subsequent count; no claim that every compaction shrinks it. The machine routes Claude Code through a compatible provider: this local run is not an Anthropic-model test. |
| Claude Code 2.1.31, public Anthropic capture (`claude-opus-4-5-20251101`) | Repeated response blocks: 29,087 → 29,087; final output update 29,338 → 29,338. Next response 29,430 → 29,430. | Actual cache creation 10,087/read 18,988, then creation 351/read 29,075; repeated message IDs retained and deduplicated. Captured by a third party, not a new local run. |
| OpenCode 2.4.1, local v2 SQLite records | 9,899 → 9,899; 9,930 → 9,930 (9,728 cache reads); resumed 9,962 → 9,962 | Actual read call/result, cache hit and resume. Exported only the controlled session's `session_v2`, `session_message`, and `session_part` rows using read-only SQLite. Runtime catalog limits were deliberately not copied into fixtures. Local compaction was not exercised. v1 transport remains covered by existing fixtures and new behavioral checks. |
| Pi v3 public capture, `gpt-5.4` | Final input 521 + output 1,473 + cacheRead 86,656 = 88,650 → 88,650 | Actual multi-turn capture with 55 matched tools/results. Two existing checksum-pinned public Pi replays pass (117 and 19 records). Pi executable is unavailable locally; original executable version was not recorded by the capture, only session schema v3. No new local Pi run or real Pi compaction claim. |
| Agy CLI 1.4.12 public capture | Explicit zero-cache planner boundaries 7,089, 7,335, 7,563, 7,799 → same estimated counts | Actual published multi-turn write/edit/command capture. Executable unavailable locally. Nonzero cache, native status indicator, model switches and real compaction could not be verified; do not extrapolate its proprietary cache semantics. |

### Direct Codex and OpenCode TUI comparison

A follow-up on December 11 local time (December 12 UTC) opened the actual
installed TUIs in 140-column PTYs, resumed only the controlled test sessions,
and submitted fresh read-only tool turns. Raw ANSI output was recorded locally,
then decoded through xterm to inspect the final screen after terminal cursor
updates. Whip's actual Rust `SessionCore` parsed the corresponding persisted
JSONL/SQLite records at the same completed inference boundaries; this comparison
uses the parser itself rather than a duplicate implementation of the formula.

| Live native TUI | Whip result | Comparison |
| --- | --- | --- |
| Codex 0.172.0 footer: `Context 2% used · Context 98% left · 475K window`. Native `/status`: `98% left (19.9K used / 475K)`. | 19,857 tokens / 475,000; 2% used; native, fresh. | Matches the TUI's rounded count, exact effective window and baseline-adjusted percentage. Native records include 19,584 cached input tokens in the final request; those are counted once. |
| OpenCode 2.4.1 restored session sidebar: `9,962 tokens`, `2% used`; footer: `10.0K (2%)`. | 9,962 tokens; native, fresh. | Exact sidebar count matches. Whip leaves its denominator/percentage unknown because the runtime model catalog is not persisted in these records. |
| OpenCode 2.4.1 after a fresh TUI tool turn: `9,818 tokens`, `2% used`. Its configured model changed from the earlier `gpt-6.3-astra` to `gpt-6.1-sol-fast`. | 9,818 tokens; model `gpt-6.1-sol-fast`; native, fresh; no inferred percentage. | Exact updated sidebar count matches, including 9,600 cache-read tokens. The real model switch explains why the count can fall between turns. |

Codex's restored TUI did not initially expose a context snapshot; the comparison
was made after its fresh inference completed. Status-line fields were enabled
only via invocation arguments for this controlled run; no configuration file was
changed. The raw `/status` output includes account metadata and remains ignored
local evidence. Only sanitized `codex-tui.jsonl` and `opencode-tui.json` fixtures
are committed. Both TUIs were closed after capture. This verifies the native
harness displays; it does not claim an on-device Whip UI run.

`tests/fixtures/context` retains structural records, exact native usage fields,
model identifiers, and timestamps. Prompts, reasoning, summaries, file paths,
identities, tool inputs/results, account metadata, and unrelated output are
removed or replaced with inert placeholders. No raw/private transcript is
committed. Numeric timestamps remain to test ordering; paths become `/fixture`
and IDs become fixture-local identifiers. Compaction replacement bodies and
unrelated runtime metadata are omitted.

Public capture pins:

- Claude: [original issue capture](https://gist.github.com/kitaekatt/6881749202eea47fc54e506621378e78),
  revision `e103924b94e89c0c9ef21222c51eafe401bd9913`, raw SHA-256
  `1e8a88ac211335fbac6d1c504d5330ff06e58b3b028bc889909e5d23f96b71e9`.
- Pi: [format-session capture](https://gist.github.com/tunnckoCore/a40bcdcdf9bb8ef0bdd04ad01c4d2652),
  revision `ebddd937ff428046de0c00f56f2a112bba2e3fc5`, raw SHA-256
  `06ac331f80792cd876410efb4bbe683394d5962cd1300169dc50960b034c6bd8`.
- Agy: [published CLI specimens](https://github.com/judell/bram/tree/a06fbf4eed1e6527559be014989c78fab601f617/docs/agent-specimens/antigravity),
  `transcript-record-tools.jsonl` from commit
  `a06fbf4eed1e6527559be014989c78fab601f617`.

## Reproduce the checks

```sh
nix develop -c cargo test --locked --manifest-path crates/agent-transcript-core/Cargo.toml
nix develop -c cargo clippy --locked --manifest-path crates/agent-transcript-core/Cargo.toml --all-targets -- -D warnings
nix develop -c cargo test --locked --manifest-path crates/agent-transcript-view/Cargo.toml
nix develop -c node scripts/test-claude-transcript.ts
nix develop -c node scripts/test-pi-transcript.ts
nix develop -c node_modules/.bin/jest --runInBand __tests__/agentContextIndicator.test.tsx __tests__/nativeAgentTranscript.test.ts __tests__/agentChatViewport.test.tsx
nix develop -c node_modules/.bin/tsc --noEmit
nix develop -c npm run check:localization
```

Synthetic edge checks supplement the real captures for malformed/partial rows,
unknown limits, model changes, sidechains, foreign sessions, stale/out-of-order
observations, cache uncertainty and source replacement. They are not claimed as
actual harness runs. No on-device Android/iOS visual validation or production
release install was performed for this change.
