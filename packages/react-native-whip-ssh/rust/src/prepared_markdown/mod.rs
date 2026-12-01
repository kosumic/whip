//! Revisioned native Markdown ownership. Caption ticks only read prepared maps.
mod diagrams;
mod html;
mod images;
mod normalize;
mod text;

use crate::speech_captions::presentation::{Phase, Snapshot, WordRange};
use diagrams::Kind;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, LazyLock,
        atomic::{AtomicU64, Ordering},
    },
};
use text::Text;

const MAX_ENTRIES: usize = 128;
const MAX_RETAINED_BYTES: usize = 16 * 1024 * 1024;
const MAX_SOURCE_BYTES: usize = 256 * 1024;
const MAX_REWRITE_BYTES: usize = 1024 * 1024;
static NEXT_OWNER: AtomicU64 = AtomicU64::new(1);
static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(|| Mutex::new(Cache::default()));

#[derive(Default)]
struct Cache {
    entries: VecDeque<(u64, Entry)>,
    bytes: usize,
}
impl Cache {
    fn take(&mut self, id: u64) -> Option<Entry> {
        let index = self.entries.iter().position(|(key, _)| *key == id)?;
        let (_, entry) = self.entries.remove(index)?;
        self.bytes -= entry.bytes();
        Some(entry)
    }
    fn remove(&mut self, id: u64) {
        self.take(id);
    }
    fn install(&mut self, id: u64, entry: Entry) {
        self.remove(id);
        let bytes = entry.bytes();
        if bytes > MAX_RETAINED_BYTES {
            return;
        }
        while self.entries.len() >= MAX_ENTRIES || self.bytes + bytes > MAX_RETAINED_BYTES {
            if let Some((_, oldest)) = self.entries.pop_front() {
                self.bytes -= oldest.bytes();
            } else {
                break;
            }
        }
        self.bytes += bytes;
        self.entries.push_back((id, entry));
    }
    fn get(&mut self, id: u64) -> Option<&mut Entry> {
        let index = self.entries.iter().position(|(key, _)| *key == id)?;
        let entry = self.entries.remove(index)?;
        self.entries.push_back(entry);
        self.entries.back_mut().map(|(_, entry)| entry)
    }
}

/// Speech policy remains in chat_speech. Only its immutable result is retained.
pub(crate) struct PreparedSpeech {
    units: Vec<u16>,
    spans: Vec<std::ops::Range<usize>>,
}
impl PreparedSpeech {
    pub(crate) fn new(source: &str) -> Self {
        #[cfg(test)]
        metrics::note(|counts| counts.speech_remaps += 1);
        let (prose, spans) = crate::chat_speech::mapped_prose(source);
        let mut offsets = vec![0; source.len() + 1];
        let mut units = 0;
        for (byte, ch) in source.char_indices() {
            offsets[byte] = units;
            units += ch.len_utf16();
        }
        offsets[source.len()] = units;
        Self {
            units: prose.encode_utf16().collect(),
            spans: spans
                .into_iter()
                .map(|r| offsets[r.start]..offsets[r.end])
                .collect(),
        }
    }
    fn matches(&self, snapshot: &Snapshot) -> bool {
        let expected = snapshot.text.encode_utf16().collect::<Vec<_>>();
        self.units
            .get(snapshot.start_utf16..snapshot.start_utf16.saturating_add(expected.len()))
            == Some(expected.as_slice())
    }
    fn source_end(&self, end: usize) -> usize {
        self.spans
            .get(end.saturating_sub(1))
            .filter(|_| end > 0)
            .map_or(0, |r| r.end)
    }
    pub(crate) fn presentation(&self, snapshot: &Snapshot) -> String {
        if matches!(snapshot.phase, Phase::Finished | Phase::Cancelled) {
            return "null".into();
        }
        let valid = self.matches(snapshot);
        let word = snapshot
            .current_word_range_utf16
            .as_ref()
            .filter(|r| valid && r.start < r.end)
            .and_then(|r| {
                Some(WordRange {
                    start: self.spans.get(r.start)?.start,
                    end: self.source_end(r.end),
                })
            });
        serde_json::json!({"phase":snapshot.phase,"spokenEnd":if valid { self.source_end(snapshot.spoken_end_utf16) } else {0},"currentWord":word}).to_string()
    }
    fn bytes(&self) -> usize {
        self.units.capacity() * 2
            + self.spans.capacity() * std::mem::size_of::<std::ops::Range<usize>>()
    }
}

