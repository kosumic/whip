use agent_transcript_core::{
    AgentScalarValue, AgentToolState, AgentToolStatus, AgentTranscriptKind, AgentTranscriptPart,
    AgentTranscriptState, AgyLog, AgySessionCore, DELEGATION_TOOL, OpenCodeV2History,
    OpenCodeV2Snapshot, OpenCodeV2Sync, SessionCore, SourceRecords, decode_cached_transcript,
};
use serde_json::{Value, json};
use std::fmt::Write as _;

#[test]
#[ignore = "requires a parent Claude Code JSONL with completed background subagents"]
fn recorded_claude_background_delegations() {
    let path = std::path::PathBuf::from(std::env::var_os("WHIP_CLAUDE_SUBAGENT_TRACE").unwrap());
    let id = path.file_stem().unwrap().to_str().unwrap();
    let data = std::fs::read(&path).unwrap();
    let mut core = SessionCore::new(AgentTranscriptKind::Claude, id);
    let generation = core
        .bind_source("trace.jsonl".into(), "local".into(), data.len() as u64)
        .unwrap()
        .source_generation;
    core.ingest(SourceRecords::Jsonl {
        generation,
        bytes: &data,
    })
    .unwrap();
    let state = checked(&core);
    assert!(
        cards(&state)
            .iter()
            .any(|(_, s)| has(s, "outcome", "completed")
                && s.output.is_some()
                && s.input.iter().any(|f| f.key == "child_id"))
    );
}

fn replay(agent: AgentTranscriptKind, records: &[Value]) -> AgentTranscriptState {
    let mut bytes = String::new();
    for record in records {
        writeln!(bytes, "{record}").unwrap();
    }
    let mut core = SessionCore::new(agent, "parent");
    let generation = core
        .bind_source("/parent".into(), "file".into(), bytes.len() as u64)
        .unwrap()
        .source_generation;
    core.ingest(SourceRecords::Jsonl {
        generation,
        bytes: bytes.as_bytes(),
    })
    .unwrap();
    checked(&core)
}

fn checked(core: &SessionCore) -> AgentTranscriptState {
    let state = core.state();
    let offline =
        decode_cached_transcript(state.agent, &state.session_id, &core.cache_blob().unwrap())
            .unwrap();
    assert_eq!(offline.messages, state.messages);
    assert_eq!(offline.turns, state.turns);
    state
}

fn cards(state: &AgentTranscriptState) -> Vec<(&str, &AgentToolState)> {
    state
        .messages
        .iter()
        .flat_map(|m| &m.parts)
        .filter_map(|p| match p {
            AgentTranscriptPart::Tool {
                id, tool, state, ..
            } if tool == DELEGATION_TOOL => Some((id.as_str(), state)),
            _ => None,
        })
        .collect()
}

fn has(state: &AgentToolState, key: &str, text: &str) -> bool {
    state.input.iter().any(|f| {
        f.key == key && matches!(&f.value,AgentScalarValue::String{value} if value == text)
    })
}

#[test]
fn codex_parallel_children_update_the_original_cards_across_turns() {
    for mode in ["legacy", "paginated"] {
        let event = |p: Value| json!({"type":"event_msg","payload":p});
        let response = |p: Value| json!({"type":"response_item","payload":p});
        let mut records = vec![
            json!({"type":"session_meta","payload":{"id":"parent","history_mode":mode}}),
            event(json!({"type":"task_started","turn_id":"one"})),
            response(
                json!({"type":"message","role":"user","content":[{"type":"input_text","text":"start review"}]}),
            ),
        ];
        for (call, child, task) in [
            ("first", "a", "review docs"),
            ("second", "b", "review tests"),
        ] {
            records.push(response(json!({"type":"function_call","call_id":call,"name":"spawn_agent","arguments":json!({"message":task}).to_string()})));
            records.push(event(json!({"type":"item_completed","turn_id":"one","item":{"id":call,"type":"CollabAgentToolCall","tool":"spawn_agent","status":"completed","receiver_thread_ids":[child],"agents_states":{(child):"running"}}})));
            records.push(response(json!({"type":"function_call_output","call_id":call,"output":json!({"agent_id":child}).to_string()})));
        }
        let before = replay(AgentTranscriptKind::Codex, &records);
        assert_eq!(cards(&before).len(), 2);
        assert!(
            cards(&before)
                .iter()
                .all(|(_, s)| s.status == AgentToolStatus::Running && s.output.is_none())
        );
        records.extend([event(json!({"type":"task_complete","turn_id":"one"})),event(json!({"type":"task_started","turn_id":"two"})),
            response(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"continue"}]})),
            event(json!({"type":"collab_agent_interaction_end","call_id":"f","receiver_thread_id":"a","prompt":"also check links","status":"running"})),
            event(json!({"type":"collab_waiting_end","call_id":"wait","statuses":{"b":{"errored":"test failure"},"a":{"completed":"links checked"}}})),
        ]);
        let after = replay(AgentTranscriptKind::Codex, &records);
        let c = cards(&after);
        assert_eq!(c.len(), 2);
        assert!(
            has(c[0].1, "assignment", "review docs") && has(c[0].1, "followup", "also check links")
        );
        assert_eq!(c[0].1.output.as_deref(), Some("links checked"));
        assert_eq!(c[1].1.error.as_deref(), Some("test failure"));
        let owner = |s: &AgentTranscriptState| {
            s.messages
                .iter()
                .find(|m| m.parts.iter().any(|p| p.id() == c[0].0))
                .unwrap()
                .id
                .clone()
        };
        assert_eq!(owner(&before), owner(&after));
        records.push(event(json!({"type":"thread_rolled_back","num_turns":1})));
        let reverted = replay(AgentTranscriptKind::Codex, &records);
        assert_eq!(cards(&reverted), cards(&before));
    }
}

