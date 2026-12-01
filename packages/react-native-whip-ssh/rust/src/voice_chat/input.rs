//! Call capture intent. DictationLifecycle remains the device owner: `released`
//! means its native idle/quiet barrier has completed, not merely an Expo `end`.
use super::coordinator::{EFFECT_VERSION, current_lease};
use super::{State, VoiceChat};
use serde::Deserialize;
use serde_json::json;
use voice_call_local::{Call, Phase};

const OPERATION_MS: u64 = 10_000;
const MONITOR_UNAVAILABLE: &str =
    "Voice interruption is unavailable on this device. Use Skip to stop a reply.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Capture,
    Finishing,
    Monitor,
    Inactive,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    Requested,
    Starting,
    Listening,
    Finishing,
    Retiring,
}
struct CaptureSession {
    token: String,
    input_id: u64,
    mode: Mode,
    stage: Stage,
    deadline: Option<u64>,
}

#[derive(Default)]
pub(super) struct Capture {
    active: bool,
    monitoring: bool,
    sequence: u64,
    input: Option<CaptureSession>,
    pub warning: Option<&'static str>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Command {
    Activate {
        monitoring: bool,
    },
    Playback {
        token: String,
    },
    Current {
        token: String,
    },
    Execute {
        token: String,
        action: Action,
    },
    Started {
        token: String,
    },
    Result {
        token: String,
        text: String,
    },
    Released {
        token: String,
    },
    Failed {
        token: String,
        error: String,
        message: String,
    },
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Action {
    Start,
    Finish,
    Cancel,
}

#[uniffi::export]
impl VoiceChat {
    /// All recognizer acknowledgements carry an opaque call + capture identity.
    /// Device callbacks without native IDs are fenced by DictationLifecycle first.
    pub fn capture_command(&self, command: String) -> bool {
        let Ok(command) = serde_json::from_str::<Command>(&command) else {
            return false;
        };
        self.flush_effects();
        let mut state = self.state.lock();
        let previous = state.call.generation();
        let accepted = if let Command::Playback { token } = command {
            if current_lease(&state, &token, self.id).is_none() {
                false
            } else if state.capture_allows_playback() {
                true
            } else {
                // A phase/mute change can retire capture after Start was
                // delivered to JS. Reissue it only after the barrier settles.
                state.pending_playback = state.coordinator.lease();
                false
            }
        } else {
            state.capture_command(command, self.now())
        };
        if previous != state.call.generation() {
            self.speech.reset_voice();
        }
        drop(state);
        self.flush_effects();
        accepted
    }
}

impl State {
    fn desired_capture(&self) -> Mode {
        if !self.capture.active
            || self.call.view().muted
            || self.audio_error.is_some()
            || self.coordinator.error.is_some()
        {
            return Mode::Inactive;
        }
        match self.call.view().phase {
            Phase::Listening => Mode::Capture,
            Phase::Finishing => Mode::Finishing,
            Phase::Waiting if self.capture.monitoring => Mode::Monitor,
            Phase::Speaking if self.capture.monitoring => {
                // An existing waiting monitor can continue. A new monitor must
                // wait until playback's audio-session activation has completed.
                if self.playback_ready
                    || self
                        .capture
                        .input
                        .as_ref()
                        .is_some_and(|i| i.mode == Mode::Monitor && i.stage != Stage::Retiring)
                {
                    Mode::Monitor
                } else {
                    Mode::Inactive
                }
            }
            _ => Mode::Inactive,
        }
    }

