use super::{State, VoiceChat, VoiceChatError, transcript};
use crate::AgentTranscriptKind;
use crate::terminal_submissions::{
    TerminalSubmissionQueue, TerminalSubmissionStatus, VoiceSubmissionBinding,
};
use parking_lot::Mutex;
use serde_json::json;
use std::{
    sync::{Arc, atomic::Ordering},
    time::Instant,
};
use voice_call_local::coordinator::{Effect, Lease, Speech, SpeechKind, Stage};

pub(super) const EFFECT_VERSION: u8 = 3;
pub(super) const NOTIFY_IDLE: u8 = 0;
const NOTIFY_RUNNING: u8 = 1;
const NOTIFY_DIRTY: u8 = 2;
use voice_call_local::{Call, Phase};

#[uniffi::export(with_foreign)]
pub trait VoiceChatObserver: Send + Sync {
    fn changed(&self);
}

#[derive(Clone)]
pub(crate) struct Connection {
    pub runtime_id: String,
    pub incarnation: u64,
    pub terminal_id: String,
    pub pane_id: String,
    pub queue: Arc<TerminalSubmissionQueue>,
    pub target_key: String,
    pub agent: AgentTranscriptKind,
}

pub(super) struct Receipt {
    pub generation: u64,
    pub status: Arc<Mutex<TerminalSubmissionStatus>>,
    pub id: String,
}

#[uniffi::export]
impl VoiceChat {
    /// Pin native source and submission owner once. Presentation binding tokens
    /// are intentionally absent from this API.
    #[allow(
        clippy::too_many_arguments,
        reason = "Explicit immutable native destination plus existing I/O owners"
    )]
    pub fn connect(
        self: Arc<Self>,
        runtime_id: String,
        incarnation: u64,
        terminal_id: String,
        pane_id: String,
        queue: Arc<TerminalSubmissionQueue>,
        target_key: String,
        observer: Arc<dyn VoiceChatObserver>,
        playback_capacity: u8,
        agent: AgentTranscriptKind,
    ) -> Result<(), VoiceChatError> {
        {
            let mut state = self.state.lock();
            if state.connection.is_some() || state.call.view().phase == Phase::Closed {
                return Err("Local call was already connected or closed"
                    .to_owned()
                    .into());
            }
            state.coordinator.acquiring(self.now());
            state
                .coordinator
                .set_playback_capacity(usize::from(playback_capacity));
            state.connection = Some(Connection {
                runtime_id,
                incarnation,
                terminal_id,
                pane_id,
                queue,
                target_key,
                agent,
            });
        }
        *self.observer.lock() = Some(observer);
        transcript::register(&self);
        let weak = Arc::downgrade(&self);
        crate::runtime()?.spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(50));
            let mut refresh = 0;
            loop {
                interval.tick().await;
                let Some(call) = weak.upgrade() else {
                    break;
                };
                if call.state.lock().call.view().phase == Phase::Closed {
                    // A bridge permit can also trip a native deadline.
                    call.notify_observer();
                    break;
                }
                if refresh % 5 == 0 {
                    call.refresh_source();
                }
                refresh += 1;
                call.tick_coordinator();
                // Analysis admission and inference execution are native. The
                // probe is claimed under the call lock and fences late results.
                #[cfg(feature = "smart-turn")]
                if let Some(input) = {
                    let state = call.state.lock();
                    let input = state.call.view().input_id;
                    (state.call.should_probe() && state.capture_admits_analysis(input))
                        .then_some(input)
                } {
                    let analyzing = call.clone();
                    if let Ok(runtime) = crate::runtime() {
                        runtime.spawn(async move {
                            if let Err(error) = analyzing.clone().analyze(input).await {
                                let mut state = analyzing.state.lock();
                                if state.call.view().input_id == input
                                    && state.call.view().phase == Phase::Listening
                                {
                                    state.audio_error = Some(error.to_string());
                                }
                            }
                        });
                    }
                }
                call.notify_observer();
            }
        });
        Ok(())
    }

    pub fn take_effects(&self) -> String {
        self.flush_effects();
        serde_json::to_string(&std::mem::take(&mut self.state.lock().effects))
            .unwrap_or_else(|_| "[]".into())
    }

    pub fn playback_current(&self, token: String) -> bool {
        let state = self.state.lock();
        current_lease(&state, &token, self.id).is_some()
    }

    /// Word/PCM callbacks are checked under the same lock as lease revocation.
    pub fn playback_event(&self, token: String, text: String, active: bool) {
        let mut state = self.state.lock();
        if current_lease(&state, &token, self.id).is_some()
            && text.len() <= voice_call_local::MAX_TEXT_BYTES
        {
            state.echo.observe(&text, active, Instant::now());
        }
    }

    /// Startup and actual PCM/TTS drain are separate token-scoped acknowledgments.
    pub fn acknowledge_speech(&self, token: String, chunk: u64, event: String) {
        let mut state = self.state.lock();
        let Some(lease) = current_lease(&state, &token, self.id) else {
            return;
        };
        match event.as_str() {
            "started" => {
                state.playback_ready = true;
                state.coordinator.started(lease, self.now());
            }
            "played" => {
                state.history.played(&token, chunk);
                state.coordinator.played(lease, chunk, self.now());
            }
            "failed" | "stopped" => {
                if lease.kind == SpeechKind::Filler {
                    // Filler failure is optional; cancellation releases its lease.
                    state.coordinator.failed_playback(lease);
                } else {
                    self.speech.reset_voice();
                    state.coordinator.cancel();
                    state.update_call(Call::skip_response);
                }
            }
            _ => {}
        }
        drop(state);
        self.flush_effects();
    }
}

