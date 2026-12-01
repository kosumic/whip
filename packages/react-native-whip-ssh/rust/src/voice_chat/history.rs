//! Local presentation and final history share identities and archive retention.
//! User IDs follow capture input IDs; assistant IDs follow playback leases.
//! Only emitted non-filler chunks enter history. Queued text is retained even
//! when cancelled, but only word/PCM evidence advances its UTF-16 spoken cursor.
use crate::voice_history::{Caption, Conversation, Event};
use serde::Serialize;
use std::collections::{HashMap, VecDeque};

#[derive(Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    spoken_utf16: usize,
    active: bool,
}

struct PendingSpeech {
    token: String,
    chunk: u64,
    end: usize,
}

pub(super) struct History {
    conversation: Conversation,
    progress: HashMap<String, Progress>,
    pending: VecDeque<PendingSpeech>,
    revision: u64,
}

impl Default for History {
    fn default() -> Self {
        Self {
            conversation: Conversation::local(),
            progress: HashMap::new(),
            pending: VecDeque::new(),
            revision: 0,
        }
    }
}

#[derive(Serialize)]
struct Message<'a> {
    #[serde(flatten)]
    caption: &'a Caption,
    #[serde(flatten)]
    progress: Progress,
}

impl History {
    fn update(&mut self, change: impl FnOnce(&mut Conversation)) {
        let before: Vec<_> = self.conversation.captions().cloned().collect();
        change(&mut self.conversation);
        if !before.iter().eq(self.conversation.captions()) {
            self.revision = self.revision.saturating_add(1);
        }
        self.progress.retain(|id, _| {
            self.conversation
                .captions()
                .any(|caption| caption.id == *id)
        });
    }

    pub fn user(&mut self, input: u64, text: &str) {
        self.update(|history| history.upsert_local(&format!("user:{input}"), "user", text));
    }

    pub fn event(&mut self, id: &str, event: Event) {
        // Coding-agent tools are not voice assistant actions. Preserve the
        // existing Local UI and saved-history exclusion, including retention.
        if !event.from_coding_agent {
            self.update(|history| history.event(id, event));
        }
    }

    pub fn speak(&mut self, token: &str, chunk: u64, text: &str) -> (String, usize) {
        let id = format!("assistant:{token}");
        let previous = self
            .conversation
            .captions()
            .find(|caption| caption.id == id)
            .map(|caption| caption.text.clone())
            .unwrap_or_default();
        let start = previous.encode_utf16().count() + usize::from(!previous.is_empty());
        let value = if previous.is_empty() {
            text.into()
        } else {
            format!("{previous} {text}")
        };
        self.update(|history| history.upsert_local(&id, "assistant", &value));
        self.pending.push_back(PendingSpeech {
            token: token.into(),
            chunk,
            end: start + text.encode_utf16().count(),
        });
        (id, start)
    }

    pub fn progress(&mut self, token: &str, spoken: usize, active: bool) {
        let id = format!("assistant:{token}");
        let Some(caption) = self
            .conversation
            .captions()
            .find(|caption| caption.id == id)
        else {
            return;
        };
        let length = caption.text.encode_utf16().count();
        let progress = self.progress.entry(id).or_default();
        let next = Progress {
            spoken_utf16: progress.spoken_utf16.max(spoken).min(length),
            active,
        };
        if *progress != next {
            *progress = next;
            self.revision = self.revision.saturating_add(1);
        }
    }

    pub fn played(&mut self, token: &str, chunk: u64) {
        if let Some(index) = self
            .pending
            .iter()
            .position(|item| item.token == token && item.chunk == chunk)
            && let Some(item) = self.pending.remove(index)
        {
            let active = self
                .progress
                .get(&format!("assistant:{token}"))
                .is_some_and(|progress| progress.active);
            self.progress(token, item.end, active);
        }
    }

    pub fn stop(&mut self, token: &str) {
        self.pending.retain(|item| item.token != token);
        self.progress(token, 0, false);
    }

    pub fn json(&self) -> String {
        let messages: Vec<_> = self
            .conversation
            .captions()
            .map(|caption| Message {
                caption,
                progress: self.progress.get(&caption.id).cloned().unwrap_or_default(),
            })
            .collect();
        serde_json::json!({"version":1,"revision":self.revision.to_string(),"messages":messages})
            .to_string()
    }

