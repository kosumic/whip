use serde_json::json;

use super::*;
use crate::MAX_TRANSCRIPT_LINE_BYTES;
use crate::agent_transcript::{AgentField, AgentScalarValue, AgentTranscriptDelta};
type ClaudeCheckpoint = super::super::file_session::JsonlCheckpoint<ClaudeTranscriptAdapter>;

const SESSION: &str = "11111111-1111-4111-8111-111111111111";
const FIXTURE: &[u8] = include_bytes!("../../../tests/fixtures/claude/main.jsonl");

#[test]
fn session_title_prefers_custom_and_updates_or_clears_without_chat_messages() {
    let mut core = ClaudeSessionCore::new(SESSION);
    let source = core.bind_source("/transcript".into(), "1:2".into(), 0);
    for (kind, field, title, expected) in [
        (
            "ai-title",
            "aiTitle",
            " Generated\n title ",
            Some("Generated title"),
        ),
        ("custom-title", "customTitle", "My title", Some("My title")),
        (
            "ai-title",
            "aiTitle",
            "New generated title",
            Some("My title"),
        ),
        (
            "custom-title",
            "customTitle",
            " \t ",
            Some("New generated title"),
        ),
        ("ai-title", "aiTitle", "", None),
    ] {
        core.ingest(
            source.source_generation,
            &line(json!({
                "sessionId": SESSION, "type": kind, (field): title,
            })),
        )
        .unwrap();
        assert_eq!(core.state().info.unwrap().title.as_deref(), expected);
    }
}

#[test]
fn split_response_usage_is_deduplicated_and_survives_checkpoint_and_branch_change() {
    let mut first = assistant("a", "u", json!([{"type":"text", "text":"Checking."}]));
    first["message"]["id"] = json!("api-response");
    first["message"]["model"] = json!("claude-test");
    first["message"]["output_config"] = json!({"effort":"medium"});
    first["message"]["usage"] =
        json!({"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":20});
    let mut last = assistant("b", "a", json!([{"type":"text", "text":"Done."}]));
    last["message"] = json!({"id":"api-response", "model":"claude-test", "stop_reason":"end_turn", "usage":{"input_tokens":10,"output_tokens":8,"cache_read_input_tokens":20}, "content":[{"type":"text","text":"Done."}]});
    let bytes = [
        line(user("u", None, json!("Check"))),
        line(first),
        line(last),
    ]
    .concat();
    let core = parse(&bytes);
    let details = core.state().turns[0].details.clone().unwrap();
    assert_eq!(details.usage.unwrap().total, Some(38));
    assert_eq!(details.model.as_deref(), Some("claude-test"));
    assert_eq!(details.reasoning_effort.as_deref(), Some("medium"));
    assert_eq!(details.provider, None);
    assert_eq!(details.outcome, Some(AgentTurnOutcome::Completed));
    let mut restored = ClaudeSessionCore::new(SESSION);
    restored.restore_cache(&core.cache_blob().unwrap()).unwrap();
    assert_eq!(restored.state().turns, core.state().turns);
    restored.adapter.accept(
        &assistant(
            "alternate",
            "u",
            json!([{"type":"text", "text":"Alternate branch."}]),
        ),
        bytes.len() as u64 + 1,
    );
    assert_eq!(
        restored.state().turns[0]
            .details
            .as_ref()
            .and_then(|details| details.usage.as_ref()),
        None
    );
}

#[test]
fn old_claude_checkpoint_preserves_offline_history_and_replays_for_new_metadata() {
    let core = parse(FIXTURE);
    let mut cache: Value = serde_json::from_slice(&core.cache_blob().unwrap()).unwrap();
    for version in 2..CACHE_VERSION {
        cache["schema_version"] = json!(version);
        let mut restored = ClaudeSessionCore::new(SESSION);
        assert_eq!(
            restored
                .restore_cache(&serde_json::to_vec(&cache).unwrap())
                .unwrap()
                .messages,
            core.state().messages
        );
        let binding =
            restored.bind_source("/transcript".into(), "1:2".into(), FIXTURE.len() as u64);
        assert!(binding.rebuilt);
        assert_eq!(binding.start_offset, 0);
    }
}

#[test]
fn redacted_only_responses_retain_usage_and_outcome_without_visible_content() {
    let mut response = assistant(
        "a",
        "u",
        json!([{"type":"redacted_thinking","data":"hidden"}]),
    );
    response["message"]["usage"] = json!({"input_tokens":10,"output_tokens":5});
    response["message"]["stop_reason"] = json!("end_turn");
    let state = parse(&[line(user("u", None, json!("Think"))), line(response)].concat()).state();
    assert!(state.messages[1].parts.is_empty());
    let details = state.turns[0].details.as_ref().unwrap();
    assert_eq!(details.usage.as_ref().unwrap().total, Some(15));
    assert_eq!(details.outcome, Some(AgentTurnOutcome::Completed));
}

#[test]
fn api_error_end_turn_does_not_report_success() {
    let mut previous = assistant("a", "u", json!([{"type":"text","text":"Working"}]));
    previous["message"]["model"] = json!("claude-test");
    previous["message"]["usage"] = json!({"input_tokens":10,"output_tokens":5});
    let mut response = assistant("b", "a", json!([{"type":"text","text":"API failure"}]));
    response["isApiErrorMessage"] = json!(true);
    response["message"]["stop_reason"] = json!("end_turn");
    response["message"]["model"] = json!("<synthetic>");
    response["message"]["usage"] = json!({"input_tokens":0,"output_tokens":0});
    let state = parse(
        &[
            line(user("u", None, json!("Check"))),
            line(previous),
            line(response),
        ]
        .concat(),
    )
    .state();
    assert_eq!(state.turns[0].status, AgentTurnStatus::Error);
    assert_eq!(
        state.turns[0].details.as_ref().unwrap().outcome,
        Some(AgentTurnOutcome::Failed)
    );
    let details = state.turns[0].details.as_ref().unwrap();
    assert_eq!(details.model.as_deref(), Some("claude-test"));
    assert_eq!(details.usage.as_ref().unwrap().total, Some(15));
}

