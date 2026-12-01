use super::*;
use crate::{
    AgentQuestion, AgentQuestionOption, AgentToolState, AgentToolStatus, AgentTranscriptPart,
};

const AGENTS: [AgentTranscriptKind; 4] = [
    AgentTranscriptKind::Codex,
    AgentTranscriptKind::Claude,
    AgentTranscriptKind::OpenCode,
    AgentTranscriptKind::Pi,
];

fn message(id: &str, text: &str, completed: bool) -> AgentTranscriptMessage {
    AgentTranscriptMessage {
        id: id.into(),
        role: AgentMessageRole::Assistant,
        parent_id: None,
        created_at_ms: None,
        completed_at_ms: completed.then_some(1),
        error: None,
        parts: vec![AgentTranscriptPart::Text {
            id: "prose".into(),
            text: text.into(),
            timestamp_ms: None,
        }],
        diffs: Vec::new(),
        details: None,
    }
}

fn coordinator(agent: AgentTranscriptKind) -> Coordinator {
    let mut coordinator = Coordinator {
        enabled: true,
        ..Coordinator::default()
    };
    coordinator.sources.insert(
        "one".into(),
        Source {
            runtime_id: "runtime".into(),
            authority: None,
            pending_baseline: false,
            epoch: 1,
            revision: 0,
            agent,
            status: AgentTranscriptStatus::Live,
            host_id: "host".into(),
            pane_id: "pane".into(),
            tab_name: "Debug".into(),
            bindings: HashMap::new(),
        },
    );
    coordinator.accept(
        "one",
        1,
        1,
        AgentTranscriptStatus::Live,
        [&message("history", "Old response.", true)].into_iter(),
        true,
        0,
    );
    coordinator
}

fn update(coordinator: &mut Coordinator, revision: u64, message: &AgentTranscriptMessage) {
    let reset = coordinator.needs_baseline("one", 1, AgentTranscriptStatus::Live);
    coordinator.accept(
        "one",
        1,
        revision,
        AgentTranscriptStatus::Live,
        [message].into_iter(),
        reset,
        revision,
    );
}

fn take(coordinator: &mut Coordinator) -> Value {
    coordinator.command(Command::Take, 10)
}
fn id(value: &Value) -> u64 {
    value["id"]
        .as_u64()
        .unwrap_or_else(|| panic!("missing native request: {value}"))
}

#[test]
fn authoritative_deltas_speak_for_every_provider_without_js_messages_or_drain() {
    for agent in AGENTS {
        let mut coordinator = coordinator(agent);
        assert!(take(&mut coordinator).is_null());
        update(&mut coordinator, 2, &message("new", "New reply.", true));
        let speech = take(&mut coordinator);
        assert_eq!(speech["text"], "Debug tab: New reply.");
        assert_eq!(speech["hostId"], "host");
        assert_eq!(speech["paneId"], "pane");
        assert!(take(&mut coordinator).is_null());
        assert_eq!(
            coordinator.command(Command::Completed { id: id(&speech) }, 11),
            true
        );
        update(&mut coordinator, 3, &message("new", "New reply.", true));
        assert!(take(&mut coordinator).is_null());
    }
}

#[test]
fn call_updates_advance_full_prefixes_without_tts_replay_or_changing_stop_and_lock_policy() {
    for agent in AGENTS {
        let mut coordinator = coordinator(agent);
        update(
            &mut coordinator,
            2,
            &message("queued", "Before call.", true),
        );
        coordinator.voice_calls = 1;
        coordinator.queue.clear_pending();
        update(
            &mut coordinator,
            3,
            &message("running", "During call without punctuation", false),
        );
        update(
            &mut coordinator,
            4,
            &message("completed", "Completed during call.", true),
        );
        assert!(take(&mut coordinator).is_null());
        coordinator.voice_calls = 0;
        update(
            &mut coordinator,
            5,
            &message(
                "running",
                "During call without punctuation. New output after hangup.",
                true,
            ),
        );
        let next = take(&mut coordinator);
        let text = next["text"].as_str().unwrap_or_default();
        assert!(text.contains("New output after hangup."));
        assert!(!text.contains("During call"));
        coordinator.command(Command::Completed { id: id(&next) }, 10);
        coordinator.command(Command::Pause { paused: true }, 11);
        update(
            &mut coordinator,
            6,
            &message("paused", "Still paused.", true),
        );
        coordinator.voice_calls = 1;
        coordinator.voice_calls = 0;
        assert!(take(&mut coordinator).is_null());
        assert!(coordinator.paused);
    }
}

