//! Filter only the copy sent to the English model. Captions and transcript
//! offsets still refer to the original utterance.
use unicode_script::{Script, UnicodeScript};
use whichlang::Lang;

fn foreign_letter(ch: char) -> bool {
    ch.is_alphabetic() && ch.script() != Script::Latin
}

pub(super) fn english_text(text: &str) -> String {
    let mut spoken = String::with_capacity(text.len());
    for sentence in text.split_inclusive(['.', '!', '?', '。', '！', '？', '\n']) {
        let start = spoken.len();
        // A dominant-language guess alone would leave short foreign spans
        // in English sentences. Separate neighboring words even without spaces.
        if sentence.contains(foreign_letter) {
            for part in sentence.split(foreign_letter) {
                let part =
                    part.trim_matches(|ch: char| ch.is_whitespace() || ",，、:：".contains(ch));
                if !part.contains(char::is_alphanumeric) {
                    continue;
                }
                if !spoken.is_empty() && !spoken.ends_with(char::is_whitespace) {
                    spoken.push(' ');
                }
                spoken.push_str(part);
            }
        } else if sentence.contains(char::is_alphanumeric) {
            if spoken.ends_with(char::is_alphanumeric)
                && sentence.starts_with(char::is_alphanumeric)
            {
                spoken.push(' ');
            }
            spoken.push_str(sentence);
        }
        if spoken.len() != start && !is_english(&spoken[start..]) {
            spoken.truncate(start);
        }
    }
    spoken.trim().to_owned()
}

fn is_english(sentence: &str) -> bool {
    // Classify words in context, excluding formatting, numbers and emoji.
    let mut words = String::new();
    for word in sentence
        .split(|ch: char| !ch.is_alphabetic())
        .filter(|word| !word.is_empty())
    {
        words.push_str(word);
        words.push(' ');
    }
    if words.is_empty() {
        return true;
    }
    let guess = whichlang::detect_language(words.trim_end());
    // Short names and commands are ambiguous. Keep them if the prediction
    // changes with a trailing word boundary.
    guess == Lang::Eng || whichlang::detect_language(&words) != guess
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_english_numbers_and_punctuation() {
        for text in [
            "Hello. This is a preview of the selected voice.",
            "It’s ready — build 42 passed!",
            "Muted",
            "Unmuted",
            "OK",
            "Testing",
            "Run cargo test",
            "3.14",
        ] {
            assert_eq!(english_text(text), text);
        }
    }

    #[test]
    fn skips_non_english_sentences_without_losing_surrounding_english() {
        assert_eq!(
            english_text("Hello. Bonjour le monde! 你好。 The build passed."),
            "Hello. The build passed."
        );
        assert_eq!(english_text("Hello世界again!"), "Hello again!");
        assert_eq!(english_text("你好 Rust です"), "Rust");
        assert_eq!(english_text("Hello, 你好 world."), "Hello world.");
        assert_eq!(
            english_text("Hello你好。Good morning!"),
            "Hello Good morning!"
        );
    }

    #[test]
    fn no_speech_for_unsupported_text_or_punctuation_alone() {
        for text in [
            "こんにちは世界！",
            "你好，世界。",
            "Привет мир!",
            "مرحبا بالعالم",
            "Bonjour le monde.",
            "Hola",
            "Hola, ¿cómo estás?",
            "… 🎉",
        ] {
            assert_eq!(english_text(text), "", "{text}");
        }
    }
}
