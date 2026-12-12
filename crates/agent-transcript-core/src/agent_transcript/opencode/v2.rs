//! OpenCode 2 projected-message API adapter. API polling includes unfinished
//! messages, unlike `session export`, which only includes settled messages.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::super::delegation;
use super::super::user_shell::{self, ShellResult};

use super::{
    AgentMessageRole, AgentTranscriptDetails, AgentTranscriptMessage, AgentTranscriptPart,
    AgentTranscriptUpdate, AgentTurnOutcome, OpenCodeMutation, OpenCodeProtocol,
    OpenCodeSessionCore, OpenCodeTranscriptError, detail, nonempty, open_code_part,
    open_code_session_info, project_turns, provider_details, timestamp_ms,
};

#[derive(Deserialize)]
pub struct OpenCodeV2Page {
    pub data: Vec<Value>,
    pub cursor: OpenCodeV2PageCursor,
}

#[derive(Deserialize)]
pub struct OpenCodeV2PageCursor {
    pub next: Option<String>,
}

pub struct OpenCodeV2Snapshot {
    pub info: Value,
    pub messages: Vec<Value>,
}

/// The durable log position and the complete API order, including hidden rows.
/// A rollback can target a hidden row, so projected chat IDs alone are unsafe.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenCodeV2History {
    pub sequence: u64,
    pub message_ids: Vec<String>,
}

pub struct OpenCodeV2ReadState {
    pub history: OpenCodeV2History,
    pub pending_assistants: Vec<String>,
    pub shells: HashMap<String, String>,
}

// A single API record can supply both the shell prompt and its result.
pub(super) fn display_ids(id: &str) -> [String; 2] {
    [user_shell::prompt_id(id), id.to_owned()]
}

pub enum OpenCodeV2Sync {
    Full {
        snapshot: OpenCodeV2Snapshot,
        sequence: Option<u64>,
    },
    Changes {
        info: Value,
        history: OpenCodeV2History,
        messages: Vec<Value>,
    },
}

impl OpenCodeSessionCore {
    pub fn v2_sequence(&self) -> Option<u64> {
        self.v2_history.as_ref().map(|history| history.sequence)
    }

    pub fn v2_read_state(&self) -> Option<OpenCodeV2ReadState> {
        Some(OpenCodeV2ReadState {
            history: self.v2_history.clone()?,
            pending_assistants: self
                .messages
                .iter()
                .filter(|message| {
                    message.role == AgentMessageRole::Assistant && message.completed_at_ms.is_none()
                })
                .map(|message| message.id.clone())
                .collect(),
            shells: self
                .messages
                .iter()
                .flat_map(|message| {
                    message.parts.iter().filter_map(move |part| match part {
                        AgentTranscriptPart::Tool { id, call_id, .. }
                            if id == &format!("{}:shell", message.id) =>
                        {
                            Some((call_id.clone(), message.id.clone()))
                        }
                        _ => None,
                    })
                })
                .collect(),
        })
    }

