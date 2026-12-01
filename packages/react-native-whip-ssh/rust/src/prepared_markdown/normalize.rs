use super::text::Text;
use fancy_regex::Regex;
use std::sync::OnceLock;

fn regex(pattern: &'static str, cell: &'static OnceLock<Regex>) -> &'static Regex {
    cell.get_or_init(|| {
        Regex::new(pattern).unwrap_or_else(|error| panic!("invalid Markdown pattern: {error}"))
    })
}

pub(super) fn code_ranges(value: &str) -> Vec<std::ops::Range<usize>> {
    static FENCES: OnceLock<Regex> = OnceLock::new();
    static INLINE: OnceLock<Regex> = OnceLock::new();
    let fences = regex(
        r"(?m)^( {0,3})(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?^\1\2[ \t]*$|$)",
        &FENCES,
    );
    let inline = regex(r"(`+)(?!`)([^\n]*?)\1", &INLINE);
    // Run inline matching after fence protection, just like the previous owner.
    let mut ranges = fences
        .find_iter(value)
        .filter_map(Result::ok)
        .map(|m| m.range())
        .collect::<Vec<_>>();
    let mut protected = value.to_owned();
    for range in &ranges {
        protected.replace_range(range.clone(), &" ".repeat(range.len()));
    }
    ranges.extend(
        inline
            .find_iter(&protected)
            .filter_map(Result::ok)
            .map(|m| m.range()),
    );
    ranges.sort_by_key(|range| range.start);
    ranges
}

fn protect(value: &Text) -> (Text, String, Vec<Text>) {
    let mut prefix = "\u{e000}WHIP_CODE_".to_owned();
    while value.text.contains(&prefix) {
        prefix.push('_');
    }
    let ranges = code_ranges(&value.text);
    let mut result = Text::default();
    let mut fragments = Vec::new();
    let mut cursor = 0;
    for range in ranges {
        result.push(&value.slice(cursor..range.start));
        result.insert(&format!("{prefix}{}\u{e001}", fragments.len()));
        cursor = range.end;
        fragments.push(value.slice(range));
    }
    result.push(&value.slice(cursor..value.text.len()));
    (result, prefix, fragments)
}

fn restore(text: Text, prefix: &str, fragments: &[Text], nested: bool, end: char) -> Text {
    if fragments.is_empty() || !text.text.contains(prefix) {
        return text;
    }
    if !nested {
        return text.restore_tokens(prefix, fragments, end);
    }
    // HTML creates children before their enclosing link/table fragment. Resolve
    // those dependencies once, then expand the outer document once.
    let mut resolved = Vec::with_capacity(fragments.len());
    for fragment in fragments {
        resolved.push(fragment.restore_tokens(prefix, &resolved, end));
    }
    text.restore_tokens(prefix, &resolved, end)
}

fn math(value: &Text) -> Text {
    static MATH: OnceLock<Regex> = OnceLock::new();
    let (protected, prefix, fragments) = protect(value);
    let pattern = regex(
        r"\\\\|\\\(((?:\\[^\n]|[^\\\n])*?)\\\)|\s*\\\[((?:\\[\s\S]|[^\\])*?)\\\]\s*",
        &MATH,
    );
    let mut result = Text::default();
    let mut cursor = 0;
    let mut previous_display_end = None;
    for captures in pattern
        .captures_iter(&protected.text)
        .filter_map(Result::ok)
    {
        let Some(matched) = captures.get(0) else {
            continue;
        };
        result.push(&protected.slice(cursor..matched.start()));
        if let Some(inline) = captures.get(1) {
            result.insert("$");
            result.push(&protected.slice(inline.range()));
            result.insert("$");
        } else if let Some(display) = captures.get(2) {
            if matched.start() > 0 && previous_display_end != Some(matched.start()) {
                result.insert("\n\n");
            }
            result.insert("$$\n");
            result.push(&protected.slice(display.range()).trim());
            result.insert("\n$$");
            if matched.end() < protected.text.len() {
                result.insert("\n\n");
            }
            previous_display_end = Some(matched.end());
        } else {
            result.push(&protected.slice(matched.range()));
        }
        cursor = matched.end();
    }
    result.push(&protected.slice(cursor..protected.text.len()));
    restore(result, &prefix, &fragments, false, '\u{e001}')
}

fn contains_html(value: &str) -> bool {
    static TAGS: OnceLock<Regex> = OnceLock::new();
    value.contains("<!--") || regex(r"(?i)</?(a|article|aside|b|blockquote|body|br|code|del|details|div|em|embed|figcaption|figure|footer|h[1-6]|head|header|hr|html|i|iframe|img|kbd|li|main|noscript|object|ol|p|pre|s|script|section|small|span|strong|style|summary|table|tbody|td|template|tfoot|th|thead|tr|u|ul)\b", &TAGS).is_match(value).unwrap_or(false)
}

pub(super) fn normalize(value: &Text) -> Text {
    #[cfg(test)]
    super::metrics::note(|counts| counts.normalizations += 1);
    let (protected, prefix, fragments) = protect(value);
    if !contains_html(&protected.text) {
        return math(value);
    }
    let (content, html_prefix, html_fragments) = super::html::convert(&protected);
    let content = math(&content);
    let content = restore(content, &html_prefix, &html_fragments, true, '\u{e003}').trim();
    restore(content, &prefix, &fragments, false, '\u{e001}')
}