#[test]
fn recorded_async_question_is_spoken_once_across_live_and_completed_items() {
    let fixture = include_bytes!(
        "../../../../../crates/agent-transcript-core/tests/fixtures/codex/async-question.jsonl"
    );
    let lines = fixture
        .split_inclusive(|byte| *byte == b'\n')
        .collect::<Vec<_>>();
    for speak_while_running in [false, true] {
        let mut core = crate::CodexSessionCore::new("thread-fruit");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), 0);
        let mut coordinator = coordinator(AgentTranscriptKind::Codex);
        core.ingest(binding.source_generation, &lines[..4].concat())
            .unwrap();
        coordinator.accept(
            "one",
            1,
            2,
            AgentTranscriptStatus::Live,
            core.state().messages.iter(),
            true,
            0,
        );
        assert!(take(&mut coordinator).is_null());

        for (index, line) in lines[4..7].iter().enumerate() {
            core.ingest(binding.source_generation, line).unwrap();
            coordinator.accept(
                "one",
                1,
                index as u64 + 3,
                AgentTranscriptStatus::Live,
                core.state().messages.iter(),
                false,
                0,
            );
            if index == 0 && speak_while_running || index == 1 && !speak_while_running {
                let speech = take(&mut coordinator);
                assert_eq!(
                    speech["text"],
                    "Debug tab: Orange or apple? Orange or Apple."
                );
                coordinator.command(Command::Completed { id: id(&speech) }, 0);
            }
        }
        assert!(take(&mut coordinator).is_null());

        // A separate call may legitimately ask the same question again.
        for (index, line) in lines[4..7].iter().enumerate() {
            let next_call = String::from_utf8_lossy(line).replace("call-fruit", "call-next");
            core.ingest(binding.source_generation, next_call.as_bytes())
                .unwrap();
            coordinator.accept(
                "one",
                1,
                index as u64 + 6,
                AgentTranscriptStatus::Live,
                core.state().messages.iter(),
                false,
                0,
            );
        }
        let speech = take(&mut coordinator);
        assert_eq!(speech["text"], "Orange or apple? Orange or Apple.");
        coordinator.command(Command::Completed { id: id(&speech) }, 0);
        assert!(take(&mut coordinator).is_null());
    }
}

#[test]
fn disabled_readers_do_not_consume_prose_and_stale_baseline_jobs_cannot_reenable_them() {
    let mut coordinator = coordinator(AgentTranscriptKind::Codex);
    coordinator.command(Command::Enable { enabled: false }, 1);
    coordinator.accept(
        "one",
        1,
        2,
        AgentTranscriptStatus::Live,
        std::iter::once_with(|| panic!("disabled readers must not inspect message payloads")),
        false,
        2,
    );
    assert!(!coordinator.queue.has_source("one"));
    coordinator.command(Command::Enable { enabled: true }, 3);
    let stale = coordinator.baseline_generation;
    coordinator.command(Command::Enable { enabled: false }, 4);
    coordinator.command(Command::Enable { enabled: true }, 5);
    let history = [
        message("history", "Old response.", true),
        message("muted", "Muted reply.", true),
    ];
    let view = crate::AgentTranscriptView {
        revision: 2,
        messages: &history,
        turns: &[],
        provider_turns: false,
    };
    assert!(!coordinator.restore_baseline(stale, "one", 1, AgentTranscriptStatus::Live, view, 5));
    assert!(take(&mut coordinator).is_null());
    assert!(coordinator.restore_baseline(
        coordinator.baseline_generation,
        "one",
        1,
        AgentTranscriptStatus::Live,
        view,
        6
    ));
    update(
        &mut coordinator,
        3,
        &message("muted", "Edited muted reply.", true),
    );
    assert!(take(&mut coordinator).is_null());
    update(&mut coordinator, 4, &message("fresh", "Fresh reply.", true));
    assert_eq!(take(&mut coordinator)["text"], "Debug tab: Fresh reply.");
}

#[test]
fn opted_in_reader_finishes_current_and_new_updates_while_locked() {
    let mut coordinator = coordinator(AgentTranscriptKind::Codex);
    coordinator.command(Command::ReadWhileLocked { enabled: true }, 1);
    update(&mut coordinator, 2, &message("first", "First reply.", true));
    let current = take(&mut coordinator);
    coordinator.command(Command::Lock { locked: true }, 3);
    assert_eq!(
        coordinator.command(Command::Valid { id: id(&current) }, 3),
        true
    );
    update(
        &mut coordinator,
        3,
        &message("locked", "Reply while locked.", true),
    );
    assert_eq!(
        coordinator.command(Command::Completed { id: id(&current) }, 4),
        true
    );
    let locked = take(&mut coordinator);
    assert_eq!(locked["text"], "Reply while locked.");
    assert_eq!(
        coordinator.command(Command::Completed { id: id(&locked) }, 5),
        true
    );
    coordinator.command(Command::Lock { locked: false }, 6);
    update(
        &mut coordinator,
        4,
        &message("locked", "Reply while locked.", true),
    );
    assert!(take(&mut coordinator).is_null());
}