    pub fn apply_v2_sync(
        &mut self,
        sync: OpenCodeV2Sync,
    ) -> Result<Option<AgentTranscriptUpdate>, OpenCodeTranscriptError> {
        let (info, mut messages, history) = match sync {
            OpenCodeV2Sync::Full { snapshot, sequence } => {
                let history = sequence
                    .map(|sequence| {
                        Ok::<_, OpenCodeTranscriptError>(OpenCodeV2History {
                            sequence,
                            message_ids: snapshot
                                .messages
                                .iter()
                                .map(|value| {
                                    nonempty(value.get("id"))
                                        .map(str::to_owned)
                                        .ok_or(OpenCodeTranscriptError::InvalidSnapshot)
                                })
                                .collect::<Result<_, _>>()?,
                        })
                    })
                    .transpose()?;
                let messages = Self::project_v2_messages(&snapshot.messages)?;
                (snapshot.info, messages, history)
            }
            OpenCodeV2Sync::Changes {
                info,
                history,
                messages,
            } => {
                let old_history = self
                    .v2_history
                    .as_ref()
                    .filter(|old| history.sequence >= old.sequence)
                    .ok_or(OpenCodeTranscriptError::InvalidSnapshot)?;
                let ids: HashSet<_> = history.message_ids.iter().map(String::as_str).collect();
                if ids.len() != history.message_ids.len() || ids.contains("") {
                    return Err(OpenCodeTranscriptError::InvalidSnapshot);
                }
                // Validate all replacements, including hidden rows, before mutation.
                let replacements: HashMap<_, _> = Self::project_v2_messages(&messages)?
                    .into_iter()
                    .map(|message| (message.id.clone(), message))
                    .collect();
                let replaced: HashSet<_> = messages
                    .iter()
                    .filter_map(|value| nonempty(value.get("id")))
                    .collect();
                if replaced.iter().any(|id| !ids.contains(id)) {
                    return Err(OpenCodeTranscriptError::InvalidSnapshot);
                }
                let old_ids: HashSet<_> = old_history.message_ids.iter().collect();
                let mut projected = Vec::new();
                for id in &history.message_ids {
                    let changed = replaced.contains(id.as_str());
                    if !changed && !old_ids.contains(id) {
                        return Err(OpenCodeTranscriptError::InvalidSnapshot);
                    }
                    for display_id in display_ids(id) {
                        let message = if changed {
                            replacements.get(&display_id)
                        } else {
                            self.v2_delegations.get(&display_id).or_else(|| {
                                self.message_indexes
                                    .get(&display_id)
                                    .map(|index| &self.messages[*index])
                            })
                        };
                        projected.extend(message.cloned());
                    }
                }
                (info, projected, Some(history))
            }
        };
        let cursor = self.cursor;
        let history_changed = self.v2_history != history;
        // Retain only the inputs to reconciliation. A rollback can remove a
        // synthetic report and reveal the original pending assignment again.
        let sources = messages
            .iter()
            .filter(|message| {
                message.parts.iter().any(|part| match part {
                    AgentTranscriptPart::Tool { tool, .. } => {
                        tool == delegation::DELEGATION_TOOL || tool == delegation::REPORT
                    }
                    _ => false,
                })
            })
            .map(|message| (message.id.clone(), message.clone()))
            .collect();
        delegation::reconcile(&mut messages);
        let update = self.apply_v2_projected(info, messages)?;
        self.v2_delegations = sources;
        self.v2_history = history;
        // Checkpoints must advance for log-only changes as well as visible ones.
        if history_changed && self.cursor == cursor {
            self.cursor = Some(cursor.unwrap_or_default().saturating_add(1));
        }
        Ok(update)
    }

    #[cfg(test)]
    pub fn apply_v2_snapshot(
        &mut self,
        snapshot: OpenCodeV2Snapshot,
    ) -> Result<Option<AgentTranscriptUpdate>, OpenCodeTranscriptError> {
        self.apply_v2_sync(OpenCodeV2Sync::Full {
            snapshot,
            sequence: None,
        })
    }

    fn project_v2_messages(
        values: &[Value],
    ) -> Result<Vec<AgentTranscriptMessage>, OpenCodeTranscriptError> {
        let mut ids = HashSet::new();
        let mut messages = Vec::new();
        for value in values {
            let id = nonempty(value.get("id")).ok_or(OpenCodeTranscriptError::InvalidSnapshot)?;
            if !ids.insert(id) {
                return Err(OpenCodeTranscriptError::InvalidSnapshot);
            }
            if let Some(message) = message(value)? {
                if value["type"] == "shell" {
                    messages.push(user_shell::prompt(
                        &user_shell::prompt_id(id),
                        required_text(value, "command")?,
                        "!",
                        message.created_at_ms,
                    ));
                }
                messages.push(message);
            }
        }
        Ok(messages)
    }

