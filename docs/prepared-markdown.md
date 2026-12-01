# Prepared Markdown and speech projection (#549)

`MarkdownText` owns one `NativePreparedMarkdown` handle for its mounted lifetime.
Rust prepares diagram boundaries, protected code, HTML/entities, OpenCode math,
image targets, and source/prose/normalized offset maps. React retains rendering,
styles, selection, links, previews, and remote image downloads.

Preparation is keyed by the view's host/pane/binding/message/part identity,
monotonic content generation, and diagram mode. Changed streaming content
replaces the prior generation. Unchanged parts at the same byte ranges reuse
normalization and image targets; their global UTF-16 starts are updated even
when a preceding edit has equal byte length but different UTF-16 length.

Resolved/replaced image URIs have a separate generation. Rust reuses normalized
text, parsed targets, and speech prose, and rebuilds only affected part maps.
Older content or rewrite generations cannot replace current state. Preparation
is synchronous today; the native revision checks also reject a preparation
that completes after a newer concurrent preparation. The image hook rejects
asynchronous downloads belonging to an older owner/directory/target set.

An utterance binds its immutable playback evidence once per content generation.
Ticks send only ID, lease, phase, spoken endpoint, and optional word endpoints;
they receive small per-part projections. They do not send Markdown, utterance
text, or source maps. Theme, color, streaming animation, visibility, and endpoint
updates do not normalize content. Color/style serialization remains in React.
The one-shot `chatSpeechPresentation` API remains for compatibility; mounted
Markdown uses the prepared owner instead.

## Coordinates and conservative highlighting

All bridge and native-renderer positions are UTF-16 code units. Rust's byte
provenance stays internal. Inserted syntax, deleted text, opaque attributes,
interior entity/surrogate boundaries, and ambiguous parser recovery are
explicitly unmappable.

HTML character tokens receive source annotations before tree construction, so
repeated text and table/header reordering retain identity without substring
matching. A separate canonical parse verifies that annotations did not change
any renderer output or protected fragment. Failure discards that HTML mapping
while preserving canonical output. Unproven attribute text is never matched
against similar visible prose. Generated image URI characters have no original
source correspondence.

Word ranges require established endpoints and are clipped to Markdown parts;
diagrams receive no caption ranges. Heard prefixes additionally reject output
that contains later source material, including promoted HTML table headers.
Unmappable endpoints retain a zero heard prefix/current word as appropriate.
Source/evidence mismatches and missing/evicted mappings retain upcoming styling;
finished/cancelled captions clear it. Playback eligibility, content selection,
and source ownership remain with the existing speech owners.

## Retention

The process LRU retains at most 128 entries and 16 MiB of accounted entry storage
(strings, vector capacities, provenance, UTF-16 maps, prose spans, and URI keys),
plus fixed cache/owner bookkeeping. A source over 256 KiB renders and discovers
images without retaining speech maps. Rewrite inputs are limited to 1 MiB.
Oversized or evicted preparation keeps highlighting conservative; URI edits can
reacquire preparation or use output-only rewriting. Caption ticks never trigger
that fallback preparation.

Only the current source/rewrite generation survives in a slot. Unmount cleanup
releases the native slot and handle; native destruction also removes the slot.
Deferred cleanup accommodates React Strict Mode's effect replay. Retention tests
exercise 499 streaming revisions, transcript turnover beyond the entry/byte
budgets, and explicit release. They also verify byte accounting after eviction.

## Desktop comparison

The reproducible benchmark loads the actual former JS normalization, image, and
diagram functions and the original Rust presentation function from
`aec947970a4b31ee7a94ed27c1b726a37231956d`. It compares them with the current
prepared owner using a local N-API JSON bridge proxy. It does not simulate the
old transformations using the new provenance implementation.

The response contains 15,393 UTF-8 bytes / 14,833 UTF-16 units: repeated prose,
emoji, CJK, combining marks, HTML, links, math, images, code fences, and a diagram.
There are 600 caption updates over four utterances of at most 2,801 UTF-16 units,
with surrogate pairs kept intact. The former path is warmed with five updates;
preparation includes the new path's initial preparation/regex setup, image
rewrite, and evidence binding.

The prepared path makes 600 compact projection calls and three additional
utterance-binding calls after initial preparation. Native transform counters
confirm that none of those calls normalize, parse HTML/images, or remap prose.

| Work | Former caption path | Prepare once | Prepared caption path |
| --- | ---: | ---: | ---: |
| Elapsed | 7,632.96 ms | 66.09 ms | 11.42 ms |
| High-level bridge calls | 4,798 | 3 | 603 |
| Full normalizations | 4,198 | 2 | 0 |
| HTML parses | 4,198 | 4 | 0 |
| Image target parses | 4,198 | 2 | 0 |
| Speech prose remaps | 600 | 1 | 0 |
| Measured Rust allocations | 5,195,209 | 77,941 | 13,006 |
| Measured Rust allocated bytes | 1,607,722,905 | 27,323,002 | 1,711,176 |

The host was Linux x86_64 with Node 24.18.0. The probe uses optimized local Rust
code and the existing native test dependency artifacts. Native handle
construction is outside preparation timing. Bridge counts are application API
calls, excluding internal UniFFI buffer management. Allocation counters cover
Rust inside each operation; they exclude JS allocations, N-API buffers, and
measurement-envelope serialization. These are desktop processing measurements,
not React Native JSI latency, frame-time, or phone UI measurements. Raw results:
[`benchmarks/prepared-markdown-549.json`](benchmarks/prepared-markdown-549.json).

Run in the project environment after native dependencies have been built:

```bash
nix develop --command node scripts/benchmark-prepared-markdown.cjs
nix develop --command node scripts/benchmark-prepared-markdown.cjs --native-tests
nix develop --command cargo test --locked \
  --manifest-path packages/react-native-whip-ssh/rust/Cargo.toml \
  --lib prepared_markdown
```

`--native-tests` compiles the changed owners against the same built dependency
graph without recompiling the complete application test binary. It includes the
application's actual speech formatter and caption structures. The normal Cargo
tests exercise the same test modules in the complete crate.

## Validation and limits

- Native tests validate 92 normalization, 40 diagram, 39 image-target, and 32
  prepared-view fixtures captured from the previous implementation, plus UTF-16,
  repeated text, provenance, cross-part words, revision rejection, identity,
  unchanged-part reuse, oversized content, retention, and zero-transform ticks.
- All 401 tests in the seven affected renderer/image/caption/viewport/keyboard
  suites pass. They cover compact updates, evidence reuse, theme
  changes, downloads, galleries, cleanup, and existing native renderer props.
- The complete Rust crate passes Android `aarch64-linux-android` Clippy with
  warnings treated as errors. TypeScript checking and changed-file lint pass.
- Android: `adb devices -l` had no connected device; no phone UI validation or
  installation was performed.
- iOS: mini's physical devices were unavailable. Its iPhone 17 Pro simulator was
  booted, but the persistent iOS worktree contained unrelated in-progress audio
  and navigation changes. This change was not synced/built there, and simulator
  rendering and iOS integration remain untested.