fn line(value: Value) -> Vec<u8> {
    format!("{value}\n").into_bytes()
}
fn user(id: &str, parent: Option<&str>, content: Value) -> Value {
    json!({"type":"user", "uuid":id, "parentUuid":parent, "sessionId":SESSION, "timestamp":"2026-09-29T12:00:00Z", "message":{"role":"user","content":content}})
}
fn assistant(id: &str, parent: &str, content: Value) -> Value {
    json!({"type":"assistant", "uuid":id, "parentUuid":parent, "sessionId":SESSION, "timestamp":"2026-09-29T12:00:01Z", "message":{"role":"assistant","content":content,"stop_reason":null}})
}
fn parse(bytes: &[u8]) -> ClaudeSessionCore {
    let mut core = ClaudeSessionCore::new(SESSION);
    let binding = core.bind_source("/transcript".into(), "1:2".into(), bytes.len() as u64);
    core.ingest(binding.source_generation, bytes).unwrap();
    core
}
fn tools(state: &AgentTranscriptState) -> Vec<(&str, &AgentToolState)> {
    state
        .messages
        .iter()
        .flat_map(|message| &message.parts)
        .filter_map(|part| match part {
            AgentTranscriptPart::Tool { call_id, state, .. } => Some((call_id.as_str(), state)),
            _ => None,
        })
        .collect()
}
fn ids(state: &AgentTranscriptState) -> Vec<&str> {
    state.messages.iter().map(|m| m.id.as_str()).collect()
}
fn tool_prefix() -> Vec<u8> {
    [line(user("u",None,json!("Run checks"))), line(assistant("a","u",json!([
        {"type":"text","text":"Checking now."},
        {"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"cargo test","timeout":1000,"background":false}}
    ])))].concat()
}
fn result(content: Value, error: bool) -> Value {
    user(
        "r",
        Some("a"),
        json!([{"type":"tool_result","tool_use_id":"toolu_1","content":content,"is_error":error}]),
    )
}

#[test]
fn uploaded_image_survives_claude_history_and_checkpoint_restore() {
    let bytes = line(user(
        "u",
        None,
        json!("Describe /home/me/.whip/uploads/cat.png"),
    ));
    let core = parse(&bytes);
    let parts = &core.state().messages[0].parts;
    assert!(matches!(&parts[0], AgentTranscriptPart::Text { text, .. } if text == "Describe"));
    assert!(
        matches!(&parts[1], AgentTranscriptPart::Image { source, .. } if source.ends_with("cat.png"))
    );
    let mut restored = ClaudeSessionCore::new(SESSION);
    restored.restore_cache(&core.cache_blob().unwrap()).unwrap();
    assert_eq!(restored.state().messages, core.state().messages);
}

#[test]
fn realistic_history_projects_one_turn_and_reconciles_tools() {
    let state = parse(FIXTURE).state();
    assert_eq!(state.agent, AgentTranscriptKind::Claude);
    assert_eq!(state.status, AgentTranscriptStatus::Live);
    assert_eq!(
        ids(&state),
        [
            "user-1",
            "thinking-1",
            "assistant-1",
            "assistant-2",
            "assistant-3"
        ]
    );
    assert_eq!(state.turns.len(), 1);
    assert_eq!(state.turns[0].assistant_message_ids.len(), 4);
    assert_eq!(state.turns[0].status, AgentTurnStatus::Idle);
    assert_eq!(
        state.info.as_ref().unwrap().title.as_deref(),
        Some("Greeting build check")
    );
    assert_eq!(
        state.info.as_ref().unwrap().directory.as_deref(),
        Some("/work/whip")
    );
    let tools = tools(&state);
    assert_eq!(tools.len(), 2);
    assert_eq!(tools[0].1.output.as_deref(), Some("All tests passed"));
    assert_eq!(tools[0].1.exit_code, Some(0));
    assert_eq!(tools[0].1.status, AgentToolStatus::Completed);
    assert!(tools[0].1.completed_at_ms.is_some());
    assert_eq!(tools[1].1.output.as_deref(), Some("Updated greeting."));
    assert_eq!(tools[1].1.files[0].additions, 1);
    assert_eq!(tools[1].1.files[0].deletions, 1);
    assert_eq!(state.turns[0].diffs.len(), 1);
    assert_eq!(state.messages[1].parts.len(), 1);
    assert!(
        matches!(&state.messages[1].parts[0],AgentTranscriptPart::Reasoning {text,..} if text == "I will inspect the build output.")
    );
    assert_eq!(state.messages[3].parts.len(), 3);
}

#[test]
fn user_and_assistant_strings_and_text_arrays() {
    for content in [
        json!("Hello"),
        json!([{"type":"text","text":"Hello"}]),
        json!(["Hello"]),
    ] {
        let state = parse(
            &[
                line(user("u", None, content)),
                line(assistant(
                    "a",
                    "u",
                    json!([{"type":"text","text":"Hi"},{"type":"text","text":"there"}]),
                )),
            ]
            .concat(),
        )
        .state();
        assert_eq!(ids(&state), ["u", "a"]);
        assert_eq!(state.messages[0].role, AgentMessageRole::User);
        assert_eq!(state.messages[1].role, AgentMessageRole::Assistant);
        assert_eq!(state.messages[1].parts.len(), 2);
        assert!(state.messages[1].completed_at_ms.is_some());
    }
}

#[test]
fn cached_question_tools_gain_a_read_only_summary_from_their_recorded_input() {
    let core = parse(&[
        line(user("u", None, json!("Choose a database"))),
        line(assistant("a", "u", json!([{
            "type":"tool_use", "id":"question", "name":"AskUserQuestion", "input":{
                "questions":[{"question":"Which database?", "options":[{"label":"SQLite", "description":"Local storage"}]}]
            }
        }]))),
    ].concat());
    let mut cached: ClaudeCheckpoint = serde_json::from_slice(&core.cache_blob().unwrap()).unwrap();
    for node in &mut cached.adapter.nodes {
        if let Some(message) = &mut node.message {
            for part in &mut message.parts {
                if let AgentTranscriptPart::Tool { state, .. } = part {
                    state.input.retain(|field| field.key != "question_summary");
                    state.questions.clear();
                }
            }
        }
    }
    let mut restored = ClaudeSessionCore::new(SESSION);
    let state = restored
        .restore_cache(&serde_json::to_vec(&cached).unwrap())
        .unwrap();
    assert!(tools(&state)[0].1.input.contains(&AgentField {
        key: "question_summary".into(),
        value: AgentScalarValue::String {
            value: "Which database?\n• SQLite: Local storage".into()
        },
    }));
    assert_eq!(tools(&state)[0].1.questions[0].options[0].label, "SQLite");
}

#[test]
fn tool_use_is_running_with_stable_identity_and_input() {
    let state = parse(&tool_prefix()).state();
    let part = &state.messages[1].parts[1];
    let AgentTranscriptPart::Tool {
        id,
        call_id,
        tool,
        state: tool_state,
        ..
    } = part
    else {
        panic!("expected tool");
    };
    assert_eq!(id, "claude-tool:toolu_1");
    assert_eq!(call_id, "toolu_1");
    assert_eq!(tool, "Bash");
    assert_eq!(tool_state.status, AgentToolStatus::Running);
    assert!(tool_state.input.iter().any(|field| field.key == "command"
        && field.value
            == AgentScalarValue::String {
                value: "cargo test".into()
            }));
    assert_eq!(state.turns[0].status, AgentTurnStatus::Working);
}

#[test]
fn string_array_and_structured_results_never_create_user_bubbles() {
    for content in [
        json!("done"),
        json!([{"type":"text","text":"done"},{"type":"image","source":{"data":"secret-base64"}}]),
        json!({"content":[{"type":"text","text":"done"}],"source":{"data":"secret-base64"}}),
    ] {
        let state = parse(&[tool_prefix(), line(result(content, false))].concat()).state();
        assert_eq!(ids(&state), ["u", "a"]);
        assert_eq!(tools(&state)[0].1.output.as_deref(), Some("done"));
        assert_eq!(tools(&state)[0].1.status, AgentToolStatus::Completed);
    }
}

#[test]
fn tool_errors_exit_status_and_interruption() {
    for (rich, is_error, expected) in [
        (json!(null), true, AgentTurnStatus::Error),
        (
            json!({"stdout":"failed","stderr":"bad command","exitCode":2}),
            false,
            AgentTurnStatus::Error,
        ),
        (
            json!({"interrupted":true}),
            false,
            AgentTurnStatus::Interrupted,
        ),
    ] {
        let mut record = result(json!("failure"), is_error);
        record["toolUseResult"] = rich;
        let state = parse(&[tool_prefix(), line(record)].concat()).state();
        assert_eq!(tools(&state)[0].1.status, AgentToolStatus::Error);
        assert!(tools(&state)[0].1.error.is_some());
        assert_eq!(state.turns[0].status, expected);
    }
}

#[test]
fn unknown_records_and_content_and_meta_prompts_are_not_bubbles() {
    let mut meta = user("meta", Some("u"), json!("internal prompt"));
    meta["isMeta"] = json!(true);
    let bytes=[line(user("u",None,json!("Hi"))),line(meta),line(json!({"type":"future-event","uuid":"bridge","parentUuid":"meta","payload":"do not display"})),line(assistant("a","bridge",json!([{"type":"future-block","text":"ignore"},{"type":"redacted_thinking","data":"secret"},{"type":"text","text":"Hello"}])))].concat();
    let state = parse(&bytes).state();
    assert_eq!(ids(&state), ["u", "a"]);
    assert_eq!(state.messages[1].parts.len(), 1);
}

fn queued_command(id: &str, parent: &str, prompt: Value) -> Value {
    json!({
        "type":"attachment", "uuid":id, "parentUuid":parent,
        "sessionId":SESSION, "isSidechain":false,
        "timestamp":"2026-09-29T12:00:02Z",
        "attachment":{
            "type":"queued_command", "prompt":prompt,
            "source_uuid":"command-1", "delivery_id":"delivery-1",
            "commandMode":"prompt", "origin":{"kind":"human"}, "humanTurn":true
        },
        "rendered":[{"content":"<system-reminder>Internal delivery wrapper</system-reminder>"}],
        "renderedRole":"system"
    })
}

#[test]
fn delivered_mid_turn_steer_is_shown_once_with_tools_and_survives_resume() {
    const PROMPT: &str = "local disk is full. Do things on savior";
    let prefix = [
        tool_prefix(),
        line(json!({
            "type":"queue-operation", "operation":"enqueue",
            "sessionId":SESSION, "content":PROMPT
        })),
        line(result(json!("checks passed"), false)),
        line(json!({
            "type":"queue-operation", "operation":"remove",
            "sessionId":SESSION, "content":PROMPT, "reason":"absorbed_mid_turn",
            "commandUuid":"command-1", "deliveryId":"delivery-1"
        })),
    ]
    .concat();
    assert_eq!(ids(&parse(&prefix).state()), ["u", "a"]);
    let delivery = line(queued_command("steer", "r", json!(PROMPT)));
    let suffix = [
        line(json!({
            "type":"attachment", "uuid":"metadata", "parentUuid":"steer",
            "attachment":{"type":"edited_text_file", "content":"internal"}
        })),
        line(json!({"type":"last-prompt", "sessionId":SESSION, "leafUuid":"metadata"})),
        line(assistant(
            "reply",
            "metadata",
            json!([{"type":"text","text":"I’ll use savior."}]),
        )),
    ]
    .concat();
    let bytes = [prefix.clone(), delivery.clone(), suffix].concat();
    let expected = parse(&bytes).state();
    assert_eq!(ids(&expected), ["u", "a", "steer", "reply"]);
    let steer = &expected.messages[2];
    assert_eq!(steer.role, AgentMessageRole::User);
    assert_eq!(steer.created_at_ms, Some(1_790_683_202_000));
    assert!(matches!(&steer.parts[..], [AgentTranscriptPart::Text { text, .. }] if text == PROMPT));
    assert_eq!(expected.messages[3].parent_id.as_deref(), Some("steer"));
    assert_eq!(expected.turns.len(), 2);
    assert_eq!(
        tools(&expected)[0].1.output.as_deref(),
        Some("checks passed")
    );
    assert_eq!(tools(&expected)[0].1.status, AgentToolStatus::Completed);

    let mut live = parse(&prefix);
    let update = live
        .ingest(live.source_generation(), &delivery)
        .unwrap()
        .update
        .unwrap();
    assert!(update.deltas.iter().any(|delta| matches!(
        delta, AgentTranscriptDelta::MessageUpserted { index:2, message } if message.id == "steer"
    )));
    assert_eq!(
        live.state().turns.last().unwrap().status,
        AgentTurnStatus::Working
    );
    for chunk_size in [1, 97, bytes.len()] {
        let mut core = ClaudeSessionCore::new(SESSION);
        let binding = core.bind_source("/transcript".into(), "1:2".into(), bytes.len() as u64);
        for chunk in bytes.chunks(chunk_size) {
            core.ingest(binding.source_generation, chunk).unwrap();
        }
        assert_eq!(core.state().messages, expected.messages);
        assert_eq!(core.state().turns, expected.turns);
    }
    // Restore before and after delivery, including a partially received row.
    for offset in [prefix.len(), prefix.len() + delivery.len()] {
        let mut core = ClaudeSessionCore::new(SESSION);
        let binding = core.bind_source("/transcript".into(), "1:2".into(), bytes.len() as u64);
        core.ingest(binding.source_generation, &bytes[..offset + 7])
            .unwrap();
        let mut restored = ClaudeSessionCore::new(SESSION);
        restored.restore_cache(&core.cache_blob().unwrap()).unwrap();
        let binding = restored.bind_source("/transcript".into(), "1:2".into(), bytes.len() as u64);
        assert_eq!(binding.start_offset, offset as u64);
        restored
            .ingest(binding.source_generation, &bytes[offset..])
            .unwrap();
        assert_eq!(restored.state().messages, expected.messages);
        assert_eq!(restored.state().turns, expected.turns);
    }
}

#[test]
fn queued_commands_respect_branches_and_do_not_expose_sidechain_or_empty_prompts() {
    let prefix = [
        line(user("u", None, json!("Check"))),
        line(queued_command("steer", "u", json!("Use savior"))),
        line(assistant("old", "steer", json!("Old branch"))),
    ]
    .concat();
    let state = parse(&[prefix, line(assistant("new", "u", json!("New branch")))].concat()).state();
    assert_eq!(ids(&state), ["u", "new"]);
    for prompt in [
        Value::Null,
        json!(" \n "),
        json!({"unknown":"hidden"}),
        json!("private"),
    ] {
        let mut attachment = queued_command("hidden", "u", prompt.clone());
        attachment["isSidechain"] = json!(prompt == "private");
        let state = parse(
            &[
                line(user("u", None, json!("Check"))),
                line(attachment),
                line(assistant("a", "hidden", json!("Answer"))),
            ]
            .concat(),
        )
        .state();
        assert_eq!(ids(&state), ["u", "a"]);
    }
}

#[test]
fn ancestry_orders_late_parents_and_selects_latest_branch() {
    let bytes = [
        line(assistant(
            "child",
            "parent",
            json!([{"type":"text","text":"child"}]),
        )),
        line(user("u", None, json!("Hi"))),
        line(assistant(
            "parent",
            "u",
            json!([{"type":"text","text":"parent"}]),
        )),
    ]
    .concat();
    assert_eq!(ids(&parse(&bytes).state()), ["u", "parent", "child"]);
    let bytes = [
        bytes,
        line(user("replacement", Some("u"), json!("Try again"))),
        line(assistant(
            "new",
            "replacement",
            json!([{"type":"text","text":"new branch"}]),
        )),
    ]
    .concat();
    assert_eq!(ids(&parse(&bytes).state()), ["u", "replacement", "new"]);
    let bytes = [
        bytes,
        line(json!({"type":"progress", "uuid":"tail-progress", "parentUuid":"new"})),
    ]
    .concat();
    assert_eq!(ids(&parse(&bytes).state()), ["u", "replacement", "new"]);
}

#[test]
fn broken_missing_and_cyclic_parents_fall_back_without_losing_chat() {
    for parent in [json!("missing"), json!(42), json!("a")] {
        let mut a = assistant("a", "u", json!([{"type":"text","text":"answer"}]));
        a["parentUuid"] = parent;
        assert_eq!(
            ids(&parse(&[line(user("u", None, json!("Hi"))), line(a)].concat()).state()),
            ["u", "a"]
        );
    }
}

#[test]
fn sidechain_nodes_preserve_links_without_exposing_subagent_content() {
    let mut side = assistant("side", "u", json!([{"type":"text","text":"private"}]));
    side["isSidechain"] = json!(true);
    let bytes = [
        line(user("u", None, json!("Hi"))),
        line(side),
        line(assistant(
            "a",
            "side",
            json!([{"type":"text","text":"main"}]),
        )),
    ]
    .concat();
    assert_eq!(ids(&parse(&bytes).state()), ["u", "a"]);
}

#[test]
fn last_prompt_can_select_a_known_branch_but_unknown_leaf_is_ignored() {
    let bytes = [
        line(user("u", None, json!("Hi"))),
        line(assistant("a", "u", json!("first"))),
        line(assistant("b", "u", json!("second"))),
    ]
    .concat();
    for (leaf, expected) in [("a", "a"), ("unknown", "b")] {
        let all = [
            bytes.clone(),
            line(json!({"type":"last-prompt","sessionId":SESSION,"leafUuid":leaf})),
        ]
        .concat();
        assert_eq!(ids(&parse(&all).state()), ["u", expected]);
    }
}

fn compact_boundary(id: &str, parent: Option<&str>) -> Value {
    json!({
        "type":"system", "subtype":"compact_boundary", "uuid":id,
        "parentUuid":null, "logicalParentUuid":parent, "sessionId":SESSION,
    })
}

fn compact_summary(id: &str, parent: &str) -> Value {
    let mut record = user(id, Some(parent), json!("Private context summary"));
    record["isCompactSummary"] = json!(true);
    record
}

#[test]
fn compaction_preserves_the_selected_branch_and_attaches_its_summary_once() {
    for logical_parent in [None, Some("a"), Some("future-preserved-tail")] {
        let bytes = [
            line(user("u", None, json!("Check"))),
            line(assistant("a", "u", json!("Selected answer"))),
            line(assistant("abandoned", "u", json!("Abandoned answer"))),
            line(json!({"type":"last-prompt", "leafUuid":"a"})),
            line(compact_boundary("boundary", logical_parent)),
            line(compact_summary("summary", "boundary")),
            line(assistant("continued", "summary", json!("Continued answer"))),
        ]
        .concat();
        let state = parse(&bytes).state();
        assert_eq!(ids(&state), ["u", "a", "boundary", "continued"]);
        assert!(matches!(state.messages[2].parts.as_slice(),
            [AgentTranscriptPart::Notice { summary: Some(text), .. }] if text == "Private context summary"));
        assert_eq!(state.turns.len(), 1);
    }
}

#[test]
fn compacted_preserved_suffix_keeps_history_tools_and_checkpoint_ancestry() {
    // Preserved messages can be written for the first time after compaction,
    // or replayed under a summary with their existing UUIDs during a live tail.
    for replay in [false, true] {
        let mut preserved = assistant(
            "a",
            "old",
            json!([
                {"type":"text","text":"Checking now."},
                {"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"cargo test"}}
            ]),
        );
        let mut records = vec![
            line(user("u", None, json!("Check"))),
            line(assistant("old", "u", json!("Before compaction"))),
        ];
        if replay {
            records.push(line(preserved.clone()));
            records.push(line(result(json!("done"), false)));
        }
        preserved["parentUuid"] = json!("summary");
        records.extend([
            line(compact_boundary("boundary", Some("r"))),
            line(compact_summary("summary", "boundary")),
            line(preserved),
            line(result(json!("done"), false)),
            line(assistant("next", "r", json!("Verified"))),
            line(compact_boundary("boundary-2", Some("next"))),
            line(compact_summary("summary-2", "boundary-2")),
            line(assistant("final", "summary-2", json!("Still here"))),
        ]);
        let bytes = records.concat();
        let expected = parse(&bytes).state();
        assert_eq!(
            ids(&expected),
            ["u", "old", "boundary", "a", "next", "boundary-2", "final"]
        );
        assert_eq!(tools(&expected)[0].1.status, AgentToolStatus::Completed);
        for offset in records.iter().scan(0, |offset, record| {
            *offset += record.len();
            Some(*offset)
        }) {
            let core = parse(&bytes[..offset]);
            let mut restored = ClaudeSessionCore::new(SESSION);
            restored.restore_cache(&core.cache_blob().unwrap()).unwrap();
            let binding =
                restored.bind_source("/transcript".into(), "1:2".into(), bytes.len() as u64);
            assert!(!binding.rebuilt);
            assert_eq!(binding.start_offset, offset as u64);
            restored
                .ingest(binding.source_generation, &bytes[offset..])
                .unwrap();
            assert_eq!(restored.state().messages, expected.messages);
            assert_eq!(restored.state().turns, expected.turns);
        }
    }
}

#[test]
fn claude_boundary_keeps_its_id_as_the_active_summary_arrives_or_changes_branch() {
    let mut core = parse(
        &[
            line(user("u", None, json!("Check"))),
            line(compact_boundary("b", Some("u"))),
        ]
        .concat(),
    );
    let state = core.state();
    let [
        AgentTranscriptPart::Notice {
            id, summary: None, ..
        },
    ] = state.messages.last().unwrap().parts.as_slice()
    else {
        panic!("plain notice")
    };
    let generation = core.source_generation();
    core.ingest(generation, &line(assistant("a", "b", json!("Continuing"))))
        .unwrap();
    for (child, text) in [("s1", "First"), ("s2", "Other branch")] {
        let mut record = compact_summary(child, "a");
        record["message"]["content"] = json!([{"type":"text","text":text}]);
        core.ingest(generation, &line(record)).unwrap();
        let next = core.state();
        assert_eq!(ids(&next), ["u", "b", "a"]);
        assert!(matches!(next.messages[1].parts.as_slice(),
            [AgentTranscriptPart::Notice { id: next_id, summary: Some(body), .. }] if next_id == id && body == text));
    }
}

#[test]
fn ordinary_new_roots_do_not_join_unrelated_history() {
    let mut replacement = user("replacement", None, json!("New root"));
    replacement["logicalParentUuid"] = json!("a");
    let bytes = [
        line(user("u", None, json!("Original"))),
        line(assistant("a", "u", json!("Original answer"))),
        line(replacement),
    ]
    .concat();
    assert_eq!(ids(&parse(&bytes).state()), ["replacement"]);
}

#[test]
fn mismatched_session_and_sidechain_title_cannot_poison_main_state() {
    let mut wrong = user("wrong", None, json!("wrong"));
    wrong["sessionId"] = json!("another-session");
    let state = parse(
        &[
            FIXTURE.to_vec(),
            line(wrong),
            line(json!({"type":"custom-title","customTitle":"wrong","isSidechain":true})),
        ]
        .concat(),
    )
    .state();
    assert_eq!(state.messages.len(), 5);
    assert_eq!(
        state.info.unwrap().title.as_deref(),
        Some("Greeting build check")
    );
}

#[test]
fn chunk_boundaries_partial_utf8_and_append_are_semantically_irrelevant() {
    let expected = parse(FIXTURE).state();
    for chunk_size in [1, 7, 97, 1024] {
        let mut core = ClaudeSessionCore::new(SESSION);
        let b = core.bind_source("/transcript".into(), "1:2".into(), FIXTURE.len() as u64);
        for chunk in FIXTURE.chunks(chunk_size) {
            core.ingest(b.source_generation, chunk).unwrap();
        }
        assert_eq!(core.state().messages, expected.messages);
        assert_eq!(core.state().turns, expected.turns);
    }
    let mut core = parse(&tool_prefix());
    let generation = core.source_generation();
    let record = line(result(json!("done ✓"), false));
    let before = core.committable_offset();
    core.ingest(generation, &record[..record.len() - 1])
        .unwrap();
    assert_eq!(core.committable_offset(), before);
    let update = core.ingest(generation, b"\n").unwrap().update.unwrap();
    assert!(
        update
            .deltas
            .iter()
            .any(|d| matches!(d, AgentTranscriptDelta::MessageUpserted { index: 1, .. }))
    );
    assert!(
        !update
            .deltas
            .iter()
            .any(|d| matches!(d, AgentTranscriptDelta::Reset { .. }))
    );
    assert_eq!(tools(&core.state())[0].1.status, AgentToolStatus::Completed);
}

#[test]
fn cache_restores_byte_offset_and_unfinished_tools_without_historical_replay() {
    let prefix = tool_prefix();
    let suffix = line(result(json!("done"), false));
    let mut core = parse(&prefix);
    core.ingest(core.source_generation(), &suffix[..13])
        .unwrap();
    let blob = core.cache_blob().unwrap();
    assert_eq!(core.committed_offset(), 0);
    assert!(core.confirm_cache(core.source_generation(), prefix.len() as u64));
    let mut restored = ClaudeSessionCore::new(SESSION);
    assert_eq!(
        restored.restore_cache(&blob).unwrap().status,
        AgentTranscriptStatus::Loading
    );
    let b = restored.bind_source(
        "/transcript".into(),
        "1:2".into(),
        (prefix.len() + suffix.len()) as u64,
    );
    assert_eq!(b.start_offset, prefix.len() as u64);
    assert!(!b.rebuilt);
    restored.ingest(b.source_generation, &suffix).unwrap();
    let all = parse(&[prefix, suffix].concat()).state();
    assert_eq!(restored.state().messages, all.messages);
    assert_eq!(restored.state().turns, all.turns);
    assert!(
        ClaudeSessionCore::new("other")
            .restore_cache(&blob)
            .is_err()
    );
    let mut corrupt: Value = serde_json::from_slice(&blob).unwrap();
    corrupt["offset"] = json!(1);
    assert!(
        ClaudeSessionCore::new(SESSION)
            .restore_cache(&serde_json::to_vec(&corrupt).unwrap())
            .is_err()
    );
}

#[test]
fn reconnect_drops_partial_tail_and_rejects_old_generation_and_confirmation() {
    let mut core = parse(&tool_prefix());
    let old = core.source_generation();
    let offset = core.committable_offset();
    core.ingest(old, b"{\"type\":").unwrap();
    core.mark_stale_update("offline");
    assert_eq!(core.state().status, AgentTranscriptStatus::Stale);
    let b = core.bind_source("/transcript".into(), "1:2".into(), offset);
    assert_eq!(b.start_offset, offset);
    assert!(core.mark_live_update().is_some());
    assert!(!core.ingest(old, b"garbage\n").unwrap().changed);
    assert!(!core.confirm_cache(old, offset));
    assert!(core.confirm_cache(b.source_generation, offset));
    assert_eq!(ids(&core.state()), ["u", "a"]);
}

#[test]
fn truncation_and_replacement_reset_projection_and_cursor() {
    for (path, file_id, size) in [
        ("/transcript", "1:2", 0),
        ("/transcript", "1:3", FIXTURE.len() as u64),
        ("/other", "1:2", FIXTURE.len() as u64),
    ] {
        let mut core = parse(FIXTURE);
        let old = core.source_generation();
        let b = core.bind_source(path.into(), file_id.into(), size);
        assert!(b.rebuilt);
        assert_eq!(b.start_offset, 0);
        assert!(core.state().messages.is_empty());
        assert_eq!(core.committed_offset(), 0);
        assert!(core.ingest(old, FIXTURE).unwrap().update.is_none());
        core.ingest(b.source_generation, FIXTURE).unwrap();
        assert_eq!(core.state().messages.len(), 5);
    }
}

#[test]
fn malformed_complete_records_advance_safe_cursor_but_partial_tail_does_not() {
    let mut core = parse(&[tool_prefix(), b"not json\n\xff\n".to_vec()].concat());
    assert_eq!(core.committable_offset(), core.received_offset());
    let offset = core.committable_offset();
    let generation = core.source_generation();
    core.ingest(generation, b"{\"partial\":").unwrap();
    assert_eq!(core.committable_offset(), offset);
    let cached = core.cache_blob().unwrap();
    let mut restored = ClaudeSessionCore::new(SESSION);
    restored.restore_cache(&cached).unwrap();
    assert_eq!(restored.committed_offset(), offset);
    assert_eq!(ids(&restored.state()), ["u", "a"]);
}

#[test]
fn giant_rich_output_is_bounded_in_projection_and_checkpoint() {
    let record = result(
        json!([{"type":"image","source":{"type":"base64","data":"A".repeat(1_000_000)}},{"type":"text","text":"✓".repeat(100_000)}]),
        false,
    );
    let core = parse(&[tool_prefix(), line(record)].concat());
    let state = core.state();
    assert!(tools(&state)[0].1.output.as_ref().unwrap().len() <= MAX_TEXT_BYTES);
    let blob = core.cache_blob().unwrap();
    assert!(blob.len() < MAX_TEXT_BYTES + 10_000);
    assert!(!String::from_utf8(blob).unwrap().contains(&"A".repeat(100)));
}

#[test]
fn oversized_record_is_discarded_and_following_record_recovers() {
    let mut core = parse(&tool_prefix());
    let generation = core.source_generation();
    core.ingest(generation, &vec![b'x'; MAX_TRANSCRIPT_LINE_BYTES + 1])
        .unwrap();
    let r = core
        .ingest(
            generation,
            &[b"\n".to_vec(), line(result(json!("done"), false))].concat(),
        )
        .unwrap();
    assert_eq!(r.malformed_records, 1);
    assert_eq!(tools(&core.state())[0].1.status, AgentToolStatus::Completed);
}

#[test]
fn malformed_or_unmatched_tool_results_do_not_become_user_prompts() {
    for block in [
        json!({"type":"tool_result","content":"missing call id"}),
        json!({"type":"tool_result","tool_use_id":"missing","content":"unknown call"}),
    ] {
        let result = user(
            "r",
            Some("a"),
            json!([block,{"type":"text","text":"injected tool annotation"}]),
        );
        let state = parse(&[tool_prefix(), line(result)].concat()).state();
        assert_eq!(ids(&state), ["u", "a"]);
    }
}

#[test]
fn branch_updates_truncate_before_inserting_different_ids() {
    let mut core = parse(
        &[
            line(user("u", None, json!("Hi"))),
            line(assistant("old", "u", json!("old branch"))),
        ]
        .concat(),
    );
    let mut replay = core.state();
    let update = core
        .ingest(
            core.source_generation(),
            &line(assistant("new", "u", json!("new branch"))),
        )
        .unwrap()
        .update
        .unwrap();
    for delta in update.deltas {
        match delta {
            AgentTranscriptDelta::MessagesTruncated { length } => {
                replay.messages.truncate(length as usize);
            }
            AgentTranscriptDelta::TurnsTruncated { length } => {
                replay.turns.truncate(length as usize);
            }
            AgentTranscriptDelta::MessageUpserted { index, message } => {
                let index = index as usize;
                if index == replay.messages.len() {
                    replay.messages.push(message);
                } else {
                    assert_eq!(replay.messages[index].id, message.id);
                    replay.messages[index] = message;
                }
            }
            AgentTranscriptDelta::TurnUpserted { index, turn } => {
                let index = index as usize;
                if index == replay.turns.len() {
                    replay.turns.push(turn);
                } else {
                    assert_eq!(replay.turns[index].id, turn.id);
                    replay.turns[index] = turn;
                }
            }
            _ => {}
        }
    }
    assert_eq!(replay.messages, core.state().messages);
    assert_eq!(replay.turns, core.state().turns);
}

/// Download/checksum verification is handled by scripts/test-claude-transcript.ts.
/// The normal suite stays offline; this explicit integration check uses the
/// unmodified public capture, including its original whitespace and metadata.
#[test]
#[ignore = "run nix develop -c node scripts/test-claude-transcript.ts"]
fn downloaded_claude_capture() {
    let path = std::env::var("WHIP_CLAUDE_CAPTURE").unwrap();
    let bytes = std::fs::read(&path).unwrap();
    let session = "11ca4767-8961-4e8e-a05f-758f26bd2edc";
    let records = bytes
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .map(|line| serde_json::from_slice::<Value>(line).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(records.len(), 43);
    let load = |chunk_size| {
        let mut core = ClaudeSessionCore::new(session);
        let binding = core.bind_source(path.clone(), "public:fixture".into(), bytes.len() as u64);
        for chunk in bytes.chunks(chunk_size) {
            assert_eq!(
                core.ingest(binding.source_generation, chunk)
                    .unwrap()
                    .malformed_records,
                0
            );
        }
        core
    };
    let whole = load(bytes.len());
    let state = whole.state();
    println!(
        "Public capture: {} records -> {} messages, {} turns, {} tools",
        records.len(),
        state.messages.len(),
        state.turns.len(),
        tools(&state).len()
    );
    assert_eq!(state.status, AgentTranscriptStatus::Live);
    assert_eq!(
        state
            .messages
            .iter()
            .filter(|message| !message.parts.is_empty())
            .count(),
        26
    );
    let accounting_only = state
        .messages
        .iter()
        .filter(|message| message.parts.is_empty())
        .collect::<Vec<_>>();
    assert_eq!(accounting_only.len(), 5);
    assert!(accounting_only.iter().all(|message| {
        message
            .details
            .as_ref()
            .is_some_and(|details| details.usage.is_some())
    }));
    assert_eq!(state.turns.len(), 9);
    for chunk_size in [1, 97, 4096] {
        let chunked = load(chunk_size).state();
        assert_eq!(chunked.messages, state.messages);
        assert_eq!(chunked.turns, state.turns);
        assert_eq!(chunked.info, state.info);
    }
    // Resume at every complete physical boundary with an unfinished suffix in
    // flight. This exercises cached ancestry, open tools, and durable offsets.
    for (offset, _) in bytes.iter().enumerate().filter(|(_, byte)| **byte == b'\n') {
        let offset = offset + 1;
        let mut prefix = ClaudeSessionCore::new(session);
        let binding = prefix.bind_source(path.clone(), "public:fixture".into(), bytes.len() as u64);
        prefix
            .ingest(binding.source_generation, &bytes[..offset])
            .unwrap();
        prefix
            .ingest(
                binding.source_generation,
                &bytes[offset..(offset + 7).min(bytes.len())],
            )
            .unwrap();
        let blob = prefix.cache_blob().unwrap();
        let mut restored = ClaudeSessionCore::new(session);
        restored.restore_cache(&blob).unwrap();
        let binding =
            restored.bind_source(path.clone(), "public:fixture".into(), bytes.len() as u64);
        assert_eq!(binding.start_offset, offset as u64);
        restored
            .ingest(binding.source_generation, &bytes[offset..])
            .unwrap();
        restored.mark_live_update();
        assert_eq!(
            restored.state().messages,
            state.messages,
            "resume at {offset}"
        );
        assert_eq!(restored.state().turns, state.turns, "resume at {offset}");
    }
    let projected_tools = tools(&state);
    assert_eq!(projected_tools.len(), 3);
    assert!(
        projected_tools
            .iter()
            .all(|(_, tool)| tool.status == AgentToolStatus::Error)
    );
    let result_ids = records
        .iter()
        .filter(|record| {
            record["message"]["content"]
                .as_array()
                .is_some_and(|blocks| blocks.iter().any(|block| block["type"] == "tool_result"))
        })
        .filter_map(|record| record["uuid"].as_str());
    for id in result_ids {
        assert!(!state.messages.iter().any(|message| message.id == id));
    }
    let blank = state
        .messages
        .iter()
        .flat_map(|m| &m.parts)
        .filter(
            |part| matches!(part, AgentTranscriptPart::Text {text,..} if text.trim().is_empty()),
        )
        .count();
    assert_eq!(
        blank, 0,
        "real persisted whitespace blocks must not create empty bubbles"
    );
    assert_eq!(
        state.turns.last().unwrap().status,
        AgentTurnStatus::Error,
        "isApiErrorMessage must mark the final turn as failed"
    );
    assert!(
        state
            .turns
            .iter()
            .any(|turn| turn.status == AgentTurnStatus::Interrupted)
    );
}

#[test]
fn persisted_blank_interruption_and_api_error_records_keep_their_turns() {
    let interruption = user(
        "stop",
        Some("blank"),
        json!([{"type":"text","text":"[Request interrupted by user]"}]),
    );
    let mut error = assistant(
        "error",
        "next",
        json!([{"type":"text","text":"API Error: 400 invalid_request_error"}]),
    );
    error["isApiErrorMessage"] = json!(true);
    let bytes = [
        line(user("u", None, json!("hello"))),
        line(assistant(
            "blank",
            "u",
            json!([{"type":"text","text":"\n\n"}]),
        )),
        line(interruption),
        line(user("next", Some("stop"), json!("test"))),
        line(error),
    ]
    .concat();
    let state = parse(&bytes).state();
    assert_eq!(ids(&state), ["u", "stop", "next", "error"]);
    assert_eq!(state.turns.len(), 2);
    assert_eq!(state.turns[0].status, AgentTurnStatus::Interrupted);
    assert_eq!(state.turns[1].status, AgentTurnStatus::Error);
    assert_eq!(state.messages[1].role, AgentMessageRole::Assistant);
    assert!(matches!(
        &state.messages[1].parts[0],
        AgentTranscriptPart::Notice {
            level: AgentNoticeLevel::Warning,
            ..
        }
    ));
    assert!(matches!(
        &state.messages[3].parts[0],
        AgentTranscriptPart::Notice {
            level: AgentNoticeLevel::Error,
            ..
        }
    ));
    // Only Claude's exact structured marker is a control record. Ordinary user
    // prose containing the same words is still a user message.
    let literal = parse(&line(user(
        "literal",
        None,
        json!("[Request interrupted by user]"),
    )))
    .state();
    assert_eq!(literal.messages[0].role, AgentMessageRole::User);
}

#[test]
fn shell_output_and_interruptions_stay_with_the_command_on_the_selected_branch() {
    let bytes = [
        user("ask", None, json!("Check the project")),
        user("cmd", Some("ask"), json!([{"type":"text","text":"<bash-input>cat /tmp/a & b</bash-input>"}])),
        user("out", Some("cmd"), json!("<bash-stdout>&lt;ok&gt;\n</bash-stdout><bash-stderr>warning &amp; details</bash-stderr>")),
        assistant("reply", "out", json!([{"type":"text","text":"Done"}])),
    ].into_iter().flat_map(line).collect::<Vec<_>>();
    let mut core = parse(&bytes);
    let state = core.state();
    assert_eq!(state.turns[0].assistant_message_ids, ["reply"]);
    assert_eq!(state.turns[1].assistant_message_ids, ["out"]);
    assert_eq!(
        tools(&state)[0].1.output.as_deref(),
        Some("<ok>\nwarning & details")
    );
    assert_eq!(tools(&state)[0].1.exit_code, None);
    let branch = line(user(
        "cancel",
        Some("cmd"),
        json!([{"type":"text","text":"[Request interrupted by user]"}]),
    ));
    core.ingest(core.source_generation(), &branch).unwrap();
    let state = core.state();
    assert_eq!(state.turns[1].status, AgentTurnStatus::Interrupted);
    assert_eq!(state.turns[1].assistant_message_ids, ["cancel"]);
    assert_eq!(tools(&state)[0].1.output, None);
}