    pub(super) fn reconcile_capture(&mut self, call: u64, now: u64) {
        let desired = self.desired_capture();
        let input_id = self.call.view().input_id;
        if let Some(input) = &mut self.capture.input {
            if input.stage != Stage::Retiring
                && (desired == Mode::Inactive || input.input_id != input_id)
            {
                input.stage = Stage::Retiring;
                input.deadline = Some(now + OPERATION_MS);
                self.effects.push(
                    json!({"version":EFFECT_VERSION,"type":"captureCancel","token":input.token}),
                );
            } else if input.stage != Stage::Retiring {
                input.mode = desired;
                if desired == Mode::Finishing && input.stage == Stage::Listening {
                    input.stage = Stage::Finishing;
                    input.deadline = Some(now + OPERATION_MS);
                    self.effects.push(json!({"version":EFFECT_VERSION,"type":"captureFinish","token":input.token}));
                }
            }
        } else if matches!(desired, Mode::Capture | Mode::Monitor | Mode::Finishing) {
            self.capture.sequence += 1;
            let token = format!("capture:v{EFFECT_VERSION}:{call}:{}", self.capture.sequence);
            self.effects.push(
                json!({"version":EFFECT_VERSION,"type":"captureStart","token":token,
                "input":input_id.to_string(),"monitor":desired == Mode::Monitor}),
            );
            self.capture.input = Some(CaptureSession {
                token,
                input_id,
                mode: desired,
                stage: Stage::Requested,
                deadline: Some(now + OPERATION_MS),
            });
        }
        if self
            .capture
            .input
            .as_ref()
            .is_some_and(|i| i.stage == Stage::Retiring)
        {
            self.close_capture();
        }
        if self
            .capture
            .input
            .as_ref()
            .is_some_and(|i| i.deadline.is_some_and(|d| now >= d))
        {
            let stage = self.capture.input.as_ref().map(|i| i.stage);
            if stage == Some(Stage::Retiring) {
                // Never reuse a microphone whose native shutdown is unconfirmed.
                self.capture_failed(
                    true,
                    "The local microphone did not release. Reopen voice chat to try again.".into(),
                );
                if let Some(input) = &mut self.capture.input {
                    input.deadline = None;
                }
            } else {
                let finishing = stage == Some(Stage::Finishing);
                self.capture_failed(false, if finishing {
                    "The local recognizer did not finish. Reopen voice chat to try again.".into()
                } else {
                    "The on-device recognizer did not start. Check the offline speech language in device settings.".into()
                });
                // Failure retires the input on the next reconciliation below.
                self.reconcile_capture(call, now);
            }
        }
    }

    pub(super) fn capture_allows_playback(&self) -> bool {
        self.audio_error.is_none()
            && self.coordinator.error.is_none()
            && self
                .capture
                .input
                .as_ref()
                .is_none_or(|i| i.mode == Mode::Monitor && i.stage == Stage::Listening)
    }

    pub(super) fn capture_admits_audio(&self, input_id: u64) -> bool {
        // Preserve the standalone Call/ingress API for hosts without the effect
        // executor. Connected Local calls additionally require a live permit.
        self.capture.sequence == 0
            || (self.capture.active
                && self.capture.input.as_ref().is_some_and(|i| {
                    i.input_id == input_id && matches!(i.stage, Stage::Starting | Stage::Listening)
                }))
    }

    pub(super) fn capture_allows_open(&self, input_id: u64) -> bool {
        (self.call.accepts_audio(input_id) && self.capture_admits_audio(input_id))
            || (self.call.view().phase == Phase::Finishing
                && self.call.view().input_id == input_id
                && !self.call.view().muted
                && self.capture.active
                && self
                    .capture
                    .input
                    .as_ref()
                    .is_some_and(|i| i.input_id == input_id && i.stage == Stage::Starting))
    }

    #[cfg(feature = "smart-turn")]
    pub(super) fn capture_admits_analysis(&self, input_id: u64) -> bool {
        self.capture.sequence == 0
            || (self.capture.active
                && self.capture.input.as_ref().is_some_and(|i| {
                    i.input_id == input_id && i.mode == Mode::Capture && i.stage == Stage::Listening
                }))
    }

    pub(super) fn capture_projection(&self) -> serde_json::Value {
        json!({"warning":self.capture.warning,
            "listening":self.capture.input.as_ref().is_some_and(|i|
                i.mode == Mode::Capture && i.stage == Stage::Listening)})
    }

    fn capture_failed(&mut self, fatal: bool, message: String) {
        if !fatal
            && self
                .capture
                .input
                .as_ref()
                .is_some_and(|i| i.mode == Mode::Monitor)
            && matches!(self.call.view().phase, Phase::Waiting | Phase::Speaking)
        {
            self.capture.monitoring = false;
            self.capture.warning = Some(MONITOR_UNAVAILABLE);
        } else {
            self.capture.active = false;
            self.audio_error = Some(message);
            self.update_call(Call::close);
            self.coordinator.close();
        }
    }