    fn apply_v2_projected(
        &mut self,
        info: Value,
        mut messages: Vec<AgentTranscriptMessage>,
    ) -> Result<Option<AgentTranscriptUpdate>, OpenCodeTranscriptError> {
        let info = info
            .as_object()
            .ok_or(OpenCodeTranscriptError::InvalidSnapshot)?;
        if nonempty(info.get("id")) != Some(self.session_id.as_str()) {
            return Err(OpenCodeTranscriptError::InvalidSnapshot);
        }
        let mut info = info.clone();
        if let Some(directory) = info
            .get("location")
            .and_then(|location| location.get("directory"))
        {
            info.insert("directory".into(), directory.clone());
        }
        let info = open_code_session_info(&info);
        let mut user = None;
        for message in &mut messages {
            if message.role == AgentMessageRole::User {
                if !message.id.starts_with(user_shell::PROMPT_PREFIX) {
                    user = Some(message.id.clone());
                }
            } else if !message
                .parent_id
                .as_ref()
                .is_some_and(|parent| parent.starts_with(user_shell::PROMPT_PREFIX))
            {
                message.parent_id.clone_from(&user);
            }
        }
        self.set_protocol(OpenCodeProtocol::V2);
        let cursor = self.cursor.unwrap_or_default();
        let incoming: HashSet<_> = messages.iter().map(|message| message.id.as_str()).collect();
        let retained: Vec<_> = self
            .messages
            .iter()
            .filter(|message| incoming.contains(message.id.as_str()))
            .collect();
        // Normal polling only appends messages. Fork/import/reordering requires
        // an authoritative reset because message-upsert cannot move a row.
        let reordered = retained
            .iter()
            .zip(&messages)
            .any(|(old, new)| old.id != new.id);
        if reordered {
            self.info = Some(info);
            self.messages = messages;
            self.rebuild_context();
            self.turns = project_turns(&self.messages);
            self.rebuild_indexes();
            self.bump_revision();
            self.cursor = Some(cursor.saturating_add(1));
            return Ok(Some(AgentTranscriptUpdate::reset(self.state())));
        }
        let mut plan = vec![OpenCodeMutation::Info(info)];
        plan.extend(
            self.messages
                .iter()
                .rev()
                .filter(|message| !incoming.contains(message.id.as_str()))
                .map(|message| OpenCodeMutation::RemoveMessage(message.id.clone())),
        );
        plan.extend(
            messages
                .into_iter()
                .map(|message| OpenCodeMutation::Message(message, super::MessageParts::Replace)),
        );
        let deltas = self.apply_open_code_plan(plan);
        let changed = !deltas.is_empty();
        self.cursor = Some(if changed {
            cursor.saturating_add(1)
        } else {
            cursor
        });
        if changed {
            self.bump_revision();
        }
        Ok(changed.then_some(AgentTranscriptUpdate {
            revision: self.revision,
            deltas,
        }))
    }
}

