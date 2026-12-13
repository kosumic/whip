//! Pi's persisted session tree, projected into neutral chat messages.
use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::content::{MAX_BLOCKS, bounded, input_fields, result_text, string};
use super::file_session::{JsonlSessionCore, JsonlTranscriptAdapter};
use super::metadata::tool_input_json;
use super::model::{
    AgentCacheError, AgentFileDiff, AgentMessageRole, AgentNoticeLevel, AgentTokenUsage,
    AgentToolState, AgentToolStatus, AgentTranscriptDetails, AgentTranscriptInfo,
    AgentTranscriptKind, AgentTranscriptMessage, AgentTranscriptPart, AgentTranscriptState,
    AgentTranscriptStatus, AgentTurnOutcome, AgentTurnStatus,
};
use super::projection::{
    canonical_tool_input, normalize_user_images, project_turns, questions_from_input, timestamp_ms,
};

pub type PiSessionCore = JsonlSessionCore<PiTranscriptAdapter>;

#[derive(Clone, Debug, Serialize, Deserialize)]
struct ToolResult {
    #[serde(default)]
    child_status: Option<String>,
    #[serde(default)]
    child_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    children: Vec<PiChild>,
    #[serde(default)]
    images: Vec<super::model::AgentViewedImage>,
    call_id: String,
    output: Option<String>,
    failed: bool,
    timestamp: Option<u64>,
    diff: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct PiChild {
    #[serde(default)]
    child_id: Option<String>,
    agent: Option<String>,
    task: Option<String>,
    output: Option<String>,
    error: Option<String>,
    exit: Option<i64>,
    cancelled: bool,
    #[serde(default)]
    failed: bool,
}

impl PiChild {
    fn parse(value: &Value) -> Self {
        let last = value["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .rev()
            .find(|m| m["role"] == "assistant");
        Self {
            child_id: string(value, "sessionId").or_else(|| string(value, "taskId")),
            agent: string(value, "agent"),
            task: string(value, "task"),
            output: last.and_then(|m| result_text(&m["content"])),
            error: string(value, "errorMessage").or_else(|| string(value, "stderr")),
            exit: value["exitCode"].as_i64(),
            cancelled: value["stopReason"] == "aborted",
            failed: value["stopReason"] == "error",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct PiNode {
    id: String,
    parent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thinking_level: Option<String>,
    order: u64,
    message: Option<AgentTranscriptMessage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    shell_result: Option<Box<AgentTranscriptMessage>>,
    result: Option<ToolResult>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PiTranscriptAdapter {
    #[serde(default)]
    context: super::context::ContextTracker,
    #[serde(default)]
    context_leaf: Option<String>,
    session_id: String,
    nodes: Vec<PiNode>,
    info: AgentTranscriptInfo,
    header_matches: bool,
    #[serde(skip)]
    indexes: HashMap<String, usize>,
}

fn tool_part(id: String, block: &Value, at: Option<u64>) -> Option<AgentTranscriptPart> {
    let call_id = string(block, "id")?;
    let tool = string(block, "name")?;
    let input = canonical_tool_input(&tool, input_fields(&block["arguments"]));
    Some(AgentTranscriptPart::Tool {
        id,
        call_id,
        tool,
        timestamp_ms: at,
        state: AgentToolState {
            viewed_images: Vec::new(),
            status: AgentToolStatus::Running,
            input_json: tool_input_json(block.get("arguments")),
            questions: questions_from_input(&input),
            input,
            output: None,
            error: None,
            title: string(&block["arguments"], "description"),
            started_at_ms: at,
            completed_at_ms: None,
            duration_ms: None,
            exit_code: None,
            files: Vec::new(),
            diagnostics: Vec::new(),
            loaded: Vec::new(),
        },
    })
}

fn details(message: &Value) -> AgentTranscriptDetails {
    let usage = message.get("usage").map(|usage| {
        let read = usage["cacheRead"].as_u64();
        let write = usage["cacheWrite"].as_u64();
        AgentTokenUsage {
            input: usage["input"].as_u64().map(|input| {
                input
                    .saturating_add(read.unwrap_or(0))
                    .saturating_add(write.unwrap_or(0))
            }),
            output: usage["output"].as_u64(),
            reasoning: usage["reasoning"].as_u64(),
            cache_read: read,
            cache_write: write,
            total: usage["totalTokens"].as_u64(),
        }
    });
    AgentTranscriptDetails {
        model: string(message, "model"),
        reasoning_effort: string(message, "thinkingLevel"),
        provider: string(message, "provider"),
        usage,
        usage_id: string(message, "responseId"),
        context_window: None,
        outcome: match message["stopReason"].as_str() {
            Some("stop" | "length") => Some(AgentTurnOutcome::Completed),
            Some("aborted") => Some(AgentTurnOutcome::Interrupted),
            Some("error") => Some(AgentTurnOutcome::Failed),
            _ => None,
        },
    }
}

fn project_message(record: &Value, id: &str) -> Option<AgentTranscriptMessage> {
    let message = &record["message"];
    let role = match message["role"].as_str()? {
        "user" => AgentMessageRole::User,
        "assistant" => AgentMessageRole::Assistant,
        _ => return None,
    };
    let at =
        timestamp_ms(message.get("timestamp")).or_else(|| timestamp_ms(record.get("timestamp")));
    let mut parts = Vec::new();
    match &message["content"] {
        Value::String(text) if !text.trim().is_empty() => parts.push(AgentTranscriptPart::Text {
            id: format!("{id}:text"),
            text: bounded(text),
            timestamp_ms: at,
        }),
        Value::Array(blocks) => {
            for (index, block) in blocks.iter().take(MAX_BLOCKS).enumerate() {
                let id = format!("{id}:{index}");
                let part = match block["type"].as_str() {
                    Some("text") => string(block, "text").map(|text| AgentTranscriptPart::Text {
                        id,
                        text,
                        timestamp_ms: at,
                    }),
                    Some("thinking")
                        if role == AgentMessageRole::Assistant && block["redacted"] != true =>
                    {
                        string(block, "thinking").map(|text| AgentTranscriptPart::Reasoning {
                            id,
                            text,
                            timestamp_ms: at,
                        })
                    }
                    Some("toolCall") if role == AgentMessageRole::Assistant => {
                        tool_part(id, block, at)
                    }
                    Some("image") if role == AgentMessageRole::User => block["mimeType"]
                        .as_str()
                        .zip(block["data"].as_str())
                        .filter(|(mime, data)| mime.starts_with("image/") && !data.is_empty())
                        .map(|(mime, data)| AgentTranscriptPart::Image {
                            id,
                            source: format!("data:{mime};base64,{data}"),
                            timestamp_ms: at,
                        }),
                    _ => None,
                };
                parts.extend(part);
            }
        }
        _ => {}
    }
    let details = (role == AgentMessageRole::Assistant).then(|| details(message));
    let outcome = details.as_ref().and_then(|details| details.outcome);
    let error = (outcome == Some(AgentTurnOutcome::Failed))
        .then(|| string(message, "errorMessage").unwrap_or_else(|| "Pi request failed".into()));
    if matches!(
        outcome,
        Some(AgentTurnOutcome::Failed | AgentTurnOutcome::Interrupted)
    ) {
        parts.push(AgentTranscriptPart::Notice {
            id: format!("{id}:notice"),
            level: if error.is_some() {
                AgentNoticeLevel::Error
            } else {
                AgentNoticeLevel::Warning
            },
            text: error
                .clone()
                .unwrap_or_else(|| "Request interrupted".into()),
            summary: None,
            timestamp_ms: at,
            questions: Vec::new(),
        });
    }
    if parts.is_empty()
        && details
            .as_ref()
            .is_none_or(|details| details.usage.is_none())
    {
        return None;
    }
    let mut message = AgentTranscriptMessage {
        id: id.to_owned(),
        role,
        parent_id: None,
        created_at_ms: at,
        completed_at_ms: (role == AgentMessageRole::Assistant)
            .then_some(at)
            .flatten(),
        error,
        parts,
        diffs: Vec::new(),
        details,
    };
    normalize_user_images(&mut message);
    Some(message)
}

/// Pi writes a completed user-initiated command as one entry. Give it its
/// own user turn and shell card so its exit status belongs to that command.
fn bash_messages(
    record: &Value,
    id: &str,
) -> Option<(AgentTranscriptMessage, Box<AgentTranscriptMessage>)> {
    let raw = &record["message"];
    let command = string(raw, "command")?;
    let prefix = if raw["excludeFromContext"] == true {
        "!!"
    } else {
        "!"
    };
    let at = timestamp_ms(raw.get("timestamp")).or_else(|| timestamp_ms(record.get("timestamp")));
    let prompt = super::user_shell::prompt(id, &command, prefix, at);
    let mut result = super::user_shell::ShellResult {
        output: raw["output"].as_str().map(bounded),
        exit_code: raw["exitCode"].as_i64(),
        interrupted: raw["cancelled"] == true,
        completed: at,
        ..Default::default()
    }
    .message(&format!("{id}:result"), id, &format!("{id}:bash"), &command);
    if raw["truncated"] == true {
        result.parts.push(AgentTranscriptPart::Notice {
            id: format!("{id}:truncated"),
            level: AgentNoticeLevel::Info,
            text: "Shell output truncated".into(),
            summary: string(raw, "fullOutputPath"),
            questions: Vec::new(),
            timestamp_ms: at,
        });
    }
    Some((prompt, Box::new(result)))
}

fn project_subagents(
    messages: &mut [AgentTranscriptMessage],
    children: &HashMap<&str, &[PiChild]>,
) {
    for message in messages {
        if !message
            .parts
            .iter()
            .any(|p| matches!(p,AgentTranscriptPart::Tool {tool,..} if tool == "subagent"))
        {
            continue;
        }
        let mut projected = Vec::new();
        for mut part in std::mem::take(&mut message.parts) {
            super::delegation::normalize(&mut part, AgentTranscriptKind::Pi);
            if let AgentTranscriptPart::Tool {
                tool,
                state,
                call_id,
                ..
            } = &part
                && tool == super::DELEGATION_TOOL
            {
                let args: Value = state
                    .input_json
                    .as_deref()
                    .and_then(|s| serde_json::from_str(s).ok())
                    .unwrap_or_default();
                let tasks = args["tasks"]
                    .as_array()
                    .or_else(|| args["chain"].as_array());
                let results = children.get(call_id.as_str());
                let count = tasks
                    .map_or(0, Vec::len)
                    .max(results.map_or(0, |r| r.len()))
                    .min(MAX_BLOCKS);
                for i in 0..count {
                    let mut child = part.clone();
                    let AgentTranscriptPart::Tool { id, state, .. } = &mut child else {
                        unreachable!()
                    };
                    if tasks.is_some() || count > 1 {
                        *id = format!("{id}:child:{i}");
                    }
                    let task = tasks.and_then(|tasks| tasks.get(i));
                    let result = results.and_then(|results| results.get(i));
                    if let Some(task) = task {
                        state.input = input_fields(task);
                        state.input_json = tool_input_json(Some(task));
                    }
                    for (key, value) in [
                        (
                            "agent",
                            result
                                .and_then(|r| r.agent.as_deref())
                                .or_else(|| task?["agent"].as_str()),
                        ),
                        (
                            "assignment",
                            result
                                .and_then(|r| r.task.as_deref())
                                .or_else(|| task?["task"].as_str()),
                        ),
                    ] {
                        if let Some(text) = value {
                            super::delegation::set(state, key, text);
                        }
                    }
                    if let Some(r) = result {
                        if let Some(id) = &r.child_id {
                            super::delegation::set(state, "child_id", id);
                        }
                        let failed = r.failed
                            || r.exit.is_some_and(|code| code != 0)
                            || r.cancelled
                            || r.error.is_some() && r.exit.is_none();
                        state.output.clone_from(&r.output);
                        state.error = None;
                        let outcome = if r.cancelled {
                            "cancelled"
                        } else if failed {
                            "failed"
                        } else {
                            "completed"
                        };
                        super::delegation::finish(
                            state,
                            outcome,
                            if failed {
                                r.error.as_deref().or(r.output.as_deref())
                            } else {
                                r.output.as_deref()
                            },
                            state.completed_at_ms,
                        );
                    } else {
                        super::delegation::running(state);
                    }
                    projected.push(child);
                }
                if count > 0 {
                    // Some extensions return only a batch summary. Keep its scope
                    // explicit and preserve the identities of the declared children.
                    if results.is_none()
                        && let Some(summary) = state.error.as_ref().or(state.output.as_ref())
                    {
                        projected.push(AgentTranscriptPart::Notice {
                            id: format!("{}:batch-result", part.id()),
                            text: "Subagent batch result".into(),
                            summary: Some(summary.clone()),
                            questions: vec![],
                            level: if state.error.is_some() {
                                AgentNoticeLevel::Error
                            } else {
                                AgentNoticeLevel::Info
                            },
                            timestamp_ms: state.completed_at_ms,
                        });
                    }
                    continue;
                }
            }
            projected.push(part);
        }
        message.parts = projected;
    }
}

impl JsonlTranscriptAdapter for PiTranscriptAdapter {
    fn recent_message_refs(&self, limit: usize) -> Vec<&AgentTranscriptMessage> {
        let mut messages = Vec::new();
        let mut seen = HashSet::new();
        let mut current = self.nodes.iter().max_by_key(|node| node.order);
        while let Some(node) = current {
            if messages.len() >= limit || !seen.insert(&node.id) {
                break;
            }
            messages.extend(
                node.shell_result
                    .as_deref()
                    .into_iter()
                    .chain(node.message.as_ref())
                    .take(limit - messages.len()),
            );
            current = node
                .parent
                .as_ref()
                .and_then(|id| self.indexes.get(id))
                .map(|index| &self.nodes[*index]);
        }
        messages.reverse();
        messages
    }
    const AGENT: AgentTranscriptKind = AgentTranscriptKind::Pi;
    const CACHE_VERSION: u32 = 7;

    fn supports_cache(version: u32) -> bool {
        matches!(version, 1..=Self::CACHE_VERSION)
    }

    fn new(session_id: impl Into<String>) -> Self {
        let session_id = session_id.into();
        Self {
            info: AgentTranscriptInfo {
                id: session_id.clone(),
                title: None,
                directory: None,
                created_at_ms: None,
                updated_at_ms: None,
                context_usage: None,
            },
            session_id,
            nodes: Vec::new(),
            indexes: HashMap::new(),
            header_matches: false,
            context: super::context::ContextTracker::default(),
            context_leaf: None,
        }
    }

    fn session_id(&self) -> &str {
        &self.session_id
    }

    fn accept(&mut self, record: &Value, order: u64) {
        if record["type"] == "session" {
            // Herdr reports either the session ID or its authoritative absolute
            // path. A path also supports Pi's --session-dir and SDK locations.
            self.header_matches = record["id"].as_str().is_some_and(|id| {
                !id.is_empty() && (self.session_id.starts_with('/') || id == self.session_id)
            });
            if self.header_matches {
                self.info.directory = string(record, "cwd");
                self.info.created_at_ms = timestamp_ms(record.get("timestamp"));
            }
            return;
        }
        if !self.header_matches {
            return;
        }
        let Some(id) = string(record, "id") else {
            return;
        };
        let parent = record["parentId"].as_str();
        if parent != self.context_leaf.as_deref()
            && parent.is_some_and(|id| self.indexes.contains_key(id))
            && self.context_leaf.as_deref() != Some(&id)
        {
            self.context
                .invalidate(timestamp_ms(record.get("timestamp")));
        }
        self.context_leaf = Some(id.clone());
        self.context.pi(&self.session_id, record);
        self.info.context_usage.clone_from(&self.context.snapshot);
        if record["type"] == "session_info" {
            self.info.title = record["name"]
                .as_str()
                .and_then(super::title::session_title);
        }
        let raw = &record["message"];
        let (message, shell_result) = match record["type"].as_str() {
            Some("message") if raw["role"] == "bashExecution" => bash_messages(record, &id).unzip(),
            Some("message") => (project_message(record, &id), None),
            Some("compaction") => (
                Some(AgentTranscriptMessage::context_compaction(
                    &id,
                    string(record, "summary"),
                    timestamp_ms(record.get("timestamp")),
                )),
                None,
            ),
            _ => (None, None),
        };
        let result = (record["type"] == "message" && raw["role"] == "toolResult")
            .then(|| {
                string(raw, "toolCallId").map(|call_id| ToolResult {
                    call_id,
                    child_status: string(&raw["details"], "status"),
                    child_id: string(&raw["details"], "sessionId")
                        .or_else(|| string(&raw["details"], "taskId")),
                    children: if raw["toolName"] == "subagent" {
                        raw["details"]["results"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .take(MAX_BLOCKS)
                            .map(PiChild::parse)
                            .collect()
                    } else {
                        Vec::new()
                    },
                    output: result_text(&raw["content"]),
                    images: super::images::result_images(&raw["content"]),
                    failed: raw["isError"] == true,
                    timestamp: timestamp_ms(raw.get("timestamp"))
                        .or_else(|| timestamp_ms(record.get("timestamp"))),
                    diff: string(&raw["details"], "patch").or_else(|| {
                        string(&raw["details"], "diff")
                            .filter(|diff| diff.starts_with("@@ ") || diff.starts_with("--- "))
                    }),
                })
            })
            .flatten();
        let node = PiNode {
            id: id.clone(),
            parent: string(record, "parentId"),
            thinking_level: (record["type"] == "thinking_level_change")
                .then(|| string(record, "thinkingLevel"))
                .flatten(),
            order,
            message,
            shell_result,
            result,
        };
        if let Some(index) = self.indexes.get(&id).copied() {
            self.nodes[index] = node;
        } else {
            self.indexes.insert(id, self.nodes.len());
            self.nodes.push(node);
        }
        self.info.updated_at_ms = timestamp_ms(record.get("timestamp"));
    }

    fn snapshot(
        &self,
        revision: u64,
        status: AgentTranscriptStatus,
        error: Option<String>,
    ) -> AgentTranscriptState {
        // Pi resumes from the last persisted entry. Metadata nodes participate
        // in ancestry even when they have no visible message.
        let mut chain = Vec::new();
        let mut seen = HashSet::new();
        let mut current = self.nodes.iter().max_by_key(|node| node.order);
        while let Some(node) = current {
            if !seen.insert(&node.id) {
                break;
            }
            chain.push(node);
            current = node
                .parent
                .as_ref()
                .and_then(|id| self.indexes.get(id))
                .map(|index| &self.nodes[*index]);
        }
        chain.reverse();
        let mut messages = Vec::<AgentTranscriptMessage>::new();
        let mut tools = HashMap::<String, (usize, usize)>::new();
        let mut children = HashMap::new();
        let mut parent = None;
        let mut thinking_level = None;
        for node in chain {
            if node.thinking_level.is_some() {
                thinking_level = node.thinking_level.as_ref();
            }
            if let Some(message) = &node.message {
                let mut message = message.clone();
                if message.role == AgentMessageRole::User {
                    if node.shell_result.is_none() {
                        parent = Some(message.id.clone());
                    }
                } else {
                    message.parent_id.clone_from(&parent);
                    if let Some(details) = &mut message.details
                        && details.reasoning_effort.is_none()
                    {
                        details.reasoning_effort = thinking_level.cloned();
                    }
                }
                for (index, part) in message.parts.iter().enumerate() {
                    if let AgentTranscriptPart::Tool { call_id, .. } = part {
                        tools.insert(call_id.clone(), (messages.len(), index));
                    }
                }
                messages.push(message);
            }
            if let Some(shell_result) = &node.shell_result {
                messages.push(shell_result.as_ref().clone());
            }
            if let Some(result) = &node.result
                && let Some(&(mi, pi)) = tools.get(&result.call_id)
                && let AgentTranscriptPart::Tool { tool, state, .. } = &mut messages[mi].parts[pi]
            {
                state.viewed_images = if result.failed {
                    Vec::new()
                } else {
                    super::images::inspected_images(tool, &state.input, &result.images)
                };
                super::images::resolve_sources(
                    &mut state.viewed_images,
                    self.info.directory.as_deref(),
                );
                state.status = if result.failed {
                    AgentToolStatus::Error
                } else {
                    AgentToolStatus::Completed
                };
                if tool == "subagent" && !result.children.is_empty() {
                    children.insert(result.call_id.as_str(), result.children.as_slice());
                }
                state.output.clone_from(&result.output);
                state.error = result.failed.then(|| {
                    result
                        .output
                        .clone()
                        .unwrap_or_else(|| "Tool failed".into())
                });
                state.completed_at_ms = result.timestamp;
                state.duration_ms = state
                    .started_at_ms
                    .zip(result.timestamp)
                    .map(|(start, end)| end.saturating_sub(start));
                if tool == "subagent" {
                    if let Some(id) = &result.child_id {
                        super::delegation::set(state, "child_id", id);
                    }
                    if !result.failed {
                        match result.child_status.as_deref() {
                            Some("running" | "queued" | "started") => {
                                super::delegation::running(state);
                            }
                            Some("cancelled" | "aborted") => super::delegation::finish(
                                state,
                                "cancelled",
                                result.output.as_deref(),
                                result.timestamp,
                            ),
                            Some("failed" | "error") => super::delegation::finish(
                                state,
                                "failed",
                                result.output.as_deref(),
                                result.timestamp,
                            ),
                            None if result.children.is_empty()
                                && (super::delegation::flag(state, "async")
                                    || super::delegation::flag(state, "background")) =>
                            {
                                super::delegation::running(state);
                            }
                            _ => {}
                        }
                    }
                }
                if let Some(diff) = &result.diff
                    && let Some(path) = state.input.iter().find(|field| field.key == "path")
                    && let super::model::AgentScalarValue::String { value } = &path.value
                {
                    state.files = vec![AgentFileDiff::normalized(
                        value.clone(),
                        Some(diff.clone()),
                        None,
                        None,
                        None,
                        None,
                    )];
                }
            }
        }
        project_subagents(&mut messages, &children);
        let mut turns = project_turns(&messages);
        if let Some(turn) = turns.last_mut()
            && turn.assistant_message_ids.is_empty()
        {
            turn.status = AgentTurnStatus::Working;
        }
        AgentTranscriptState {
            session_id: self.session_id.clone(),
            agent: Self::AGENT,
            revision,
            status,
            error,
            info: Some(self.info.clone()),
            messages,
            turns,
        }
    }

    fn restore(&mut self, offset: u64) -> Result<(), AgentCacheError> {
        for (index, node) in self.nodes.iter_mut().enumerate() {
            if node.order > offset || self.indexes.insert(node.id.clone(), index).is_some() {
                return Err(AgentCacheError::Malformed(
                    "invalid Pi node offsets/IDs".into(),
                ));
            }
            if let Some(message) = &mut node.message {
                normalize_user_images(message);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