impl VoiceChat {
    /// UniFFI's synchronous observer can wait for JS. Keep that wait off the
    /// native clock and coalesce it to one outstanding notification per call.
    fn notify_observer(self: &Arc<Self>) {
        let Some(observer) = self.observer.lock().clone() else {
            return;
        };
        let previous = self
            .notifying
            .try_update(Ordering::AcqRel, Ordering::Acquire, |state| {
                Some(if state == NOTIFY_IDLE {
                    NOTIFY_RUNNING
                } else {
                    NOTIFY_DIRTY
                })
            });
        if previous != Ok(NOTIFY_IDLE) {
            return;
        }
        let Ok(runtime) = crate::runtime() else {
            self.notifying.store(NOTIFY_IDLE, Ordering::Release);
            return;
        };
        let weak = Arc::downgrade(self);
        runtime.spawn_blocking(move || {
            loop {
                observer.changed();
                let Some(call) = weak.upgrade() else {
                    break;
                };
                let previous =
                    call.notifying
                        .try_update(Ordering::AcqRel, Ordering::Acquire, |state| {
                            Some(if state == NOTIFY_DIRTY {
                                NOTIFY_RUNNING
                            } else {
                                NOTIFY_IDLE
                            })
                        });
                if previous != Ok(NOTIFY_DIRTY) {
                    break;
                }
            }
        });
    }

    pub(super) fn observe_caption(
        &self,
        snapshot: &crate::speech_captions::presentation::Snapshot,
    ) {
        let Some(local) = &snapshot.local else {
            return;
        };
        let mut state = self.state.lock();
        if current_lease(&state, &local.token, self.id).is_none() {
            return;
        }
        let active = !matches!(
            snapshot.phase,
            crate::speech_captions::presentation::Phase::Finished
                | crate::speech_captions::presentation::Phase::Cancelled
        );
        state.echo.observe(&snapshot.text, active, Instant::now());
        let spoken = local.start_utf16.saturating_add(
            snapshot
                .spoken_end_utf16
                .saturating_sub(snapshot.start_utf16),
        );
        state.history.progress(&local.token, spoken, active);
    }

