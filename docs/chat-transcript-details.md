# Chat transcript details

Codex, OpenCode v1/v2, and Claude Code share an expandable turn footer with
model/provider, token usage, timestamps, and the recorded turn outcome. Tool
cards expose start/finish times, duration, shell exit code (including zero),
and an expandable input viewer. Assistant segments show their recorded time.
Missing metadata stays absent; the provider is not inferred from a model name.

The layout follows OpenCode v2's compact transcript, expandable tool bodies,
and response footer. Its desktop UI includes model labels; its mobile UI
normally keeps those labels in the composer and model-switch notices. Whip
exposes historical model details in the footer because its composer sends
input to an existing remote agent.

Reference inspected: OpenCode commit
`3a69bae8459b1aa9b122456a55d9535b23125f33`, particularly
`packages/session-ui/src/message/message-content.tsx`,
`packages/session-ui/src/components/basic-tool.tsx`, and
`packages/schema/src/token-usage.ts`.

## Large Codex sessions

When Codex history exceeds 32 MiB, Whip opens the session header and reads
complete records from the last 8 MiB of the current rollout. Scroll toward the
top to fetch earlier activity over SSH. You can also tap **Load earlier activity**
when there is too little content to scroll. Scrolling toward the bottom loads
newer pages. **Jump to latest** returns directly to the live conversation.

The viewport holds up to three pages, counting the live view when displayed.
Each earlier page covers up to 4 MiB of complete JSONL records. Whip keeps
the live reader running separately and re-fetches evicted pages as needed.
A long turn may span pages, so the prompt, tool activity and completion can
appear in separate sections. The parser skips individual records over 4 MiB.

Paging covers the current rollout file while connected. Opening search returns
to the live window. Search and saved chats cover the retained live history.
Older pages never replace the live checkpoint or trigger voice announcements.
The full file stays on the host.

As live history grows past the budget, Whip keeps a recent window again.
It skips older Codex checkpoints above 64 MiB before reading their contents.
Reopening the session while connected lets Whip rebuild the cache from the host.

## Attachments and context windows

Chat View keeps non-image attachments as ordered parts. A part carries the
filename or title, MIME type, and source reference when the transcript supplies
them. This covers Whip upload paths, agy media, Claude documents and file references,
Codex audio, and OpenCode V2 prompt and tool files. Search and copy use the
attachment metadata. Inline document and audio bodies stay out of the view.

Codex turn details show the most recent recorded context footprint and capacity
from the same `token_count.info` snapshot. The numerator is
`last_token_usage.total_tokens` and the denominator is `model_context_window`.
A later snapshot replaces both values, including after compaction. The token
accounting breakdown separately accumulates usage across responses in the turn.
The context row appears only when both measurements are available.

## Accounting and lifecycle

The selected foreground agent retains its transcript cache entry before the
chat viewport subscribes. This also permits an idle or brand-new agent to
preload outside the attention ranking. Cache reconciliation preserves that
loading binding instead of repeatedly detaching it and restarting discovery.
Selection retention ends when the app backgrounds, the selection changes, or
the screen unmounts; active transcript subscribers retain their own entries.

Releasing that foreground protection does not evict a valid cached transcript.
Already-loaded idle chats remain eligible for residency, while unopened idle
agents do not trigger speculative loads. Attention ranking chooses which entry
to replace only when a confirmed new binding needs space, or when the configured
cache limit shrinks. A speculative candidate without a chat binding cannot
discard an existing transcript. Closing a pane or replacing its host/session
identity still invalidates its binding independently of cache capacity.

Terminal renderers and transcripts have independent cache lifecycles. Evicting
a renderer or releasing its terminal bridge preserves the transcript binding
and its updates. The transcript cache controls its own eviction; closing the
tab or invalidating its host or agent-session identity still releases the
affected binding. Returning to a cached chat reuses its latest transcript
without restarting the stream.

Rust normalizes input/output counts to include their respective subsets:

| Source | Input | Output | Outcome |
| --- | --- | --- | --- |
| Codex | `input_tokens` (includes cached input) | `output_tokens` (includes reasoning) | Turn completion/error/abort |
| OpenCode | Input + cache read + cache write | Output + reasoning | Finish/error; v2 idle outcome |
| Claude Code | Input + cache read + cache creation | Output (already includes thinking) | Stop reason, interruption, API error |

Cache reads/writes and reasoning appear separately in the expanded breakdown;
they are not added to the inclusive total again. Unreported categories are
unknown, including Claude's separate thinking-token count. Claude records that
share an API response ID contribute one usage entry, retaining the largest
reported count in each category. Codex's repeated cumulative token snapshots
contribute only new usage; a reset uses the last reported response usage.
Claude responses with no visible content still retain their usage. Local error
records using the `<synthetic>` model do not replace the last real model or
contribute placeholder usage; the API-error flag overrides their stop reason.

The turn footer shows a green check-circle for a cache hit with the percentage
of input tokens read from cache, a muted cross-circle for a miss, and a muted
question-circle for unknown. A miss requires positive input and an explicitly
zero cache-read count. Missing counts, zero input, and invalid counts remain
unknown; cache writes alone do not establish a hit. The expanded footer names
the status, and the footer's accessibility hint includes it.

OpenCode v2 idle markers carry outcome metadata without becoming chat bubbles.
A later assistant segment reopens that outcome. Failed tools alone do not
override an explicitly successful final response. When no terminal outcome is
recorded, chat retains the existing working/error/interruption presentation
without inventing a successful completion.

Raw tool inputs retain nested JSON and are capped at 64 KiB with an explicit
truncation marker. Existing compact headers continue using normalized fields.
Source durations take precedence over a duration calculated from start/end
timestamps; absent or inverted timestamps do not produce an invented duration.

Codex caches replay their raw records. Older OpenCode and Claude checkpoints
preserve offline history and reread the remote source on reconnection to fill
metadata absent from the old normalized cache format.
