//! A delegated assignment belongs to the parent tool call throughout its lifetime.
//! Keep the original arguments available to the inspector and put searchable,
//! provider-independent fields in the tool state.
use super::content::{bounded, input_fields};
use super::model::{
    AgentNoticeLevel, AgentScalarValue, AgentToolState, AgentToolStatus, AgentTranscriptKind,
    AgentTranscriptMessage, AgentTranscriptPart,
};
use serde_json::Value;

pub const DELEGATION_TOOL: &str = "subagent_activity";

pub(super) fn field(state: &AgentToolState, key: &str) -> Option<String> {
    state.input.iter().find_map(|f| match &f.value {
        AgentScalarValue::String { value } if f.key == key => Some(value.clone()),
        _ => None,
    })
}

pub(super) fn flag(state: &AgentToolState, key: &str) -> bool {
    state
        .input
        .iter()
        .any(|f| f.key == key && matches!(f.value, AgentScalarValue::Boolean { value: true }))
}

pub(super) fn set(state: &mut AgentToolState, key: &str, value: &str) {
    if value.trim().is_empty() {
        return;
    }
    let value = AgentScalarValue::String {
        value: bounded(value),
    };
    super::projection::put_field(&mut state.input, key, value);
}

pub(super) fn normalize(part: &mut AgentTranscriptPart, agent: AgentTranscriptKind) {
    let AgentTranscriptPart::Tool { tool, state, .. } = part else {
        return;
    };
    let recognized = match agent {
        AgentTranscriptKind::Claude => matches!(tool.as_str(), "Agent" | "Task"),
        AgentTranscriptKind::Pi => tool == "subagent",
        AgentTranscriptKind::OpenCode => matches!(tool.as_str(), "task" | "subagent"),
        AgentTranscriptKind::Agy => tool.eq_ignore_ascii_case("invoke_subagent"),
        AgentTranscriptKind::Codex => false,
    };
    if !recognized {
        return;
    }
    *tool = DELEGATION_TOOL.into();
    for (key, aliases) in [
        (
            "assignment",
            &[
                "prompt",
                "task",
                "message",
                "Prompt",
                "Task",
                "TaskGoal",
                "description",
            ][..],
        ),
        (
            "agent",
            &[
                "agent",
                "subagent_type",
                "agent_type",
                "AgentName",
                "Role",
                "AgentType",
                "Agent",
            ],
        ),
        ("child_id", &["task_id", "sessionId", "sessionID"]),
    ] {
        if let Some(value) = aliases.iter().find_map(|alias| field(state, alias)) {
            set(state, key, &value);
        }
    }
}

pub(super) fn normalize_messages(
    messages: &mut [AgentTranscriptMessage],
    agent: AgentTranscriptKind,
) {
    for part in messages.iter_mut().flat_map(|m| &mut m.parts) {
        normalize(part, agent);
    }
}

pub(super) fn running(state: &mut AgentToolState) {
    state.status = AgentToolStatus::Running;
    state.output = None;
    state.error = None;
    state.input.retain(|f| f.key != "outcome");
    state.completed_at_ms = None;
    state.duration_ms = None;
}

pub(super) fn finish(
    state: &mut AgentToolState,
    status: &str,
    result: Option<&str>,
    at: Option<u64>,
) {
    let failed = matches!(status, "failed" | "cancelled");
    if failed {
        state.output = None;
    } else {
        state.error = None;
    }
    state.status = if failed {
        AgentToolStatus::Error
    } else {
        AgentToolStatus::Completed
    };
    set(state, "outcome", status);
    if let Some(text) = result.filter(|v| !v.is_empty()) {
        if failed {
            state.error = Some(bounded(text));
        } else {
            state.output = Some(bounded(text));
        }
    }
    state.completed_at_ms = at.or(state.completed_at_ms);
    state.duration_ms = state
        .started_at_ms
        .zip(state.completed_at_ms)
        .and_then(|(a, b)| b.checked_sub(a));
}

pub(super) fn new_part(call: &str, args: &Value, at: Option<u64>) -> AgentTranscriptPart {
    AgentTranscriptPart::Tool {
        id: format!("tool:{call}"),
        call_id: call.into(),
        tool: DELEGATION_TOOL.into(),
        timestamp_ms: at,
        state: AgentToolState {
            status: AgentToolStatus::Running,
            input: input_fields(args),
            input_json: super::tool_input_json(Some(args)),
            started_at_ms: at,
            completed_at_ms: None,
            duration_ms: None,
            title: None,
            exit_code: None,
            error: None,
            output: None,
            questions: vec![],
            files: vec![],
            diagnostics: vec![],
            loaded: vec![],
            viewed_images: vec![],
        },
    }
}

