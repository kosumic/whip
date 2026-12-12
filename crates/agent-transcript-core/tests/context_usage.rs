//! Behavioral accounting checks against sanitized, actual harness captures.
use agent_transcript_core::{
    AgentContextAccuracy, AgentContextUsage, AgentTranscriptKind, AgentTranscriptState,
    OpenCodeV2Snapshot, OpenCodeV2Sync, SessionCore, SourceRecords,
};
use serde_json::{Value, json};

type TestResult = Result<(), Box<dyn std::error::Error>>;
const CODEX: &str = include_str!("fixtures/context/codex-real.jsonl");
const CLAUDE: &str = include_str!("fixtures/context/claude-real.jsonl");
const CLAUDE_CACHE: &str = include_str!("fixtures/context/claude-cache.jsonl");
const PI: &str = include_str!("fixtures/context/pi-real.jsonl");
const AGY: &str = include_str!("fixtures/context/agy-real.jsonl");

fn usage(state: &AgentTranscriptState) -> Option<&AgentContextUsage> {
    state.info.as_ref()?.context_usage.as_ref()
}

fn replay(kind: AgentTranscriptKind, session: &str, text: &str, chunk: usize) -> SessionCore {
    let mut core = SessionCore::new(kind, session);
    let binding = core
        .bind_source("/fixture".into(), "1".into(), text.len() as u64)
        .unwrap();
    for bytes in text.as_bytes().chunks(chunk) {
        core.ingest(SourceRecords::Jsonl {
            generation: binding.source_generation,
            bytes,
        })
        .unwrap();
    }
    core
}

#[test]
fn real_codex_boundaries_use_last_request_and_classify_compaction_estimates() -> TestResult {
    let mut core = SessionCore::new(AgentTranscriptKind::Codex, "codex-real");
    let binding = core.bind_source("/fixture".into(), "1".into(), CODEX.len() as u64)?;
    let mut observations = Vec::new();
    let mut compactions = 0;
    for line in CODEX.split_inclusive('\n') {
        core.ingest(SourceRecords::Jsonl {
            generation: binding.source_generation,
            bytes: line.as_bytes(),
        })?;
        let record: Value = serde_json::from_str(line)?;
        if record["type"] == "compacted" {
            assert!(usage(&core.state()).unwrap().stale);
            compactions += 1;
        }
        if record["payload"]["type"] == "token_count" {
            let state = core.state();
            let snapshot = usage(&state).unwrap();
            assert_eq!(snapshot.context_window, Some(475_000));
            assert_eq!(snapshot.compaction_threshold, None);
            assert_eq!(
                snapshot.used_percent,
                Some(if snapshot.used_tokens == 20_531 { 2 } else { 1 })
            );
            assert!(!snapshot.stale);
            observations.push((snapshot.used_tokens, snapshot.accuracy));
        }
    }
    assert_eq!(compactions, 1);
    assert_eq!(
        observations,
        [
            (16_943, AgentContextAccuracy::Native),
            (16_975, AgentContextAccuracy::Native),
            (18_026, AgentContextAccuracy::Native),
            (20_531, AgentContextAccuracy::Estimated),
            (17_182, AgentContextAccuracy::Native),
        ]
    );
    Ok(())
}

#[test]
fn real_claude_cache_snapshots_deduplicate_and_invalidate_across_actual_compaction() -> TestResult {
    for (text, session, expected) in [
        (CLAUDE, "claude-real", vec![13_067, 13_089, 13_121, 16_298]),
        (
            CLAUDE_CACHE,
            "claude-cache",
            vec![29_087, 29_087, 29_087, 29_338, 29_430, 29_430, 29_430],
        ),
    ] {
        let mut core = SessionCore::new(AgentTranscriptKind::Claude, session);
        let binding = core.bind_source("/fixture".into(), "1".into(), text.len() as u64)?;
        let mut observations = Vec::new();
        let mut compacted = false;
        for line in text.split_inclusive('\n') {
            core.ingest(SourceRecords::Jsonl {
                generation: binding.source_generation,
                bytes: line.as_bytes(),
            })?;
            let record: Value = serde_json::from_str(line)?;
            let state = core.state();
            if record["subtype"] == "compact_boundary" || record["isCompactSummary"] == true {
                assert!(usage(&state).unwrap().stale);
                compacted = true;
            }
            if record["type"] == "assistant" {
                let snapshot = usage(&state).unwrap();
                assert_eq!(snapshot.accuracy, AgentContextAccuracy::Estimated);
                assert_eq!(snapshot.context_window, None);
                assert_eq!(snapshot.used_percent, None);
                assert!(!snapshot.stale);
                observations.push(snapshot.used_tokens);
            }
        }
        assert_eq!(observations, expected);
        assert_eq!(compacted, session == "claude-real");
    }
    Ok(())
}

