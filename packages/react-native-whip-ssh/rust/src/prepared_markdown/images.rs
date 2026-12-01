use super::{diagrams::fence, text::Text};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    ops::Range,
};

#[derive(Clone, Debug, Serialize)]
pub(super) struct Image {
    pub target: String,
    pub start: usize,
    pub end: usize,
}

fn code_ranges(value: &str) -> Vec<Range<usize>> {
    let mut ranges = Vec::new();
    let mut opened: Option<(usize, &str)> = None;
    let mut offset = 0;
    for line in value.split_inclusive('\n') {
        if let Some((marker, info)) = fence(line) {
            if let Some((start, opening)) = opened {
                if marker.starts_with(&opening[..1])
                    && marker.len() >= opening.len()
                    && info.trim().is_empty()
                {
                    ranges.push(start..offset + line.len());
                    opened = None;
                }
            } else {
                opened = Some((offset, marker));
            }
        }
        offset += line.len();
    }
    if let Some((start, _)) = opened {
        ranges.push(start..value.len());
    }
    let mut cursor = 0;
    while let Some(start) = value[cursor..].find('`').map(|n| cursor + n) {
        if let Some(range) = ranges.iter().find(|r| r.contains(&start)) {
            cursor = range.end;
            continue;
        }
        let length = value[start..].bytes().take_while(|b| *b == b'`').count();
        let delimiter = &value[start..start + length];
        cursor = start + length;
        while let Some(end) = value[cursor..].find(delimiter).map(|n| cursor + n) {
            cursor = end + length;
            if value.as_bytes().get(end.wrapping_sub(1)) != Some(&b'`')
                && value.as_bytes().get(cursor) != Some(&b'`')
            {
                ranges.push(start..cursor);
                break;
            }
        }
    }
    ranges.sort_by_key(|range| range.start);
    ranges
}

fn closing(value: &str, start: usize, bracket: char) -> Option<usize> {
    let mut chars = value[start..].char_indices();
    while let Some((index, ch)) = chars.next() {
        if ch == '\\' {
            chars.next();
        } else if ch == bracket {
            return Some(start + index);
        } else if ch == '\n' {
            break;
        }
    }
    None
}
fn skip_space(value: &str, start: usize) -> usize {
    start
        + value[start..]
            .chars()
            .take_while(|c| c.is_whitespace())
            .map(char::len_utf8)
            .sum::<usize>()
}
fn label(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}
fn unescape(value: &str) -> String {
    let mut result = String::new();
    let mut chars = value.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\\'
            && chars
                .peek()
                .is_some_and(|c| "\\`*{}[]()#+.!_>-".contains(*c))
        {
            if let Some(next) = chars.next() {
                result.push(next);
            }
        } else {
            result.push(ch);
        }
    }
    result
}

pub(super) fn targets(value: &str) -> Vec<Image> {
    #[cfg(test)]
    super::metrics::note(|counts| counts.image_parses += 1);
    let mut result = Vec::new();
    let mut references = HashSet::new();
    let code = code_ranges(value);
    let mut cursor = 0;
    while let Some(start) = value[cursor..].find("![").map(|n| n + cursor) {
        if let Some(range) = code.iter().find(|r| r.contains(&start)) {
            cursor = range.end;
            continue;
        }
        let Some(label_end) = closing(value, start + 2, ']') else {
            break;
        };
        let destination = skip_space(value, label_end + 1);
        if value.as_bytes().get(destination) != Some(&b'(') {
            let mut reference = &value[start + 2..label_end];
            if value.as_bytes().get(destination) == Some(&b'[') {
                if let Some(end) = closing(value, destination + 1, ']') {
                    if end > destination + 1 {
                        reference = &value[destination + 1..end];
                    }
                    references.insert(label(reference));
                }
            } else {
                references.insert(label(reference));
            }
            cursor = label_end + 1;
            continue;
        }
        let destination = skip_space(value, destination + 1);
        let (target_start, target_end) = if value.as_bytes().get(destination) == Some(&b'<') {
            (destination + 1, closing(value, destination + 1, '>'))
        } else {
            let mut end = destination;
            let mut depth = 0;
            let mut chars = value[destination..].char_indices();
            while let Some((index, ch)) = chars.next() {
                end = destination + index;
                if ch == '\\' {
                    end += ch.len_utf8();
                    if let Some((index, escaped)) = chars.next() {
                        end = destination + index + escaped.len_utf8();
                    }
                    continue;
                }
                if ch == '(' {
                    depth += 1;
                } else if ch == ')' {
                    if depth == 0 {
                        break;
                    }
                    depth -= 1;
                } else if ch.is_whitespace() && depth == 0 {
                    break;
                }
                end += ch.len_utf8();
            }
            (destination, Some(end))
        };
        if let Some(end) = target_end.filter(|end| *end > target_start) {
            result.push(Image {
                target: unescape(&value[target_start..end]),
                start: target_start,
                end,
            });
        }
        cursor = target_end
            .map_or(label_end + 1, |end| (end + 1).min(value.len()))
            .max(label_end + 1);
        while !value.is_char_boundary(cursor) {
            cursor += 1;
        }
    }
    let mut seen = HashSet::new();
    let mut offset = 0;
    for line in value.split_inclusive('\n') {
        let trimmed = line.trim_start_matches(' ');
        let indent = line.len() - trimmed.len();
        if indent <= 3
            && trimmed.starts_with('[')
            && !code.iter().any(|r| r.contains(&offset))
            && let Some(end) = trimmed.find("]:")
        {
            let name = label(&trimmed[1..end]);
            if references.contains(&name) && seen.insert(name) {
                let start = skip_space(trimmed, end + 2);
                let target = if trimmed[start..].starts_with('<') {
                    trimmed[start + 1..]
                        .find('>')
                        .map(|end| (start + 1, start + 1 + end))
                } else {
                    let end = trimmed[start..]
                        .find(char::is_whitespace)
                        .map_or(trimmed.len(), |n| start + n);
                    (end > start).then_some((start, end))
                };
                if let Some((start, end)) = target {
                    result.push(Image {
                        target: trimmed[start..end].into(),
                        start: offset + indent + start,
                        end: offset + indent + end,
                    });
                }
            }
        }
        offset += line.len();
    }
    result
}

pub(super) fn rewrite(
    value: &Text,
    images: &[Image],
    replacements: &HashMap<String, String>,
) -> Text {
    let mut output = Text::default();
    let mut cursor = 0;
    let mut ordered = images.iter().collect::<Vec<_>>();
    ordered.sort_by_key(|image| image.start);
    for image in ordered {
        let Some(uri) = replacements
            .get(&image.target)
            .filter(|uri| !uri.is_empty())
        else {
            continue;
        };
        if image.start < cursor {
            continue;
        }
        output.push(&value.slice(cursor..image.start));
        output.insert(uri);
        cursor = image.end;
    }
    output.push(&value.slice(cursor..value.text.len()));
    output
}