struct PreparedPart {
    view: diagrams::Part,
    normalized: Text,
    images: Vec<images::Image>,
    boundaries: Vec<Option<u32>>,
    safe_prefix: Vec<Option<u32>>,
    source_len: usize,
    rendered_len: usize,
    rewrite_key: Vec<Option<String>>,
}
impl PreparedPart {
    fn apply_images(&mut self, source: &str, replacements: &HashMap<String, String>) {
        if self.view.kind != Kind::Markdown {
            return;
        }
        let key = self
            .images
            .iter()
            .map(|image| replacements.get(&image.target).cloned())
            .collect::<Vec<_>>();
        if !self.boundaries.is_empty() && self.rewrite_key == key {
            return;
        }
        self.rewrite_key = key;
        let rendered = images::rewrite(&self.normalized, &self.images, replacements);
        // Text provenance is global; project against the complete source, then
        // retain just this part's source boundary slice.
        let (boundaries, prefix) = text::projection(source, &rendered);
        let range = self.view.start..self.view.start + self.source_len + 1;
        self.boundaries = boundaries[range.clone()].to_vec();
        self.safe_prefix = prefix[range].to_vec();
        self.view.content = rendered.text;
        self.rendered_len = self.view.content.encode_utf16().count();
    }
    fn offset(&self, source: usize, prefix: bool) -> Option<usize> {
        if source < self.view.start || (prefix && source == self.view.start) {
            return Some(0);
        }
        if source > self.view.start + self.source_len
            || (prefix && source == self.view.start + self.source_len)
        {
            return Some(self.rendered_len);
        }
        (if prefix {
            &self.safe_prefix
        } else {
            &self.boundaries
        })
        .get(source - self.view.start)?
        .map(|unit| unit as usize)
    }
    fn bytes(&self) -> usize {
        self.view.content.capacity()
            + self.view.source.capacity()
            + self.normalized.bytes()
            + (self.boundaries.capacity() + self.safe_prefix.capacity())
                * std::mem::size_of::<Option<u32>>()
            + self.images.capacity() * std::mem::size_of::<images::Image>()
            + self
                .images
                .iter()
                .map(|i| i.target.capacity())
                .sum::<usize>()
            + self.rewrite_key.capacity() * std::mem::size_of::<Option<String>>()
            + self
                .rewrite_key
                .iter()
                .flatten()
                .map(String::capacity)
                .sum::<usize>()
    }
}
struct Entry {
    source: String,
    revision: u32,
    rewrite_revision: u32,
    parts: Vec<PreparedPart>,
    speech: PreparedSpeech,
    binding: Option<Binding>,
}
#[derive(Clone, Copy)]
struct Binding {
    id: u64,
    lease: u64,
    valid: bool,
}
impl Entry {
    #[cfg(test)]
    fn new(source: String, diagrams: bool, revision: u32) -> Self {
        Self::reprepare(source, diagrams, revision, None)
    }
    fn reprepare(source: String, diagrams: bool, revision: u32, previous: Option<Self>) -> Self {
        let input = Text::source(&source);
        let (old_source, mut old_parts) = previous.map_or_else(
            || (String::new(), Vec::new()),
            |entry| (entry.source, entry.parts),
        );
        let parts = diagrams::split(&source, diagrams)
            .into_iter()
            .map(|mut view| {
                if let Some(index) = old_parts.iter().position(|old| {
                    old.view.kind == view.kind
                        && old.view.range == view.range
                        && old_source.get(old.view.range.clone()) == source.get(view.range.clone())
                }) {
                    let mut part = old_parts.swap_remove(index);
                    // Equal byte ranges can follow a changed UTF-16 prefix (é ->
                    // ab). Local maps remain valid; the global part start changes.
                    part.view.start = view.start;
                    part.apply_images(&source, &HashMap::new());
                    return part;
                }
                let source_len = source[view.range.clone()].encode_utf16().count();
                let normalized = if view.kind == Kind::Markdown {
                    normalize::normalize(&input.slice(view.range.clone()))
                } else {
                    Text::default()
                };
                let images = if view.kind == Kind::Markdown {
                    images::targets(&normalized.text)
                } else {
                    Vec::new()
                };
                if view.kind == Kind::Markdown {
                    view.source.clear();
                }
                let mut part = PreparedPart {
                    view,
                    normalized,
                    images,
                    boundaries: Vec::new(),
                    safe_prefix: Vec::new(),
                    source_len,
                    rendered_len: 0,
                    rewrite_key: Vec::new(),
                };
                part.apply_images(&source, &HashMap::new());
                part
            })
            .collect();
        let speech = PreparedSpeech::new(&source);
        Self {
            source,
            revision,
            rewrite_revision: 0,
            parts,
            speech,
            binding: None,
        }
    }
    fn view(&self) -> String {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct View<'a> {
            revision: u32,
            rewrite_revision: u32,
            parts: Vec<&'a diagrams::Part>,
            image_targets: Vec<&'a str>,
        }
        serde_json::to_string(&View {
            revision: self.revision,
            rewrite_revision: self.rewrite_revision,
            parts: self.parts.iter().map(|p| &p.view).collect(),
            image_targets: self
                .parts
                .iter()
                .flat_map(|p| p.images.iter().map(|i| i.target.as_str()))
                .collect(),
        })
        .unwrap_or_else(|_| "null".into())
    }
    fn bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.source.capacity()
            + self.speech.bytes()
            + self.parts.capacity() * std::mem::size_of::<PreparedPart>()
            + self.parts.iter().map(PreparedPart::bytes).sum::<usize>()
    }
}

