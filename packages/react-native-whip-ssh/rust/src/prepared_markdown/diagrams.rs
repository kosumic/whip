use serde::Serialize;
use std::ops::Range;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    Markdown,
    Mermaid,
    Svg,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Part {
    #[serde(rename = "type")]
    pub kind: Kind,
    pub content: String,
    pub source: String,
    pub start: usize,
    #[serde(skip)]
    pub range: Range<usize>,
}

pub(super) fn fence(line: &str) -> Option<(&str, &str)> {
    let line = line.trim_end_matches(['\r', '\n']);
    let trimmed = line.trim_start_matches(' ');
    if line.len() - trimmed.len() > 3 {
        return None;
    }
    let marker = *trimmed.as_bytes().first()?;
    if !matches!(marker, b'`' | b'~') {
        return None;
    }
    let length = trimmed.bytes().take_while(|b| *b == marker).count();
    (length >= 3).then_some((&trimmed[..length], &trimmed[length..]))
}

pub(super) fn split(source: &str, diagrams: bool) -> Vec<Part> {
    let part = |kind: Kind, range: Range<usize>, content: &str| Part {
        kind,
        content: content.into(),
        source: source[range.clone()].into(),
        start: source[..range.start].encode_utf16().count(),
        range,
    };
    if !diagrams {
        return vec![part(Kind::Markdown, 0..source.len(), source)];
    }
    let mut result = Vec::new();
    let mut opened: Option<(&str, usize, usize, Option<Kind>)> = None;
    let mut offset = 0;
    let mut text_start = 0;
    for line in source.split_inclusive('\n') {
        if let Some((marker, info)) = fence(line) {
            if let Some((opening, start, body_start, kind)) = opened {
                if marker.starts_with(&opening[..1])
                    && marker.len() >= opening.len()
                    && info.trim().is_empty()
                {
                    if let Some(kind) = kind {
                        if start > text_start {
                            result.push(part(
                                Kind::Markdown,
                                text_start..start,
                                &source[text_start..start],
                            ));
                        }
                        let body = &source[body_start..offset];
                        let content = body
                            .strip_suffix("\r\n")
                            .or_else(|| body.strip_suffix('\n'))
                            .unwrap_or(body);
                        result.push(part(kind, start..offset + line.len(), content));
                        text_start = offset + line.len();
                    }
                    opened = None;
                }
            } else if !marker.starts_with('`') || !info.contains('`') {
                let language = info.trim();
                let kind = if language.eq_ignore_ascii_case("mermaid") {
                    Some(Kind::Mermaid)
                } else if language.eq_ignore_ascii_case("svg") {
                    Some(Kind::Svg)
                } else {
                    None
                };
                opened = Some((marker, offset, offset + line.len(), kind));
            }
        }
        offset += line.len();
    }
    if text_start < source.len() || result.is_empty() {
        result.push(part(
            Kind::Markdown,
            text_start..source.len(),
            &source[text_start..],
        ));
    }
    result
}