#[test]
fn real_file_captures_match_chunked_ingestion_checkpoint_reconnect_and_replacement() -> TestResult {
    for (kind, session, text, expected) in [
        (AgentTranscriptKind::Codex, "codex-real", CODEX, 17_182),
        (AgentTranscriptKind::Claude, "claude-real", CLAUDE, 16_298),
        (AgentTranscriptKind::Pi, "pi-real", PI, 88_650),
    ] {
        let full = replay(kind, session, text, text.len()).state();
        assert_eq!(usage(&full).unwrap().used_tokens, expected);
        for chunk in [37, 511] {
            let mut core = replay(kind, session, text, chunk);
            assert_eq!(core.state().info, full.info);
            let blob = core.cache_blob()?;
            let mut restored = SessionCore::new(kind, session);
            restored.restore_cache(&blob)?;
            assert_eq!(restored.state().info, full.info);
            let binding = restored.bind_source("/fixture".into(), "1".into(), text.len() as u64)?;
            assert!(!binding.rebuilt);
            assert_eq!(restored.state().info, full.info);
            let other = SessionCore::new(kind, "different-session").restore_cache(&blob);
            assert!(other.is_err());
            let replacement = core.bind_source("/fixture".into(), "2".into(), 0)?;
            assert!(replacement.rebuilt);
            assert!(usage(&core.state()).is_none());
        }
    }
    Ok(())
}

#[test]
fn partial_malformed_foreign_sidechain_and_older_records_cannot_replace_usage() -> TestResult {
    let first: Value = CLAUDE
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .find(|record| record["type"] == "assistant")
        .unwrap();
    let mut core = replay(
        AgentTranscriptKind::Claude,
        "claude-real",
        CLAUDE,
        CLAUDE.len(),
    );
    let before = core.state().info;
    let generation = core.source_generation();
    for record in [
        first.clone(),
        {
            let mut record = first.clone();
            record["sessionId"] = json!("other-session");
            record
        },
        {
            let mut record = first;
            record["isSidechain"] = json!(true);
            record["timestamp"] = json!("2099-01-01T00:00:00Z");
            record
        },
    ] {
        let text = format!("{record}\n");
        core.ingest(SourceRecords::Jsonl {
            generation,
            bytes: text.as_bytes(),
        })?;
        assert_eq!(core.state().info, before);
    }
    core.ingest(SourceRecords::Jsonl {
        generation,
        bytes: b"not json\n{\"type\":\"assistant\"",
    })?;
    assert_eq!(core.state().info, before);
    Ok(())
}

#[test]
fn real_opencode_snapshot_and_replacements_match_native_cache_accounting() -> TestResult {
    let value: Value = serde_json::from_str(include_str!("fixtures/context/opencode-real.json"))?;
    let messages = value["messages"].as_array().unwrap();
    let mut core = SessionCore::new(AgentTranscriptKind::OpenCode, "opencode-real");
    let mut seen = Vec::new();
    for end in 1..=messages.len() {
        let snapshot = OpenCodeV2Snapshot {
            info: value["info"].clone(),
            messages: messages[..end].to_vec(),
        };
        core.ingest(SourceRecords::Projected(
            agent_transcript_core::OpenCodeV2Sync::Full {
                snapshot,
                sequence: None,
            },
        ))?;
        if messages[end - 1]["type"] == "assistant" {
            let state = core.state();
            let snapshot = usage(&state).unwrap();
            seen.push(snapshot.used_tokens);
            assert_eq!(snapshot.context_window, None);
            assert_eq!(snapshot.used_percent, None);
        }
    }
    assert_eq!(seen, [9_899, 9_930, 9_962]);
    let state = core.state();
    let mut restored = SessionCore::new(AgentTranscriptKind::OpenCode, "opencode-real");
    restored.restore_cache(&core.cache_blob()?)?;
    assert_eq!(restored.state().info, state.info);
    Ok(())
}

