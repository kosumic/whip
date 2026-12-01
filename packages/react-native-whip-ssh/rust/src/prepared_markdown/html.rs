//! Annotate tokenizer character tokens before HTML tree construction. Thus
//! repeated/reparented text carries its own provenance, never substring matches.
//! Attributes and ambiguous tokenizer recovery are explicitly unmappable. A
//! canonical parse validates that annotations did not alter renderer output.
use super::text::{Origin, Text};
use html5ever::{
    tendril::StrTendril,
    tokenizer::{BufferQueue, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts},
    tree_builder::{TreeBuilder, TreeBuilderOpts, TreeSink},
};
use scraper::{Html, HtmlTreeSink};
use std::{cell::Cell, fmt::Write as _};

type Handle = <HtmlTreeSink as TreeSink>::Handle;
struct Annotated<'a> {
    builder: TreeBuilder<Handle, HtmlTreeSink>,
    input: &'a Text,
    prefix: &'a str,
    available: Cell<usize>,
    cursor: Cell<usize>,
}

impl TokenSink for Annotated<'_> {
    type Handle = Handle;
    fn process_token(&self, mut token: Token, line: u64) -> TokenSinkResult<Handle> {
        match &mut token {
            Token::CharacterTokens(value) => {
                let start = self.cursor.get();
                let end = self.available.get();
                let raw = self.input.text.get(start..end).unwrap_or_default();
                // Literal tokens consume the exact next source bytes. For an
                // entity, include its complete spelling; lookahead without a
                // terminator is left unmappable rather than guessed.
                let entity_end = raw.starts_with('&').then(|| raw.find(';')).flatten();
                let literal = !raw.starts_with('&') && raw.starts_with(value.as_ref());
                let consumed = if let Some(entity_end) = entity_end {
                    entity_end + 1
                } else if literal {
                    value.len()
                } else {
                    raw.len()
                };
                let mut annotated = String::new();
                for (byte, ch) in value.char_indices() {
                    let origin = if literal {
                        self.input.origins.get(start + byte).copied().flatten()
                    } else if entity_end.is_some() {
                        self.input
                            .origins
                            .get(start)
                            .copied()
                            .flatten()
                            .zip(
                                self.input
                                    .origins
                                    .get(start + consumed - 1)
                                    .copied()
                                    .flatten(),
                            )
                            .map(|(first, last)| Origin {
                                start: first.start,
                                end: last.end,
                            })
                    } else {
                        None
                    };
                    // These characters participate in escaping/fence choice.
                    // Leave them unmarked so the existing renderer sees runs.
                    if let Some(origin) = origin
                        .filter(|_| !ch.is_whitespace() && !matches!(ch, '`' | '\\' | '<' | '>'))
                    {
                        let _ = write!(
                            annotated,
                            "{}{}:{}\u{e101}{ch}\u{e102}",
                            self.prefix, origin.start, origin.end
                        );
                    } else {
                        annotated.push(ch);
                    }
                }
                *value = StrTendril::from(annotated);
                self.cursor.set(start + consumed);
            }
            Token::TagToken(_)
            | Token::CommentToken(_)
            | Token::DoctypeToken(_)
            | Token::NullCharacterToken => self.cursor.set(self.available.get()),
            _ => {}
        }
        self.builder.process_token(token, line)
    }
    fn end(&self) {
        self.builder.end();
    }
    fn adjusted_current_node_present_but_not_in_html_namespace(&self) -> bool {
        self.builder
            .adjusted_current_node_present_but_not_in_html_namespace()
    }
}

fn unmark(value: &str, prefix: &str) -> Text {
    let mut output = Text::default();
    let mut cursor = 0;
    while let Some(relative) = value[cursor..].find(prefix) {
        let start = cursor + relative;
        output.insert(&value[cursor..start]);
        let header_start = start + prefix.len();
        let Some(header_end) = value[header_start..]
            .find('\u{e101}')
            .map(|n| header_start + n)
        else {
            break;
        };
        let body_start = header_end + '\u{e101}'.len_utf8();
        let Some(body_end) = value[body_start..].find('\u{e102}').map(|n| body_start + n) else {
            break;
        };
        let origin = value[header_start..header_end]
            .split_once(':')
            .and_then(|(start, end)| {
                Some(Origin {
                    start: start.parse().ok()?,
                    end: end.parse().ok()?,
                })
            });
        let body = &value[body_start..body_end];
        output.push(&Text {
            text: body.into(),
            origins: vec![origin; body.len()],
        });
        cursor = body_end + '\u{e102}'.len_utf8();
    }
    output.insert(&value[cursor..]);
    output
}

pub(super) fn convert(input: &Text) -> (Text, String, Vec<Text>) {
    let canonical = crate::rich_text_html::convert_rich_text_html(input.text.clone());
    let mut prefix = "\u{e100}WHIP_ORIGIN_".to_owned();
    while input.text.contains(&prefix) {
        prefix.push('_');
    }
    // Close delimiters in literal source would be indistinguishable inside an
    // annotation body. Canonical rendering remains available in that rare case.
    if input.text.contains(['\u{e101}', '\u{e102}']) || input.origins.iter().all(Option::is_none) {
        return (
            Text::inserted(&canonical.content),
            canonical.fragment_prefix,
            canonical
                .protected_fragments
                .iter()
                .map(|s| Text::inserted(s))
                .collect(),
        );
    }
    #[cfg(test)]
    super::metrics::note(|counts| counts.html_parses += 1);
    let tokenizer = Tokenizer::new(
        Annotated {
            builder: TreeBuilder::new(
                HtmlTreeSink::new(Html::new_document()),
                TreeBuilderOpts::default(),
            ),
            input,
            prefix: &prefix,
            available: Cell::new(0),
            cursor: Cell::new(0),
        },
        TokenizerOpts::default(),
    );
    let queue = BufferQueue::default();
    // Incremental feeding exposes source positions without depending on private
    // tokenizer state. Work is linear; no reparsing per source boundary.
    for (byte, ch) in input.text.char_indices() {
        tokenizer.sink.available.set(byte + ch.len_utf8());
        queue.push_back(StrTendril::from_char(ch));
        let _ = tokenizer.feed(&queue);
    }
    tokenizer.end();
    let document = tokenizer.sink.builder.sink.finish();
    let annotated = crate::rich_text_html::render_document(&input.text, document);
    let mut content = unmark(&annotated.content, &prefix);
    let mut fragments = annotated
        .protected_fragments
        .iter()
        .map(|s| unmark(s, &prefix))
        .collect::<Vec<_>>();
    if content.text != canonical.content
        || annotated.fragment_prefix != canonical.fragment_prefix
        || fragments
            .iter()
            .map(|t| &t.text)
            .ne(canonical.protected_fragments.iter())
    {
        // HTML recovery must never change rendering or invent correspondence.
        content = Text::inserted(&canonical.content);
        fragments = canonical
            .protected_fragments
            .iter()
            .map(|s| Text::inserted(s))
            .collect();
    }
    (content, canonical.fragment_prefix, fragments)
}