fn message(value: &Value) -> Result<Option<AgentTranscriptMessage>, OpenCodeTranscriptError> {
    let id = nonempty(value.get("id")).ok_or(OpenCodeTranscriptError::InvalidSnapshot)?;
    let kind = nonempty(value.get("type")).ok_or(OpenCodeTranscriptError::InvalidSnapshot)?;
    let time = value.get("time");
    let created = timestamp_ms(time.and_then(|time| time.get("created")));
    let completed = timestamp_ms(time.and_then(|time| time.get("completed")));
    let mut result = AgentTranscriptMessage {
        details: provider_details(value, false),
        id: id.to_owned(),
        role: AgentMessageRole::Assistant,
        parent_id: None,
        created_at_ms: created,
        completed_at_ms: completed,
        error: value.get("error").and_then(|value| detail(Some(value))),
        parts: Vec::new(),
        diffs: Vec::new(),
    };
    match kind {
        "user" => {
            result.role = AgentMessageRole::User;
            result.parts.push(AgentTranscriptPart::Text {
                id: format!("{id}:text"),
                text: required_text(value, "text")?.to_owned(),
                timestamp_ms: created,
            });
            for (index, file) in value["files"].as_array().into_iter().flatten().enumerate() {
                if let Some(part) = file_part(format!("{id}:file:{index}"), file, created) {
                    result.parts.push(part);
                }
            }
        }
        "assistant" => {
            let content = value
                .get("content")
                .and_then(Value::as_array)
                .ok_or(OpenCodeTranscriptError::InvalidSnapshot)?;
            for (ordinal, part) in content.iter().enumerate() {
                if let Some(projected) = content_part(id, ordinal, part)? {
                    result
                        .parts
                        .push(super::super::images::assistant_image_part(
                            projected,
                            AgentMessageRole::Assistant,
                        ));
                }
                if part["type"] == "tool"
                    && let Some(items) = part["state"]["content"].as_array()
                {
                    for (index, file) in items
                        .iter()
                        .enumerate()
                        .filter(|(_, item)| item["type"] == "file" && !is_image_file(item))
                    {
                        result.parts.extend(file_part(
                            format!("{id}:content:{ordinal}:file:{index}"),
                            file,
                            completed.or(created),
                        ));
                    }
                }
            }
        }
        "compaction" if value["status"] == "completed" => {
            let at = completed.or(created);
            result.completed_at_ms = at;
            result.parts.push(AgentTranscriptPart::context_compaction(
                format!("{id}:compaction"),
                value["summary"].as_str().map(str::to_owned),
                at,
            ));
        }
        "shell" => {
            let status = required_text(value, "status")?;
            let exit = value.get("exit").and_then(Value::as_i64);
            let command = required_text(value, "command")?;
            let call_id = value["shellID"].as_str().unwrap_or(id);
            result = ShellResult {
                running: status == "running",
                interrupted: status == "killed",
                error: (status == "timeout").then(|| "Command timed out".into()),
                started: created,
                completed,
                exit_code: exit,
                output: value["output"]["output"]
                    .as_str()
                    .or_else(|| value["output"].as_str())
                    .map(super::super::content::bounded),
                ..Default::default()
            }
            .message(id, &user_shell::prompt_id(id), call_id, command);
            if let AgentTranscriptPart::Tool { id: part_id, .. } = &mut result.parts[0] {
                *part_id = format!("{id}:shell");
            }
        }
        "synthetic" if value["metadata"]["source"] == "subagent" => {
            let meta = &value["metadata"];
            let Some(child) = meta["childID"].as_str() else {
                return Ok(None);
            };
            let outcome = match meta["state"].as_str() {
                Some("completed") => "completed",
                Some("error") => "failed",
                Some("cancelled") => "cancelled",
                _ => return Ok(None),
            };
            result.parts.push(delegation::report(
                id,
                None,
                Some(child),
                outcome,
                value["text"].as_str().map(subagent_body),
                created,
            ));
        }
        "idle" => {
            let outcome = match value.get("outcome").and_then(Value::as_str) {
                Some("succeeded") => AgentTurnOutcome::Completed,
                Some("interrupted") => AgentTurnOutcome::Interrupted,
                Some("failed") => AgentTurnOutcome::Failed,
                _ => return Ok(None),
            };
            result.completed_at_ms = created;
            result.details = Some(AgentTranscriptDetails {
                outcome: Some(outcome),
                ..Default::default()
            });
        }
        // These are model context and timeline controls, not chat replies.
        _ => return Ok(None),
    }
    Ok(Some(result))
}

fn subagent_body(text: &str) -> &str {
    text.strip_prefix("<subagent ")
        .and_then(|s| s.split_once(">\n"))
        .and_then(|(_, s)| s.strip_suffix("\n</subagent>"))
        .unwrap_or(text)
}