#[test]
fn claude_background_launch_and_delivered_task_notification() {
    let mut rows = vec![
        json!({"type":"user","uuid":"u","parentUuid":null,"message":{"role":"user","content":"review"}}),
        json!({"type":"assistant","uuid":"a","parentUuid":"u","message":{"role":"assistant","content":[{"type":"tool_use","id":"call","name":"Agent","input":{"prompt":"review docs","subagent_type":"reviewer","run_in_background":true}}]}}),
        json!({"type":"user","uuid":"r","parentUuid":"a","toolUseResult":{"status":"async_launched","agentId":"child"},"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"call","content":"launched"}]}}),
    ];
    let before = replay(AgentTranscriptKind::Claude, &rows);
    assert_eq!(cards(&before)[0].1.status, AgentToolStatus::Running);
    rows.push(json!({"type":"attachment","uuid":"n","parentUuid":"r","attachment":{"type":"queued_command","origin":{"kind":"task-notification"},"prompt":"<task-notification>\n<task-id>child</task-id>\n<tool-use-id>call</tool-use-id>\n<status>completed</status>\n<summary>done</summary>\n<result>Reviewed docs</result>\n</task-notification>"}}));
    let after = replay(AgentTranscriptKind::Claude, &rows);
    assert_eq!(cards(&after)[0].1.output.as_deref(), Some("Reviewed docs"));
    assert!(has(cards(&after)[0].1, "agent", "reviewer"));
    assert_eq!(before.turns.len(), after.turns.len());
}

#[test]
fn opencode_background_report_survives_incremental_sync_and_rollback() {
    let mut core = SessionCore::new(AgentTranscriptKind::OpenCode, "parent");
    let info = json!({"id":"parent"});
    let spawn = json!({"id":"a","type":"assistant","content":[{"id":"s","type":"tool","name":"subagent","state":{"status":"completed","input":{"agent":"reviewer","prompt":"review docs"},"metadata":{"sessionID":"child","status":"running"},"content":[{"type":"text","text":"launched"}]}}]});
    core.ingest(SourceRecords::Projected(OpenCodeV2Sync::Full {
        snapshot: OpenCodeV2Snapshot {
            info: info.clone(),
            messages: vec![spawn],
        },
        sequence: Some(1),
    }))
    .unwrap();
    assert_eq!(cards(&checked(&core))[0].1.status, AgentToolStatus::Running);
    let report = json!({"id":"n","type":"synthetic","metadata":{"source":"subagent","state":"completed","childID":"child"},"text":"<subagent sessionID=\"child\" state=\"completed\">\nReviewed docs\n</subagent>"});
    for (sequence, ids, rows, want) in [
        (2, vec!["a", "n"], vec![report], Some("Reviewed docs")),
        (3, vec!["a"], vec![], None),
    ] {
        core.ingest(SourceRecords::Projected(OpenCodeV2Sync::Changes {
            info: info.clone(),
            history: OpenCodeV2History {
                sequence,
                message_ids: ids.into_iter().map(str::to_owned).collect(),
            },
            messages: rows,
        }))
        .unwrap();
        let state = checked(&core);
        assert_eq!(state.messages.len(), 1);
        assert_eq!(cards(&state)[0].1.output.as_deref(), want);
        let blob = core.cache_blob().unwrap();
        core = SessionCore::new(AgentTranscriptKind::OpenCode, "parent");
        core.restore_cache(&blob).unwrap();
    }
}

#[test]
fn pi_parallel_extension_results_stay_with_each_assignment() {
    let rows = [
        json!({"type":"session","id":"parent","version":3}),
        json!({"type":"message","id":"a","message":{"role":"assistant","content":[{"type":"toolCall","id":"s","name":"subagent","arguments":{"tasks":[{"agent":"reader","task":"read docs"},{"agent":"tester","task":"run tests"}]}}]}}),
        json!({"type":"message","id":"r","parentId":"a","message":{"role":"toolResult","toolCallId":"s","toolName":"subagent","content":[{"type":"text","text":"batch done"}],"details":{"results":[{"agent":"reader","task":"read docs","exitCode":0,"messages":[{"role":"assistant","content":[{"type":"text","text":"docs checked"}]}]},{"agent":"tester","task":"run tests","exitCode":1,"stderr":"tests failed"}]}}}),
    ];
    let before = replay(AgentTranscriptKind::Pi, &rows[..2]);
    let after = replay(AgentTranscriptKind::Pi, &rows);
    let c = cards(&after);
    assert_eq!(c.len(), 2);
    assert_eq!(cards(&before)[1].0, c[1].0);
    assert!(has(c[1].1, "assignment", "run tests"));
    assert_eq!(c[0].1.output.as_deref(), Some("docs checked"));
    assert_eq!(c[1].1.error.as_deref(), Some("tests failed"));
}

#[test]
fn agy_recorded_spawn_and_child_reply_share_one_card() {
    // agy 1.5.12 parent capture. The local path, IDs and user prompt are anonymized.
    let records = include_str!("fixtures/agy/subagent.jsonl");
    let mut log = AgyLog::default();
    let mut core = AgySessionCore::new("parent");
    for (index, line) in records.lines().enumerate() {
        log.ingest(format!("{line}\n").as_bytes()).unwrap();
        if index == 2 {
            core.publish_logs(&AgyLog::default(), &log, false);
            let state = core.state();
            let child = cards(&state)[0].1;
            assert_eq!(child.status, AgentToolStatus::Running);
            assert!(child.output.is_none());
        }
    }
    core.publish_logs(&AgyLog::default(), &log, true);
    let state = core.state();
    let projected = cards(&state);
    assert_eq!(projected.len(), 1);
    let child = projected[0].1;
    assert!(has(child, "agent", "Reply Responder"));
    assert!(has(
        child,
        "child_id",
        "11111111-2222-4333-8444-555555555555"
    ));
    assert!(has(child, "child_reply", "ORCHID"));
    assert!(child.completed_at_ms.is_none());
    let offline = decode_cached_transcript(
        AgentTranscriptKind::Agy,
        "parent",
        &core.cache_blob().unwrap(),
    )
    .unwrap();
    assert_eq!(offline.messages, state.messages);
}

#[test]
fn agy_late_cancellation_and_missing_result_keep_the_assignments() {
    let calls = ["check docs", "check tests"]
        .map(|task| json!({"name":"invoke_subagent","args":{"Task":task}}));
    let rows = [
        json!({"step_index":0,"type":"PLANNER_RESPONSE","source":"MODEL","tool_calls":calls}),
        json!({"step_index":1,"type":"INVOKE_SUBAGENT","status":"RUNNING","content":"Tool is running as a background task with task id: worker"}),
        json!({"step_index":3,"type":"USER_INPUT","content":"continue"}),
        json!({"step_index":4,"type":"SYSTEM_MESSAGE","content":"[Message] sender=worker content=Task id \"worker\" was canceled with result: stopped"}),
    ];
    let mut log = AgyLog::default();
    for row in rows {
        log.ingest(format!("{row}\n").as_bytes()).unwrap();
    }
    let mut core = AgySessionCore::new("parent");
    core.publish_logs(&AgyLog::default(), &log, false);
    let state = core.state();
    let c = cards(&state);
    assert_eq!(c.len(), 2);
    assert!(has(c[0].1, "outcome", "cancelled") && has(c[0].1, "child_id", "worker"));
    assert!(has(c[1].1, "assignment", "check tests") && c[1].1.output.is_none());
    assert_eq!(
        decode_cached_transcript(
            AgentTranscriptKind::Agy,
            "parent",
            &core.cache_blob().unwrap()
        )
        .unwrap()
        .messages,
        state.messages
    );
}

#[test]
fn codex_activity_and_notification_share_the_spawn_identity() {
    let event = |p: Value| json!({"type":"event_msg","payload":p});
    let response = |p: Value| json!({"type":"response_item","payload":p});
    let mut rows = vec![
        json!({"type":"session_meta","payload":{"id":"parent","history_mode":"paginated"}}),
        event(json!({"type":"task_started","turn_id":"t"})),
        event(
            json!({"type":"item_completed","turn_id":"t","item":{"type":"SubAgentActivity","id":"s","kind":"started","agent_thread_id":"thread","agent_path":"/root/check"}}),
        ),
        response(
            json!({"type":"function_call","call_id":"wait","name":"wait","arguments":"{\"ids\":[\"thread\"]}"}),
        ),
        response(
            json!({"type":"function_call_output","call_id":"wait","output":"{\"timed_out\":true,\"status\":{}}"}),
        ),
    ];
    let before = replay(AgentTranscriptKind::Codex, &rows);
    let pending = cards(&before);
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].1.status, AgentToolStatus::Running);
    assert!(has(pending[0].1, "wait", "timed_out"));
    let text = "<subagent_notification>\n{\"agent_path\":\"/root/check\",\"status\":{\"completed\":\"Files verified\"}}\n</subagent_notification>";
    rows.push(response(
        json!({"type":"message","role":"user","content":[{"type":"input_text","text":text}]}),
    ));
    let after = replay(AgentTranscriptKind::Codex, &rows);
    assert_eq!(after.messages.len(), before.messages.len());
    assert_eq!(cards(&after)[0].1.output.as_deref(), Some("Files verified"));
}