    pub(crate) fn now(&self) -> u64 {
        u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    pub(super) fn tick_coordinator(self: &Arc<Self>) {
        let connection = self.state.lock().connection.clone();
        let Some(connection) = connection else {
            return;
        };
        let prompt = {
            let mut state = self.state.lock();
            // A new agent may create its transcript only after its first input.
            // Pin the native binding before dispatch; the unique submission
            // marker makes the first snapshot safe without a history baseline.
            let binding = state.source.as_ref().map(|source| VoiceSubmissionBinding {
                agent: source.agent,
                session_id: source.session.clone(),
                admission: None,
            });
            if let Some(binding) = binding
                && !matches!(state.coordinator.stage, Stage::Failed | Stage::Closed)
            {
                state
                    .call
                    .take_prompt()
                    .map(|text| (state.coordinator.generation(), text, binding))
            } else {
                None
            }
        };
        if let Some((generation, text, binding)) = prompt {
            self.queue_prompt(&connection, generation, text, binding);
        }

        let mut state = self.state.lock();
        let now = self.now();
        if let Some(receipt) = &state.receipt {
            let generation = receipt.generation;
            let status = *receipt.status.lock();
            match status {
                TerminalSubmissionStatus::Accepted => {
                    if state.coordinator.delivery == Some(voice_call_local::coordinator::Delivery::Queued) && state.submission_marker.is_none() {
                        state.refresh_transcript = true;
                    }
                    state.coordinator.dispatched(generation, now);
                }
                TerminalSubmissionStatus::Failed | TerminalSubmissionStatus::Ambiguous => state.coordinator.fail("The voice message could not be delivered reliably. Inspect the send queue before retrying."),
                _ => {}
            }
        }
        state.coordinator.tick(now);
        if state.coordinator.filler_due(now)
            && let Some(text) = state
                .waiting_filler
                .as_mut()
                .and_then(|f| f.next(Instant::now()))
        {
            state.coordinator.filler(text.into(), now);
        }
        // An undispatched timed-out prompt must not retry after the call ends.
        let unqueue = if state.coordinator.error.is_some() {
            state
                .receipt
                .take()
                .filter(|r| *r.status.lock() != TerminalSubmissionStatus::Accepted)
                .map(|r| r.id)
        } else {
            None
        };
        drop(state);
        if let Some(id) = unqueue {
            connection.queue.cancel_voice(&connection.target_key, &id);
        }
        self.flush_effects();
    }

    fn queue_prompt(
        self: &Arc<Self>,
        connection: &Connection,
        generation: u64,
        text: String,
        mut binding: VoiceSubmissionBinding,
    ) {
        let weak = Arc::downgrade(self);
        binding.admission = Some(Arc::new(move || {
            weak.upgrade().is_some_and(|call| {
                let state = call.state.lock();
                state.coordinator.generation() == generation
                    && !matches!(state.coordinator.stage, Stage::Failed | Stage::Closed)
            })
        }));
        let marker = format!(
            "[Whip local voice {}; tracking metadata]",
            uuid::Uuid::new_v4()
        );
        {
            let mut state = self.state.lock();
            if state.coordinator.generation() != generation {
                return;
            }
            state.submission_marker = Some(marker.clone());
        }
        // Transcript callbacks hold manager -> call. Never enter the queue
        // while holding the call lock; permits check the weak generation
        // guard immediately before writing, including after cancellation.
        let message = connection.queue.clone().enqueue_voice(
            connection.target_key.clone(),
            format!("{marker}\n{text}"),
            &crate::TerminalSubmissionTarget {
                key: connection.target_key.clone(),
                runtime_id: connection.runtime_id.clone(),
                runtime_incarnation: connection.incarnation,
                terminal_id: connection.terminal_id.clone(),
                pane_id: connection.pane_id.clone(),
                ssh: false,
                online: true,
            },
            binding,
        );
        let receipt = message.as_ref().and_then(|message| {
            connection
                .queue
                .observe(&connection.target_key, &message.id)
        });
        let mut state = self.state.lock();
        let current = state.coordinator.generation() == generation
            && !matches!(state.coordinator.stage, Stage::Failed | Stage::Closed);
        if current {
            if let Some(message) = &message {
                state.receipt = receipt.map(|status| Receipt {
                    generation,
                    status,
                    id: message.id.clone(),
                });
            } else {
                state
                    .coordinator
                    .fail("The voice message could not be queued for this agent.");
            }
        }
        drop(state);
        if !current && let Some(message) = message {
            connection
                .queue
                .cancel_voice(&connection.target_key, &message.id);
        }
        connection.queue.clone().start();
    }

    pub(super) fn collect_reply(&self, state: &mut State) {
        while let Some(chunk) = self.speech.next_content() {
            state.coordinator.reply(
                Speech {
                    text: chunk.text,
                    message_id: chunk.message_id,
                    part_id: chunk.part_id,
                    start_utf16: chunk.start_utf16,
                },
                self.now(),
            );
        }
    }

    pub(super) fn flush_effects(&self) {
        let mut state = self.state.lock();
        if state.diagnostic_stage != Some(state.coordinator.stage) {
            let now = self.now();
            log::info!(
                "LocalVoice app_call={:?} call={} generation={} from={:?} to={:?} delivery={:?} depth={} state_ms={}",
                self.app_session.lock().as_deref(),
                self.id,
                state.coordinator.generation(),
                state.diagnostic_stage,
                state.coordinator.stage,
                state.coordinator.delivery,
                state.coordinator.queue_depth(),
                now.saturating_sub(state.diagnostic_at)
            );
            state.diagnostic_stage = Some(state.coordinator.stage);
            state.diagnostic_at = now;
        }
        for effect in state.coordinator.take_effects() {
            match effect {
                Effect::Start(lease) => {
                    state.playback_ready = false;
                    state.pending_playback = Some(lease);
                }
                Effect::Stop(lease) => {
                    if state.pending_playback == Some(lease) {
                        state.pending_playback = None;
                    }
                    state.playback_ready = false;
                    state.echo.finish(Instant::now());
                    state.history.stop(&lease_token(lease, self.id));
                    state.effects.push(json!({"version":EFFECT_VERSION, "type":"stop", "token":lease_token(lease,self.id)}));
                }
                Effect::Speak(lease, chunk, speech) => {
                    let token = lease_token(lease, self.id);
                    let filler = lease.kind == SpeechKind::Filler;
                    let (caption_id, caption_start_utf16) =
                        if !filler && state.coordinator.lease() == Some(lease) {
                            state.history.speak(&token, chunk, &speech.text)
                        } else {
                            (String::new(), 0)
                        };
                    state.effects.push(json!({"version":EFFECT_VERSION, "type":"speak", "token":token, "chunk":chunk.to_string(), "filler":filler, "text":speech.text, "messageId":speech.message_id, "partId":speech.part_id, "startUtf16":speech.start_utf16, "captionId":caption_id, "captionStartUtf16":caption_start_utf16}));
                }
                Effect::Drained(generation) if generation == state.coordinator.generation() => {
                    state.echo.finish(Instant::now());
                    if let Some(generation) = state.call.generation() {
                        state.update_call(|call| call.playback_ended(generation, false));
                    }
                }
                Effect::Drained(_) => {}
            }
        }
        state.reconcile_capture(self.id, self.now());
        if state.capture_allows_playback()
            && let Some(lease) = state.pending_playback.take()
            && state.coordinator.lease() == Some(lease)
        {
            state
                .effects
                .push(json!({"version":EFFECT_VERSION,"type":"start",
                "token":lease_token(lease,self.id),"filler":lease.kind == SpeechKind::Filler}));
        }
        let retired = std::mem::take(&mut state.retired_submissions);
        let error = state
            .audio_error
            .clone()
            .or_else(|| state.coordinator.error.map(str::to_owned));
        drop(state);
        for (queue, key, id) in retired {
            queue.cancel_voice(&key, &id);
        }
        if let Some(error) = error {
            let session = self.app_session.lock().take();
            if let Some(session) = session {
                crate::voice_session_coordinator().backend_ended(&session, Some(error));
            }
        }
    }

    fn refresh_source(self: &Arc<Self>) {
        let connection = self.state.lock().connection.clone();
        let Some(connection) = connection else {
            return;
        };
        let Some(runtime) = crate::get_host_runtime(connection.runtime_id.clone()) else {
            self.state.lock().coordinator.binding(false, self.now());
            return;
        };
        runtime.observe_local_voice(self, &connection);
    }
}

// Lease serials never repeat during a call; the call's opaque ID fences bridge
// callbacks across object replacement. Tokens contain no transcript identities.
fn lease_token(lease: Lease, call: u64) -> String {
    format!(
        "local:v{EFFECT_VERSION}:{call}:{}:{}:{:?}",
        lease.generation, lease.serial, lease.kind
    )
}
pub(super) fn current_lease(state: &State, token: &str, call: u64) -> Option<Lease> {
    // Effects carry the exact lease; retain only the current start identity.
    state
        .coordinator
        .lease()
        .filter(|lease| lease_token(*lease, call) == token)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::speech_captions::presentation::Snapshot;
    use serde_json::Value;

    fn reply(call: &VoiceChat) -> (String, u64) {
        let mut state = call.state.lock();
        state.listen();
        state.coordinator.binding(true, 0);
        state.coordinator.submit(0);
        state.coordinator.reply(
            Speech {
                text: "Hello 🦀 world".into(),
                message_id: "message".into(),
                part_id: "part".into(),
                start_utf16: 42,
            },
            0,
        );
        drop(state);
        let effects: Vec<Value> = serde_json::from_str(&call.take_effects()).unwrap();
        let token = effects[0]["token"].as_str().unwrap().to_owned();
        call.acknowledge_speech(token.clone(), 0, "started".into());
        let effects: Vec<Value> = serde_json::from_str(&call.take_effects()).unwrap();
        let chunk = effects[0]["chunk"].as_str().unwrap().parse().unwrap();
        (token, chunk)
    }

    #[test]
    fn native_captions_and_final_history_are_fenced_across_hangup_and_replacement() {
        let call = VoiceChat::new(String::new());
        transcript::register(&call);
        let (token, chunk) = reply(&call);
        let snapshot: Snapshot = serde_json::from_value(json!({
            "id":1,"lease":1,"local":{"token":token,"messageId":format!("assistant:{token}"),"startUtf16":0},
            "sessionId":"call","hostId":"host","paneId":"pane","bindingTokens":[],"messageId":"message","partId":"part", "text":"Hello 🦀 world","startUtf16":42,"spokenEndUtf16":48,"currentWordRangeUtf16":null,"phase":"speaking","playedFrames":100,"endReason":null
        })).unwrap();
        transcript::playback_caption(&snapshot);
        let view: Value = serde_json::from_str(&call.view().transcript_json).unwrap();
        assert_eq!(view["messages"][0]["spokenUtf16"], 6);
        assert_eq!(view["messages"][0]["active"], true);
        call.close();
        let final_history = call.final_history();
        let closed_view = call.view().transcript_json;
        call.close();
        let replacement = VoiceChat::new(String::new());
        transcript::register(&replacement);
        let (next, next_chunk) = reply(&replacement);
        assert_ne!(next, token);
        let before = replacement.view().transcript_json;
        let mut late = snapshot;
        late.spoken_end_utf16 = 99;
        transcript::playback_caption(&late);
        call.acknowledge_speech(token, chunk, "played".into());
        call.recognition(1, "obsolete input".into());
        assert_eq!(call.final_history(), final_history);
        assert_eq!(call.view().transcript_json, closed_view);
        assert_eq!(replacement.view().transcript_json, before);
        let saved: Value = serde_json::from_str(&final_history).unwrap();
        assert_eq!(saved[0]["text"], "Hello 🦀 world");
        assert_eq!(
            serde_json::from_str::<Value>(&closed_view).unwrap()["messages"][0]["active"],
            false
        );
        replacement.state.lock().coordinator.completed(0);
        replacement.acknowledge_speech(next, next_chunk, "played".into());
        let drained: Value = serde_json::from_str(&replacement.view().transcript_json).unwrap();
        assert_eq!(drained["messages"][0]["spokenUtf16"], 14);
        assert_eq!(drained["messages"][0]["active"], false);
        replacement.close();
    }

    #[test]
    fn emitted_waiting_filler_never_enters_the_projection_or_final_history() {
        let call = VoiceChat::new(String::new());
        let mut state = call.state.lock();
        state.coordinator.binding(true, 0);
        let generation = state.coordinator.submit(0);
        state.coordinator.dispatched(generation, 0);
        state.coordinator.filler("Hmm".into(), 2_000);
        drop(state);
        let effects: Vec<Value> = serde_json::from_str(&call.take_effects()).unwrap();
        let token = effects[0]["token"].as_str().unwrap().to_owned();
        call.acknowledge_speech(token, 0, "started".into());
        let effects: Vec<Value> = serde_json::from_str(&call.take_effects()).unwrap();
        assert_eq!(effects[0]["filler"], true);
        assert_eq!(effects[0]["captionId"], "");
        assert_eq!(call.final_history(), "[]");
        let view: Value = serde_json::from_str(&call.view().transcript_json).unwrap();
        assert!(view["messages"].as_array().unwrap().is_empty());
        call.close();
    }
}