#[test]
fn opting_in_while_locked_does_not_replay_suppressed_updates_and_opt_out_stops_playback() {
    let mut coordinator = coordinator(AgentTranscriptKind::Codex);
    coordinator.command(Command::Lock { locked: true }, 1);
    update(&mut coordinator, 2, &message("muted", "Stay silent.", true));
    coordinator.command(Command::ReadWhileLocked { enabled: true }, 2);
    assert!(take(&mut coordinator).is_null());
    update(
        &mut coordinator,
        3,
        &message("fresh", "Fresh locked reply.", true),
    );
    let current = take(&mut coordinator);
    assert_eq!(current["text"], "Debug tab: Fresh locked reply.");
    update(
        &mut coordinator,
        4,
        &message("waiting", "Discard waiting reply.", true),
    );
    coordinator.command(Command::ReadWhileLocked { enabled: false }, 4);
    assert_eq!(
        coordinator.command(Command::Valid { id: id(&current) }, 4),
        false
    );
    assert!(take(&mut coordinator).is_null());
    coordinator.command(Command::Lock { locked: false }, 5);
    assert!(take(&mut coordinator).is_null());
    assert_eq!(
        coordinator.command(Command::Completed { id: id(&current) }, 6),
        false
    );
}

#[test]
fn pause_lock_disable_and_native_stop_suppress_existing_content_on_resume() {
    for control in ["pause", "lock", "disable", "stop"] {
        let mut coordinator = coordinator(AgentTranscriptKind::Codex);
        update(&mut coordinator, 2, &message("first", "First reply.", true));
        let current = take(&mut coordinator);
        let command = match control {
            "pause" => Command::Pause { paused: true },
            "lock" => Command::Lock { locked: true },
            "disable" => Command::Enable { enabled: false },
            _ => Command::Ended {
                id: id(&current),
                reason: EndReason::Stopped,
                failed: false,
            },
        };
        coordinator.command(command, 3);
        update(&mut coordinator, 3, &message("muted", "Stay silent.", true));
        assert!(take(&mut coordinator).is_null());
        // A React remount cannot undo explicit native Stop.
        coordinator.command(Command::Enable { enabled: true }, 4);
        if control == "stop" {
            assert!(take(&mut coordinator).is_null());
            coordinator.command(Command::Enable { enabled: false }, 4);
            coordinator.command(Command::Enable { enabled: true }, 4);
        }
        coordinator.command(Command::Pause { paused: false }, 4);
        coordinator.command(Command::Lock { locked: false }, 4);
        update(&mut coordinator, 4, &message("muted", "Stay silent.", true));
        assert!(take(&mut coordinator).is_null());
        update(&mut coordinator, 5, &message("fresh", "Fresh reply.", true));
        assert_eq!(take(&mut coordinator)["text"], "Debug tab: Fresh reply.");
        assert_eq!(
            coordinator.command(Command::Completed { id: id(&current) }, 6),
            false
        );
    }
}

#[test]
fn late_completion_and_old_epoch_cannot_finish_or_replace_new_audio() {
    let mut coordinator = coordinator(AgentTranscriptKind::Codex);
    update(&mut coordinator, 2, &message("first", "Old reply.", true));
    let old = take(&mut coordinator);
    coordinator.source_replaced("one", 2, 3);
    coordinator.accept(
        "one",
        2,
        3,
        AgentTranscriptStatus::Live,
        [&message("first", "Replacement history.", true)].into_iter(),
        true,
        3,
    );
    coordinator.accept(
        "one",
        2,
        4,
        AgentTranscriptStatus::Live,
        [&message("new", "Replacement reply.", true)].into_iter(),
        false,
        4,
    );
    let current = take(&mut coordinator);
    assert_eq!(current["text"], "Debug tab: Replacement reply.");
    assert_ne!(id(&old), id(&current));
    coordinator.source_replaced("one", 1, 100);
    coordinator.source_replaced("one", 2, 3);
    coordinator.accept(
        "one",
        1,
        100,
        AgentTranscriptStatus::Live,
        [&message("stale", "Never speak.", true)].into_iter(),
        false,
        5,
    );
    assert_eq!(
        coordinator.command(Command::Completed { id: id(&old) }, 5),
        false
    );
    assert!(take(&mut coordinator).is_null());
    assert_eq!(
        coordinator.command(Command::Completed { id: id(&current) }, 6),
        true
    );
    assert!(take(&mut coordinator).is_null());
}