    pub fn final_json(&self) -> String {
        serde_json::to_string(&self.conversation.captions().collect::<Vec<_>>())
            .unwrap_or_else(|_| "[]".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn view(history: &History) -> Value {
        serde_json::from_str(&history.json()).unwrap()
    }

    #[test]
    fn chunks_events_and_unicode_share_stable_order_but_not_playback_evidence() {
        let mut history = History::default();
        history.user(1, "Question");
        history.event(
            "delegation:1",
            Event::new("delegation", "Codex", "requested"),
        );
        let (id, start) = history.speak("reply", 1, "Hi 🦀");
        assert_eq!(start, 0);
        assert_eq!(history.speak("reply", 2, "世界"), (id.clone(), 6));
        assert_eq!(view(&history)["messages"][2]["text"], "Hi 🦀 世界");
        assert_eq!(view(&history)["messages"][2]["spokenUtf16"], 0);
        history.progress("reply", 4, true);
        history.event(
            "delegation:1",
            Event::new("delegation", "Codex", "completed"),
        );
        let before = history.json();
        history.event(
            "delegation:1",
            Event::new("delegation", "Codex", "completed"),
        );
        assert_eq!(history.json(), before);
        assert_eq!(view(&history)["messages"][1]["id"], "delegation:1");
        history.played("reply", 1);
        assert_eq!(view(&history)["messages"][2]["spokenUtf16"], 5);
        history.stop("reply");
        // A stopped chunk cannot later turn queued text into played text.
        history.played("reply", 2);
        let message = &view(&history)["messages"][2];
        assert_eq!(message["spokenUtf16"], 5);
        assert_eq!(message["active"], false);
        let final_view: Value = serde_json::from_str(&history.final_json()).unwrap();
        assert_eq!(final_view[2]["id"], id);
        assert_eq!(final_view[2]["text"], "Hi 🦀 世界");
        assert!(final_view[2].get("spokenUtf16").is_none());
        assert_eq!(final_view[0]["role"], "user");
    }

    #[test]
    fn out_of_order_pcm_drain_is_monotonic_and_duplicate_acks_do_not_change_revision() {
        let mut history = History::default();
        history.speak("reply", 1, "one");
        history.speak("reply", 2, "two");
        history.played("reply", 2);
        history.played("reply", 1);
        assert_eq!(view(&history)["messages"][0]["spokenUtf16"], 7);
        let before = history.json();
        history.played("reply", 1);
        assert_eq!(history.json(), before);
    }

    #[test]
    fn local_retention_preserves_utf16_text_total_and_message_limits() {
        let mut history = History::default();
        history.user(0, &format!("{}🦀", "x".repeat(16 * 1024 - 1)));
        let captions: Value = serde_json::from_str(&history.final_json()).unwrap();
        assert_eq!(
            captions[0]["text"].as_str().unwrap().encode_utf16().count(),
            16 * 1024 - 1
        );
        assert!(!captions[0]["text"].as_str().unwrap().contains('🦀'));
        let text = "🦀".repeat(8 * 1024);
        for input in 1..=9 {
            history.user(input, &text);
        }
        let captions: Value = serde_json::from_str(&history.final_json()).unwrap();
        assert_eq!(captions.as_array().unwrap().len(), 8);
        assert_eq!(captions[0]["id"], "user:2");
        for input in 10..=74 {
            history.user(input, "small");
        }
        let captions: Value = serde_json::from_str(&history.final_json()).unwrap();
        assert_eq!(captions.as_array().unwrap().len(), 64);
        assert_eq!(captions[0]["id"], "user:11");
    }

    #[test]
    fn coding_agent_tools_do_not_evict_voice_actions_or_reappear_in_final_history() {
        let mut history = History::default();
        history.user(1, "Question");
        history.event("delegation", Event::new("delegation", "Codex", "requested"));
        for index in 0..100 {
            let mut event = Event::new("tool", "shell", "completed");
            event.from_coding_agent = true;
            history.event(&index.to_string(), event);
        }
        assert_eq!(view(&history)["messages"].as_array().unwrap().len(), 2);
    }
}
