//! Selected-response sessions. Native adapters execute effects on their player
//! thread and report admission, audio-drained completion, and explicit endings.
//! No transcript subscription or JavaScript continuation belongs to a session.
use crate::{AgentTranscriptKind, ChatSpeechMessage, ChatSpeechQueue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum EndReason {
    Completed,
    Stopped,
    Replaced,
    Interrupted,
    Failed,
    Shake,
    Busy,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Command {
    ManualStart {
        token: String,
        label: String,
        host_id: String,
        pane_id: String,
        binding_token: String,
        agent: AgentTranscriptKind,
        messages: Vec<ChatSpeechMessage>,
    },
    ManualStop {
        token: String,
    },
    ManualReady {
        id: u64,
    },
    ManualCompleted {
        id: u64,
        chunk: u64,
    },
    ManualEnded {
        id: u64,
        reason: EndReason,
        error: Option<String>,
    },
    ManualState,
    ManualPoll,
    ManualValid {
        id: u64,
        chunk: Option<u64>,
    },
    Input {
        active: bool,
    },
}

struct Session {
    id: u64,
    token: String,
    label: String,
    host_id: String,
    pane_id: String,
    binding_token: String,
    queue: ChatSpeechQueue,
    chunk: u64,
    ready: bool,
    retiring: bool,
}

#[derive(Default)]
pub(crate) struct ManualSpeech {
    generation: u64,
    revision: u64,
    current: Option<Session>,
    // Only the newest request waits for the current response's atomic turn.
    pending: Option<Session>,
    input: bool,
    suppressed: bool,
    effects: Vec<Value>,
}

impl ManualSpeech {
    fn owner(session: &Session) -> String {
        format!("manual-speech:{}", session.id)
    }
    pub(crate) fn blocks_automatic(&self) -> bool {
        self.input || self.suppressed
    }

    fn projection(&self) -> Value {
        let session = self.pending.as_ref().or(self.current.as_ref());
        session.map_or(Value::Null, |session| {
            json!({
                "id": session.id, "token": session.token,
                "hostId": session.host_id, "paneId": session.pane_id,
                "phase": if session.retiring { "retiring" } else if session.ready { "reading" } else { "starting" },
            })
        })
    }

    fn event(session: &Session, reason: EndReason, error: Option<&str>) -> Value {
        // Retired requests settle without repeating the replacement's error.
        let error = if session.retiring { None } else { error };
        json!({ "effect": "event", "token": session.token,
            "reason": reason, "error": error, "id": session.id })
    }

    fn start(session: &Session) -> Value {
        json!({ "effect": "start", "id": session.id, "token": Self::owner(session),
            "label": session.label })
    }

    fn finish(&mut self, reason: EndReason, error: Option<&str>, effects: &mut Vec<Value>) {
        if let Some(session) = self.current.take() {
            effects.push(json!({ "effect": "stop", "token": Self::owner(&session) }));
            effects.push(Self::event(&session, reason, error));
        }
        self.current = self.pending.take();
        if self.current.is_none() {
            self.suppressed = false;
        }
    }

    fn advance(&mut self, effects: &mut Vec<Value>) {
        let Some(session) = &mut self.current else {
            return;
        };
        if let Some(chunk) = session.queue.next_content() {
            session.chunk += 1;
            effects.push(json!({ "effect": "speak", "id": session.id,
                "chunk": session.chunk, "token": Self::owner(session), "text": chunk.text,
                "source": { "sessionToken": Self::owner(session), "hostId": session.host_id,
                    "paneId": session.pane_id, "bindingTokens": [session.binding_token],
                    "messageId": chunk.message_id, "partId": chunk.part_id,
                    "startUtf16": chunk.start_utf16, "text": chunk.text } }));
        } else {
            let reason = if session.retiring {
                EndReason::Replaced
            } else {
                EndReason::Completed
            };
            self.finish(reason, None, effects);
        }
    }

    /// Effects are bounded by the current and newest pending session. Callers
    /// release the coordinator lock before invoking any platform code.
    pub(crate) fn command(&mut self, command: Command, call_active: bool) -> Value {
        if let Command::ManualValid { id, chunk } = command {
            let current = self.current.as_ref().is_some_and(|session| {
                session.id == id
                    && chunk.map_or(!session.ready, |chunk| {
                        session.ready && session.chunk == chunk
                    })
            });
            let waiting = chunk.is_none()
                && self
                    .pending
                    .as_ref()
                    .is_some_and(|session| session.id == id);
            return json!(current || waiting);
        }
        if !matches!(command, Command::ManualState | Command::ManualPoll) {
            self.revision = self.revision.saturating_add(1);
        }
        let mut effects = std::mem::take(&mut self.effects);
        match command {
            Command::ManualStart {
                token,
                label,
                host_id,
                pane_id,
                binding_token,
                agent,
                messages,
            } => {
                let queue = ChatSpeechQueue::default();
                let readable = queue.read_response(agent, messages);
                let Some(generation) = self.generation.checked_add(1) else {
                    effects.push(json!({ "effect": "event", "token": token,
                        "reason": "failed", "error": "Manual session identities exhausted" }));
                    return json!({ "revision": self.revision, "effects": effects, "state": self.projection() });
                };
                self.generation = generation;
                let session = Session {
                    id: self.generation,
                    token,
                    label,
                    host_id,
                    pane_id,
                    binding_token,
                    queue,
                    chunk: 0,
                    ready: false,
                    retiring: false,
                };
                if !readable || self.input || call_active {
                    effects.push(Self::event(
                        &session,
                        if readable {
                            EndReason::Busy
                        } else {
                            EndReason::Completed
                        },
                        None,
                    ));
                } else if self.current.as_ref().is_some_and(|current| current.ready) {
                    if let Some(current) = &mut self.current {
                        current.retiring = true;
                    }
                    let start = Self::start(&session);
                    if let Some(previous) = self.pending.replace(session) {
                        effects.push(json!({ "effect": "stop", "token": Self::owner(&previous) }));
                        effects.push(Self::event(&previous, EndReason::Replaced, None));
                    }
                    // Reserve native FIFO admission now. Audio remains behind
                    // the current response's atomic turn until finish releases it.
                    effects.push(start);
                } else {
                    if let Some(previous) = self.current.take() {
                        effects.push(json!({ "effect": "stop", "token": Self::owner(&previous) }));
                        effects.push(Self::event(&previous, EndReason::Replaced, None));
                    }
                    effects.push(Self::start(&session));
                    self.current = Some(session);
                }
            }
            Command::ManualReady { id } => {
                if let Some(session) = &mut self.current
                    && session.id == id
                    && !session.ready
                {
                    session.ready = true;
                    self.suppressed = true;
                    self.advance(&mut effects);
                }
            }
            Command::ManualCompleted { id, chunk } => {
                if self.current.as_ref().is_some_and(|session| {
                    session.id == id && session.ready && session.chunk == chunk
                }) {
                    self.advance(&mut effects);
                }
            }
            Command::ManualStop { token } => {
                if self
                    .pending
                    .as_ref()
                    .is_some_and(|session| session.token == token)
                {
                    if let Some(session) = self.pending.take() {
                        effects.push(json!({ "effect": "stop", "token": Self::owner(&session) }));
                        effects.push(Self::event(&session, EndReason::Stopped, None));
                    }
                } else if self
                    .current
                    .as_ref()
                    .is_some_and(|session| session.token == token)
                {
                    self.finish(EndReason::Stopped, None, &mut effects);
                }
            }
            Command::ManualEnded { id, reason, error } => {
                if self
                    .pending
                    .as_ref()
                    .is_some_and(|session| session.id == id)
                    && let Some(session) = self.pending.take()
                {
                    effects.push(json!({ "effect": "stop", "token": Self::owner(&session) }));
                    effects.push(Self::event(
                        &session,
                        if error.is_some() {
                            EndReason::Failed
                        } else {
                            reason
                        },
                        error.as_deref(),
                    ));
                }
                if self
                    .current
                    .as_ref()
                    .is_some_and(|session| session.id == id)
                {
                    // Native Stop and OS interruption end the whole turn.
                    // Explicit UI stop above remains scoped to its request.
                    if let Some(session) = self.pending.take() {
                        effects.push(json!({ "effect": "stop", "token": Self::owner(&session) }));
                        effects.push(Self::event(
                            &session,
                            if error.is_some() {
                                EndReason::Failed
                            } else {
                                reason
                            },
                            error.as_deref(),
                        ));
                    }
                    self.finish(
                        if error.is_some() {
                            EndReason::Failed
                        } else {
                            reason
                        },
                        error.as_deref(),
                        &mut effects,
                    );
                }
            }
            Command::Input { active } => {
                self.input = active;
                if active {
                    self.interrupt(&mut effects);
                }
            }
            Command::ManualState | Command::ManualPoll | Command::ManualValid { .. } => {}
        }
        json!({ "revision": self.revision, "effects": effects, "state": self.projection() })
    }

    pub(crate) fn interrupt(&mut self, effects: &mut Vec<Value>) {
        if let Some(session) = self.pending.take() {
            effects.push(json!({ "effect": "stop", "token": Self::owner(&session) }));
            effects.push(Self::event(&session, EndReason::Interrupted, None));
        }
        self.finish(EndReason::Interrupted, None, effects);
    }

    pub(crate) fn call_started(&mut self) {
        self.revision = self.revision.saturating_add(1);
        let mut effects = std::mem::take(&mut self.effects);
        self.interrupt(&mut effects);
        self.effects = effects;
    }
}

#[cfg(test)]
mod tests {
    use super::{Command, EndReason, ManualSpeech};
    use serde_json::{Value, json};

    pub(super) fn start(token: &str, texts: &[&str]) -> Command {
        serde_json::from_value(json!({ "action": "manual-start", "token": token,
            "label": "Selected", "hostId": "host", "paneId": "pane", "bindingToken": "binding",
            "agent": "Codex", "messages": texts.iter().enumerate().map(|(index, text)| json!({
                "id": format!("message-{index}"), "assistant": true, "completed": true,
                "prose": [{ "Text": { "id": format!("part-{index}"), "text": text } }]
            })).collect::<Vec<_>>() }))
        .expect("valid selected response")
    }
    fn effects(result: &Value) -> &[Value] {
        result["effects"].as_array().expect("effect array")
    }
    fn id(result: &Value) -> u64 {
        result["state"]["id"].as_u64().expect("session identity")
    }
    fn completed(id: u64, chunk: u64) -> Command {
        Command::ManualCompleted { id, chunk }
    }

    #[test]
    fn native_completions_drain_a_snapshot_once_with_caption_identity() {
        let mut manual = ManualSpeech::default();
        let prose = format!("{}你好 👋 **done**", "Hello 👋. ".repeat(800));
        let result = manual.command(start("selected", &[&prose, "second part"]), false);
        let identity = id(&result);
        assert!(
            !manual.blocks_automatic(),
            "admission must finish the previous speaker first"
        );
        let mut result = manual.command(Command::ManualReady { id: identity }, false);
        assert!(manual.blocks_automatic());
        let expected = crate::chat_speech::spoken_prose(&prose);
        let mut chunks = 0;
        while effects(&result)
            .first()
            .is_some_and(|effect| effect["effect"] == "speak")
        {
            let effect = &effects(&result)[0];
            chunks += 1;
            assert_eq!(effect["source"]["bindingTokens"], json!(["binding"]));
            if effect["source"]["messageId"] == "message-0" {
                assert_eq!(effect["source"]["partId"], "part-0");
                let offset =
                    usize::try_from(effect["source"]["startUtf16"].as_u64().expect("offset"))
                        .expect("offset fits usize");
                let text = effect["text"].as_str().expect("chunk text");
                assert_eq!(
                    expected
                        .encode_utf16()
                        .skip(offset)
                        .take(text.encode_utf16().count())
                        .collect::<Vec<_>>(),
                    text.encode_utf16().collect::<Vec<_>>()
                );
            }
            let chunk = effect["chunk"].as_u64().expect("chunk identity");
            assert!(effects(&manual.command(completed(identity + 1, chunk), false)).is_empty());
            result = manual.command(completed(identity, chunk), false);
            assert!(
                effects(&manual.command(completed(identity, chunk), false)).is_empty(),
                "duplicate callback cannot advance another chunk"
            );
        }
        assert!(chunks > 2);
        assert_eq!(effects(&result)[1]["reason"], "completed");
        assert!(result["state"].is_null());
        assert!(!manual.blocks_automatic());
        assert!(effects(&manual.command(Command::ManualReady { id: identity }, false)).is_empty());
    }

    #[test]
    fn replacement_keeps_the_response_atomic_and_only_the_newest_request_waits() {
        let mut manual = ManualSpeech::default();
        let first = id(&manual.command(start("first", &["one", "two"]), false));
        manual.command(Command::ManualReady { id: first }, false);
        let second = id(&manual.command(start("second", &["discard me"]), false));
        let third = manual.command(start("third", &["new response"]), false);
        assert_eq!(effects(&third)[0]["effect"], "stop");
        assert_eq!(effects(&third)[1]["token"], "second");
        assert_eq!(effects(&third)[1]["reason"], "replaced");
        assert_eq!(effects(&third)[2]["effect"], "start");
        assert_eq!(
            effects(&manual.command(completed(first, 1), false))[0]["text"],
            "two"
        );
        let handoff = manual.command(completed(first, 2), false);
        assert_eq!(effects(&handoff)[0]["effect"], "stop");
        assert_eq!(effects(&handoff)[1]["reason"], "replaced");
        assert_eq!(
            effects(&handoff).len(),
            2,
            "the replacement already reserved native admission"
        );
        assert!(manual.blocks_automatic(), "handoff must retain suppression");
        assert!(effects(&manual.command(Command::ManualReady { id: second }, false)).is_empty());
        assert!(
            effects(&manual.command(
                Command::ManualStop {
                    token: "first".into()
                },
                false
            ))
            .is_empty()
        );
        let third = id(&handoff);
        assert_eq!(
            effects(&manual.command(Command::ManualReady { id: third }, false))[0]["text"],
            "new response"
        );
    }

    #[test]
    fn stop_during_startup_and_late_callbacks_cannot_touch_a_new_generation() {
        let mut manual = ManualSpeech::default();
        let first = id(&manual.command(start("first", &["old"]), false));
        let second = manual.command(start("second", &["new"]), false);
        assert_eq!(effects(&second)[1]["reason"], "replaced");
        let identity = id(&second);
        for command in [
            Command::ManualReady { id: first },
            completed(first, 1),
            Command::ManualEnded {
                id: first,
                reason: EndReason::Stopped,
                error: None,
            },
            Command::ManualStop {
                token: "first".into(),
            },
        ] {
            assert!(effects(&manual.command(command, false)).is_empty());
        }
        let stopped = manual.command(
            Command::ManualStop {
                token: "second".into(),
            },
            false,
        );
        assert_eq!(effects(&stopped)[1]["reason"], "stopped");
        assert!(effects(&manual.command(Command::ManualReady { id: identity }, false)).is_empty());
        assert!(!manual.blocks_automatic());
    }

    #[test]
    fn input_and_calls_interrupt_active_and_pending_sessions_without_releasing_other_blockers() {
        for call in [false, true] {
            let mut manual = ManualSpeech::default();
            let identity = id(&manual.command(start("first", &["one", "two"]), false));
            manual.command(Command::ManualReady { id: identity }, false);
            manual.command(start("waiting", &["later"]), false);
            let result = if call {
                manual.call_started();
                manual.command(Command::ManualPoll, true)
            } else {
                manual.command(Command::Input { active: true }, false)
            };
            let endings: Vec<_> = effects(&result)
                .iter()
                .filter(|effect| effect["effect"] == "event")
                .collect();
            assert_eq!(endings.len(), 2);
            assert!(endings.iter().all(|event| event["reason"] == "interrupted"));
            assert_eq!(manual.blocks_automatic(), !call);
            assert!(effects(&manual.command(completed(identity, 1), call)).is_empty());
            assert_eq!(
                effects(&manual.command(start("blocked", &["cannot play"]), call))[0]["reason"],
                "busy"
            );
            manual.command(Command::Input { active: false }, call);
            assert!(!manual.blocks_automatic());
        }
    }

    #[test]
    fn cancellation_failure_and_empty_selections_settle_once() {
        for (reason, error, expected) in [
            ("stopped", None, "stopped"),
            ("interrupted", None, "interrupted"),
            ("stopped", Some("TTS failed"), "failed"),
        ] {
            let mut manual = ManualSpeech::default();
            let identity = id(&manual.command(start("read", &["one", "two"]), false));
            manual.command(Command::ManualReady { id: identity }, false);
            manual.command(start("waiting", &["replacement"]), false);
            let result = manual.command(
                Command::ManualEnded {
                    id: identity,
                    reason: serde_json::from_value(json!(reason)).expect("end reason"),
                    error: error.map(str::to_owned),
                },
                false,
            );
            let endings: Vec<_> = effects(&result)
                .iter()
                .filter(|effect| effect["effect"] == "event")
                .collect();
            assert_eq!(endings.len(), 2);
            assert!(endings.iter().all(|event| event["reason"] == expected));
            assert_eq!(
                endings
                    .iter()
                    .find(|event| event["token"] == "waiting")
                    .expect("waiting outcome")["error"],
                json!(error)
            );
            assert!(
                endings
                    .iter()
                    .find(|event| event["token"] == "read")
                    .expect("retired outcome")["error"]
                    .is_null()
            );
            assert!(result["state"].is_null());
            assert!(effects(&manual.command(completed(identity, 1), false)).is_empty());
            assert!(!manual.blocks_automatic());
        }
        let mut manual = ManualSpeech::default();
        let identity = id(&manual.command(start("failed", &["selected"]), false));
        manual.command(Command::ManualReady { id: identity }, false);
        let failure = manual.command(
            Command::ManualEnded {
                id: identity,
                reason: EndReason::Stopped,
                error: Some("TTS failed".into()),
            },
            false,
        );
        assert_eq!(effects(&failure)[1]["reason"], "failed");
        assert_eq!(effects(&failure)[1]["error"], "TTS failed");
        let identity = id(&manual.command(start("read", &["keep reading"]), false));
        let empty = manual.command(start("empty", &["```rs\ncode();\n```"]), false);
        assert_eq!(effects(&empty)[0]["reason"], "completed");
        assert_eq!(
            id(&empty),
            identity,
            "empty selection leaves the current reader alone"
        );
    }
}

#[cfg(test)]
mod cancellation_tests {
    use super::tests::start;
    use super::{Command, ManualSpeech};
    use serde_json::Value;

    #[test]
    fn scoped_stop_between_chunks_cannot_stop_the_waiting_replacement() {
        let mut manual = ManualSpeech::default();
        let first = manual.command(start("first", &["first"]), false)["state"]["id"]
            .as_u64()
            .expect("identity");
        manual.command(Command::ManualReady { id: first }, false);
        let second = manual.command(start("second", &["second"]), false)["state"]["id"]
            .as_u64()
            .expect("identity");
        let stopped = manual.command(
            Command::ManualStop {
                token: "first".into(),
            },
            false,
        );
        assert_eq!(stopped["effects"][1]["token"], "first");
        assert_eq!(stopped["effects"][1]["reason"], "stopped");
        assert_eq!(
            stopped["effects"].as_array().expect("effects").len(),
            2,
            "native admission must not be registered twice"
        );
        assert_eq!(stopped["state"]["id"], second);
        assert!(manual.blocks_automatic());
        assert_eq!(
            manual.command(
                Command::ManualValid {
                    id: first,
                    chunk: Some(1)
                },
                false
            ),
            Value::Bool(false)
        );
        assert_eq!(
            manual.command(
                Command::ManualValid {
                    id: second,
                    chunk: None
                },
                false
            ),
            Value::Bool(true)
        );
        manual.command(
            Command::ManualStop {
                token: "first".into(),
            },
            false,
        );
        assert_eq!(
            manual.command(
                Command::ManualValid {
                    id: second,
                    chunk: None
                },
                false
            ),
            Value::Bool(true)
        );
        manual.command(
            Command::ManualStop {
                token: "second".into(),
            },
            false,
        );
        assert!(!manual.blocks_automatic());
    }
}