fn accept_snapshot(
    coordinator: &mut Coordinator,
    epoch: u64,
    revision: u64,
    status: AgentTranscriptStatus,
    messages: &[AgentTranscriptMessage],
) {
    let reset = coordinator.needs_baseline("one", epoch, status);
    coordinator.accept(
        "one",
        epoch,
        revision,
        status,
        messages.iter(),
        reset,
        revision,
    );
}

#[test]
fn transient_failures_preserve_live_admitted_chunks_and_questions_for_every_agent() {
    for agent in AGENTS {
        for start_before_failure in [false, true] {
            let mut coordinator = coordinator(agent);
            let reply = "A long live response continues here. ".repeat(20);
            let mut question = message("question", "", true);
            question.parts = vec![AgentTranscriptPart::Notice {
                id: "question-part".into(),
                level: crate::AgentNoticeLevel::Info,
                text: String::new(),
                summary: None,
                timestamp_ms: None,
                questions: vec![AgentQuestion {
                    header: None,
                    question: "Continue?".into(),
                    options: vec![],
                    multiple: false,
                }],
            }];
            let history = [message("reply", &reply, true), question];
            update(&mut coordinator, 2, &history[0]);
            update(&mut coordinator, 3, &history[1]);
            let mut spoken = Vec::new();
            let active = start_before_failure.then(|| take(&mut coordinator));

            // Failed discovery/read and multiple retry epochs retain authority.
            for (epoch, revision, status) in [
                (1, 4, AgentTranscriptStatus::Stale),
                (2, 5, AgentTranscriptStatus::Stale),
                (2, 6, AgentTranscriptStatus::Unavailable),
                (3, 7, AgentTranscriptStatus::Error),
            ] {
                accept_snapshot(&mut coordinator, epoch, revision, status, &history);
                if let Some(active) = &active {
                    assert_eq!(
                        coordinator.command(Command::Valid { id: id(active) }, 8),
                        true
                    );
                }
            }
            if let Some(active) = active {
                spoken.push(active["text"].as_str().unwrap().to_owned());
                assert_eq!(
                    coordinator.command(Command::Completed { id: id(&active) }, 8),
                    true
                );
            }
            // The local queue drains while remote reads are still unavailable.
            loop {
                let next = take(&mut coordinator);
                if next.is_null() {
                    break;
                }
                spoken.push(next["text"].as_str().unwrap().to_owned());
                assert_eq!(
                    coordinator.command(Command::Completed { id: id(&next) }, 10),
                    true
                );
            }
            assert_eq!(
                spoken.join(" "),
                format!("Debug tab: {} Continue?", reply.trim())
            );
            // An incomplete recovery snapshot must not erase established
            // admission cursors for messages it happens to omit.
            let recovered = [message("catch-up", "Silent reconnect catch-up.", true)];
            accept_snapshot(
                &mut coordinator,
                3,
                8,
                AgentTranscriptStatus::Live,
                &recovered,
            );
            assert!(take(&mut coordinator).is_null());
            // Late reads cannot re-admit old text after the retry epoch advances.
            accept_snapshot(
                &mut coordinator,
                2,
                100,
                AgentTranscriptStatus::Live,
                &history,
            );
            assert!(take(&mut coordinator).is_null());
            accept_snapshot(
                &mut coordinator,
                3,
                9,
                AgentTranscriptStatus::Live,
                &history,
            );
            assert!(take(&mut coordinator).is_null());
            accept_snapshot(
                &mut coordinator,
                3,
                10,
                AgentTranscriptStatus::Live,
                &[message("fresh", "Fresh reply.", true)],
            );
            assert_eq!(take(&mut coordinator)["text"], "Fresh reply.");
        }
    }
}

