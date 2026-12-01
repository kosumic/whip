//! Provenance travels with edits; output is never located by searching prose.
use std::ops::Range;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Origin {
    pub start: usize,
    pub end: usize,
}

#[derive(Clone, Default, Debug)]
pub(super) struct Text {
    pub text: String,
    // One entry per UTF-8 byte, including continuation bytes. These maps never
    // cross FFI. None explicitly denotes inserted or unprovable correspondence;
    // an empty vector is the compact representation of entirely unmapped text.
    pub origins: Vec<Option<Origin>>,
}

impl Text {
    pub fn source(value: &str) -> Self {
        let mut origins = Vec::with_capacity(value.len());
        for (start, ch) in value.char_indices() {
            origins.extend(std::iter::repeat_n(
                Some(Origin {
                    start,
                    end: start + ch.len_utf8(),
                }),
                ch.len_utf8(),
            ));
        }
        Self {
            text: value.into(),
            origins,
        }
    }
    pub fn inserted(value: &str) -> Self {
        Self {
            text: value.into(),
            origins: Vec::new(),
        }
    }
    pub fn slice(&self, range: Range<usize>) -> Self {
        Self {
            text: self.text[range.clone()].into(),
            origins: if self.origins.is_empty() {
                Vec::new()
            } else {
                self.origins[range].to_vec()
            },
        }
    }
    pub fn push(&mut self, other: &Self) {
        if self.origins.is_empty() && !other.origins.is_empty() {
            self.origins.resize(self.text.len(), None);
        }
        self.text.push_str(&other.text);
        if other.origins.is_empty() {
            if !self.origins.is_empty() {
                self.origins.resize(self.text.len(), None);
            }
        } else {
            self.origins.extend_from_slice(&other.origins);
        }
    }
    pub fn insert(&mut self, value: &str) {
        self.push(&Self::inserted(value));
    }
    pub fn trim(&self) -> Self {
        let trimmed = self.text.trim();
        let start = self.text.len() - self.text.trim_start().len();
        self.slice(start..start + trimmed.len())
    }
    /// Expand tokens in one pass. Retaining provenance must not turn restoring
    /// many code/link fragments into a complete map copy per fragment.
    pub fn restore_tokens(&self, prefix: &str, fragments: &[Self], end: char) -> Self {
        if fragments.is_empty() || !self.text.contains(prefix) {
            return self.clone();
        }
        let mut result = Self::default();
        let mut cursor = 0;
        while let Some(relative) = self.text[cursor..].find(prefix) {
            let start = cursor + relative;
            result.push(&self.slice(cursor..start));
            let digits_start = start + prefix.len();
            let digits_end = digits_start
                + self.text[digits_start..]
                    .bytes()
                    .take_while(u8::is_ascii_digit)
                    .count();
            let digits = &self.text[digits_start..digits_end];
            let fragment = (!digits.is_empty()
                && (digits == "0" || !digits.starts_with('0'))
                && self.text[digits_end..].starts_with(end))
            .then(|| {
                digits
                    .parse::<usize>()
                    .ok()
                    .and_then(|index| fragments.get(index))
            })
            .flatten();
            if let Some(fragment) = fragment {
                result.push(fragment);
                cursor = digits_end + end.len_utf8();
            } else {
                result.push(&self.slice(start..digits_start));
                cursor = digits_start;
            }
        }
        result.push(&self.slice(cursor..self.text.len()));
        result
    }
    pub fn bytes(&self) -> usize {
        self.text.capacity() + self.origins.capacity() * std::mem::size_of::<Option<Origin>>()
    }
}

/// Convert byte provenance into source-boundary -> output UTF-16 coordinates.
/// Interior surrogate/entity positions stay unmappable. Reordered text can map
/// words, but a heard prefix may not include material from a later source span.
pub(super) fn projection(source: &str, output: &Text) -> (Vec<Option<u32>>, Vec<Option<u32>>) {
    let mut source_units = vec![None; source.len() + 1];
    let mut unit = 0_u32;
    for (byte, ch) in source.char_indices() {
        source_units[byte] = Some(unit);
        unit += u32::try_from(ch.len_utf16()).unwrap_or_default();
    }
    source_units[source.len()] = Some(unit);
    let mut starts = vec![None; unit as usize + 1];
    let mut ends = starts.clone();
    let mut safe = starts.clone();
    let mut output_unit = 0_u32;
    for (byte, ch) in output.text.char_indices() {
        let next = output_unit + u32::try_from(ch.len_utf16()).unwrap_or_default();
        if let Some(origin) = output.origins.get(byte).copied().flatten()
            && let (Some(start), Some(end)) = (source_units[origin.start], source_units[origin.end])
        {
            starts[start as usize].get_or_insert(output_unit);
            ends[end as usize] = Some(next);
        }
        output_unit = next;
    }
    // The boundary before a retained character is preferable to the boundary
    // after preceding syntax (e.g. before a word inside **strong**).
    let mut boundaries = ends;
    for (index, start) in starts.into_iter().enumerate() {
        if start.is_some() {
            boundaries[index] = start;
        }
    }
    // Verify each candidate prefix against the maximum source offset already
    // present in that output prefix, including HTML table/header reordering.
    let mut prefix_max = vec![0; output_unit as usize + 1];
    let mut cursor = 0;
    let mut maximum = 0;
    for (byte, ch) in output.text.char_indices() {
        if let Some(origin) = output.origins.get(byte).copied().flatten() {
            maximum = maximum.max(origin.end);
        }
        for _ in 0..ch.len_utf16() {
            cursor += 1;
            prefix_max[cursor] = maximum;
        }
    }
    for (byte, source_unit) in source_units.into_iter().enumerate() {
        if let Some(source_unit) = source_unit {
            safe[source_unit as usize] =
                boundaries[source_unit as usize].filter(|out| prefix_max[*out as usize] <= byte);
        }
    }
    (boundaries, safe)
}