#[test]
fn missing_limits_model_switches_and_compaction_do_not_fabricate_percentages() -> TestResult {
    let mut core = replay(AgentTranscriptKind::Codex, "codex-real", CODEX, CODEX.len());
    let generation = core.source_generation();
    let records = [
        json!({"type":"turn_context","timestamp":"2099-01-01T00:00:00Z","payload":{"model":"different-model","turn_id":"next"}}),
        json!({"type":"event_msg","timestamp":"2099-01-01T00:00:01Z","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":42,"output_tokens":2,"total_tokens":44}}}}),
    ];
    core.ingest(SourceRecords::Jsonl {
        generation,
        bytes: format!("{}\n", records[0]).as_bytes(),
    })?;
    let state = core.state();
    assert!(usage(&state).unwrap().stale);
    assert_eq!(usage(&state).unwrap().context_window, None);
    core.ingest(SourceRecords::Jsonl {
        generation,
        bytes: format!("{}\n", records[1]).as_bytes(),
    })?;
    let state = core.state();
    let snapshot = usage(&state).unwrap();
    assert_eq!(snapshot.used_tokens, 44);
    assert_eq!(snapshot.context_window, None);
    assert_eq!(snapshot.used_percent, None);
    assert!(!snapshot.stale);
    Ok(())
}

#[test]
fn real_agy_zero_cache_usage_is_estimated_and_unknown_cache_semantics_stay_stale() -> TestResult {
    let mut core = replay(AgentTranscriptKind::Agy, "agy-real", AGY, 37);
    let rows: Vec<Value> = AGY
        .lines()
        .map(serde_json::from_str)
        .collect::<Result<_, _>>()?;
    let native = rows
        .iter()
        .rev()
        .find(|row| row["type"] == "PLANNER_RESPONSE")
        .unwrap();
    let state = core.state();
    let snapshot = usage(&state).unwrap();
    assert_eq!(
        snapshot.used_tokens,
        native["input_tokens"].as_u64().unwrap() + native["output_tokens"].as_u64().unwrap()
    );
    assert_eq!(snapshot.accuracy, AgentContextAccuracy::Estimated);
    assert_eq!(snapshot.context_window, None);
    let mut uncertain = native.clone();
    uncertain["step_index"] = json!(999);
    uncertain["cache_read_tokens"] = json!(100);
    let bytes = format!("{uncertain}\n");
    core.ingest(SourceRecords::Jsonl {
        generation: core.source_generation(),
        bytes: bytes.as_bytes(),
    })?;
    assert!(usage(&core.state()).unwrap().stale);
    Ok(())
}

#[test]
fn branch_switches_and_item_only_compaction_invalidate_until_new_evidence() -> TestResult {
    for (kind, session, text, user, parent_key) in [
        (
            AgentTranscriptKind::Claude,
            "claude-real",
            CLAUDE,
            "user",
            "parentUuid",
        ),
        (
            AgentTranscriptKind::Pi,
            "pi-real",
            PI,
            "message",
            "parentId",
        ),
    ] {
        let mut core = replay(kind, session, text, text.len());
        let rows: Vec<Value> = text
            .lines()
            .map(serde_json::from_str)
            .collect::<Result<_, _>>()?;
        let first_user = rows.iter().find(|r| r["type"] == user).unwrap();
        let mut branch = first_user.clone();
        let id_key = if kind == AgentTranscriptKind::Pi {
            "id"
        } else {
            "uuid"
        };
        branch[parent_key] = first_user[id_key].clone();
        branch[id_key] = json!("new-branch");
        branch["timestamp"] = json!("2099-01-01T00:00:00Z");
        let bytes = format!("{branch}\n");
        core.ingest(SourceRecords::Jsonl {
            generation: core.source_generation(),
            bytes: bytes.as_bytes(),
        })?;
        assert!(usage(&core.state()).unwrap().stale);
    }
    let mut core = replay(AgentTranscriptKind::Codex, "codex-real", CODEX, CODEX.len());
    let record = json!({"type":"event_msg","timestamp":"2099-01-01T00:00:00Z","payload":{
        "type":"item_completed","thread_id":"codex-real","turn_id":"next",
        "item":{"type":"ContextCompaction","id":"compact-only"}
    }});
    core.ingest(SourceRecords::Jsonl {
        generation: core.source_generation(),
        bytes: format!("{record}\n").as_bytes(),
    })?;
    assert!(usage(&core.state()).unwrap().stale);
    Ok(())
}