#[test]
fn recovery_baselines_preserve_queued_audio_and_suppress_unadmitted_streaming_tails() {
    for agent in AGENTS {
        let mut coordinator = coordinator(agent);
        update(
            &mut coordinator,
            2,
            &message("queued", "Locally admitted.", true),
        );
        let current = take(&mut coordinator);
        let mut history = vec![
            message("queued", "Locally admitted.", true),
            message(
                "catch-up",
                "Received during recovery without punctuation",
                false,
            ),
        ];
        accept_snapshot(
            &mut coordinator,
            2,
            3,
            AgentTranscriptStatus::Stale,
            &history,
        );
        accept_snapshot(
            &mut coordinator,
            2,
            4,
            AgentTranscriptStatus::Live,
            &history,
        );
        assert_eq!(
            coordinator.command(Command::Valid { id: id(&current) }, 5),
            true
        );
        assert_eq!(
            coordinator.command(Command::Completed { id: id(&current) }, 5),
            true
        );
        history[1] = message(
            "catch-up",
            "Received during recovery without punctuation. Fresh continuation.",
            true,
        );
        accept_snapshot(
            &mut coordinator,
            2,
            5,
            AgentTranscriptStatus::Live,
            &history,
        );
        assert_eq!(take(&mut coordinator)["text"], ". Fresh continuation.");
    }
}

#[test]
fn cached_history_and_failed_initial_binding_never_create_a_speech_backlog() {
    for agent in AGENTS {
        let mut coordinator = coordinator(agent);
        let cached = [message("cache", "Cached final response.", true)];
        coordinator.accept(
            "one",
            1,
            2,
            AgentTranscriptStatus::Stale,
            cached.iter(),
            true,
            2,
        );
        for (epoch, revision, status) in [
            (1, 3, AgentTranscriptStatus::Unavailable),
            (2, 4, AgentTranscriptStatus::Stale),
            (2, 5, AgentTranscriptStatus::Live),
        ] {
            accept_snapshot(&mut coordinator, epoch, revision, status, &cached);
            assert!(take(&mut coordinator).is_null());
        }
        accept_snapshot(&mut coordinator, 2, 6, AgentTranscriptStatus::Live, &cached);
        assert!(take(&mut coordinator).is_null());
    }
}

#[test]
fn cancellation_policies_still_invalidate_admitted_speech_during_read_failures() {
    for agent in AGENTS {
        for control in [
            "pause", "lock", "disable", "stop", "call", "replace", "close",
        ] {
            let mut coordinator = coordinator(agent);
            update(&mut coordinator, 2, &message("first", "First reply.", true));
            let current = take(&mut coordinator);
            update(
                &mut coordinator,
                3,
                &message("waiting", "Waiting reply.", true),
            );
            accept_snapshot(&mut coordinator, 2, 4, AgentTranscriptStatus::Stale, &[]);
            match control {
                "pause" => {
                    coordinator.command(Command::Pause { paused: true }, 5);
                }
                "lock" => {
                    coordinator.command(Command::Lock { locked: true }, 5);
                }
                "disable" => {
                    coordinator.command(Command::Enable { enabled: false }, 5);
                }
                "stop" => {
                    coordinator.command(
                        Command::Ended {
                            id: id(&current),
                            reason: EndReason::Stopped,
                            failed: false,
                        },
                        5,
                    );
                }
                "call" => {
                    coordinator.voice_calls = 1;
                    coordinator.queue.clear_pending();
                }
                "replace" => {
                    coordinator.source_replaced("one", 3, 5);
                }
                "close" => {
                    accept_snapshot(&mut coordinator, 2, 5, AgentTranscriptStatus::Closed, &[]);
                }
                _ => unreachable!(),
            }
            assert_eq!(
                coordinator.command(Command::Valid { id: id(&current) }, 6),
                false
            );
            assert_eq!(
                coordinator.command(Command::Completed { id: id(&current) }, 6),
                false
            );
            assert!(take(&mut coordinator).is_null());
        }
    }
}

#[test]
fn opted_in_lock_policy_survives_transcript_read_failures() {
    let mut coordinator = coordinator(AgentTranscriptKind::Codex);
    coordinator.command(Command::ReadWhileLocked { enabled: true }, 0);
    update(&mut coordinator, 2, &message("first", "First reply.", true));
    let current = take(&mut coordinator);
    update(
        &mut coordinator,
        3,
        &message("waiting", "Waiting reply.", true),
    );
    coordinator.command(Command::Lock { locked: true }, 4);
    accept_snapshot(&mut coordinator, 2, 4, AgentTranscriptStatus::Stale, &[]);
    assert_eq!(
        coordinator.command(Command::Completed { id: id(&current) }, 5),
        true
    );
    assert_eq!(take(&mut coordinator)["text"], "Waiting reply.");
}