    fn capture_command(&mut self, command: Command, now: u64) -> bool {
        if let Command::Activate { monitoring } = command {
            if self.call.view().phase == Phase::Closed
                || self.capture.active
                || self.audio_error.is_some()
            {
                return false;
            }
            self.capture.active = true;
            self.capture.monitoring = monitoring;
            return true;
        }
        let token = match &command {
            Command::Current { token }
            | Command::Execute { token, .. }
            | Command::Started { token }
            | Command::Result { token, .. }
            | Command::Released { token }
            | Command::Failed { token, .. } => token,
            Command::Activate { .. } | Command::Playback { .. } => return false,
        };
        let Some(input) = &mut self.capture.input else {
            return false;
        };
        if input.token != *token {
            return false;
        }
        match command {
            Command::Released { .. } => {
                let input = self.capture.input.take();
                if let Some(input) = input {
                    if input.stage != Stage::Retiring {
                        match self.update_call(|c| c.recognition_ended(input.input_id)) {
                            Ok(Some(turn)) => self.record_turn(turn, now),
                            Err(error) => self.capture_failed(true, error.into()),
                            Ok(None) => {}
                        }
                    }
                    self.update_call(|c| c.capture_released(input.input_id));
                }
                true
            }
            Command::Execute {
                action: Action::Cancel,
                ..
            } => input.stage == Stage::Retiring,
            _ if input.stage == Stage::Retiring || self.call.view().phase == Phase::Closed => false,
            Command::Current { .. } => true,
            Command::Execute {
                action: Action::Start,
                ..
            } if input.stage == Stage::Requested => {
                input.stage = Stage::Starting;
                input.deadline = Some(now + OPERATION_MS);
                true
            }
            Command::Execute {
                action: Action::Finish,
                ..
            } => input.stage == Stage::Finishing,
            Command::Started { .. } if input.stage == Stage::Starting => {
                input.stage = Stage::Listening;
                input.deadline = None;
                true
            }
            Command::Result { text, .. }
                if matches!(input.stage, Stage::Listening | Stage::Finishing) =>
            {
                let id = input.input_id;
                let text = self.echo.filter(text, std::time::Instant::now());
                self.update_call(|c| c.recognition(id, text));
                true
            }
            Command::Failed { error, message, .. } => {
                // Only known device/recognizer limitations may disable
                // monitoring alone. Permission/session loss and unknown
                // adapter failures cannot reopen ordinary input.
                let fatal = !matches!(
                    error.as_str(),
                    "unavailable" | "noSpeech" | "network" | "failed"
                );
                self.capture_failed(fatal, message);
                true
            }
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(
        clippy::unwrap_used,
        reason = "Contract failures should fail the test immediately"
    )]
    use super::*;
    use voice_call_local::coordinator::Speech;

    fn command(call: &VoiceChat, kind: &str, token: &str) -> bool {
        call.capture_command(json!({"kind":kind,"token":token}).to_string())
    }
    fn effects(call: &VoiceChat) -> Vec<serde_json::Value> {
        serde_json::from_str(&call.take_effects()).unwrap()
    }
    fn starting(monitoring: bool) -> (std::sync::Arc<VoiceChat>, String) {
        let call = VoiceChat::new(String::new());
        assert!(
            call.capture_command(json!({"kind":"activate","monitoring":monitoring}).to_string())
        );
        call.use_vad();
        let start = effects(&call).remove(0);
        assert_eq!(start["type"], "captureStart");
        let token = start["token"].as_str().unwrap().to_owned();
        assert!(
            call.capture_command(
                json!({"kind":"execute","token":token,"action":"start"}).to_string()
            )
        );
        (call, token)
    }
    fn listening(monitoring: bool) -> (std::sync::Arc<VoiceChat>, String) {
        let (call, token) = starting(monitoring);
        assert!(command(&call, "started", &token));
        (call, token)
    }
    fn result(call: &VoiceChat, token: &str, text: &str) -> bool {
        call.capture_command(json!({"kind":"result","token":token,"text":text}).to_string())
    }
    fn reply(call: &VoiceChat) {
        let mut state = call.state.lock();
        state.coordinator.binding(true, 0);
        state.coordinator.reply(
            Speech {
                text: "Reply".into(),
                message_id: "m".into(),
                part_id: "p".into(),
                start_utf16: 0,
            },
            0,
        );
        let generation = state.call.generation().unwrap();
        state.update_call(|c| c.assistant_progress(generation, true, true));
    }

    #[test]
    fn finishing_before_start_ack_waits_then_finishes_and_dispatches_once() {
        let (call, token) = starting(false);
        assert!(!result(&call, &token, "unadmitted words"));
        call.finish();
        assert!(effects(&call).is_empty());
        // Finish can precede the OS start callback. The admitted recognizer
        // must still be able to open its ticket, then drain a final result.
        assert!(
            call.clone()
                .open_audio_capture(call.view().input_id)
                .is_ok()
        );
        assert!(command(&call, "started", &token));
        assert_eq!(effects(&call)[0]["type"], "captureFinish");
        assert!(result(&call, &token, "Hello"));
        assert!(command(&call, "released", &token));
        assert_eq!(call.view().phase, super::super::VoiceChatPhase::Waiting);
        assert_eq!(call.take_prompt().as_deref(), Some("Hello"));
        assert_eq!(call.take_prompt(), None);
        assert!(!command(&call, "released", &token));
        assert!(!result(&call, &token, "late words"));
    }

    #[test]
    fn rapid_mute_unmute_waits_for_release_and_rejects_every_old_ack() {
        let (call, token) = listening(true);
        call.set_muted(true);
        call.set_muted(false);
        let batch = effects(&call);
        assert_eq!(batch.len(), 1);
        assert_eq!(batch[0]["type"], "captureCancel");
        for kind in ["started", "current"] {
            assert!(!command(&call, kind, &token));
        }
        assert!(!result(&call, &token, "obsolete"));
        assert!(
            !call.capture_command(
                json!({"kind":"failed","token":token,"error":"permission","message":"old error"})
                    .to_string()
            )
        );
        assert!(command(&call, "released", &token));
        let start = effects(&call).remove(0);
        assert_ne!(start["token"], token);
        assert!(!command(&call, "released", &token));
        assert!(call.view().audio_error.is_none());
    }

    #[test]
    fn typed_replacement_holds_playback_until_microphone_quiet_boundary() {
        let (call, token) = listening(false);
        call.submit_text("Typed".into()).unwrap();
        reply(&call);
        let batch = effects(&call);
        assert_eq!(batch[0]["type"], "captureCancel");
        assert!(!batch.iter().any(|e| e["type"] == "start"));
        assert!(command(&call, "released", &token));
        let batch = effects(&call);
        assert_eq!(batch[0]["type"], "start");
        let playback = batch[0]["token"].as_str().unwrap();
        call.acknowledge_speech(playback.into(), 0, "started".into());
        let chunk = effects(&call).remove(0)["chunk"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap();
        call.state.lock().coordinator.completed(0);
        call.acknowledge_speech(playback.into(), chunk, "played".into());
        let batch = effects(&call);
        assert!(
            batch
                .iter()
                .any(|e| e["type"] == "captureStart" && e["monitor"] == false)
        );
    }

    #[test]
    fn waiting_monitor_is_reused_for_speech_and_barge_in() {
        let (call, token) = listening(true);
        call.finish();
        assert!(result(&call, &token, "Question"));
        assert!(command(&call, "released", &token));
        let start = effects(&call)
            .into_iter()
            .find(|e| e["type"] == "captureStart")
            .unwrap();
        assert_eq!(start["monitor"], true);
        let monitor = start["token"].as_str().unwrap();
        assert!(call.capture_command(
            json!({"kind":"execute","token":monitor,"action":"start"}).to_string()
        ));
        assert!(command(&call, "started", monitor));
        reply(&call);
        let batch = effects(&call);
        assert!(batch.iter().any(|e| e["type"] == "start"));
        assert!(
            !batch
                .iter()
                .any(|e| e["type"] == "captureCancel" || e["type"] == "captureStart")
        );
        assert!(result(&call, monitor, "Actually stop"));
        let audio: Vec<f32> = include_bytes!("../../tests/fixtures/voice-counting-16k.f32")
            .as_chunks::<4>()
            .0
            .iter()
            .map(|bytes| f32::from_le_bytes(*bytes))
            .collect();
        for samples in audio.chunks(256) {
            let mut state = call.state.lock();
            call.process_audio(&mut state, samples);
            if state.call.view().phase == Phase::Listening {
                break;
            }
        }
        assert_eq!(call.view().phase, super::super::VoiceChatPhase::Listening);
        let batch = effects(&call);
        assert!(batch.iter().any(|e| e["type"] == "stop"));
        assert!(
            !batch
                .iter()
                .any(|e| e["type"] == "captureStart" || e["type"] == "captureCancel")
        );
        assert!(command(&call, "current", monitor));
        assert_eq!(call.view().text, "Actually stop");
    }

    #[test]
    fn monitor_failure_falls_back_but_permission_loss_ends_ordinary_voice() {
        for (error, fatal) in [
            ("unavailable", false),
            ("permission", true),
            ("interrupted", true),
            ("adapter", true),
            ("unknown", true),
        ] {
            let (call, token) = listening(true);
            call.submit_text("Typed".into()).unwrap();
            effects(&call);
            command(&call, "released", &token);
            let start = effects(&call).remove(0);
            let token = start["token"].as_str().unwrap();
            assert!(call.capture_command(
                json!({"kind":"failed","token":token,"error":error,"message":"denied"}).to_string()
            ));
            assert_eq!(call.view().audio_error.is_some(), fatal);
            assert_eq!(call.state.lock().capture.warning.is_some(), !fatal);
            assert_eq!(effects(&call)[0]["type"], "captureCancel");
            command(&call, "released", token);
            assert!(effects(&call).is_empty());
            if !fatal {
                call.state.lock().update_call(Call::listen);
                assert_eq!(effects(&call)[0]["monitor"], false);
            }
        }
    }

    #[test]
    fn delayed_playback_start_rechecks_release_barrier_after_mute() {
        let (call, token) = listening(true);
        call.submit_text("Question".into()).unwrap();
        effects(&call);
        command(&call, "released", &token);
        let start = effects(&call).remove(0);
        let token = start["token"].as_str().unwrap();
        assert!(
            call.capture_command(
                json!({"kind":"execute","token":token,"action":"start"}).to_string()
            )
        );
        command(&call, "started", token);
        reply(&call);
        let playback = effects(&call).remove(0)["token"]
            .as_str()
            .unwrap()
            .to_owned();
        call.set_muted(true);
        assert!(!command(&call, "playback", &playback));
        let batch = effects(&call);
        assert!(batch.iter().any(|e| e["type"] == "captureCancel"));
        assert!(!batch.iter().any(|e| e["type"] == "start"));
        command(&call, "released", token);
        assert_eq!(effects(&call)[0]["token"], playback);
        assert!(command(&call, "playback", &playback));
    }

    #[test]
    fn deadlines_expire_in_rust_and_retired_deadlines_cannot_fail_new_input() {
        let (call, token) = starting(false);
        let mut state = call.state.lock();
        state.reconcile_capture(call.id, OPERATION_MS + 1);
        assert!(
            state
                .audio_error
                .as_ref()
                .unwrap()
                .contains("did not start")
        );
        assert!(!state.capture_command(Command::Started { token }, OPERATION_MS + 2));
        drop(state);
        let (call, token) = listening(false);
        call.finish();
        effects(&call);
        call.state
            .lock()
            .reconcile_capture(call.id, OPERATION_MS + 1);
        assert!(call.view().audio_error.unwrap().contains("did not finish"));
        assert!(!command(&call, "started", &token));
    }

    #[test]
    fn obsolete_finish_deadline_cannot_fail_replacement_and_stuck_release_never_reopens() {
        let (call, token) = listening(false);
        call.finish();
        let mut state = call.state.lock();
        state.reconcile_capture(call.id, 0);
        state.update_call(|c| c.set_muted(true));
        state.reconcile_capture(call.id, 100);
        state.update_call(|c| c.set_muted(false));
        assert!(state.capture_command(
            Command::Released {
                token: token.clone()
            },
            500
        ));
        state.reconcile_capture(call.id, 500);
        state.reconcile_capture(call.id, OPERATION_MS + 1);
        assert!(state.audio_error.is_none());
        assert!(!state.capture_command(
            Command::Failed {
                token,
                error: "permission".into(),
                message: "obsolete".into()
            },
            OPERATION_MS + 2
        ));
        let token = state.capture.input.as_ref().unwrap().token.clone();
        state.update_call(|c| c.set_muted(true));
        state.reconcile_capture(call.id, OPERATION_MS + 3);
        state.update_call(|c| c.set_muted(false));
        state.reconcile_capture(call.id, 2 * OPERATION_MS + 4);
        assert!(
            state
                .audio_error
                .as_ref()
                .unwrap()
                .contains("did not release")
        );
        assert!(state.capture_command(Command::Released { token }, 2 * OPERATION_MS + 5));
        state.reconcile_capture(call.id, 2 * OPERATION_MS + 5);
        assert!(state.capture.input.is_none());
        drop(state);
    }

    #[test]
    fn skip_retires_monitor_and_startup_failure_cannot_reopen_input() {
        let (call, token) = listening(true);
        call.submit_text("Question".into()).unwrap();
        effects(&call);
        command(&call, "released", &token);
        let start = effects(&call).remove(0);
        let token = start["token"].as_str().unwrap();
        call.skip_response();
        assert_eq!(effects(&call)[0]["type"], "captureCancel");
        assert!(!command(&call, "started", token));
        command(&call, "released", token);
        let start = effects(&call).remove(0);
        assert_ne!(start["token"], token);
        call.close();
        let (call, token) = starting(false);
        assert!(
            call.capture_command(
                json!({"kind":"failed","token":token,"error":"permission","message":"permission denied"})
                    .to_string()
            )
        );
        command(&call, "released", &token);
        assert!(!command(&call, "started", &token));
        assert!(!call.capture_command(json!({"kind":"activate","monitoring":true}).to_string()));
        assert!(!effects(&call).iter().any(|e| e["type"] == "captureStart"));
    }

    #[test]
    fn closing_fences_queued_start_and_all_callbacks_across_call_replacement() {
        let (call, token) = starting(true);
        call.close();
        assert_eq!(effects(&call)[0]["type"], "captureCancel");
        assert!(!command(&call, "started", &token));
        assert!(!result(&call, &token, "late"));
        assert!(command(&call, "released", &token));
        assert!(effects(&call).is_empty());
        let (replacement, _) = listening(true);
        assert!(!command(&replacement, "started", &token));
        assert!(!command(&replacement, "released", &token));
        assert!(!result(&replacement, &token, "late"));
        assert!(replacement.view().audio_error.is_none());
    }

    #[test]
    fn native_watchdog_runs_while_js_observer_is_blocked_and_notifications_coalesce() {
        use std::{
            sync::{
                Arc,
                atomic::{AtomicUsize, Ordering},
                mpsc,
            },
            time::{Duration, Instant},
        };
        struct Observer {
            entered: mpsc::Sender<()>,
            release: parking_lot::Mutex<mpsc::Receiver<()>>,
            calls: AtomicUsize,
        }
        impl super::super::VoiceChatObserver for Observer {
            fn changed(&self) {
                self.calls.fetch_add(1, Ordering::Relaxed);
                let _ = self.entered.send(());
                let _ = self.release.lock().recv_timeout(Duration::from_secs(4));
            }
        }
        let (call, _) = starting(false);
        let (entered, received) = mpsc::channel();
        let (release, released) = mpsc::channel();
        let observer = Arc::new(Observer {
            entered,
            release: parking_lot::Mutex::new(released),
            calls: AtomicUsize::new(0),
        });
        call.clone()
            .connect(
                "missing-runtime".into(),
                1,
                "terminal".into(),
                "pane".into(),
                crate::TerminalSubmissionQueue::new(),
                "target".into(),
                observer.clone(),
                1,
                crate::AgentTranscriptKind::Codex,
            )
            .unwrap();
        received.recv_timeout(Duration::from_secs(2)).unwrap();
        call.state.lock().capture.input.as_mut().unwrap().deadline = Some(call.now() + 100);
        let deadline = Instant::now() + Duration::from_secs(2);
        while call.view().audio_error.is_none() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        let failed = call
            .view()
            .audio_error
            .is_some_and(|error| error.contains("did not start"));
        let notifications = observer.calls.load(Ordering::Relaxed);
        release.send(()).unwrap();
        call.close();
        assert!(failed);
        assert_eq!(notifications, 1);
    }
}
