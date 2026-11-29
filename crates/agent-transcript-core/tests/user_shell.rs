//! Same command recorded with Codex 0.170.0, Claude Code 2.1.312 and OpenCode 2.3.0.
//! The fixtures omit unrelated settings, messages and local paths.
use agent_transcript_core::{
    AgentMessageRole, AgentTranscriptKind, AgentTranscriptPart, OpenCodeV2History,
    OpenCodeV2Snapshot, OpenCodeV2Sync, SessionCore, SourceRecords, decode_cached_transcript,
};
use serde_json::{Value, json};
use std::fmt::Write as _;

const COMMAND: &str = "printf 'whip-direct-shell-replay\\n'; exit 7";
const CODEX_ID: &str = "01a224ca-f307-7913-aa63-94156e3ce0c9";
const CODEX: &str = include_str!("fixtures/codex/user-shell.jsonl");
const CLAUDE_ID: &str = "1648db5b-fc59-4a00-ac19-914cdbea9479";
const CLAUDE: &str = include_str!("fixtures/claude/user-shell.jsonl");

fn check_result(core: &SessionCore, exit: Option<i64>) {
    let state = core.state();
    let [prompt, result] = &state.messages[..] else {
        panic!("expected one command and one result")
    };
    assert_eq!(prompt.role, AgentMessageRole::User);
    assert!(
        matches!(&prompt.parts[..], [AgentTranscriptPart::Text { text, .. }] if text == &format!("!{COMMAND}"))
    );
    assert_eq!(result.parent_id.as_ref(), Some(&prompt.id));
    assert!(
        matches!(&result.parts[..], [AgentTranscriptPart::Tool { state, .. }]
        if state.exit_code == exit && state.output.as_deref() == Some("whip-direct-shell-replay\n"))
    );
    assert_eq!(state.turns.len(), 1);
    assert_eq!(
        state.turns[0].assistant_message_ids.as_slice(),
        std::slice::from_ref(&result.id)
    );
    let offline =
        decode_cached_transcript(state.agent, &state.session_id, &core.cache_blob().unwrap())
            .unwrap();
    assert_eq!(offline.messages, state.messages);
    assert_eq!(offline.turns, state.turns);
}

fn replay(agent: AgentTranscriptKind, id: &str, input: &str) -> SessionCore {
    let mut core = SessionCore::new(agent, id);
    let generation = core
        .bind_source("/session".into(), "1:2".into(), input.len() as u64)
        .unwrap()
        .source_generation;
    for bytes in input.as_bytes().chunks(83) {
        core.ingest(SourceRecords::Jsonl { generation, bytes })
            .unwrap();
    }
    core
}

#[test]
fn direct_commands_replay_once_with_the_recorded_output_and_exit_code() {
    check_result(
        &replay(AgentTranscriptKind::Codex, CODEX_ID, CODEX),
        Some(7),
    );
    // Legacy Codex sessions can contain only the contextual command record.
    let legacy = CODEX.replace(
        "\"history_mode\":\"paginated\"",
        "\"history_mode\":\"legacy\"",
    );
    check_result(
        &replay(AgentTranscriptKind::Codex, CODEX_ID, &legacy),
        Some(7),
    );
    check_result(
        &replay(AgentTranscriptKind::Claude, CLAUDE_ID, CLAUDE),
        None,
    );

    let mut core = SessionCore::new(AgentTranscriptKind::OpenCode, "session");
    let shell: Value =
        serde_json::from_str(include_str!("fixtures/opencode/user-shell-v2.json")).unwrap();
    let info = json!({"id":"session"});
    let mut running = shell.clone();
    running["status"] = json!("running");
    running["time"].as_object_mut().unwrap().remove("completed");
    running.as_object_mut().unwrap().remove("exit");
    running.as_object_mut().unwrap().remove("output");
    core.ingest(SourceRecords::Projected(OpenCodeV2Sync::Full {
        snapshot: OpenCodeV2Snapshot {
            info: info.clone(),
            messages: vec![running],
        },
        sequence: Some(1),
    }))
    .unwrap();
    let history = OpenCodeV2History {
        sequence: 2,
        message_ids: vec![shell["id"].as_str().unwrap().into()],
    };
    core.ingest(SourceRecords::Projected(OpenCodeV2Sync::Changes {
        info: info.clone(),
        history: history.clone(),
        messages: vec![shell],
    }))
    .unwrap();
    check_result(&core, Some(7));
    core.ingest(SourceRecords::Projected(OpenCodeV2Sync::Changes {
        info: info.clone(),
        history,
        messages: vec![],
    }))
    .unwrap();
    check_result(&core, Some(7));
    core.ingest(SourceRecords::Projected(OpenCodeV2Sync::Changes {
        info,
        history: OpenCodeV2History {
            sequence: 3,
            message_ids: vec![],
        },
        messages: vec![],
    }))
    .unwrap();
    assert!(core.state().messages.is_empty());
}

#[test]
fn legacy_codex_combines_execution_events_and_the_context_record() {
    let mut lines = CODEX
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect::<Vec<_>>();
    lines[0]["payload"]["history_mode"] = json!("legacy");
    let item = lines[2]["payload"]["item"].clone();
    let mut end = item.clone();
    end["type"] = json!("exec_command_end");
    end["call_id"] = item["id"].clone();
    let mut begin = end.clone();
    begin["type"] = json!("exec_command_begin");
    begin.as_object_mut().unwrap().remove("exit_code");
    begin.as_object_mut().unwrap().remove("aggregated_output");
    let mut wire = String::new();
    for value in [
        &lines[0],
        &lines[1],
        &json!({"type":"event_msg","payload":begin}),
        &json!({"type":"event_msg","payload":end}),
        &lines[3],
        &lines[4],
    ] {
        writeln!(wire, "{value}").unwrap();
    }
    check_result(
        &replay(AgentTranscriptKind::Codex, CODEX_ID, &wire),
        Some(7),
    );
}