#[test]
fn replacement_and_reconnect_baseline_all_history_before_accepting_later_edits() {
    for (epoch, previous_status) in [
        (2, AgentTranscriptStatus::Live),
        (1, AgentTranscriptStatus::Stale),
    ] {
        let mut coordinator = coordinator(AgentTranscriptKind::Codex);
        coordinator.sources.get_mut("one").unwrap().status = previous_status;
        let history = [
            message("historical-a", "Old first response.", true),
            message("historical-b", "Old second response.", true),
            message("live", "Catch-up.", false),
        ];
        // The transcript integration supplies a complete borrowed baseline at
        // generation/live boundaries, and changed messages at ordinary revisions.
        let baseline = coordinator.needs_baseline("one", epoch, AgentTranscriptStatus::Live);
        let messages = if baseline {
            history.as_slice()
        } else {
            &history[2..]
        };
        coordinator.accept(
            "one",
            epoch,
            2,
            AgentTranscriptStatus::Live,
            messages.iter(),
            baseline,
            2,
        );
        coordinator.accept(
            "one",
            epoch,
            3,
            AgentTranscriptStatus::Live,
            [&message(
                "historical-b",
                "Edited historical response.",
                true,
            )]
            .into_iter(),
            false,
            3,
        );
        assert!(take(&mut coordinator).is_null());
        coordinator.accept(
            "one",
            epoch,
            4,
            AgentTranscriptStatus::Live,
            [&message("fresh", "Fresh reply.", true)].into_iter(),
            false,
            4,
        );
        assert_eq!(take(&mut coordinator)["text"], "Debug tab: Fresh reply.");
    }
}

#[test]
fn closing_cancels_speech_and_reopening_preserves_attribution_without_replay() {
    let mut coordinator = coordinator(AgentTranscriptKind::Codex);
    update(
        &mut coordinator,
        2,
        &message("reply", "Current reply.", true),
    );
    let old = take(&mut coordinator);
    coordinator.accept(
        "one",
        1,
        3,
        AgentTranscriptStatus::Closed,
        [].into_iter(),
        false,
        3,
    );
    assert_eq!(
        coordinator.command(Command::Valid { id: id(&old) }, 3),
        false
    );
    assert_eq!(
        coordinator.command(Command::Completed { id: id(&old) }, 3),
        false
    );
    let reset = coordinator.needs_baseline("one", 2, AgentTranscriptStatus::Live);
    coordinator.accept(
        "one",
        2,
        4,
        AgentTranscriptStatus::Live,
        [&message("reply", "Current reply.", true)].into_iter(),
        reset,
        4,
    );
    assert!(take(&mut coordinator).is_null());
    coordinator.accept(
        "one",
        2,
        5,
        AgentTranscriptStatus::Live,
        [&message("fresh", "Fresh reply.", true)].into_iter(),
        false,
        5,
    );
    let next = take(&mut coordinator);
    assert_eq!(next["text"], "Debug tab: Fresh reply.");
    assert_eq!(next["hostId"], "host");
    assert_eq!(next["paneId"], "pane");
}

#[test]
fn engine_failures_and_interruptions_flush_backlog_without_disabling_future_replies() {
    for (reason, failed) in [
        (EndReason::Stopped, true),
        (EndReason::Interrupted, false),
        (EndReason::Replaced, false),
        (EndReason::Busy, false),
    ] {
        let mut coordinator = coordinator(AgentTranscriptKind::Claude);
        update(
            &mut coordinator,
            2,
            &message("first", "Interrupted reply.", true),
        );
        let old = take(&mut coordinator);
        update(
            &mut coordinator,
            3,
            &message("waiting", "Discard backlog.", true),
        );
        coordinator.command(
            Command::Ended {
                id: id(&old),
                reason,
                failed,
            },
            4,
        );
        assert!(take(&mut coordinator).is_null());
        update(&mut coordinator, 4, &message("fresh", "Fresh reply.", true));
        assert_eq!(take(&mut coordinator)["text"], "Debug tab: Fresh reply.");
    }
}