pub(super) const REPORT: &str = "subagent_report";

pub(super) fn report(
    id: &str,
    target_call: Option<&str>,
    child: Option<&str>,
    outcome: &str,
    result: Option<&str>,
    at: Option<u64>,
) -> AgentTranscriptPart {
    let mut part = new_part(id, &Value::Null, at);
    if let AgentTranscriptPart::Tool { tool, state, .. } = &mut part {
        *tool = REPORT.into();
        if let Some(call) = target_call {
            set(state, "source_call", call);
        }
        if let Some(child) = child {
            set(state, "child_id", child);
        }
        finish(state, outcome, result, at);
    }
    part
}

pub(super) fn append(state: &mut AgentToolState, key: &str, value: &str) {
    let text =
        field(state, key).map_or_else(|| value.to_owned(), |old| format!("{old}\n\n{value}"));
    set(state, key, &text);
}

pub(super) fn followup(state: &mut AgentToolState, task: Option<&str>) {
    if let Some(previous) = state.output.take().or_else(|| state.error.take()) {
        append(state, "history", &previous);
    }
    running(state);
    if let Some(task) = task {
        append(state, "followup", task);
    }
}

/// Fold explicitly addressed parent reports and continuations in lineage order.
/// Indexes refer to retained parts, including when multiple children share a message.
pub(super) fn reconcile(messages: &mut Vec<AgentTranscriptMessage>) {
    use std::collections::{HashMap, HashSet};
    let has_updates = messages
        .iter()
        .flat_map(|message| &message.parts)
        .any(|part| match part {
            AgentTranscriptPart::Tool { tool, state, .. } => {
                tool == REPORT
                    || (tool == DELEGATION_TOOL
                        && state.input.iter().any(|field| field.key == "continuation"))
            }
            _ => false,
        });
    if !has_updates {
        return;
    }
    let mut calls = HashMap::<String, (usize, usize)>::new();
    let mut children = HashMap::<String, (usize, usize)>::new();
    let mut emptied = HashSet::new();
    for mi in 0..messages.len() {
        let parts = std::mem::take(&mut messages[mi].parts);
        for part in parts {
            if let AgentTranscriptPart::Tool {
                tool,
                call_id,
                state,
                ..
            } = &part
                && (tool == REPORT || tool == DELEGATION_TOOL)
            {
                let child = field(state, "child_id");
                let target = if tool == REPORT {
                    field(state, "source_call")
                        .as_ref()
                        .and_then(|id| calls.get(id))
                        .or_else(|| child.as_ref().and_then(|id| children.get(id)))
                } else {
                    field(state, "continuation")
                        .as_ref()
                        .and_then(|id| children.get(id))
                }
                .copied();
                if let Some((m, p)) = target
                    && let AgentTranscriptPart::Tool {
                        state: original, ..
                    } = &mut messages[m].parts[p]
                {
                    if tool == DELEGATION_TOOL {
                        followup(original, field(state, "assignment").as_deref());
                        calls.insert(call_id.clone(), (m, p));
                        if let Some(child) = &child {
                            children.insert(child.clone(), (m, p));
                            set(original, "child_id", child);
                        }
                    }
                    original.status = state.status;
                    original.output.clone_from(&state.output);
                    original.error.clone_from(&state.error);
                    original.completed_at_ms = state.completed_at_ms;
                    original.duration_ms = original
                        .started_at_ms
                        .zip(original.completed_at_ms)
                        .and_then(|(a, b)| b.checked_sub(a));
                    if let Some(outcome) = field(state, "outcome") {
                        set(original, "outcome", &outcome);
                    }
                    if tool == REPORT {
                        emptied.insert(mi);
                    }
                    continue;
                }
                if tool == DELEGATION_TOOL {
                    let loc = (mi, messages[mi].parts.len());
                    calls.insert(call_id.clone(), loc);
                    if let Some(child) = child {
                        children.insert(child, loc);
                    }
                } else {
                    messages[mi].parts.push(AgentTranscriptPart::Notice {
                        id: part.id().into(),
                        text: format!("Subagent {}", field(state, "outcome").unwrap_or_default()),
                        summary: state.output.clone().or_else(|| state.error.clone()),
                        level: AgentNoticeLevel::Info,
                        questions: vec![],
                        timestamp_ms: state.completed_at_ms,
                    });
                    continue;
                }
            }
            messages[mi].parts.push(part);
        }
    }
    let mut index = 0;
    messages.retain(|m| {
        let keep = !emptied.contains(&index) || !m.parts.is_empty();
        index += 1;
        keep
    });
}