#[test]
fn opencode_prefers_native_total_and_never_counts_session_billing_or_reasoning_twice() -> TestResult
{
    let mut core = SessionCore::new(AgentTranscriptKind::OpenCode, "session");
    let mut assistant = json!({"id":"assistant","type":"assistant","content":[],
        "time":{"created":1}, "tokens":{"input":10,"output":20,"reasoning":5,"cache":{"read":30,"write":2},"total":100}});
    for (total, expected) in [(100, 100), (0, 67)] {
        assistant["tokens"]["total"] = json!(total);
        let snapshot = OpenCodeV2Snapshot {
            info: json!({"id":"session","tokens":{"input":999_999,"output":999_999}}),
            messages: vec![assistant.clone()],
        };
        core.ingest(SourceRecords::Projected(
            agent_transcript_core::OpenCodeV2Sync::Full {
                snapshot,
                sequence: None,
            },
        ))?;
        assert_eq!(usage(&core.state()).unwrap().used_tokens, expected);
    }
    Ok(())
}

#[test]
fn real_codex_tui_capture_matches_status_and_footer_at_the_same_boundary() {
    // Live Codex 0.172.0: "Context 2% used · Context 98% left · 475K window";
    // /status: "98% left (19.9K used / 475K)". Native JSONL retains 19,857.
    let text = include_str!("fixtures/context/codex-tui.jsonl");
    let core = replay(AgentTranscriptKind::Codex, "codex-tui", text, 37);
    let state = core.state();
    let snapshot = usage(&state).unwrap();
    assert_eq!(snapshot.used_tokens, 19_857);
    assert_eq!(snapshot.context_window, Some(475_000));
    assert_eq!(snapshot.used_percent, Some(2));
    assert_eq!(snapshot.accuracy, AgentContextAccuracy::Native);
    assert!(!snapshot.stale);
}

#[test]
fn real_opencode_tui_capture_matches_exact_sidebar_count_after_a_model_switch() -> TestResult {
    // Live OpenCode 2.4.1: sidebar "9,818 tokens", "2% used". Its catalog
    // denominator is runtime-only, so Whip deliberately reports no percentage.
    let value: Value = serde_json::from_str(include_str!("fixtures/context/opencode-tui.json"))?;
    let messages = value["messages"].as_array().unwrap();
    let mut core = SessionCore::new(AgentTranscriptKind::OpenCode, "opencode-tui");
    for end in 1..=messages.len() {
        let snapshot = OpenCodeV2Snapshot {
            info: value["info"].clone(),
            messages: messages[..end].to_vec(),
        };
        core.ingest(SourceRecords::Projected(OpenCodeV2Sync::Full {
            snapshot,
            sequence: None,
        }))?;
    }
    let state = core.state();
    let snapshot = usage(&state).unwrap();
    assert_eq!(snapshot.used_tokens, 9_818);
    assert_eq!(snapshot.model.as_deref(), Some("gpt-6.1-sol-fast"));
    assert_eq!(snapshot.context_window, None);
    assert_eq!(snapshot.used_percent, None);
    assert_eq!(snapshot.accuracy, AgentContextAccuracy::Native);
    assert!(!snapshot.stale);
    Ok(())
}