#[test]
fn single_agent_input_cancellation_recovers_in_either_pause_order_without_replay() {
    for cancel_first in [false, true] {
        let mut coordinator = coordinator(AgentTranscriptKind::Codex);
        update(&mut coordinator, 2, &message("first", "First reply.", true));
        let current = take(&mut coordinator);
        let cancel = serde_json::from_value::<Command>(json!({
            "action": "ended", "id": id(&current), "reason": "replaced", "failed": false,
        }))
        .unwrap();
        if cancel_first {
            coordinator.command(cancel, 3);
            coordinator.command(Command::Pause { paused: true }, 3);
        } else {
            coordinator.command(Command::Pause { paused: true }, 3);
            coordinator.command(cancel, 3);
        }
        update(
            &mut coordinator,
            3,
            &message("muted", "Input-time reply.", true),
        );
        coordinator.command(Command::Pause { paused: false }, 4);
        // Presentation reattachment must neither toggle nor replay history.
        coordinator.command(Command::Enable { enabled: true }, 4);
        update(
            &mut coordinator,
            4,
            &message("muted", "Input-time reply.", true),
        );
        assert!(take(&mut coordinator).is_null());
        update(&mut coordinator, 5, &message("fresh", "Fresh reply.", true));
        let fresh = take(&mut coordinator);
        assert_eq!(fresh["text"], "Debug tab: Fresh reply.");
        coordinator.command(
            Command::Ended {
                id: id(&current),
                reason: EndReason::Stopped,
                failed: false,
            },
            6,
        );
        assert_eq!(
            coordinator.command(Command::Valid { id: id(&fresh) }, 6),
            true
        );
        coordinator.command(Command::Completed { id: id(&fresh) }, 6);
        update(&mut coordinator, 6, &message("fresh", "Fresh reply.", true));
        assert!(take(&mut coordinator).is_null());
    }
}

#[test]
fn legacy_global_stop_before_pause_reproduces_single_agent_silence_until_toggle() {
    // The old native internal stop and deliberate user Stop were identical.
    // Keep this behavior for user Stop; internal stops must send Replaced.
    let mut coordinator = coordinator(AgentTranscriptKind::Codex);
    update(&mut coordinator, 2, &message("first", "First reply.", true));
    let current = take(&mut coordinator);
    coordinator.command(
        Command::Ended {
            id: id(&current),
            reason: EndReason::Stopped,
            failed: false,
        },
        3,
    );
    coordinator.command(Command::Pause { paused: true }, 4);
    coordinator.command(Command::Lock { locked: true }, 4);
    coordinator.command(Command::Pause { paused: false }, 5);
    coordinator.command(Command::Lock { locked: false }, 5);
    coordinator.command(Command::Enable { enabled: true }, 5);
    update(
        &mut coordinator,
        3,
        &message("suppressed", "Stay silent.", true),
    );
    assert!(take(&mut coordinator).is_null());
    coordinator.command(Command::Enable { enabled: false }, 6);
    coordinator.command(Command::Enable { enabled: true }, 6);
    update(
        &mut coordinator,
        4,
        &message("suppressed", "Stay silent.", true),
    );
    assert!(take(&mut coordinator).is_null());
    update(&mut coordinator, 5, &message("fresh", "Fresh reply.", true));
    assert_eq!(take(&mut coordinator)["text"], "Debug tab: Fresh reply.");
}

#[test]
fn shake_skips_the_started_update_and_native_timer_resumes_other_work() {
    let mut coordinator = coordinator(AgentTranscriptKind::Codex);
    update(
        &mut coordinator,
        2,
        &message("current", "Beginning.", false),
    );
    let current = take(&mut coordinator);
    update(
        &mut coordinator,
        3,
        &message("other", "Waiting update.", true),
    );
    coordinator.command(
        Command::Ended {
            id: id(&current),
            reason: EndReason::Shake,
            failed: false,
        },
        20,
    );
    update(
        &mut coordinator,
        4,
        &message("current", "Beginning. Skipped continuation.", true),
    );
    assert!(
        coordinator
            .command(Command::Take, 20 + SHAKE_PAUSE_MS - 1)
            .is_null()
    );
    let next = coordinator.command(Command::Take, 20 + SHAKE_PAUSE_MS);
    assert_eq!(next["text"], "Waiting update.");
    assert_eq!(
        coordinator.command(Command::Completed { id: id(&current) }, 2_000),
        false
    );
    assert_eq!(
        coordinator.command(Command::Completed { id: id(&next) }, 2_000),
        true
    );
    assert!(coordinator.command(Command::Take, 2_000).is_null());
}

#[test]
fn native_metadata_commands_require_a_current_binding_and_use_its_canonical_pane() {
    let mut coordinator = coordinator(AgentTranscriptKind::Codex);
    coordinator.sources.get_mut("one").unwrap().bindings.insert(
        "terminal".into(),
        Binding {
            token: "current-binding".into(),
            pane: "current-pane".into(),
        },
    );
    for token in ["current-binding", "old-binding"] {
        let command = serde_json::from_value::<Command>(json!({"action": "bind", "bindingToken": token,
            "hostId": "display-host", "tabName": if token == "current-binding" { "Current" } else { "Stale" }})).unwrap();
        coordinator.command(command, 1);
    }
    update(&mut coordinator, 2, &message("new", "Fresh reply.", true));
    let next = take(&mut coordinator);
    assert_eq!(next["text"], "Current tab: Fresh reply.");
    assert_eq!(next["hostId"], "display-host");
    assert_eq!(next["paneId"], "current-pane");
}