#[derive(Default)]
// Lock this owner before CACHE, retaining both through revision/cache mutation.
struct Generation {
    revision: u32,
    rewrite: u32,
    disposed: bool,
    identity: Option<Identity>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    host_id: String,
    pane_id: String,
    message_id: String,
    part_id: String,
    binding_token: String,
}
impl Identity {
    fn matches(&self, snapshot: &Snapshot) -> bool {
        self.host_id == snapshot.host_id
            && self.pane_id == snapshot.pane_id
            && self.message_id == snapshot.message_id
            && self.part_id == snapshot.part_id
            && snapshot.binding_tokens.contains(&self.binding_token)
    }
}

#[derive(uniffi::Object)]
pub struct PreparedMarkdown {
    id: u64,
    generation: Mutex<Generation>,
}
#[uniffi::export]
impl PreparedMarkdown {
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            id: NEXT_OWNER.fetch_add(1, Ordering::Relaxed),
            generation: Mutex::new(Generation::default()),
        })
    }

    /// Synchronous at the bridge today. Revision checks also reject results if
    /// preparation is later dispatched concurrently or an old image load wins.
    pub fn prepare(
        &self,
        source: String,
        diagrams: bool,
        revision: u32,
        identity: String,
    ) -> String {
        let Ok(identity) = serde_json::from_str::<Option<Identity>>(&identity) else {
            return "null".into();
        };
        let previous = {
            let mut generation = self.generation.lock();
            if generation.disposed || revision <= generation.revision {
                return "null".into();
            }
            generation.revision = revision;
            generation.rewrite = 0;
            generation.identity = identity;
            let previous = CACHE.lock().take(self.id);
            drop(generation);
            previous
        };
        if source.len() > MAX_SOURCE_BYTES {
            // Render oversized content with the same normalization policy, but
            // retain no maps. Caption projection safely returns null.
            let parts = diagrams::split(&source, diagrams)
                .into_iter()
                .map(|mut part| {
                    if part.kind == Kind::Markdown {
                        part.content = normalize::normalize(&Text::inserted(&part.content)).text;
                        part.source.clear();
                    }
                    part
                })
                .collect::<Vec<_>>();
            let targets = parts
                .iter()
                .filter(|part| part.kind == Kind::Markdown)
                .flat_map(|part| {
                    images::targets(&part.content)
                        .into_iter()
                        .map(|image| image.target)
                })
                .collect::<Vec<_>>();
            let view = serde_json::json!({"revision":revision,"rewriteRevision":0,"parts":parts,"imageTargets":targets}).to_string();
            let generation = self.generation.lock();
            if generation.disposed || generation.revision != revision {
                return "null".into();
            }
            drop(generation);
            return view;
        }
        let entry = Entry::reprepare(source, diagrams, revision, previous);
        let view = entry.view();
        let generation = self.generation.lock();
        if generation.disposed || generation.revision != revision {
            return "null".into();
        }
        CACHE.lock().install(self.id, entry);
        drop(generation);
        view
    }

    /// Reuses normalization, image-target parsing, and speech prose on URI edits.
    pub fn rewrite_images(
        &self,
        revision: u32,
        rewrite_revision: u32,
        replacements: String,
    ) -> String {
        let Ok(replacements) = serde_json::from_str::<HashMap<String, String>>(&replacements)
        else {
            return "null".into();
        };
        if replacements
            .iter()
            .map(|(key, value)| key.len() + value.len())
            .sum::<usize>()
            > MAX_REWRITE_BYTES
        {
            return "null".into();
        }
        let mut generation = self.generation.lock();
        if generation.disposed
            || generation.revision != revision
            || rewrite_revision <= generation.rewrite
        {
            return "null".into();
        }
        let mut cache = CACHE.lock();
        let Some(index) = cache.entries.iter().position(|(id, _)| *id == self.id) else {
            return "null".into();
        };
        let Some((_, mut entry)) = cache.entries.remove(index) else {
            return "null".into();
        };
        cache.bytes -= entry.bytes();
        for part in &mut entry.parts {
            part.apply_images(&entry.source, &replacements);
        }
        entry.rewrite_revision = rewrite_revision;
        generation.rewrite = rewrite_revision;
        let view = entry.view();
        cache.install(self.id, entry);
        drop(cache);
        drop(generation);
        view
    }

    /// Full evidence is sent once per utterance/content generation, not tick.
    pub fn bind_speech(&self, revision: u32, snapshot: String) -> bool {
        let Ok(snapshot) = serde_json::from_str::<Snapshot>(&snapshot) else {
            return false;
        };
        let generation = self.generation.lock();
        if generation.disposed || generation.revision != revision {
            return false;
        }
        let mut cache = CACHE.lock();
        let Some(entry) = cache.get(self.id) else {
            return false;
        };
        let valid = !matches!(snapshot.phase, Phase::Finished | Phase::Cancelled)
            && generation
                .identity
                .as_ref()
                .is_none_or(|identity| identity.matches(&snapshot))
            && entry.speech.matches(&snapshot);
        entry.binding = Some(Binding {
            id: snapshot.id,
            lease: snapshot.lease,
            valid,
        });
        drop(cache);
        drop(generation);
        valid
    }

    /// Compact tick: no source, utterance, normalized text or source map in FFI.
    pub fn project(&self, revision: u32, rewrite_revision: u32, tick: String) -> String {
        let Ok(tick) = serde_json::from_str::<Tick>(&tick) else {
            return "null".into();
        };
        if matches!(tick.phase, Phase::Finished | Phase::Cancelled) {
            return "null".into();
        }
        let generation = self.generation.lock();
        if generation.disposed
            || generation.revision != revision
            || generation.rewrite != rewrite_revision
        {
            return "null".into();
        }
        let mut cache = CACHE.lock();
        let Some(entry) = cache.get(self.id) else {
            return "null".into();
        };
        let Some(binding) = entry
            .binding
            .filter(|b| b.id == tick.id && b.lease == tick.lease)
        else {
            return "null".into();
        };
        let end = if binding.valid {
            entry.speech.source_end(tick.spoken_end_utf16)
        } else {
            0
        };
        let word = tick
            .current_word_range_utf16
            .filter(|r| binding.valid && r.start < r.end)
            .and_then(|r| {
                Some(
                    entry.speech.spans.get(r.start)?.start
                        ..entry.speech.spans.get(r.end.checked_sub(1)?)?.end,
                )
            });
        let parts = entry
            .parts
            .iter()
            .map(|part| {
                if part.view.kind != Kind::Markdown {
                    return None;
                }
                let current_word = word
                    .as_ref()
                    .filter(|r| {
                        r.start < part.view.start + part.source_len && r.end > part.view.start
                    })
                    .and_then(|r| {
                        Some(WordRange {
                            start: part.offset(r.start, false)?,
                            end: part.offset(r.end, false)?,
                        })
                    })
                    .filter(|r| r.start < r.end);
                Some(Projection {
                    phase: tick.phase,
                    spoken_end: part.offset(end, true).unwrap_or(0),
                    current_word,
                })
            })
            .collect::<Vec<_>>();
        drop(cache);
        drop(generation);
        serde_json::to_string(&parts).unwrap_or_else(|_| "null".into())
    }
    pub fn dispose(&self) {
        self.generation.lock().disposed = true;
        CACHE.lock().remove(self.id);
    }
}
impl Drop for PreparedMarkdown {
    fn drop(&mut self) {
        CACHE.lock().remove(self.id);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tick {
    id: u64,
    lease: u64,
    phase: Phase,
    spoken_end_utf16: usize,
    current_word_range_utf16: Option<WordRange>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Projection {
    phase: Phase,
    spoken_end: usize,
    current_word: Option<WordRange>,
}

/// Thin adapters for non-mounted consumers (gallery discovery/file previews).
#[uniffi::export]
pub fn normalize_markdown(value: String) -> String {
    normalize::normalize(&Text::inserted(&value)).text
}
#[uniffi::export]
pub fn markdown_image_targets(value: String) -> String {
    let images = images::targets(&value)
        .into_iter()
        .map(|mut image| {
            image.start = value[..image.start].encode_utf16().count();
            image.end = value[..image.end].encode_utf16().count();
            image
        })
        .collect::<Vec<_>>();
    serde_json::to_string(&images).unwrap_or_else(|_| "[]".into())
}
#[uniffi::export]
pub fn split_markdown_diagrams(value: String) -> String {
    serde_json::to_string(&diagrams::split(&value, true)).unwrap_or_else(|_| "[]".into())
}

#[uniffi::export]
pub fn rewrite_markdown_image_targets(value: String, replacements: String) -> String {
    let replacements =
        serde_json::from_str::<HashMap<String, String>>(&replacements).unwrap_or_default();
    images::rewrite(
        &Text::inserted(&value),
        &images::targets(&value),
        &replacements,
    )
    .text
}

#[cfg(test)]
mod tests;

#[cfg(test)]
pub(crate) mod metrics {
    use std::cell::Cell;
    #[derive(Clone, Copy, Default, Debug, PartialEq, Eq, serde::Serialize)]
    pub struct Counts {
        pub normalizations: usize,
        pub html_parses: usize,
        pub image_parses: usize,
        pub speech_remaps: usize,
    }
    thread_local! { static COUNTS: Cell<Counts> = const { Cell::new(Counts {normalizations:0,html_parses:0,image_parses:0,speech_remaps:0}) }; }
    pub fn note(update: impl FnOnce(&mut Counts)) {
        COUNTS.with(|cell| {
            let mut counts = cell.get();
            update(&mut counts);
            cell.set(counts);
        });
    }
    pub fn take() -> Counts {
        COUNTS.with(|cell| cell.replace(Counts::default()))
    }
}