fn is_image_file(file: &Value) -> bool {
    file["mime"]
        .as_str()
        .is_some_and(|mime| mime.starts_with("image/"))
}

fn file_part(id: String, file: &Value, at: Option<u64>) -> Option<AgentTranscriptPart> {
    let uri = file["source"]["uri"]
        .as_str()
        .or_else(|| file["uri"].as_str());
    AgentTranscriptPart::media_part(
        id,
        file["name"].as_str(),
        file["mime"].as_str(),
        uri,
        file["data"].as_str(),
        at,
    )
}

fn required_text<'a>(value: &'a Value, key: &str) -> Result<&'a str, OpenCodeTranscriptError> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or(OpenCodeTranscriptError::InvalidSnapshot)
}

fn content_part(
    message_id: &str,
    ordinal: usize,
    value: &Value,
) -> Result<Option<AgentTranscriptPart>, OpenCodeTranscriptError> {
    let kind = required_text(value, "type")?;
    // Text/reasoning have no IDs in v2; their content ordinal is stable as a
    // response grows. Tool IDs remain the provider's call ID.
    let id = format!("{message_id}:content:{ordinal}");
    let mut part = serde_json::json!({ "id": id, "type": kind });
    match kind {
        "text" | "reasoning" => {
            part["text"] = Value::String(required_text(value, "text")?.to_owned());
            part["time"] = serde_json::json!({ "start": value.get("time").and_then(|time| time.get("created")) });
        }
        "file" => {
            return Ok(file_part(
                id,
                value,
                timestamp_ms(value["time"].get("created")),
            ));
        }
        "tool" => {
            part["callID"] = Value::String(required_text(value, "id")?.to_owned());
            part["tool"] = Value::String(required_text(value, "name")?.to_owned());
            let mut state = value
                .get("state")
                .and_then(Value::as_object)
                .cloned()
                .ok_or(OpenCodeTranscriptError::InvalidSnapshot)?;
            if nonempty(state.get("status")) == Some("streaming") {
                state.insert("status".into(), Value::String("pending".into()));
            }
            if let Some(content) = state.get("content").and_then(Value::as_array) {
                let output = content
                    .iter()
                    .filter_map(|item| match item.get("type").and_then(Value::as_str) {
                        Some("text") => item.get("text").and_then(Value::as_str),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n\n");
                state.insert("output".into(), Value::String(output));
            }
            let time = value.get("time");
            state.insert(
                "time".into(),
                serde_json::json!({
                    "start": time.and_then(|time| time.get("ran").or_else(|| time.get("created"))),
                    "end": time.and_then(|time| time.get("completed"))
                }),
            );
            part["state"] = Value::Object(state);
        }
        _ => return Ok(None),
    }
    let mut projected = part.as_object().and_then(open_code_part);
    if let Some(part) = &mut projected {
        delegation::normalize(part, crate::AgentTranscriptKind::OpenCode);
        if let AgentTranscriptPart::Tool { tool, state, .. } = part
            && tool == delegation::DELEGATION_TOOL
        {
            let raw = &value["state"];
            let meta = &raw["metadata"];
            let output = &raw["output"];
            if let Some(id) = raw["input"]["sessionID"]
                .as_str()
                .or_else(|| raw["input"]["task_id"].as_str())
            {
                delegation::set(state, "continuation", id);
            }
            if let Some(id) = meta["sessionID"]
                .as_str()
                .or_else(|| output["sessionID"].as_str())
            {
                delegation::set(state, "child_id", id);
            }
            if state.status != crate::AgentToolStatus::Error
                && (meta["status"] == "running" || output["status"] == "running")
            {
                delegation::running(state);
            } else if let Some(text) = output["output"].as_str().or(state.output.as_deref()) {
                state.output = Some(super::super::content::bounded(subagent_body(text)));
            }
        }
    }
    Ok(projected)
}