#[test]
fn question_tools_speak_options_while_waiting_and_tool_internals_stay_private() {
    let mut coordinator = coordinator(AgentTranscriptKind::Claude);
    let mut response = message("question", "", false);
    response.parts = vec![AgentTranscriptPart::Tool {
        id: "ask".into(),
        call_id: "call".into(),
        tool: "AskUserQuestion".into(),
        timestamp_ms: None,
        state: AgentToolState {
            viewed_images: Vec::new(),
            status: AgentToolStatus::Running,
            input: Vec::new(),
            input_json: None,
            output: Some("private tool output".into()),
            error: None,
            title: None,
            started_at_ms: None,
            completed_at_ms: None,
            exit_code: None,
            duration_ms: None,
            files: Vec::new(),
            diagnostics: Vec::new(),
            loaded: Vec::new(),
            questions: vec![AgentQuestion {
                header: None,
                question: "Which path?".into(),
                multiple: false,
                options: vec![
                    AgentQuestionOption {
                        label: "Left".into(),
                        description: None,
                    },
                    AgentQuestionOption {
                        label: "Right".into(),
                        description: None,
                    },
                ],
            }],
        },
    }];
    update(&mut coordinator, 2, &response);
    let speech = take(&mut coordinator);
    let text = speech["text"].as_str().unwrap_or_default();
    assert!(text.contains("Which path?"));
    assert!(text.contains("Left or Right"));
    assert!(!text.contains("private"));
}

#[test]
fn manual_input_and_call_blockers_preserve_fresh_only_automatic_baselines() {
    use crate::manual_speech::Command as Manual;
    let mut coordinator = coordinator(AgentTranscriptKind::Codex);
    let start = |token: &str| {
        serde_json::from_value(json!({
            "action": "manual-start", "token": token, "label": "Selected", "agent": "Codex",
            "hostId": "host", "paneId": "pane", "bindingToken": "binding",
            "messages": [{ "id": "selected", "assistant": true, "completed": true,
                "prose": [{ "Text": { "id": "part", "text": "Selected response" } }] }]
        }))
        .expect("manual intent")
    };
    coordinator.accept(
        "one",
        1,
        1,
        AgentTranscriptStatus::Live,
        [&message("history", "History", true)].into_iter(),
        true,
        1,
    );
    let first = coordinator.manual_command(start("first"));
    let first_id = first["state"]["id"].as_u64().expect("identity");
    assert!(
        coordinator.allowed(),
        "waiting for admission must not cut the previous automatic unit"
    );
    coordinator.manual_command(Manual::ManualReady { id: first_id });
    assert!(!coordinator.allowed());
    coordinator.accept(
        "one",
        1,
        2,
        AgentTranscriptStatus::Live,
        [&message("during-manual", "Do not replay", true)].into_iter(),
        false,
        2,
    );
    coordinator.manual_command(Manual::Input { active: true });
    coordinator.manual_command(Manual::ManualEnded {
        id: first_id,
        reason: crate::manual_speech::EndReason::Stopped,
        error: None,
    });
    assert!(
        !coordinator.allowed(),
        "ending an old reader cannot release input suppression"
    );
    coordinator.voice_calls = 1;
    coordinator.manual_command(Manual::Input { active: false });
    assert!(
        !coordinator.allowed(),
        "releasing input cannot release call suppression"
    );
    coordinator.voice_calls = 0;
    assert!(coordinator.allowed());
    assert!(
        take(&mut coordinator).is_null(),
        "muted history must not replay"
    );
    let next = coordinator.manual_command(start("next"));
    let next_id = next["state"]["id"].as_u64().expect("identity");
    coordinator.manual_command(Manual::ManualReady { id: next_id });
    coordinator.manual_command(Manual::ManualStop {
        token: "first".into(),
    });
    assert!(
        !coordinator.allowed(),
        "old stop cannot release a newer manual reader"
    );
    coordinator.manual_command(Manual::ManualCompleted {
        id: next_id,
        chunk: 1,
    });
    assert!(coordinator.allowed());
    coordinator.accept(
        "one",
        1,
        3,
        AgentTranscriptStatus::Live,
        [&message("fresh", "Fresh reply", true)].into_iter(),
        false,
        3,
    );
    assert_eq!(take(&mut coordinator)["text"], "Debug tab: Fresh reply");
}
