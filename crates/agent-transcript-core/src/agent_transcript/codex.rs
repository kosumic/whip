//! Codex JSONL framing, wire adaptation, caching, and incremental session core.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::history_gate::{
    InitialHistoryGate, advance_revision, next_status_update, status_update,
};
use super::jsonl::{
    CodexBindResult, CodexIngestResult, CodexSourceIdentity, FileSourceCursor,
    TranscriptJsonlFramer, TranscriptParseError,
};
use super::metadata::{CodexUsageTracker, tool_duration, tool_input_json};
use super::model::{
    AgentCacheError, AgentField, AgentFileDiff, AgentMessageRole, AgentNoticeLevel,
    AgentScalarValue, AgentToolState, AgentToolStatus, AgentTranscriptDelta,
    AgentTranscriptDetails, AgentTranscriptInfo, AgentTranscriptKind, AgentTranscriptMessage,
    AgentTranscriptPart, AgentTranscriptState, AgentTranscriptStatus, AgentTranscriptTurn,
    AgentTranscriptUpdate, AgentTranscriptView, AgentTurnOutcome,
};
#[cfg(test)]
use super::opencode::OpenCodeSessionCore;
use super::projection::{
    ParsedToolResult, canonical_tool_input, codex_prompt_content, command_title, detail, fields,
    fields_with_cwd, format_plan, injected_user_context, legacy_change_files, nonempty, object,
    parse_tool_status, project_turns, put_field, questions_from_input, scalar_fields, text_content,
    timestamp_ms, tool_result, translate_tool, unified_diff_files, user_prompt_parts,
};
use crate::codex::rollout_reducer::CodexProjectionChanges;
use crate::codex::rollout_wire::{
    CodexHistoryMode, Event as CodexEvent, ResponseItem as CodexResponseItem, TurnContext,
    TurnItem, decode_turn_item, interactive_response_notice, question_reply_text,
};
use crate::codex::{CodexRolloutReducer, RolloutRecord, decode_rollout_record};

use super::user_shell::{self, ShellResult};

pub(crate) fn shell_command_text(argv: &[String]) -> String {
    match argv {
        [.., flag, command] if matches!(flag.as_str(), "-lc" | "-c" | "-Command" | "/c") => {
            command.clone()
        }
        _ => argv.join(" "),
    }
}

fn command_output(payload: &Map<String, Value>) -> Option<String> {
    if let Some(output) = payload.get("aggregated_output").and_then(Value::as_str) {
        return Some(output.to_owned());
    }
    let stdout = payload.get("stdout").and_then(Value::as_str);
    let stderr = payload.get("stderr").and_then(Value::as_str);
    super::joined_output(stdout, stderr)
}

fn shell_record(text: &str) -> Option<(&str, ShellResult)> {
    let body = text
        .strip_prefix("<user_shell_command>\n<command>\n")?
        .strip_suffix("\n</result>\n</user_shell_command>")?;
    let (command, result) = body.split_once("\n</command>\n<result>\nExit code: ")?;
    let (exit, result) = result.split_once("\nDuration: ")?;
    let (duration, output) = result.split_once(" seconds\nOutput:\n")?;
    let exit_code = exit.parse().ok()?;
    Some((
        command,
        ShellResult {
            exit_code: Some(exit_code),
            output: Some(super::content::bounded(output)),
            duration_ms: std::time::Duration::try_from_secs_f64(duration.parse().ok()?)
                .ok()
                .and_then(|d| d.as_millis().try_into().ok()),
            interrupted: exit_code == -1 && output.trim() == "command aborted by user",
            ..Default::default()
        },
    ))
}

const RECENT_NOTICE_ID: &str = "whip:recent-history";
const UNSUPPORTED_HISTORY_MODE: &str = "Unsupported Codex SessionMeta.history_mode";
const SHELL_RESULT_PREFIX: &str = "shell-result:";
const CODEX_CACHE_SCHEMA_VERSION: u32 = 4;

fn legacy_event_audio(
    payload: &Map<String, Value>,
    id: &str,
    at: Option<u64>,
) -> Vec<AgentTranscriptPart> {
    let list = |key| {
        payload
            .get(key)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
    };
    let mut inline = list("audio")
        .filter_map(Value::as_str)
        .map(|url| (url, false));
    let mut refs = list("audio_references").filter_map(|r| {
        r["file_id"]
            .as_str()
            .map(|v| (v, true))
            .or_else(|| r["audio_url"].as_str().map(|v| (v, false)))
    });
    let order = list("audio_order")
        .filter_map(Value::as_str)
        .collect::<Vec<_>>();
    let mut ordered = Vec::new();
    if !order.is_empty()
        && order.iter().filter(|kind| **kind == "inline").count() == inline.clone().count()
        && order.iter().filter(|kind| **kind == "file").count() == refs.clone().count()
    {
        for kind in order {
            ordered.extend(if kind == "inline" {
                inline.next()
            } else {
                refs.next()
            });
        }
    } else if refs.clone().any(|(_, file)| !file) {
        ordered.extend(refs);
    } else {
        ordered.extend(inline);
        ordered.extend(refs);
    }
    ordered.extend(
        list("local_audio")
            .filter_map(Value::as_str)
            .map(|path| (path, false)),
    );
    ordered
        .into_iter()
        .enumerate()
        .map(|(i, (source, file_id))| {
            AgentTranscriptPart::audio_attachment(
                format!("user:{id}:audio:{i}"),
                source,
                file_id,
                at,
            )
        })
        .collect()
}

#[cfg(test)]
mod benchmark;
mod delegations;
#[cfg(test)]
mod metadata_tests;

#[derive(Clone, Debug)]
struct ToolLocation {
    message_id: String,
}

#[derive(Clone, Debug)]
struct PendingTool {
    target_id: String,
    tool: String,
    input: Vec<AgentField>,
    continuation: bool,
    files: Vec<AgentFileDiff>,
}

#[derive(Clone, Debug)]
pub struct CodexTranscriptAdapter {
    context: super::context::ContextTracker,
    delegations: delegations::Delegations,
    delegation_records: Vec<(String, Option<u64>, Value)>,
    delegation_origins: HashMap<String, String>,
    model: Option<String>,
    reasoning_effort: Option<String>,
    provider: Option<String>,
    usage_tracker: CodexUsageTracker,
    session_id: String,
    directory: Option<String>,
    prompt_title: Option<String>,
    native_title: Option<String>,
    messages: Vec<AgentTranscriptMessage>,
    message_indexes: HashMap<String, usize>,
    tools: HashMap<String, ToolLocation>,
    pending_tools: HashMap<String, PendingTool>,
    process_tools: HashMap<i64, String>,
    recent_messages: HashMap<String, (String, u64, bool)>,
    shell_echoes: Vec<String>,
    sequence: u64,
    active_user_message_id: Option<String>,
    active_assistant_message_id: Option<String>,
    history_mode: CodexHistoryMode,
    rollout_reducer: CodexRolloutReducer,
}

impl CodexTranscriptAdapter {
    pub fn new(session_id: impl Into<String>) -> Self {
        let session_id = session_id.into();
        Self {
            delegations: delegations::Delegations::default(),
            delegation_records: Vec::new(),
            delegation_origins: HashMap::new(),
            model: None,
            reasoning_effort: None,
            provider: None,
            usage_tracker: CodexUsageTracker::default(),
            context: super::context::ContextTracker::default(),
            session_id,
            directory: None,
            prompt_title: None,
            native_title: None,
            messages: Vec::new(),
            message_indexes: HashMap::new(),
            tools: HashMap::new(),
            pending_tools: HashMap::new(),
            process_tools: HashMap::new(),
            recent_messages: HashMap::new(),
            shell_echoes: Vec::new(),
            sequence: 0,
            active_user_message_id: None,
            active_assistant_message_id: None,
            history_mode: CodexHistoryMode::Unselected,
            rollout_reducer: CodexRolloutReducer::default(),
        }
    }

    pub fn accept(&mut self, value: &Value) -> bool {
        self.accept_incremental(value).handled
    }

    fn accept_incremental(&mut self, value: &Value) -> CodexAdapterUpdate {
        let context_record = matches!(value["type"].as_str(), Some("turn_context" | "compacted"))
            || (value["type"] == "event_msg"
                && (matches!(
                    value["payload"]["type"].as_str(),
                    Some("token_count" | "context_compacted" | "thread_rolled_back")
                ) || value["payload"]["item"]["type"] == "ContextCompaction"));
        // Ordinary text/tool traffic must not clone the last accounting snapshot.
        let before = context_record.then(|| self.context.snapshot.clone());
        if context_record
            && matches!(
                self.history_mode,
                CodexHistoryMode::Legacy | CodexHistoryMode::Paginated
            )
        {
            self.context.codex(&self.session_id, value);
        }
        let mut update = self.accept_content_incremental(value);
        if before.is_some_and(|before| before != self.context.snapshot) {
            update.handled = true;
            update.deltas.push(AgentTranscriptDelta::InfoChanged {
                info: Some(self.info()),
            });
        }
        update
    }

    fn accept_content_incremental(&mut self, value: &Value) -> CodexAdapterUpdate {
        // Compare metadata where it changes; ordinary content records must not
        // copy session identity, directory, or title just to detect a change.
        let mut info_changed = false;
        self.sequence = self.sequence.saturating_add(1);
        let decoded = decode_rollout_record(value);
        let record = value.as_object();
        let at = timestamp_ms(record.and_then(|record| record.get("timestamp")));
        // Later metadata may belong to copied fork history. Only the first header
        // owns this rollout's projection and identity.
        let selecting_mode = self.history_mode == CodexHistoryMode::Unselected;
        if selecting_mode {
            match &decoded {
                RolloutRecord::SessionMeta(meta) => self.history_mode = meta.history_mode,
                RolloutRecord::Unknown { kind, .. } if kind == "session_meta" => {
                    self.history_mode = CodexHistoryMode::Unsupported;
                }
                _ => {}
            }
        }
        let paginated = self.history_mode == CodexHistoryMode::Paginated;
        let legacy = self.history_mode == CodexHistoryMode::Legacy;
        if (legacy || paginated)
            && let Some(parts) = self.delegations.accept(value, at)
        {
            let turn = self.delegation_record_owner(value);
            for part in parts {
                self.publish_delegation(part, turn.as_deref(), at);
            }
            // Legacy history can start with just a tool, before a user turn exists.
            if let Some(owner) = turn.or_else(|| self.active_assistant_message_id.clone()) {
                self.delegation_records.push((owner, at, value.clone()));
            }
            let projection = self.rollout_reducer.take_changes();
            return self.projection_update(projection, true, legacy, false);
        }
        let mut projection = if paginated {
            self.rollout_reducer.accept(&decoded, at, self.sequence)
        } else {
            CodexProjectionChanges::default()
        };
        let handled = match &decoded {
            RolloutRecord::SessionMeta(payload) if selecting_mode => {
                self.provider.clone_from(&payload.model_provider);
                if let Some(id) = payload.id.as_ref().filter(|id| !id.is_empty()) {
                    info_changed |= self.session_id != *id;
                    self.session_id.clone_from(id);
                }
                info_changed |= self.update_directory(payload.cwd.as_deref());
                true
            }
            RolloutRecord::TurnContext(context) => {
                info_changed |= self.accept_context(context, legacy);
                true
            }
            RolloutRecord::Event(CodexEvent::ItemCompleted(completed)) => {
                if legacy
                    && let TurnItem::ImageView(item) = decode_turn_item(completed.item.clone())
                {
                    self.accept_image_view(&item.id, item.path.as_deref(), at);
                }
                // Legacy persistence also permits item-only plans. Project supported
                // content in place without handing the rollout to the paginated reducer.
                if legacy
                    && let TurnItem::Plan(plan) = decode_turn_item(completed.item.clone())
                    && !plan.text.trim().is_empty()
                {
                    self.put_part(
                        AgentTranscriptPart::Plan {
                            id: plan.id,
                            text: plan.text,
                            timestamp_ms: at,
                        },
                        at,
                    );
                }
                true
            }
            RolloutRecord::Event(CodexEvent::Legacy(payload)) if legacy => {
                if let Some(payload) = payload.as_object() {
                    if payload.get("type").and_then(Value::as_str) == Some("token_count") {
                        let changed = self.accept_usage(payload, at);
                        return CodexAdapterUpdate {
                            handled: changed,
                            reset: changed,
                            deltas: Vec::new(),
                        };
                    }
                    self.accept_event(payload, at);
                }
                true
            }
            RolloutRecord::ResponseItem(CodexResponseItem::Known { value }) if legacy => {
                if let Some(payload) = value.as_object() {
                    self.accept_response(payload, at);
                }
                true
            }
            RolloutRecord::Event(CodexEvent::TurnStarted(_)) => {
                if legacy {
                    self.begin_turn();
                }
                true
            }
            RolloutRecord::Event(CodexEvent::TurnComplete(completed)) => {
                if legacy {
                    let id = self.assistant_message_id(at);
                    self.complete_message(
                        &id,
                        completed.error.as_ref().map(|error| error.message.clone()),
                        at,
                    );
                    self.begin_turn();
                }
                true
            }
            RolloutRecord::Event(CodexEvent::ThreadRolledBack(rollback)) => {
                if legacy {
                    self.rollback_legacy(rollback.num_turns);
                }
                true
            }
            RolloutRecord::Event(CodexEvent::TurnAborted(_)) => {
                if legacy {
                    let id = self.assistant_message_id(at);
                    if let Some(message) = self.message_mut(&id) {
                        message.completed_at_ms = at;
                        message
                            .details
                            .get_or_insert_with(AgentTranscriptDetails::default)
                            .outcome = Some(AgentTurnOutcome::Interrupted);
                    }
                    self.begin_turn();
                }
                true
            }
            RolloutRecord::Event(CodexEvent::ItemStarted(_)) | RolloutRecord::Compacted(_) => true,
            RolloutRecord::AppServerLike(value) if legacy => {
                if let Some(record) = value.as_object() {
                    match nonempty(record.get("type")) {
                        Some("thread.started") => {
                            if let Some(id) = nonempty(record.get("thread_id")).or_else(|| {
                                object(record.get("thread"))
                                    .and_then(|thread| nonempty(thread.get("id")))
                            }) {
                                info_changed |= self.session_id != id;
                                id.clone_into(&mut self.session_id);
                            }
                            true
                        }
                        Some("item.completed") => {
                            if let Some(item) = object(record.get("item")) {
                                self.accept_completed_item(item, at);
                            }
                            true
                        }
                        _ => false,
                    }
                } else {
                    false
                }
            }
            RolloutRecord::SessionMeta(_)
            | RolloutRecord::AppServerLike(_)
            | RolloutRecord::KnownIrrelevant
            | RolloutRecord::Event(
                CodexEvent::Legacy(_) | CodexEvent::KnownIrrelevant | CodexEvent::Unknown { .. },
            )
            | RolloutRecord::ResponseItem(
                CodexResponseItem::Known { .. } | CodexResponseItem::Unknown { .. },
            )
            | RolloutRecord::Unknown { .. } => false,
        };
        if matches!(
            &decoded,
            RolloutRecord::Event(CodexEvent::ThreadRolledBack(_))
        ) {
            self.restore_delegations_after_rollback(&mut projection);
        }
        let handled =
            handled || (selecting_mode && self.history_mode != CodexHistoryMode::Unselected);
        // Native custom thread names live in session_index.jsonl / SQLite, not
        // SessionMeta. Derive only from the history we already project. Revisit
        // the first prompt after rollback; a source reset creates a fresh adapter.
        if self.prompt_title.is_none()
            || matches!(
                decoded,
                RolloutRecord::Event(CodexEvent::ThreadRolledBack(_))
            )
        {
            let prompt_title = super::title::first_prompt_title(self.projected_messages());
            info_changed |= self.native_title.is_none() && self.prompt_title != prompt_title;
            self.prompt_title = prompt_title;
        }
        let reset = (selecting_mode && self.history_mode != CodexHistoryMode::Unselected)
            || (legacy && handled);
        self.projection_update(projection, handled, reset, info_changed)
    }

    fn projection_update(
        &self,
        projection: CodexProjectionChanges,
        handled: bool,
        reset: bool,
        info_changed: bool,
    ) -> CodexAdapterUpdate {
        let mut deltas = Vec::new();
        if info_changed {
            deltas.push(AgentTranscriptDelta::InfoChanged {
                info: Some(self.info()),
            });
        }
        if self.history_mode == CodexHistoryMode::Paginated && !reset {
            if let Some(length) = projection.messages_truncated_to {
                deltas.push(AgentTranscriptDelta::MessagesTruncated {
                    length: u32::try_from(length).unwrap_or(u32::MAX),
                });
            }
            for index in projection.message_indexes {
                if let Some(message) = self.rollout_reducer.messages().get(index) {
                    deltas.push(AgentTranscriptDelta::MessageUpserted {
                        index: u32::try_from(index).unwrap_or(u32::MAX),
                        message: message.clone(),
                    });
                }
            }
            if let Some(length) = projection.turns_truncated_to {
                deltas.push(AgentTranscriptDelta::TurnsTruncated {
                    length: u32::try_from(length).unwrap_or(u32::MAX),
                });
            }
            for index in projection.turn_indexes {
                if let Some(turn) = self.rollout_reducer.turns().get(index) {
                    deltas.push(AgentTranscriptDelta::TurnUpserted {
                        index: u32::try_from(index).unwrap_or(u32::MAX),
                        turn: turn.clone(),
                    });
                }
            }
        }
        CodexAdapterUpdate {
            // Paginated notices arrive through otherwise legacy events. Their
            // projection deltas must publish even without legacy handling.
            handled: handled || !deltas.is_empty(),
            reset,
            deltas,
        }
    }

    fn info(&self) -> AgentTranscriptInfo {
        AgentTranscriptInfo {
            id: self.session_id.clone(),
            title: self.title().map(str::to_owned),
            directory: self.directory.clone(),
            created_at_ms: None,
            updated_at_ms: None,
            context_usage: self.context.snapshot.clone(),
        }
    }

    fn title(&self) -> Option<&str> {
        self.native_title
            .as_deref()
            .or(self.prompt_title.as_deref())
    }

    fn mark_recent_history(&mut self) {
        let notice = AgentTranscriptPart::Notice {
            id: RECENT_NOTICE_ID.into(),
            level: AgentNoticeLevel::Info,
            text: "Recent activity. Scroll up while connected to load earlier records.".into(),
            summary: None,
            timestamp_ms: None,
            questions: Vec::new(),
        };
        match self.history_mode {
            CodexHistoryMode::Paginated => {
                self.rollout_reducer
                    .begin_recent_history(RECENT_NOTICE_ID, notice);
            }
            CodexHistoryMode::Legacy => {
                self.put_part(notice, None);
                self.begin_turn();
            }
            _ => {}
        }
    }

    fn projected_messages(&self) -> &[AgentTranscriptMessage] {
        match self.history_mode {
            CodexHistoryMode::Paginated => self.rollout_reducer.messages(),
            CodexHistoryMode::Legacy => &self.messages,
            CodexHistoryMode::Unselected | CodexHistoryMode::Unsupported => &[],
        }
    }

    fn projected_turns(&self) -> Option<&[AgentTranscriptTurn]> {
        (self.history_mode == CodexHistoryMode::Paginated).then(|| self.rollout_reducer.turns())
    }

    #[cfg(test)]
    fn unsupported_counts(&self) -> (u64, u64, u64, u64) {
        self.rollout_reducer.unsupported_counts()
    }

    fn effective_status(&self, status: AgentTranscriptStatus) -> AgentTranscriptStatus {
        if self.history_mode == CodexHistoryMode::Unsupported {
            AgentTranscriptStatus::Unavailable
        } else {
            status
        }
    }

    pub fn snapshot(
        &self,
        revision: u64,
        status: AgentTranscriptStatus,
        error: Option<String>,
    ) -> AgentTranscriptState {
        let error = if self.history_mode == CodexHistoryMode::Unsupported {
            Some(UNSUPPORTED_HISTORY_MODE.to_owned())
        } else {
            error
        };
        let messages = self.projected_messages().to_vec();
        let turns = self
            .projected_turns()
            .map(<[AgentTranscriptTurn]>::to_vec)
            .unwrap_or_else(|| project_turns(&messages));
        AgentTranscriptState {
            session_id: self.session_id.clone(),
            agent: AgentTranscriptKind::Codex,
            revision,
            status: self.effective_status(status),
            info: Some(self.info()),
            messages,
            turns,
            error,
        }
    }

    /*
     * Everything below this point is the deliberately retained legacy
     * response/EventMsg adapter. Current paginated history does not use its
     * text/proximity identity heuristics.
     */

    fn put_message(&mut self, message: AgentTranscriptMessage) {
        if let Some(index) = self.message_indexes.get(&message.id).copied() {
            self.messages[index] = message;
        } else {
            self.message_indexes
                .insert(message.id.clone(), self.messages.len());
            self.messages.push(message);
        }
    }

    fn message(&self, id: &str) -> Option<&AgentTranscriptMessage> {
        self.message_indexes
            .get(id)
            .and_then(|index| self.messages.get(*index))
    }

    fn message_mut(&mut self, id: &str) -> Option<&mut AgentTranscriptMessage> {
        let index = *self.message_indexes.get(id)?;
        self.messages.get_mut(index)
    }

    fn begin_turn(&mut self) {
        self.shell_echoes.clear();
        self.reasoning_effort = None;
        self.active_user_message_id = None;
        self.active_assistant_message_id = None;
    }

    fn update_directory(&mut self, directory: Option<&str>) -> bool {
        let Some(directory) = directory.filter(|directory| !directory.is_empty()) else {
            return false;
        };
        if self.directory.as_deref() == Some(directory) {
            return false;
        }
        directory.clone_into(self.directory.get_or_insert_default());
        true
    }

    fn accept_context(&mut self, context: &TurnContext, legacy: bool) -> bool {
        self.model.clone_from(&context.model);
        self.reasoning_effort.clone_from(&context.reasoning_effort);
        let directory_changed = self.update_directory(context.cwd.as_deref());
        if legacy {
            let model = self.model.clone();
            let provider = self.provider.clone();
            if let Some(id) = self.active_assistant_message_id.clone()
                && let Some(message) = self.message_mut(&id)
            {
                let details = message
                    .details
                    .get_or_insert_with(AgentTranscriptDetails::default);
                details.model = model;
                details
                    .reasoning_effort
                    .clone_from(&context.reasoning_effort);
                details.provider = provider;
            }
        }
        directory_changed
    }

    fn complete_message(&mut self, id: &str, error: Option<String>, at: Option<u64>) {
        if id.starts_with(SHELL_RESULT_PREFIX) && error.is_none() {
            return; // The shell result already carries its own completion and exit status.
        }
        if let Some(message) = self.message_mut(id) {
            message.completed_at_ms = at;
            message
                .details
                .get_or_insert_with(AgentTranscriptDetails::default)
                .outcome = Some(if error.is_some() {
                AgentTurnOutcome::Failed
            } else {
                AgentTurnOutcome::Completed
            });
            message.error = error;
        }
    }

    fn accept_usage(&mut self, payload: &Map<String, Value>, at: Option<u64>) -> bool {
        let Some(usage) = self.usage_tracker.update(&Value::Object(payload.clone())) else {
            return false;
        };
        let id = if self.active_assistant_message_id.is_some()
            || self.active_user_message_id.is_some()
        {
            Some(self.assistant_message_id(at))
        } else {
            self.messages
                .iter()
                .rev()
                .find(|message| message.role == AgentMessageRole::Assistant)
                .map(|message| message.id.clone())
        };
        let Some(message) = id.as_ref().and_then(|id| self.message_mut(id)) else {
            return false;
        };
        usage.apply(
            message
                .details
                .get_or_insert_with(AgentTranscriptDetails::default),
        );
        true
    }

    fn rollback_legacy(&mut self, num_turns: u32) {
        let turns = project_turns(&self.messages);
        let remove_count = usize::try_from(num_turns).unwrap_or(usize::MAX);
        let keep = turns.len().saturating_sub(remove_count);
        let removed_message_ids = turns[keep..]
            .iter()
            .flat_map(|turn| {
                turn.user_message_id
                    .iter()
                    .chain(&turn.assistant_message_ids)
            })
            .collect::<Vec<_>>();
        self.messages
            .retain(|message| !removed_message_ids.contains(&&message.id));
        self.message_indexes = self
            .messages
            .iter()
            .enumerate()
            .map(|(index, message)| (message.id.clone(), index))
            .collect();
        self.tools.clear();
        self.pending_tools.clear();
        self.process_tools.clear();
        self.recent_messages.clear();
        self.begin_turn();
    }

    fn user_content_message(
        &mut self,
        content: Option<&Value>,
        id: String,
        at: Option<u64>,
        explicit_id: bool,
    ) {
        let (text, structured) = match content.and_then(Value::as_array) {
            Some(items) => codex_prompt_content(items, &format!("user:{id}:text"), at),
            None => (text_content(content), None),
        };
        self.user_message(text, structured, id, at, explicit_id);
    }

    fn user_message(
        &mut self,
        text: String,
        structured: Option<Vec<AgentTranscriptPart>>,
        id: String,
        at: Option<u64>,
        explicit_id: bool,
    ) {
        if let Some((command, mut result)) = shell_record(text.trim()) {
            if let Some(index) = self.shell_echoes.iter().position(|cmd| cmd == command) {
                self.shell_echoes.remove(index);
            } else {
                result.completed = at;
                self.put_user_shell(&id, command, result);
            }
            return;
        }
        let text = question_reply_text(&text).unwrap_or(text);
        let text = text.trim().to_owned();
        if (text.is_empty() && structured.is_none()) || injected_user_context(&text) {
            return;
        }
        let parts =
            structured.unwrap_or_else(|| user_prompt_parts(&format!("user:{id}:text"), &text, at));
        let prompt_text = parts
            .iter()
            .filter_map(|part| match part {
                AgentTranscriptPart::Text { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n");
        let signature = format!(
            "user\n{}",
            if prompt_text.is_empty() {
                "[image]"
            } else {
                &prompt_text
            }
        );
        if let Some((existing, sequence, existing_explicit_id)) =
            self.recent_messages.get_mut(&signature)
            && self.sequence.saturating_sub(*sequence) <= 4
            && (!explicit_id || !*existing_explicit_id)
        {
            *sequence = self.sequence;
            let existing = existing.clone();
            if let Some(message) = self.message_mut(&existing) {
                let has_images = message
                    .parts
                    .iter()
                    .any(|part| matches!(part, AgentTranscriptPart::Image { .. }));
                let has_files = message
                    .parts
                    .iter()
                    .any(|part| matches!(part, AgentTranscriptPart::Attachment { .. }));
                if !has_images
                    && !has_files
                    && parts
                        .iter()
                        .any(|part| !matches!(part, AgentTranscriptPart::Text { .. }))
                {
                    // A plain-text echo can arrive first. Use the rich record's original order.
                    message.parts = parts;
                } else {
                    message
                        .parts
                        .extend(parts.into_iter().filter(|part| match part {
                            AgentTranscriptPart::Image { .. } => !has_images,
                            AgentTranscriptPart::Attachment { .. } => !has_files,
                            _ => false,
                        }));
                }
            }
            self.active_user_message_id = Some(existing);
            return;
        }
        let message_id = format!("user:{id}");
        self.recent_messages
            .insert(signature, (message_id.clone(), self.sequence, explicit_id));
        self.put_message(AgentTranscriptMessage {
            details: None,
            id: message_id.clone(),
            role: AgentMessageRole::User,
            parent_id: None,
            created_at_ms: at,
            completed_at_ms: None,
            error: None,
            parts,
            diffs: Vec::new(),
        });
        self.active_user_message_id = Some(message_id);
        self.active_assistant_message_id = None;
    }

    fn assistant_message_id(&mut self, at: Option<u64>) -> String {
        if let Some(id) = self.active_assistant_message_id.clone()
            && self.message(&id).is_some()
        {
            return id;
        }
        let id = format!(
            "assistant:{}",
            self.active_user_message_id
                .clone()
                .unwrap_or_else(|| self.sequence.to_string())
        );
        if self.message(&id).is_none() {
            self.put_message(AgentTranscriptMessage {
                details: Some(AgentTranscriptDetails {
                    model: self.model.clone(),
                    reasoning_effort: self.reasoning_effort.clone(),
                    provider: self.provider.clone(),
                    ..Default::default()
                }),
                id: id.clone(),
                role: AgentMessageRole::Assistant,
                parent_id: self.active_user_message_id.clone(),
                created_at_ms: at,
                completed_at_ms: None,
                error: None,
                parts: Vec::new(),
                diffs: Vec::new(),
            });
        }
        self.active_assistant_message_id = Some(id.clone());
        id
    }

    fn assistant_text(
        &mut self,
        text: String,
        id: String,
        at: Option<u64>,
        reasoning: bool,
        explicit_id: bool,
    ) {
        let text = text.trim().to_owned();
        if text.is_empty() {
            return;
        }
        let signature = format!(
            "{}\n{text}",
            if reasoning { "reasoning" } else { "assistant" }
        );
        if let Some((_, sequence, existing_explicit_id)) = self.recent_messages.get_mut(&signature)
            && self.sequence.saturating_sub(*sequence) <= 4
            && (!explicit_id || !*existing_explicit_id)
        {
            *sequence = self.sequence;
            return;
        }
        let message_id = self.assistant_message_id(at);
        let part_id = format!("{}:{id}", if reasoning { "reasoning" } else { "text" });
        self.recent_messages
            .insert(signature, (part_id.clone(), self.sequence, explicit_id));
        let part = if reasoning {
            AgentTranscriptPart::Reasoning {
                id: part_id,
                text,
                timestamp_ms: at,
            }
        } else {
            AgentTranscriptPart::Text {
                id: part_id,
                text,
                timestamp_ms: at,
            }
        };
        if let Some(message) = self.message_mut(&message_id) {
            message.parts.push(part);
        }
    }

    fn put_part(&mut self, part: AgentTranscriptPart, at: Option<u64>) {
        let message_id = self.assistant_message_id(at);
        let id = part.id().to_owned();
        if let Some(message) = self.message_mut(&message_id) {
            if let Some(index) = message.parts.iter().position(|current| current.id() == id) {
                message.parts[index] = part;
            } else {
                message.parts.push(part);
            }
        }
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "the reducer accepts the complete normalized tool event as distinct typed fields"
    )]
    fn tool(
        &mut self,
        id: String,
        name: String,
        status: AgentToolStatus,
        input: Option<Vec<AgentField>>,
        output: Option<String>,
        error: Option<String>,
        exit_code: Option<i64>,
        files: Vec<AgentFileDiff>,
        at: Option<u64>,
    ) {
        let key = format!("tool:{id}");
        let message_id = self
            .tools
            .get(&key)
            .map(|location| location.message_id.clone())
            .unwrap_or_else(|| self.assistant_message_id(at));
        let existing = self.message(&message_id).and_then(|message| {
            message.parts.iter().find_map(|part| {
                if let AgentTranscriptPart::Tool {
                    id,
                    state,
                    tool,
                    timestamp_ms,
                    ..
                } = part
                    && id == &key
                {
                    Some((state.clone(), tool.clone(), *timestamp_ms))
                } else {
                    None
                }
            })
        });
        let (old_state, old_name, old_at) = existing.unwrap_or((
            AgentToolState {
                viewed_images: Vec::new(),
                duration_ms: None,
                input_json: None,
                status: AgentToolStatus::Pending,
                input: Vec::new(),
                questions: Vec::new(),
                output: None,
                error: None,
                title: None,
                started_at_ms: at,
                completed_at_ms: None,
                exit_code: None,
                files: Vec::new(),
                diagnostics: Vec::new(),
                loaded: Vec::new(),
            },
            String::new(),
            at,
        ));
        let terminal = matches!(status, AgentToolStatus::Completed | AgentToolStatus::Error);
        let name = if name.is_empty() {
            if old_name.is_empty() {
                "tool".to_owned()
            } else {
                old_name
            }
        } else {
            name
        };
        let input = canonical_tool_input(&name, input.unwrap_or(old_state.input));
        let part = AgentTranscriptPart::Tool {
            id: key.clone(),
            call_id: id,
            tool: name,
            timestamp_ms: old_at,
            state: AgentToolState {
                viewed_images: old_state.viewed_images,
                duration_ms: old_state.duration_ms,
                input_json: old_state.input_json,
                status,
                questions: questions_from_input(&input),
                input,
                output: output.or(old_state.output),
                error: error.or(old_state.error),
                title: old_state.title,
                started_at_ms: old_state.started_at_ms.or(at),
                completed_at_ms: if terminal {
                    at
                } else {
                    old_state.completed_at_ms
                },
                exit_code: exit_code.or(old_state.exit_code),
                files: if files.is_empty() {
                    old_state.files
                } else {
                    files
                },
                diagnostics: old_state.diagnostics,
                loaded: old_state.loaded,
            },
        };
        if let Some(message) = self.message_mut(&message_id) {
            if let Some(index) = message.parts.iter().position(|current| current.id() == key) {
                message.parts[index] = part;
            } else {
                message.parts.push(part);
            }
        }
        self.tools.insert(key, ToolLocation { message_id });
    }

    fn accept_completed_item(&mut self, item: &Map<String, Value>, at: Option<u64>) {
        let kind = nonempty(item.get("type")).unwrap_or_default();
        let id = nonempty(item.get("id"))
            .map(str::to_owned)
            .unwrap_or_else(|| self.sequence.to_string());
        match kind {
            "message" if item.get("role").and_then(Value::as_str) == Some("user") => {
                self.user_content_message(item.get("content"), id, at, true);
            }
            "agent_message" => self.assistant_text(
                nonempty(item.get("text")).unwrap_or_default().to_owned(),
                id,
                at,
                false,
                true,
            ),
            "reasoning" => self.assistant_text(
                nonempty(item.get("text"))
                    .map(str::to_owned)
                    .unwrap_or_else(|| text_content(item.get("summary"))),
                id,
                at,
                true,
                true,
            ),
            "command_execution"
                if item.get("source").and_then(Value::as_str) == Some("user_shell") =>
            {
                self.accept_user_shell_event(&id, item, false, at);
            }
            "command_execution" => {
                let exit = item.get("exit_code").and_then(Value::as_i64);
                self.tool(
                    id,
                    "shell".to_owned(),
                    if exit.is_some_and(|code| code != 0) {
                        AgentToolStatus::Error
                    } else {
                        AgentToolStatus::Completed
                    },
                    Some(fields([("command", command_title(item.get("command")))])),
                    nonempty(item.get("aggregated_output")).map(str::to_owned),
                    exit.filter(|code| *code != 0)
                        .map(|code| format!("Exited with code {code}")),
                    exit,
                    Vec::new(),
                    at,
                );
            }
            "function_call" => {
                let name = nonempty(item.get("name")).unwrap_or("tool");
                let (tool, input, _, _, files) = translate_tool(name, item.get("arguments"));
                self.tool(
                    id,
                    tool,
                    parse_tool_status(item.get("status"), AgentToolStatus::Completed),
                    Some(input),
                    nonempty(item.get("output")).map(str::to_owned),
                    None,
                    None,
                    files,
                    at,
                );
            }
            _ => {}
        }
    }

    fn accept_response(&mut self, payload: &Map<String, Value>, at: Option<u64>) {
        let kind = nonempty(payload.get("type")).unwrap_or_default();
        let has_item_id = nonempty(payload.get("id")).is_some();
        let item_id = nonempty(payload.get("id"))
            .map(str::to_owned)
            .unwrap_or_else(|| self.sequence.to_string());
        let call_id = nonempty(payload.get("call_id"))
            .map(str::to_owned)
            .unwrap_or_else(|| item_id.clone());
        let input_call_id = call_id.clone();
        let raw_input = match kind {
            "local_shell_call" | "web_search_call" => payload.get("action"),
            "function_call" | "custom_tool_call" | "tool_search_call" => {
                payload.get("arguments").or_else(|| payload.get("input"))
            }
            _ => None,
        };
        match kind {
            "message" => {
                let content = text_content(payload.get("content"));
                match payload.get("role").and_then(Value::as_str) {
                    Some("assistant") => {
                        self.assistant_text(content, item_id, at, false, has_item_id);
                    }
                    Some("user") => {
                        self.user_content_message(payload.get("content"), item_id, at, has_item_id);
                    }
                    _ => {}
                }
            }
            "reasoning" => self.assistant_text(
                text_content(payload.get("summary")),
                item_id,
                at,
                true,
                has_item_id,
            ),
            "local_shell_call" => {
                let (tool, input, _, _, files) = translate_tool("shell", payload.get("action"));
                self.tool(
                    call_id,
                    tool,
                    parse_tool_status(payload.get("status"), AgentToolStatus::Running),
                    Some(input),
                    None,
                    None,
                    None,
                    files,
                    at,
                );
            }
            "function_call" | "custom_tool_call" | "tool_search_call" => {
                let name = nonempty(payload.get("name"))
                    .or_else(|| nonempty(payload.get("execution")))
                    .unwrap_or("tool");
                let raw = payload.get("arguments").or_else(|| payload.get("input"));
                let (tool, input, process_id, continuation, files) = translate_tool(name, raw);
                let target_id = if continuation {
                    process_id.and_then(|id| self.process_tools.get(&id).cloned())
                } else {
                    None
                }
                .unwrap_or_else(|| call_id.clone());
                let current = self.tool_state(&target_id);
                self.pending_tools.insert(
                    call_id,
                    PendingTool {
                        target_id: target_id.clone(),
                        tool: tool.clone(),
                        input: input.clone(),
                        continuation,
                        files: files.clone(),
                    },
                );
                self.tool(
                    target_id,
                    tool,
                    AgentToolStatus::Running,
                    Some(
                        current
                            .as_ref()
                            .map(|state| state.input.clone())
                            .unwrap_or(input),
                    ),
                    current.and_then(|state| state.output),
                    None,
                    None,
                    files,
                    at,
                );
            }
            "function_call_output" | "custom_tool_call_output" | "tool_search_output" => {
                if let Some(pending) = self.pending_tools.remove(&call_id) {
                    let result = if kind == "tool_search_output" {
                        ParsedToolResult {
                            output: detail(payload.get("tools")),
                            error: (payload.get("status").and_then(Value::as_str)
                                == Some("failed"))
                            .then(|| "Tool search failed".to_owned()),
                            exit_code: None,
                            process_id: None,
                            running: false,
                        }
                    } else {
                        tool_result(payload.get("output"))
                    };
                    if let Some(process) = result.process_id {
                        self.process_tools
                            .insert(process, pending.target_id.clone());
                    }
                    let current = self.tool_state(&pending.target_id);
                    let output = if pending.continuation {
                        [
                            current.as_ref().and_then(|state| state.output.clone()),
                            result.output.clone(),
                        ]
                        .into_iter()
                        .flatten()
                        .collect::<String>()
                        .into()
                    } else {
                        result.output.clone()
                    };
                    self.tool(
                        pending.target_id,
                        pending.tool,
                        if result.error.is_some() {
                            AgentToolStatus::Error
                        } else if result.running {
                            AgentToolStatus::Running
                        } else {
                            AgentToolStatus::Completed
                        },
                        Some(
                            current
                                .as_ref()
                                .map(|state| state.input.clone())
                                .unwrap_or(pending.input),
                        ),
                        output,
                        result.error,
                        result.exit_code,
                        pending.files,
                        at,
                    );
                } else {
                    let current = self.tool_state(&call_id);
                    self.tool(
                        call_id,
                        "tool".to_owned(),
                        AgentToolStatus::Completed,
                        current.as_ref().map(|state| state.input.clone()),
                        Some(text_content(payload.get("output"))),
                        None,
                        None,
                        Vec::new(),
                        at,
                    );
                }
            }
            "web_search_call" => self.tool(
                call_id,
                "websearch".to_owned(),
                parse_tool_status(payload.get("status"), AgentToolStatus::Running),
                Some(scalar_fields(payload.get("action"))),
                None,
                None,
                None,
                Vec::new(),
                at,
            ),
            _ => {}
        }
        if let Some(input_json) = tool_input_json(raw_input) {
            let target_id = self
                .pending_tools
                .get(&input_call_id)
                .map(|pending| &pending.target_id)
                .unwrap_or(&input_call_id);
            let key = format!("tool:{target_id}");
            if let Some(location) = self.tools.get(&key).cloned()
                && let Some(message) = self.message_mut(&location.message_id)
                && let Some(AgentTranscriptPart::Tool { state, .. }) =
                    message.parts.iter_mut().find(|part| part.id() == key)
            {
                // Continuation calls retain the original invocation's arguments.
                if state.input_json.is_none() {
                    state.input_json = Some(input_json);
                }
            }
        }
    }

    fn put_user_shell(&mut self, id: &str, command: &str, mut result: ShellResult) {
        let parent = user_shell::prompt_id(id);
        let reply = format!("{SHELL_RESULT_PREFIX}{id}");
        // A completion can arrive on its own, or after a live start.
        result.started = self
            .message(&parent)
            .and_then(|m| m.created_at_ms)
            .or(result.started);
        self.put_message(user_shell::prompt(
            &parent,
            command,
            "!",
            result.started.or(result.completed),
        ));
        self.put_message(result.message(&reply, &parent, id, command));
        if self.active_user_message_id.is_none()
            || self.active_user_message_id.as_ref() == Some(&parent)
        {
            self.active_user_message_id = Some(parent);
            self.active_assistant_message_id = Some(reply);
        }
    }

    fn tool_state(&self, id: &str) -> Option<AgentToolState> {
        let key = format!("tool:{id}");
        let location = self.tools.get(&key)?;
        self.message(&location.message_id)?
            .parts
            .iter()
            .find_map(|part| match part {
                AgentTranscriptPart::Tool { id, state, .. } if id == &key => Some(state.clone()),
                _ => None,
            })
    }

    fn accept_user_shell_event(
        &mut self,
        call_id: &str,
        payload: &Map<String, Value>,
        running: bool,
        at: Option<u64>,
    ) {
        let command = payload
            .get("command")
            .and_then(Value::as_array)
            .map(|v| {
                shell_command_text(
                    &v.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect::<Vec<_>>(),
                )
            })
            .unwrap_or_else(|| command_title(payload.get("command")));
        if !self
            .message_indexes
            .contains_key(&user_shell::prompt_id(call_id))
        {
            self.shell_echoes.push(command.clone());
        }
        self.put_user_shell(
            call_id,
            &command,
            ShellResult {
                running,
                output: command_output(payload),
                exit_code: payload.get("exit_code").and_then(Value::as_i64),
                started: running.then_some(at).flatten(),
                completed: (!running).then_some(at).flatten(),
                duration_ms: super::metadata::tool_duration(&Value::Object(payload.clone())),
                ..Default::default()
            },
        );
    }

    fn accept_tool_event(
        &mut self,
        kind: &str,
        call_id: &str,
        payload: &Map<String, Value>,
        at: Option<u64>,
    ) -> bool {
        if payload.get("source").and_then(Value::as_str) == Some("user_shell")
            && matches!(kind, "exec_command_begin" | "exec_command_end")
        {
            self.accept_user_shell_event(call_id, payload, kind == "exec_command_begin", at);
            return true;
        }
        match kind {
            "exec_command_begin" => self.tool(
                call_id.to_owned(),
                "shell".to_owned(),
                AgentToolStatus::Running,
                Some(fields_with_cwd(payload)),
                None,
                None,
                None,
                Vec::new(),
                at,
            ),
            "exec_command_output_delta" => {}
            "exec_command_end" => {
                let exit = payload.get("exit_code").and_then(Value::as_i64);
                let output = command_output(payload);
                self.tool(
                    call_id.to_owned(),
                    "shell".to_owned(),
                    parse_tool_status(
                        payload.get("status"),
                        if exit == Some(0) {
                            AgentToolStatus::Completed
                        } else {
                            AgentToolStatus::Error
                        },
                    ),
                    Some(fields_with_cwd(payload)),
                    output,
                    exit.filter(|code| *code != 0)
                        .map(|code| format!("Exited with code {code}")),
                    exit,
                    Vec::new(),
                    at,
                );
            }
            "patch_apply_begin" | "patch_apply_updated" => self.tool(
                call_id.to_owned(),
                "patch".to_owned(),
                AgentToolStatus::Running,
                Some(Vec::new()),
                None,
                None,
                None,
                legacy_change_files(payload.get("changes")),
                at,
            ),
            "patch_apply_end" => {
                let output = [
                    nonempty(payload.get("stdout")),
                    nonempty(payload.get("stderr")),
                ]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join("\n");
                let failed = payload.get("success").and_then(Value::as_bool) == Some(false);
                self.tool(
                    call_id.to_owned(),
                    "patch".to_owned(),
                    if failed {
                        AgentToolStatus::Error
                    } else {
                        parse_tool_status(payload.get("status"), AgentToolStatus::Completed)
                    },
                    Some(Vec::new()),
                    (!output.is_empty()).then_some(output.clone()),
                    failed.then_some(if output.is_empty() {
                        "Patch failed".to_owned()
                    } else {
                        output
                    }),
                    None,
                    legacy_change_files(payload.get("changes")),
                    at,
                );
            }
            "mcp_tool_call_begin" | "mcp_tool_call_end" => {
                let invocation = object(payload.get("invocation"));
                let name = invocation
                    .map(|value| {
                        [nonempty(value.get("server")), nonempty(value.get("tool"))]
                            .into_iter()
                            .flatten()
                            .collect::<Vec<_>>()
                            .join(" · ")
                    })
                    .filter(|name| !name.is_empty())
                    .unwrap_or_else(|| "mcp".to_owned());
                let ended = kind.ends_with("_end");
                let failed =
                    object(payload.get("result")).is_some_and(|result| result.contains_key("Err"));
                self.tool(
                    call_id.to_owned(),
                    name,
                    if !ended {
                        AgentToolStatus::Running
                    } else if failed {
                        AgentToolStatus::Error
                    } else {
                        AgentToolStatus::Completed
                    },
                    Some(
                        invocation
                            .map(|value| scalar_fields(value.get("arguments")))
                            .unwrap_or_default(),
                    ),
                    ended.then(|| detail(payload.get("result"))).flatten(),
                    failed
                        .then(|| {
                            object(payload.get("result"))
                                .and_then(|result| result.get("Err"))
                                .and_then(|value| detail(Some(value)))
                        })
                        .flatten(),
                    None,
                    Vec::new(),
                    at,
                );
            }
            "web_search_begin" | "web_search_end" => {
                let mut input = scalar_fields(payload.get("action"));
                if let Some(query) = nonempty(payload.get("query")) {
                    put_field(
                        &mut input,
                        "query",
                        AgentScalarValue::String {
                            value: query.to_owned(),
                        },
                    );
                }
                self.tool(
                    call_id.to_owned(),
                    "websearch".to_owned(),
                    if kind.ends_with("_end") {
                        AgentToolStatus::Completed
                    } else {
                        AgentToolStatus::Running
                    },
                    Some(input),
                    None,
                    None,
                    None,
                    Vec::new(),
                    at,
                );
            }
            _ => return false,
        }
        let key = format!("tool:{call_id}");
        if let Some(location) = self.tools.get(&key).cloned()
            && let Some(message) = self.message_mut(&location.message_id)
            && let Some(AgentTranscriptPart::Tool { state, .. }) =
                message.parts.iter_mut().find(|part| part.id() == key)
        {
            state.duration_ms = tool_duration(&Value::Object(payload.clone()))
                .or_else(|| {
                    state
                        .completed_at_ms
                        .zip(state.started_at_ms)
                        .and_then(|(end, start)| end.checked_sub(start))
                })
                .or(state.duration_ms);
            if state.input_json.is_none() {
                state.input_json = tool_input_json(
                    payload
                        .get("arguments")
                        .or_else(|| payload.get("input"))
                        .or_else(|| payload.get("action"))
                        .or_else(|| payload.get("changes")),
                );
            }
        }
        true
    }

    fn accept_event(&mut self, payload: &Map<String, Value>, at: Option<u64>) {
        let kind = nonempty(payload.get("type")).unwrap_or_default();
        let call_id = nonempty(payload.get("call_id"))
            .map(str::to_owned)
            .unwrap_or_else(|| self.sequence.to_string());
        if self.accept_tool_event(kind, &call_id, payload, at) {
            return;
        }
        match kind {
            "view_image_tool_call" => {
                self.accept_image_view(&call_id, nonempty(payload.get("path")), at);
            }
            "task_started" => self.begin_turn(),
            "task_complete" => {
                if let Some(id) = self.active_assistant_message_id.clone()
                    && let Some(message) = self.message_mut(&id)
                {
                    message.completed_at_ms = at;
                }
                self.begin_turn();
            }
            "user_message" => {
                let mut text = nonempty(payload.get("message"))
                    .unwrap_or_default()
                    .to_owned();
                for source in payload
                    .get("local_images")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    if !text.contains(source) {
                        text.push('\n');
                        text.push_str(source);
                    }
                }
                let id = format!("event:{call_id}");
                let mut audio = legacy_event_audio(payload, &id, at);
                let structured = (!audio.is_empty()).then(|| {
                    let mut parts = if text.trim().is_empty() {
                        Vec::new()
                    } else {
                        user_prompt_parts(&format!("user:{id}:text"), &text, at)
                    };
                    parts.append(&mut audio);
                    parts
                });
                self.user_message(text, structured, id, at, false);
            }
            "agent_message" => self.assistant_text(
                nonempty(payload.get("message"))
                    .unwrap_or_default()
                    .to_owned(),
                format!("event:{call_id}"),
                at,
                false,
                false,
            ),
            "agent_reasoning" => self.assistant_text(
                nonempty(payload.get("text")).unwrap_or_default().to_owned(),
                format!("event:{call_id}"),
                at,
                true,
                false,
            ),
            "turn_diff" => {
                let files = unified_diff_files(nonempty(payload.get("unified_diff")));
                if !files.is_empty() {
                    let message_id = self.assistant_message_id(at);
                    if let Some(message) = self.message_mut(&message_id) {
                        message.diffs = files;
                    }
                }
            }
            "plan_update" => {
                let text = format_plan(payload);
                if !text.is_empty() {
                    self.put_part(
                        AgentTranscriptPart::Plan {
                            id: format!("plan:{}", self.sequence),
                            text,
                            timestamp_ms: at,
                        },
                        at,
                    );
                }
            }
            "error" | "warning" | "stream_error" | "deprecation_notice" => {
                let text = nonempty(payload.get("message"))
                    .or_else(|| nonempty(payload.get("summary")))
                    .map(str::to_owned)
                    .or_else(|| detail(Some(&Value::Object(payload.clone()))))
                    .unwrap_or_else(|| kind.to_owned());
                self.put_part(
                    AgentTranscriptPart::Notice {
                        id: format!("notice:{}", self.sequence),
                        level: if matches!(kind, "warning" | "deprecation_notice") {
                            AgentNoticeLevel::Warning
                        } else {
                            AgentNoticeLevel::Error
                        },
                        text,
                        summary: None,
                        timestamp_ms: at,
                        questions: Vec::new(),
                    },
                    at,
                );
            }
            _ => {
                if let Some((text, questions)) = interactive_response_notice(payload) {
                    self.put_part(
                        AgentTranscriptPart::Notice {
                            id: format!("notice:{}", self.sequence),
                            level: AgentNoticeLevel::Info,
                            text,
                            summary: None,
                            timestamp_ms: at,
                            questions,
                        },
                        at,
                    );
                }
            }
        }
    }

    fn accept_image_view(&mut self, call_id: &str, path: Option<&str>, at: Option<u64>) {
        let input = path.map(|path| {
            vec![AgentField {
                key: "path".into(),
                value: AgentScalarValue::String {
                    value: path.to_owned(),
                },
            }]
        });
        self.tool(
            call_id.into(),
            super::images::VIEW_IMAGE_TOOL.into(),
            AgentToolStatus::Completed,
            input,
            None,
            None,
            None,
            Vec::new(),
            at,
        );
        let key = format!("tool:{call_id}");
        if let Some(location) = self.tools.get(&key).cloned()
            && let Some(message) = self.message_mut(&location.message_id)
            && let Some(AgentTranscriptPart::Tool { state, .. }) =
                message.parts.iter_mut().find(|part| part.id() == key)
            && (path.is_some() || state.viewed_images.is_empty())
        {
            state.viewed_images = vec![super::images::viewed_image(path, None)];
        }
    }
}

#[derive(Clone, Debug, Default)]
struct CodexAdapterUpdate {
    handled: bool,
    reset: bool,
    deltas: Vec<AgentTranscriptDelta>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct CachedCodexLine {
    raw_line: String,
    end_offset: u64,
}

/// Referenced immutable prefixes are separate from the live file's byte cursor.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CodexInheritedHistory {
    pub header: Value,
    pub records: Vec<Value>,
}

pub struct CodexCachedHistoryPrefix {
    pub bytes: String,
    pub inherited_history: Option<CodexInheritedHistory>,
}

impl CodexInheritedHistory {
    fn replay(&self, adapter: &mut CodexTranscriptAdapter) -> Result<(), AgentCacheError> {
        let RolloutRecord::SessionMeta(meta) = decode_rollout_record(&self.header) else {
            return Err(AgentCacheError::Malformed(
                "invalid inherited history header".into(),
            ));
        };
        if meta.history_mode != CodexHistoryMode::Paginated || meta.history_base.is_none() {
            return Err(AgentCacheError::Malformed(
                "invalid inherited history mode".into(),
            ));
        }
        adapter.accept(&self.header);
        for record in &self.records {
            adapter.accept(record);
        }
        // Inherited content is useful history, but the parent's occupancy does
        // not establish the child's current context window.
        adapter.context = super::context::ContextTracker::default();
        // Ancestor turn contexts must not replace the child rollout's identity.
        adapter.directory = meta.cwd;
        adapter.rollout_reducer.resume_provider(meta.model_provider);
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct CachedCodexSession {
    #[serde(default)]
    recent_from: Option<u64>,
    schema_version: u32,
    requested_session_id: String,
    source: Option<CodexSourceIdentity>,
    committed_offset: u64,
    lines: Vec<CachedCodexLine>,
    #[serde(default)]
    history_mode: Option<CodexHistoryMode>,
    #[serde(default)]
    revision: Option<u64>,
    #[serde(default)]
    transcript: Option<AgentTranscriptState>,
    #[serde(default)]
    inherited_history: Option<CodexInheritedHistory>,
}

#[derive(Serialize)]
struct CachedCodexSessionRef<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    recent_from: Option<u64>,
    schema_version: u32,
    requested_session_id: &'a str,
    source: Option<&'a CodexSourceIdentity>,
    committed_offset: u64,
    lines: &'a [CachedCodexLine],
    history_mode: CodexHistoryMode,
    revision: u64,
    inherited_history: Option<&'a CodexInheritedHistory>,
}

/// Schema 1 stored the old projection as well as its authoritative raw prefix.
/// Validate its content without treating newly recovered metadata as corruption.
fn legacy_projection_matches(replay: &AgentTranscriptState, cached: &AgentTranscriptState) -> bool {
    let content_messages = |messages: &[AgentTranscriptMessage]| {
        messages
            .iter()
            .filter(|message| !message.parts.is_empty())
            .map(|message| {
                let mut message = message.clone();
                message.details = None;
                for part in &mut message.parts {
                    if let AgentTranscriptPart::Tool { state, .. } = part {
                        state.input_json = None;
                        state.duration_ms = None;
                    }
                }
                message
            })
            .collect::<Vec<_>>()
    };
    let replay_messages = content_messages(&replay.messages);
    let cached_messages = content_messages(&cached.messages);
    let mut cached_turns = cached.turns.clone();
    for turn in &mut cached_turns {
        turn.details = None;
    }
    // Version-one caches predate derived titles; their raw replay owns the title.
    let mut replay_info = replay.info.clone();
    if let Some(info) = &mut replay_info {
        info.title
            .clone_from(&cached.info.as_ref().and_then(|info| info.title.clone()));
    }
    replay_info == cached.info
        && replay_messages == cached_messages
        && project_turns(&replay_messages) == cached_turns
}

/// History selected by the source reader before opening the live stream.
pub enum CodexOpeningHistory {
    Full(Option<CodexInheritedHistory>),
    Recent { header: Vec<u8> },
}

/// Optional byte budget for clients that cannot retain an entire rollout.
/// Keep a smaller suffix after crossing the limit so live updates have room.
#[derive(Clone, Copy, Debug)]
pub struct CodexHistoryLimit {
    pub max_bytes: u64,
    pub recent_bytes: u64,
}

/// Pure state machine shared by live sessions and deterministic tests. Remote
/// I/O and durable blob storage are intentionally injected around this core.
#[derive(Clone, Debug)]
pub struct CodexSessionCore {
    requested_session_id: String,
    cursor: FileSourceCursor,
    revision: u64,
    adapter: CodexTranscriptAdapter,
    cached_lines: Vec<CachedCodexLine>,
    recent_from: Option<u64>,
    history_limit: Option<CodexHistoryLimit>,
    history_gate: InitialHistoryGate,
    restored_history: bool,
    inherited_history: Option<CodexInheritedHistory>,
}

impl CodexSessionCore {
    pub fn new(session_id: impl Into<String>) -> Self {
        let session_id = session_id.into();
        Self {
            requested_session_id: session_id.clone(),
            cursor: FileSourceCursor::default(),
            revision: 0,
            adapter: CodexTranscriptAdapter::new(session_id),
            cached_lines: Vec::new(),
            recent_from: None,
            history_limit: None,
            history_gate: InitialHistoryGate::default(),
            restored_history: false,
            inherited_history: None,
        }
    }

    pub fn invalidate_source(&mut self) {
        self.cursor.source = None;
    }

    pub fn rollout_path(&self) -> Option<&str> {
        self.cursor
            .source
            .as_ref()
            .filter(|source| source.requested_session_id == self.requested_session_id)
            .map(|source| source.rollout_path.as_str())
    }

    /// A page ends immediately before the first retained physical record.
    /// Never reconstruct this boundary from decoded text (CRLF or skipped lines).
    pub fn history_boundary(&self) -> Option<(&CodexSourceIdentity, &str, u64, u64)> {
        let start = self.recent_from?;
        let header = self.cached_lines.first()?;
        if start <= header.end_offset || self.cursor.framer.skipping_prefix() {
            return None;
        }
        Some((
            self.cursor.source.as_ref()?,
            &header.raw_line,
            header.end_offset,
            start,
        ))
    }

    pub fn inherited_history(&self) -> Option<&CodexInheritedHistory> {
        self.inherited_history.as_ref()
    }

    /// Copy only a complete physical prefix, preserving its original byte offsets.
    pub fn cached_history_prefix(&self, end_byte_offset: u64) -> Option<CodexCachedHistoryPrefix> {
        if self.recent_from.is_some()
            || self.adapter.history_mode != CodexHistoryMode::Paginated
            || end_byte_offset > self.committable_offset()
        {
            return None;
        }
        let count = self
            .cached_lines
            .partition_point(|line| line.end_offset <= end_byte_offset);
        let lines = &self.cached_lines[..count];
        if lines.last()?.end_offset != end_byte_offset {
            return None;
        }
        let mut bytes = String::new();
        let mut previous = 0;
        for line in lines {
            // Empty lines also represent bytes discarded by the framer after
            // decoding errors. Reload them instead of hiding malformed input.
            if line.raw_line.is_empty() {
                return None;
            }
            // The framer strips CRLF. Reconstruct it from the stored physical
            // boundaries, and reject caches that dropped or changed raw bytes.
            let content_length = u64::try_from(line.raw_line.len()).ok()?;
            let terminator_length = line
                .end_offset
                .checked_sub(previous)?
                .checked_sub(content_length)?;
            if !matches!(terminator_length, 1 | 2) {
                return None;
            }
            bytes.push_str(&line.raw_line);
            if terminator_length == 2 {
                bytes.push('\r');
            }
            bytes.push('\n');
            previous = line.end_offset;
        }
        Some(CodexCachedHistoryPrefix {
            bytes,
            inherited_history: self.inherited_history.clone(),
        })
    }

    pub fn source_generation(&self) -> u64 {
        self.cursor.generation
    }

    pub fn committed_offset(&self) -> u64 {
        self.cursor.committed
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    /// Optional session-index metadata is transient and never added to raw caches.
    pub fn update_native_title(
        &mut self,
        session_id: &str,
        title: Option<&str>,
    ) -> Option<AgentTranscriptUpdate> {
        if session_id != self.requested_session_id {
            return None;
        }
        let previous = self.adapter.title().map(str::to_owned);
        self.adapter.native_title = title.and_then(super::title::session_title);
        if previous.as_deref() == self.adapter.title() {
            return None;
        }
        self.bump_revision();
        Some(AgentTranscriptUpdate {
            revision: self.revision,
            deltas: vec![AgentTranscriptDelta::InfoChanged {
                info: Some(self.adapter.info()),
            }],
        })
    }

    pub fn received_offset(&self) -> u64 {
        self.cursor.framer.received_offset()
    }

    pub fn status(&self) -> AgentTranscriptStatus {
        self.adapter.effective_status(self.history_gate.status())
    }

    pub fn projection_view(&self) -> Option<AgentTranscriptView<'_>> {
        Some(AgentTranscriptView {
            revision: self.revision,
            messages: self.adapter.projected_messages(),
            turns: self.adapter.projected_turns()?,
            provider_turns: true,
        })
    }

    pub fn recent_message_refs(&self, limit: usize) -> Vec<&AgentTranscriptMessage> {
        let messages = self.adapter.projected_messages();
        messages[messages.len().saturating_sub(limit)..]
            .iter()
            .collect()
    }

    pub fn state(&self) -> AgentTranscriptState {
        self.adapter.snapshot(
            self.revision,
            self.status(),
            self.history_gate.error().map(str::to_owned),
        )
    }

    pub fn mark_stale(&mut self, error: impl Into<String>) -> AgentTranscriptState {
        self.mark_stale_update(error);
        self.state()
    }

    pub fn mark_stale_update(&mut self, error: impl Into<String>) -> AgentTranscriptUpdate {
        self.history_gate.mark_stale(error);
        self.next_status_update()
    }

    pub fn mark_restarting_update(&mut self, reason: impl Into<String>) -> AgentTranscriptUpdate {
        self.history_gate.restart(reason);
        self.next_status_update()
    }

    pub fn mark_discovery_retry_update(
        &mut self,
        reason: impl Into<String>,
    ) -> AgentTranscriptUpdate {
        // A validated cache is usable offline while discovery retries. Partial
        // history from an interrupted first read must still finish its boundary.
        if self.restored_history {
            self.history_gate.complete();
        }
        self.mark_restarting_update(reason)
    }

    pub fn mark_unavailable(&mut self, error: impl Into<String>) -> AgentTranscriptState {
        self.mark_unavailable_update(error);
        self.state()
    }

    pub fn mark_unavailable_update(&mut self, error: impl Into<String>) -> AgentTranscriptUpdate {
        self.history_gate.mark_unavailable(error);
        self.next_status_update()
    }

    pub fn mark_live(&mut self) -> bool {
        self.adapter.history_mode != CodexHistoryMode::Unsupported
            && self.opening_boundary_reached()
            && self.history_gate.complete_revision(&mut self.revision)
    }

    pub fn mark_live_update(&mut self) -> Option<AgentTranscriptUpdate> {
        self.mark_live().then(|| self.status_update())
    }

    pub fn close(&mut self) -> AgentTranscriptState {
        self.close_update();
        self.state()
    }

    pub fn close_update(&mut self) -> AgentTranscriptUpdate {
        self.cursor.generation = self.cursor.generation.saturating_add(1);
        self.history_gate.close();
        self.next_status_update()
    }

    pub fn restore_cache(&mut self, bytes: &[u8]) -> Result<AgentTranscriptState, AgentCacheError> {
        let cached: CachedCodexSession = serde_json::from_slice(bytes)
            .map_err(|error| AgentCacheError::Malformed(error.to_string()))?;
        if !matches!(
            cached.schema_version,
            1 | 2 | 3 | CODEX_CACHE_SCHEMA_VERSION
        ) {
            return Err(AgentCacheError::Malformed("unsupported schema".to_owned()));
        }
        if cached.requested_session_id != self.requested_session_id {
            return Err(AgentCacheError::SessionMismatch);
        }
        if cached.committed_offset > 0
            && cached.lines.last().map(|line| line.end_offset) != Some(cached.committed_offset)
        {
            return Err(AgentCacheError::Malformed(
                "raw lines do not cover committed cursor".to_owned(),
            ));
        }
        let mut previous = 0;
        let mut adapter = CodexTranscriptAdapter::new(self.requested_session_id.clone());
        if let Some(history) = &cached.inherited_history {
            history.replay(&mut adapter)?;
            if let Some(first) = cached.lines.first()
                && serde_json::from_str::<Value>(&first.raw_line).ok().as_ref()
                    != Some(&history.header)
            {
                return Err(AgentCacheError::ReplayDiverged);
            }
        }
        for (index, line) in cached.lines.iter().enumerate() {
            if line.end_offset <= previous || line.end_offset > cached.committed_offset {
                return Err(AgentCacheError::Malformed(
                    "raw line offsets are invalid".to_owned(),
                ));
            }
            previous = line.end_offset;
            if let Ok(value) = serde_json::from_str::<Value>(&line.raw_line) {
                adapter.accept(&value);
                if index == 0 && cached.recent_from.is_some() {
                    adapter.mark_recent_history();
                }
            }
        }
        // Old caches contain the raw prefix, so migration also reads SessionMeta.
        // New caches must agree with that canonical header before resuming a cursor.
        if cached.schema_version >= 3 && cached.history_mode != Some(adapter.history_mode) {
            return Err(AgentCacheError::ReplayDiverged);
        }
        if cached.committed_offset > 0 && adapter.history_mode == CodexHistoryMode::Unselected {
            return Err(AgentCacheError::Malformed(
                "cache is missing SessionMeta".to_owned(),
            ));
        }
        let revision = if cached.schema_version == 1 {
            let transcript = cached.transcript.as_ref().ok_or_else(|| {
                AgentCacheError::Malformed("legacy transcript is missing".to_owned())
            })?;
            let replay = adapter.snapshot(
                transcript.revision,
                transcript.status,
                transcript.error.clone(),
            );
            if !legacy_projection_matches(&replay, transcript) {
                return Err(AgentCacheError::ReplayDiverged);
            }
            transcript.revision
        } else {
            if cached.transcript.is_some() {
                return Err(AgentCacheError::Malformed(
                    "cache duplicated its transcript projection".to_owned(),
                ));
            }
            cached
                .revision
                .ok_or_else(|| AgentCacheError::Malformed("cache revision is missing".to_owned()))?
        };
        self.cursor.source = cached.source;
        self.cursor.committed = cached.committed_offset;
        self.cached_lines = cached.lines;
        self.recent_from = cached.recent_from;
        self.inherited_history = cached.inherited_history;
        self.restored_history = !adapter.projected_messages().is_empty()
            && adapter.history_mode != CodexHistoryMode::Unsupported;
        self.adapter = adapter;
        self.revision = revision;
        // A checkpoint can be behind the remote rollout. Keep it hidden until
        // discovery establishes a boundary and the stream catches up to it.
        self.cursor.initial_history_end = None;
        self.history_gate.reset();
        self.cursor.framer = TranscriptJsonlFramer::with_offset(self.cursor.committed);
        self.bump_revision();
        Ok(self.state())
    }

    pub fn committable_offset(&self) -> u64 {
        self.cursor.framer.committable_offset()
    }

    pub fn cache_blob(&self) -> Result<Vec<u8>, AgentCacheError> {
        let committable = self.cursor.framer.committable_offset();
        let committed_line_count = self
            .cached_lines
            .partition_point(|line| line.end_offset <= committable);
        serde_json::to_vec(&CachedCodexSessionRef {
            recent_from: self.recent_from,
            schema_version: CODEX_CACHE_SCHEMA_VERSION,
            requested_session_id: &self.requested_session_id,
            source: self.cursor.source.as_ref(),
            committed_offset: committable,
            lines: &self.cached_lines[..committed_line_count],
            history_mode: self.adapter.history_mode,
            revision: self.revision,
            inherited_history: self.inherited_history.as_ref(),
        })
        .map_err(|error| AgentCacheError::Malformed(error.to_string()))
    }

    pub fn confirm_cache(&mut self, source_generation: u64, offset: u64) -> bool {
        self.cursor.confirm(source_generation, offset)
    }

    pub fn bind_source(
        &mut self,
        path: String,
        file_id: String,
        remote_size: u64,
    ) -> CodexBindResult {
        let binding = self
            .cursor
            .bind(&self.requested_session_id, path, file_id, remote_size);
        if binding.rebuilt {
            self.adapter = CodexTranscriptAdapter::new(self.requested_session_id.clone());
            self.cached_lines.clear();
            self.recent_from = None;
            self.inherited_history = None;
            self.bump_revision();
            self.history_gate.reset();
        } else {
            // Keep already usable history mounted while catching up to the new
            // opening boundary of the same file. Initial history stays loading.
            self.history_gate.restart("Synchronizing Codex transcript");
        }
        self.restored_history = false;
        binding
    }

    /// Apply a mobile memory budget to both a new source and a growing live
    /// stream. A recent read starts one byte early to preserve a record that
    /// happens to begin exactly on the requested boundary.
    pub fn bind_bounded_source(
        &mut self,
        path: String,
        file_id: String,
        size: u64,
        history: CodexOpeningHistory,
        limit: CodexHistoryLimit,
    ) -> Result<CodexBindResult, AgentCacheError> {
        self.history_limit = Some(limit);
        let header = match history {
            CodexOpeningHistory::Full(history) => {
                if self.recent_from.is_some() {
                    self.invalidate_source();
                }
                return self.bind_source_with_history(path, file_id, size, history);
            }
            CodexOpeningHistory::Recent { header } => header,
        };
        let target = size.saturating_sub(limit.recent_bytes);
        let value: Value = serde_json::from_slice(&header)
            .map_err(|error| AgentCacheError::Malformed(error.to_string()))?;
        if !header.ends_with(b"\n") || header.len() as u64 > size || value["type"] != "session_meta"
        {
            return Err(AgentCacheError::Malformed(
                "invalid recent history header".into(),
            ));
        }
        let mut binding = self.bind_source(path, file_id, size);
        if self.recent_from.is_some() && binding.start_offset >= target {
            return Ok(binding);
        }
        self.adapter = self.recent_adapter(&value);
        self.recent_from = Some(header.len() as u64);
        self.inherited_history = None;
        self.history_gate.reset();
        self.cursor.committed = 0;
        let end_offset = header.len() as u64;
        self.cached_lines = vec![CachedCodexLine {
            raw_line: String::from_utf8_lossy(&header).trim_end().to_owned(),
            end_offset,
        }];
        self.cursor.framer.reset(end_offset);
        if target > end_offset {
            self.cursor.framer.skip_prefix(target - 1);
        }
        self.bump_revision();
        binding.start_offset = self.received_offset();
        binding.rebuilt = true;
        Ok(binding)
    }

    fn recent_adapter(&mut self, header: &Value) -> CodexTranscriptAdapter {
        let mut adapter = CodexTranscriptAdapter::new(self.requested_session_id.clone());
        adapter.accept(header);
        adapter.mark_recent_history();
        adapter.native_title = self.adapter.native_title.take();
        adapter
    }

    fn trim_history(&mut self, limit: CodexHistoryLimit) -> bool {
        let Some((header, records)) = self.cached_lines.split_first() else {
            return false;
        };
        let Some(first) = records.first() else {
            return false;
        };
        let end = self.cursor.framer.committable_offset();
        if end.saturating_sub(first.end_offset) <= limit.max_bytes {
            return false;
        }
        let cutoff = end.saturating_sub(limit.recent_bytes);
        let count = records.partition_point(|line| line.end_offset <= cutoff);
        if count == 0 {
            return false;
        }
        let Ok(value) = serde_json::from_str::<Value>(&header.raw_line) else {
            return false;
        };
        self.recent_from = Some(records[count - 1].end_offset);
        let mut adapter = self.recent_adapter(&value);
        self.cached_lines.drain(1..=count);
        for line in &self.cached_lines[1..] {
            if let Ok(value) = serde_json::from_str::<Value>(&line.raw_line) {
                adapter.accept(&value);
            }
        }
        self.adapter = adapter;
        self.inherited_history = None;
        true
    }

    pub fn bind_source_with_history(
        &mut self,
        path: String,
        file_id: String,
        remote_size: u64,
        history: Option<CodexInheritedHistory>,
    ) -> Result<CodexBindResult, AgentCacheError> {
        let mut binding = self.bind_source(path, file_id, remote_size);
        if self.inherited_history != history {
            let mut adapter = CodexTranscriptAdapter::new(self.requested_session_id.clone());
            if let Some(history) = &history {
                history.replay(&mut adapter)?;
            }
            // A warm cache from an older reader can have the right byte cursor
            // but no inherited prefix. Rebuild its projection without rereading
            // or moving that cursor.
            for line in &self.cached_lines {
                if let Ok(value) = serde_json::from_str::<Value>(&line.raw_line) {
                    adapter.accept(&value);
                }
            }
            self.adapter = adapter;
            self.inherited_history = history;
            self.bump_revision();
            self.history_gate.reset();
            binding.rebuilt = true;
        }
        Ok(binding)
    }

    pub fn ingest(
        &mut self,
        source_generation: u64,
        bytes: &[u8],
    ) -> Result<CodexIngestResult, TranscriptParseError> {
        if source_generation != self.cursor.generation {
            return Ok(CodexIngestResult {
                source_generation,
                received_offset: self.cursor.framer.received_offset(),
                committable_offset: self.cursor.framer.committable_offset(),
                malformed_records: 0,
                changed: false,
                update: None,
            });
        }
        if self.cursor.framer.skipping_prefix()
            && let Some(index) = bytes.iter().position(|byte| *byte == b'\n')
        {
            self.recent_from = Some(self.received_offset() + index as u64 + 1);
        }
        let lines = self.cursor.framer.push(bytes)?;
        // A long turn can touch one growing assistant message hundreds of
        // times per read. Publish the recent snapshot once at the boundary.
        let opening_recent =
            self.recent_from.is_some() && self.status() == AgentTranscriptStatus::Loading;
        let mut changed = false;
        let mut reset = false;
        let mut deltas = Vec::new();
        let mut malformed_records = 0;
        for line in lines {
            self.cached_lines.push(CachedCodexLine {
                raw_line: line.raw_line,
                end_offset: line.end_offset,
            });
            match line.parsed {
                Ok(Value::Null) => {}
                Ok(value) if opening_recent || reset => {
                    self.adapter.accept(&value);
                }
                Ok(value) => {
                    let accepted = self.adapter.accept_incremental(&value);
                    changed |= accepted.handled;
                    reset |= accepted.reset;
                    deltas.extend(accepted.deltas);
                }
                Err(_) => malformed_records += 1,
            }
        }
        if (opening_recent && self.opening_boundary_reached())
            || self
                .history_limit
                .is_some_and(|limit| self.trim_history(limit))
        {
            changed = true;
            reset = true;
        }
        if self.adapter.history_mode == CodexHistoryMode::Unsupported {
            self.history_gate.mark_unavailable(UNSUPPORTED_HISTORY_MODE);
        }
        if changed {
            let status_changed = self.adapter.history_mode != CodexHistoryMode::Unsupported
                && self.opening_boundary_reached()
                && self.history_gate.complete();
            self.bump_revision();
            if reset {
                deltas = vec![AgentTranscriptDelta::Reset {
                    state: self.state(),
                }];
            } else if status_changed {
                deltas.push(self.history_gate.status_delta());
            }
        }
        let update = changed.then_some(AgentTranscriptUpdate {
            revision: self.revision,
            deltas,
        });
        Ok(CodexIngestResult {
            source_generation,
            received_offset: self.cursor.framer.received_offset(),
            committable_offset: self.cursor.framer.committable_offset(),
            malformed_records,
            changed,
            update,
        })
    }

    fn opening_boundary_reached(&self) -> bool {
        // Called after ingest has processed every complete record in a chunk.
        // A record still being written at the boundary is live input; waiting
        // for its newline (or a durable cache cursor) could block opening forever.
        self.cursor.caught_up()
    }

    pub fn initial_history_caught_up(&self) -> bool {
        self.opening_boundary_reached()
    }

    fn status_update(&self) -> AgentTranscriptUpdate {
        status_update(self.revision, self.status_delta())
    }

    fn next_status_update(&mut self) -> AgentTranscriptUpdate {
        let delta = self.status_delta();
        next_status_update(&mut self.revision, delta)
    }

    fn status_delta(&self) -> AgentTranscriptDelta {
        let error = if self.adapter.history_mode == CodexHistoryMode::Unsupported {
            Some(UNSUPPORTED_HISTORY_MODE.to_owned())
        } else {
            self.history_gate.error().map(str::to_owned)
        };
        AgentTranscriptDelta::StatusChanged {
            status: self.status(),
            error,
        }
    }

    fn bump_revision(&mut self) {
        advance_revision(&mut self.revision);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AgentTurnStatus, MAX_TRANSCRIPT_LINE_BYTES};

    #[test]
    fn status_agrees_with_snapshot_without_allocating() {
        fn assert_status(core: &CodexSessionCore, expected: AgentTranscriptStatus) {
            let (status, _, allocations, bytes) =
                crate::test_allocations::measured(|| std::hint::black_box(core).status());
            assert_eq!(status, expected);
            let snapshot = core.state();
            assert_eq!(status, snapshot.status);
            assert_eq!(
                core.status_delta(),
                AgentTranscriptDelta::StatusChanged {
                    status,
                    error: snapshot.error,
                }
            );
            assert_eq!((allocations, bytes), (0, 0));
        }

        for mode in ["legacy", "paginated", "future"] {
            let mut core = CodexSessionCore::new("thread");
            assert_status(&core, AgentTranscriptStatus::Loading);

            let header = history_header(Some(serde_json::json!(mode)));
            let binding = core.bind_source("/rollout".into(), "1:2".into(), header.len() as u64);
            core.ingest(binding.source_generation, &header).unwrap();
            let supported = mode != "future";
            let expected = |status| {
                if supported {
                    status
                } else {
                    AgentTranscriptStatus::Unavailable
                }
            };
            assert_status(&core, expected(AgentTranscriptStatus::Live));

            core.mark_stale_update("offline");
            assert_status(&core, expected(AgentTranscriptStatus::Stale));
            core.mark_restarting_update("retrying");
            assert_status(&core, expected(AgentTranscriptStatus::Stale));
            core.close_update();
            assert_status(&core, expected(AgentTranscriptStatus::Closed));
        }
    }

    #[test]
    fn reasoning_effort_uses_turn_settings_without_carrying_over_to_another_turn() {
        for mode in [CodexHistoryMode::Legacy, CodexHistoryMode::Paginated] {
            let mut bytes = history_header(Some(serde_json::json!(mode)));
            bytes.extend(record(
                "event_msg",
                serde_json::json!({"type":"task_started", "turn_id":"turn-1"}),
            ));
            bytes.extend(record(
                "turn_context",
                serde_json::json!({
                    "turn_id":"turn-1", "model":"test-model", "effort":null,
                    "collaboration_mode":{"settings":{"reasoning_effort":"xhigh"}}
                }),
            ));
            bytes.extend(record(
                "event_msg",
                serde_json::json!({"type":"task_complete", "turn_id":"turn-1"}),
            ));
            bytes.extend(history_turn(2, mode));
            let state = parse_codex_chunks(&bytes, 61);
            let levels: Vec<_> = state
                .turns
                .iter()
                .map(|turn| {
                    turn.details
                        .as_ref()
                        .and_then(|details| details.reasoning_effort.as_deref())
                })
                .collect();
            assert_eq!(levels, [Some("xhigh"), None], "{mode:?}");
        }
    }

    #[test]
    fn usage_model_outcomes_and_nested_inputs_survive_both_history_modes_and_cache() {
        for mode in ["legacy", "paginated"] {
            let mut records = vec![record(
                "session_meta",
                serde_json::json!({"id":"usage-session", "cwd":"/repo", "history_mode":mode, "model_provider":"openai"}),
            )];
            records.push(record(
                "event_msg",
                serde_json::json!({"type":"task_started", "turn_id":"turn-1"}),
            ));
            records.push(record(
                "turn_context",
                serde_json::json!({"turn_id":"turn-1", "cwd":"/repo", "model":"test-model", "effort":"high"}),
            ));
            let input = serde_json::json!({"query":"check", "options":{"paths":["src","tests"]}});
            if mode == "paginated" {
                records.push(record("event_msg", serde_json::json!({"type":"item_completed", "thread_id":"usage-session", "turn_id":"turn-1", "item":{"type":"UserMessage", "id":"user", "content":[{"type":"text","text":"Check"}]}})));
                records.push(record("event_msg", serde_json::json!({"type":"item_completed", "thread_id":"usage-session", "turn_id":"turn-1", "item":{"type":"DynamicToolCall", "id":"call", "tool":"inspect", "arguments":input, "success":true, "duration":{"secs":2,"nanos":500_000_000}}})));
            } else {
                records.push(record(
                    "event_msg",
                    serde_json::json!({"type":"user_message", "message":"Check"}),
                ));
                records.push(record("response_item", serde_json::json!({"type":"function_call", "call_id":"call", "name":"inspect", "arguments":input.to_string()})));
                records.push(record("response_item", serde_json::json!({"type":"function_call_output", "call_id":"call", "output":"ok"})));
            }
            let usage = serde_json::json!({"type":"token_count", "info":{"total_token_usage":{"input_tokens":40,"output_tokens":10,"cached_input_tokens":20,"reasoning_output_tokens":3,"total_tokens":50}, "last_token_usage":{"input_tokens":40,"output_tokens":10,"cached_input_tokens":20,"reasoning_output_tokens":3,"total_tokens":50}}});
            records.push(record("event_msg", usage.clone()));
            records.push(record("event_msg", usage));
            records.push(record(
                "event_msg",
                serde_json::json!({"type":"task_complete", "turn_id":"turn-1"}),
            ));
            let bytes = records.concat();
            let mut core = CodexSessionCore::new("usage-session");
            let binding = core.bind_source("/rollout".into(), "1:2".into(), bytes.len() as u64);
            core.ingest(binding.source_generation, &bytes).unwrap();
            let state = core.state();
            let details = state.turns[0].details.as_ref().unwrap();
            assert_eq!(details.model.as_deref(), Some("test-model"), "{mode}");
            assert_eq!(details.reasoning_effort.as_deref(), Some("high"), "{mode}");
            assert_eq!(details.provider.as_deref(), Some("openai"));
            assert_eq!(details.usage.as_ref().unwrap().total, Some(50));
            assert_eq!(details.usage.as_ref().unwrap().reasoning, Some(3));
            assert_eq!(details.outcome, Some(AgentTurnOutcome::Completed));
            let tool = state
                .messages
                .iter()
                .flat_map(|message| &message.parts)
                .find_map(|part| match part {
                    AgentTranscriptPart::Tool { state, .. } => Some(state),
                    _ => None,
                })
                .unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(tool.input_json.as_ref().unwrap()).unwrap(),
                input
            );
            if mode == "paginated" {
                assert_eq!(tool.duration_ms, Some(2500));
            }
            let mut restored = CodexSessionCore::new("usage-session");
            restored.restore_cache(&core.cache_blob().unwrap()).unwrap();
            assert_eq!(restored.state().turns, state.turns);
            assert_eq!(restored.state().messages, state.messages);
            if mode == "legacy" {
                let mut old: Value = serde_json::from_slice(&core.cache_blob().unwrap()).unwrap();
                old["schema_version"] = serde_json::json!(1);
                old.as_object_mut().unwrap().remove("revision");
                old.as_object_mut().unwrap().remove("history_mode");
                old["transcript"] = serde_json::to_value(&state).unwrap();
                for message in old["transcript"]["messages"].as_array_mut().unwrap() {
                    message.as_object_mut().unwrap().remove("details");
                    for part in message["parts"].as_array_mut().unwrap() {
                        if let Some(tool) = part
                            .get_mut("Tool")
                            .and_then(|tool| tool.get_mut("state"))
                            .and_then(Value::as_object_mut)
                        {
                            tool.remove("input_json");
                            tool.remove("duration_ms");
                        }
                    }
                }
                for turn in old["transcript"]["turns"].as_array_mut().unwrap() {
                    turn.as_object_mut().unwrap().remove("details");
                }
                let mut migrated = CodexSessionCore::new("usage-session");
                migrated
                    .restore_cache(&serde_json::to_vec(&old).unwrap())
                    .unwrap();
                assert_eq!(migrated.state().turns, state.turns);
                old["transcript"]["messages"][0]["parts"][0]["Text"]["text"] =
                    Value::String("tampered".into());
                assert!(matches!(
                    CodexSessionCore::new("usage-session")
                        .restore_cache(&serde_json::to_vec(&old).unwrap()),
                    Err(AgentCacheError::ReplayDiverged)
                ));
            }
        }
    }

    fn record(kind: &str, payload: Value) -> Vec<u8> {
        format!("{}\n", serde_json::json!({"timestamp":"2026-08-24T12:00:00.000Z","type":kind,"payload":payload})).into_bytes()
    }

    #[test]
    fn legacy_usage_before_text_belongs_to_the_new_prompt_and_duplicates_emit_no_update() {
        let mut core = CodexSessionCore::new("usage-session");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), 0);
        let counter = |input| serde_json::json!({"type":"token_count", "info":{"total_token_usage":{"input_tokens":input,"output_tokens":0,"total_tokens":input}, "last_token_usage":{"input_tokens":10,"output_tokens":0,"total_tokens":10}}});
        let bytes = [
            record("session_meta", serde_json::json!({"id":"usage-session"})),
            record(
                "event_msg",
                serde_json::json!({"type":"user_message","message":"First"}),
            ),
            record("event_msg", counter(10)),
            record(
                "event_msg",
                serde_json::json!({"type":"task_complete","turn_id":"first"}),
            ),
            record(
                "event_msg",
                serde_json::json!({"type":"user_message","message":"Second"}),
            ),
            record("event_msg", counter(20)),
        ]
        .concat();
        core.ingest(binding.source_generation, &bytes).unwrap();
        let state = core.state();
        assert_eq!(state.turns.len(), 2);
        for turn in &state.turns {
            assert_eq!(
                turn.details.as_ref().unwrap().usage.as_ref().unwrap().total,
                Some(10)
            );
        }
        assert!(
            !core
                .ingest(binding.source_generation, &record("event_msg", counter(20)))
                .unwrap()
                .changed
        );
        assert_eq!(core.state(), state);
    }

    #[test]
    fn inherited_history_keeps_historical_providers_and_restores_the_active_provider() {
        let mut adapter = CodexTranscriptAdapter::new("child");
        CodexInheritedHistory {
            header: serde_json::json!({"type":"session_meta","payload":{"id":"child","history_mode":"paginated","model_provider":"current-provider","history_base":{"thread_id":"parent","end_byte_offset":0,"end_ordinal_exclusive":0}}}),
            records: vec![
                serde_json::json!({"type":"session_meta","payload":{"id":"parent","model_provider":"historical-provider"}}),
                serde_json::json!({"type":"turn_context","payload":{"turn_id":"old-turn","model":"old-model"}}),
            ],
        }.replay(&mut adapter).unwrap();
        adapter.accept(&serde_json::json!({"type":"turn_context","payload":{"turn_id":"new-turn","model":"new-model"}}));
        let state = adapter.snapshot(0, AgentTranscriptStatus::Live, None);
        assert_eq!(
            state.turns[0].details.as_ref().unwrap().provider.as_deref(),
            Some("historical-provider")
        );
        assert_eq!(
            state.turns[1].details.as_ref().unwrap().provider.as_deref(),
            Some("current-provider")
        );
    }

    fn text_parts(state: &AgentTranscriptState, role: AgentMessageRole) -> Vec<String> {
        state
            .messages
            .iter()
            .filter(|message| message.role == role)
            .flat_map(|message| message.parts.iter())
            .filter_map(|part| match part {
                AgentTranscriptPart::Text { text, .. } => Some(text.clone()),
                _ => None,
            })
            .collect()
    }

    fn adapter_with_mode(mode: CodexHistoryMode) -> CodexTranscriptAdapter {
        let mut adapter = CodexTranscriptAdapter::new("thread");
        adapter.accept(&serde_json::json!({"type":"session_meta","payload":{"history_mode":mode}}));
        adapter
    }

    fn legacy_prefix(kind: &str, payload: Value) -> Vec<u8> {
        [
            record("session_meta", serde_json::json!({})),
            record(kind, payload),
        ]
        .concat()
    }

    fn paginated_fixture() -> &'static [u8] {
        include_bytes!("../../tests/fixtures/codex/paginated-rollout.jsonl")
    }

    fn parse_codex_chunks(bytes: &[u8], chunk_size: usize) -> AgentTranscriptState {
        let mut core = CodexSessionCore::new("requested");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), bytes.len() as u64);
        for chunk in bytes.chunks(chunk_size) {
            core.ingest(binding.source_generation, chunk).unwrap();
        }
        core.state()
    }

    fn tool_parts(state: &AgentTranscriptState) -> Vec<(&str, &str, &AgentToolState)> {
        state
            .messages
            .iter()
            .flat_map(|message| &message.parts)
            .filter_map(|part| match part {
                AgentTranscriptPart::Tool {
                    call_id,
                    tool,
                    state,
                    ..
                } => Some((call_id.as_str(), tool.as_str(), state)),
                _ => None,
            })
            .collect()
    }

    fn text_parts_in_message(message: &AgentTranscriptMessage) -> String {
        message
            .parts
            .iter()
            .filter_map(|part| match part {
                AgentTranscriptPart::Text { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn jsonl_chunk_boundaries_are_semantically_irrelevant() {
        let bytes = [
            record(
                "event_msg",
                serde_json::json!({"type":"user_message","message":"hello"}),
            ),
            record(
                "event_msg",
                serde_json::json!({"type":"agent_message","message":"world"}),
            ),
        ]
        .concat();
        let mut whole = TranscriptJsonlFramer::default();
        let expected = whole.push(&bytes).unwrap();
        for split in 0..=bytes.len() {
            let mut chunked = TranscriptJsonlFramer::default();
            let mut actual = chunked.push(&bytes[..split]).unwrap();
            actual.extend(chunked.push(&bytes[split..]).unwrap());
            assert_eq!(actual, expected, "split {split}");
            assert_eq!(chunked.committable_offset(), bytes.len() as u64);
        }
    }

    #[test]
    fn partial_and_malformed_lines_do_not_advance_committable_offset() {
        let valid = record(
            "event_msg",
            serde_json::json!({"type":"user_message","message":"hello"}),
        );
        let mut framer = TranscriptJsonlFramer::default();
        framer.push(&valid).unwrap();
        let committed = framer.committable_offset();
        framer.push(b"{\"partial\":").unwrap();
        assert_eq!(framer.committable_offset(), committed);
        let lines = framer.push(b"nope}\n").unwrap();
        assert!(lines[0].parsed.is_err());
        assert_eq!(framer.committable_offset(), committed);
    }

    #[test]
    fn fragmented_utf8_and_crlf_are_supported() {
        let bytes = "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"你好\"}}\r\n".as_bytes();
        let split = bytes.iter().position(|byte| *byte >= 0x80).unwrap() + 1;
        let mut framer = TranscriptJsonlFramer::default();
        assert!(framer.push(&bytes[..split]).unwrap().is_empty());
        let lines = framer.push(&bytes[split..]).unwrap();
        assert!(lines[0].parsed.is_ok());
    }

    #[test]
    fn invalid_utf8_line_is_skipped_without_hiding_later_records() {
        let mut framer = TranscriptJsonlFramer::default();
        let valid = record(
            "event_msg",
            serde_json::json!({"type":"agent_message","message":"latest"}),
        );
        let mut bytes = vec![0xff, b'\n'];
        bytes.extend_from_slice(&valid);
        let lines = framer.push(&bytes).unwrap();

        assert_eq!(lines.len(), 2);
        assert_eq!(
            lines[0].parsed,
            Err(TranscriptParseError::InvalidUtf8.to_string())
        );
        assert!(lines[1].parsed.is_ok());
        assert_eq!(framer.committable_offset(), bytes.len() as u64);
    }

    #[test]
    fn oversized_line_is_skipped_and_later_records_remain_parseable() {
        let mut framer = TranscriptJsonlFramer::default();
        let oversized = vec![b'x'; MAX_TRANSCRIPT_LINE_BYTES + 1];
        assert!(framer.push(&oversized).unwrap().is_empty());
        assert_eq!(framer.partial_len(), 0);

        let valid = record(
            "event_msg",
            serde_json::json!({"type":"agent_message","message":"latest"}),
        );
        let mut suffix = vec![b'\n'];
        suffix.extend_from_slice(&valid);
        let lines = framer.push(&suffix).unwrap();

        assert_eq!(lines.len(), 2);
        assert_eq!(
            lines[0].parsed,
            Err(TranscriptParseError::LineTooLarge.to_string())
        );
        assert!(lines[1].parsed.is_ok());
        assert_eq!(
            framer.committable_offset(),
            u64::try_from(oversized.len() + suffix.len()).unwrap()
        );
    }

    #[test]
    fn oversized_complete_line_does_not_hide_a_following_agent_update() {
        let mut bytes = vec![b'x'; MAX_TRANSCRIPT_LINE_BYTES + 1];
        bytes.push(b'\n');
        bytes.extend_from_slice(&legacy_prefix(
            "event_msg",
            serde_json::json!({"type":"agent_message","message":"latest"}),
        ));
        let mut core = CodexSessionCore::new("thread");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), bytes.len() as u64);

        let result = core.ingest(binding.source_generation, &bytes).unwrap();

        assert_eq!(result.malformed_records, 1);
        assert_eq!(
            text_parts(&core.state(), AgentMessageRole::Assistant),
            ["latest"]
        );

        let cache = core.cache_blob().unwrap();
        let mut restored = CodexSessionCore::new("thread");
        restored.restore_cache(&cache).unwrap();
        let rebound = restored.bind_source("/rollout".into(), "1:2".into(), bytes.len() as u64);
        assert_eq!(rebound.start_offset, bytes.len() as u64);
        assert_eq!(
            text_parts(&restored.state(), AgentMessageRole::Assistant),
            ["latest"]
        );
    }

    #[test]
    fn codex_messages_deduplicate_and_hide_injected_context() {
        let mut adapter = CodexTranscriptAdapter::new("requested");
        for value in [
            serde_json::json!({"type":"session_meta","payload":{"id":"thread","cwd":"/repo"}}),
            serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":"hello"}}),
            serde_json::json!({"type":"response_item","payload":{"type":"message","id":"u1","role":"user","content":[{"text":"hello"}]}}),
            serde_json::json!({"type":"response_item","payload":{"type":"message","id":"context","role":"user","content":[{"text":"# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\nsecret\n</INSTRUCTIONS>"}]}}),
            serde_json::json!({"type":"event_msg","payload":{"type":"agent_message","message":"done"}}),
            serde_json::json!({"type":"response_item","payload":{"type":"message","id":"a1","role":"assistant","content":[{"text":"done"}]}}),
        ] {
            adapter.accept(&value);
        }
        let state = adapter.snapshot(1, AgentTranscriptStatus::Live, None);
        assert_eq!(state.session_id, "thread");
        assert_eq!(
            state.info.as_ref().unwrap().directory.as_deref(),
            Some("/repo")
        );
        assert_eq!(text_parts(&state, AgentMessageRole::User), ["hello"]);
        assert_eq!(text_parts(&state, AgentMessageRole::Assistant), ["done"]);
        assert_eq!(state.turns.len(), 1);
    }

    #[test]
    fn legacy_image_event_and_response_project_one_user_prompt() {
        let mut adapter = adapter_with_mode(CodexHistoryMode::Legacy);
        adapter.accept(&serde_json::json!({ "type": "event_msg", "payload": {
            "type": "user_message", "message": "Describe this", "local_images": ["/home/me/.whip/uploads/cat.png"]
        }}));
        adapter.accept(&serde_json::json!({ "type": "response_item", "payload": {
            "type": "message", "id": "user-1", "role": "user", "content": [
                { "type": "input_text", "text": "Describe this" },
                { "type": "input_image", "image_url": "data:image/png;base64,aW1hZ2U=" }
            ]
        }}));
        let state = adapter.snapshot(1, AgentTranscriptStatus::Live, None);
        assert_eq!(state.messages.len(), 1);
        assert_eq!(state.turns.len(), 1);
        assert!(
            matches!(&state.messages[0].parts[1], AgentTranscriptPart::Image { source, .. } if source == "/home/me/.whip/uploads/cat.png")
        );
    }

    #[test]
    fn legacy_response_messages_with_distinct_ids_are_not_deduplicated_by_text() {
        let mut adapter = adapter_with_mode(CodexHistoryMode::Legacy);
        for value in [
            serde_json::json!({"type":"response_item","payload":{"type":"message","id":"user-1","role":"user","content":[{"type":"input_text","text":"continue"}]}}),
            serde_json::json!({"type":"response_item","payload":{"type":"message","id":"agent-1","role":"assistant","content":[{"type":"output_text","text":"First answer"}]}}),
            serde_json::json!({"type":"response_item","payload":{"type":"message","id":"user-2","role":"user","content":[{"type":"input_text","text":"continue"}]}}),
        ] {
            adapter.accept(&value);
        }
        let state = adapter.snapshot(1, AgentTranscriptStatus::Live, None);
        assert_eq!(
            text_parts(&state, AgentMessageRole::User),
            ["continue", "continue"]
        );
        assert_eq!(state.turns.len(), 2);
    }

    #[test]
    fn legacy_thread_rollback_removes_the_requested_user_turns() {
        let mut adapter = adapter_with_mode(CodexHistoryMode::Legacy);
        for (turn, message) in [("turn-1", "one"), ("turn-2", "two")] {
            adapter.accept(&serde_json::json!({
                "type":"event_msg","payload":{"type":"task_started","turn_id":turn,"model_context_window":null}
            }));
            adapter.accept(&serde_json::json!({
                "type":"event_msg","payload":{"type":"user_message","message":message}
            }));
            adapter.accept(&serde_json::json!({
                "type":"event_msg","payload":{"type":"task_complete","turn_id":turn,"last_agent_message":null}
            }));
        }
        adapter.accept(&serde_json::json!({
            "type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}
        }));
        let state = adapter.snapshot(1, AgentTranscriptStatus::Live, None);
        assert_eq!(text_parts(&state, AgentMessageRole::User), ["one"]);
        assert_eq!(state.turns.len(), 1);
    }

    #[test]
    fn reasoning_exposes_summary_but_not_raw_content() {
        let mut adapter = adapter_with_mode(CodexHistoryMode::Legacy);
        adapter.accept(&serde_json::json!({"type":"response_item","payload":{"type":"reasoning","id":"r1","summary":[{"text":"Checked the failure."}],"content":[{"text":"hidden chain"}]}}));
        adapter.accept(&serde_json::json!({"type":"event_msg","payload":{"type":"agent_reasoning_raw_content","text":"also hidden"}}));
        let state = adapter.snapshot(1, AgentTranscriptStatus::Live, None);
        let reasoning = state
            .messages
            .iter()
            .flat_map(|message| &message.parts)
            .filter_map(|part| match part {
                AgentTranscriptPart::Reasoning { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(reasoning, ["Checked the failure."]);
    }

    pub(super) fn history_header(mode: Option<Value>) -> Vec<u8> {
        let mut payload = serde_json::json!({"id":"thread","cwd":"/repo"});
        if let Some(mode) = mode {
            payload["history_mode"] = mode;
        }
        record("session_meta", payload)
    }

    fn completed_item(turn: usize, item: Value) -> Vec<u8> {
        record(
            "event_msg",
            serde_json::json!({
                "type":"item_completed", "thread_id":"thread", "turn_id":format!("turn-{turn}"),
                "item":item, "completed_at_ms":turn
            }),
        )
    }

    pub(super) fn history_turn(turn: usize, mode: CodexHistoryMode) -> Vec<u8> {
        let mut bytes = record(
            "event_msg",
            serde_json::json!({
                "type":"task_started", "turn_id":format!("turn-{turn}")
            }),
        );
        match mode {
            CodexHistoryMode::Paginated => {
                bytes.extend(completed_item(
                    turn,
                    serde_json::json!({
                        "type":"UserMessage", "id":format!("user-{turn}"),
                        "content":[{"type":"text", "text":format!("question {turn}")}]
                    }),
                ));
                bytes.extend(completed_item(
                    turn,
                    serde_json::json!({
                        "type":"AgentMessage", "id":format!("answer-{turn}"),
                        "content":[{"type":"Text", "text":format!("answer {turn}")}]
                    }),
                ));
                // Raw response items can coexist with paginated presentation items.
                bytes.extend(record(
                    "response_item",
                    serde_json::json!({
                        "type":"message", "role":"assistant", "id":format!("raw-{turn}"),
                        "content":[{"type":"output_text", "text":"raw duplicate"}]
                    }),
                ));
            }
            CodexHistoryMode::Legacy => {
                bytes.extend(record(
                    "event_msg",
                    serde_json::json!({
                        "type":"user_message", "message":format!("question {turn}")
                    }),
                ));
                bytes.extend(record(
                    "event_msg",
                    serde_json::json!({
                        "type":"agent_message", "message":format!("answer {turn}")
                    }),
                ));
                // Upstream legally persists Plan ItemCompleted in legacy rollouts.
                bytes.extend(completed_item(
                    turn,
                    serde_json::json!({
                        "type":"Plan", "id":format!("plan-{turn}"), "text":"Continue"
                    }),
                ));
            }
            _ => panic!("test requires a supported history mode"),
        }
        bytes.extend(record(
            "event_msg",
            serde_json::json!({
                "type":"task_complete", "turn_id":format!("turn-{turn}")
            }),
        ));
        bytes
    }

    fn question_reply_user_records(mode: CodexHistoryMode, text: &str) -> Vec<u8> {
        let mut bytes = record(
            "event_msg",
            serde_json::json!({"type":"user_message", "message":text}),
        );
        bytes.extend(record(
            "response_item",
            serde_json::json!({
                "type":"message", "role":"user", "id":"reply",
                "content":[{"type":"input_text", "text":text}]
            }),
        ));
        if mode == CodexHistoryMode::Paginated {
            bytes.extend(completed_item(
                2,
                serde_json::json!({
                    "type":"UserMessage", "id":"reply",
                    "content":[{"type":"text", "text":text}]
                }),
            ));
        }
        bytes
    }

    #[test]
    fn question_reply_answers_survive_live_updates_and_cache_replay() {
        let reported = r#"<send_user_message_question_reply>
[{"answer":"weird it works now","question":"Please try the backtrack → Chat button sequence once more on the connected phone. About how long does the spinner last? I’m collecting the loading diagnostics as you do it.","questionItemId":"[\"request_user_input_async\",\"call_62cc4867a40d4175a1d70ca651e78327\",0]"}]
</send_user_message_question_reply>"#;
        let multiple = r#"<send_user_message_question_reply>
[{"answer":"First line\n你好 \"quoted\"","question":"Details?"},{"answer":"Apple","question":"Which fruit?"}]
</send_user_message_question_reply>"#;
        for mode in [CodexHistoryMode::Legacy, CodexHistoryMode::Paginated] {
            for (text, expected) in [
                (reported, "weird it works now"),
                (multiple, "First line\n你好 \"quoted\"\n\nApple"),
            ] {
                let mut prefix = history_header(Some(serde_json::to_value(mode).unwrap()));
                prefix.extend(history_turn(1, mode));
                let mut core = CodexSessionCore::new("thread");
                let binding = core.bind_source("/rollout".into(), "1:2".into(), 0);
                core.ingest(binding.source_generation, &prefix).unwrap();
                let checkpoint = core.cache_blob().unwrap();
                let reply = [
                    record(
                        "event_msg",
                        serde_json::json!({"type":"task_started", "turn_id":"turn-2"}),
                    ),
                    question_reply_user_records(mode, text),
                ]
                .concat();
                let update = core
                    .ingest(binding.source_generation, &reply)
                    .unwrap()
                    .update
                    .unwrap();
                let state = core.state();
                assert_eq!(
                    text_parts(&state, AgentMessageRole::User),
                    ["question 1", expected]
                );
                assert_eq!(state.messages.len(), 3);
                assert_eq!(state.turns.len(), 2);
                assert!(update.deltas.iter().any(|delta| match delta {
                    AgentTranscriptDelta::Reset { state } => {
                        text_parts(state, AgentMessageRole::User)
                            .last()
                            .map(String::as_str)
                            == Some(expected)
                    }
                    AgentTranscriptDelta::MessageUpserted { message, .. } => {
                        message.role == AgentMessageRole::User
                            && text_parts_in_message(message) == expected
                    }
                    _ => false,
                }));

                let mut restored = CodexSessionCore::new("thread");
                restored.restore_cache(&checkpoint).unwrap();
                let rebound = restored.bind_source(
                    "/rollout".into(),
                    "1:2".into(),
                    (prefix.len() + reply.len()) as u64,
                );
                assert_eq!(rebound.start_offset, prefix.len() as u64);
                restored.ingest(rebound.source_generation, &reply).unwrap();
                assert_eq!(restored.state().messages, state.messages);
                assert_eq!(restored.state().turns, state.turns);

                restored.restore_cache(&core.cache_blob().unwrap()).unwrap();
                assert_eq!(restored.state().messages, state.messages);
                assert_eq!(restored.state().turns, state.turns);
                prefix.extend(reply);
                let replay = parse_codex_chunks(&prefix, 7);
                assert_eq!(replay.messages, state.messages);
                assert_eq!(replay.turns, state.turns);
            }
        }
    }

    #[test]
    fn question_reply_examples_and_invalid_payloads_remain_user_text() {
        for mode in [CodexHistoryMode::Legacy, CodexHistoryMode::Paginated] {
            for text in [
                "why is this shown: <send_user_message_question_reply>[{\"answer\":\"hi\"}]</send_user_message_question_reply>",
                "```\n<send_user_message_question_reply>[{\"answer\":\"hi\"}]</send_user_message_question_reply>\n```",
                "<send_user_message_question_reply>[{\"answer\":\"hi\"}]</send_user_message_question_reply> please explain",
                "<send_user_message_question_reply>invalid JSON</send_user_message_question_reply>",
                "<send_user_message_question_reply>[{\"answer\":\"hi\"}]",
                "<send_user_message_question_reply>[{\"answer\":42}]</send_user_message_question_reply>",
                "<send_user_message_question_reply>[{\"answer\":\"hi\"},{\"question\":\"missing answer\"}]</send_user_message_question_reply>",
                "<send_user_message_question_reply>[]</send_user_message_question_reply>",
            ] {
                let bytes = [
                    history_header(Some(serde_json::to_value(mode).unwrap())),
                    question_reply_user_records(mode, text),
                ]
                .concat();
                assert_eq!(
                    text_parts(&parse_codex_chunks(&bytes, 31), AgentMessageRole::User),
                    [text]
                );
            }
        }
    }

    #[test]
    fn session_meta_selects_legacy_default_explicit_legacy_and_paginated() {
        for (wire, mode) in [
            (None, CodexHistoryMode::Legacy),
            (Some(serde_json::json!("legacy")), CodexHistoryMode::Legacy),
            (
                Some(serde_json::json!("paginated")),
                CodexHistoryMode::Paginated,
            ),
        ] {
            let mut bytes = history_header(wire);
            bytes.extend(history_turn(1, mode));
            // Copied source metadata, even unknown, must not change the projection or identity.
            bytes.extend(record(
                "session_meta",
                serde_json::json!({
                    "id":"fork-source", "cwd":"/source", "history_mode":"future"
                }),
            ));
            bytes.extend(history_turn(2, mode));
            let state = parse_codex_chunks(&bytes, 7);
            assert_eq!(state.session_id, "thread");
            assert_eq!(
                state.info.as_ref().unwrap().directory.as_deref(),
                Some("/repo")
            );
            assert_eq!(state.turns.len(), 2);
            if mode == CodexHistoryMode::Legacy {
                assert_eq!(
                    state
                        .messages
                        .iter()
                        .flat_map(|message| &message.parts)
                        .filter(|part| matches!(part, AgentTranscriptPart::Plan { .. }))
                        .count(),
                    2
                );
            }
            assert_eq!(
                text_parts(&state, AgentMessageRole::User),
                ["question 1", "question 2"]
            );
            assert_eq!(
                text_parts(&state, AgentMessageRole::Assistant),
                ["answer 1", "answer 2"]
            );
        }
    }

    #[test]
    fn paginated_metadata_selects_canonical_turns_before_any_completed_item() {
        let mut bytes = history_header(Some(serde_json::json!("paginated")));
        bytes.extend(record(
            "event_msg",
            serde_json::json!({"type":"task_started","turn_id":"empty-turn"}),
        ));
        let state = parse_codex_chunks(&bytes, 1);
        assert!(state.messages.is_empty());
        assert_eq!(state.turns[0].id, "empty-turn");
        assert_eq!(state.turns[0].status, AgentTurnStatus::Working);
    }

    #[test]
    fn unknown_history_modes_fail_closed_through_cache_and_later_metadata() {
        for mode in [
            serde_json::json!("future"),
            Value::Null,
            serde_json::json!(42),
            serde_json::json!({}),
        ] {
            let mut bytes = history_header(Some(mode));
            bytes.extend(history_turn(1, CodexHistoryMode::Legacy));
            bytes.extend(history_turn(2, CodexHistoryMode::Paginated));
            bytes.extend(history_header(Some(serde_json::json!("legacy"))));
            let mut core = CodexSessionCore::new("thread");
            let binding = core.bind_source("/rollout".into(), "1:2".into(), bytes.len() as u64);
            let update = core
                .ingest(binding.source_generation, &bytes)
                .unwrap()
                .update
                .unwrap();
            assert!(
                matches!(&update.deltas[0], AgentTranscriptDelta::Reset { state }
                if state.status == AgentTranscriptStatus::Unavailable && state.messages.is_empty())
            );
            assert!(!core.mark_live());
            let mut restored = CodexSessionCore::new("thread");
            restored.restore_cache(&core.cache_blob().unwrap()).unwrap();
            let binding = restored.bind_source("/rollout".into(), "1:2".into(), bytes.len() as u64);
            restored
                .ingest(
                    binding.source_generation,
                    &history_turn(3, CodexHistoryMode::Legacy),
                )
                .unwrap();
            assert_eq!(restored.state().status, AgentTranscriptStatus::Unavailable);
            assert_eq!(
                restored.state().error.as_deref(),
                Some(UNSUPPORTED_HISTORY_MODE)
            );
            assert!(restored.state().messages.is_empty());
            assert!(restored.state().turns.is_empty());
        }
    }

    #[test]
    fn cache_before_the_first_item_restores_paginated_mode() {
        let header = history_header(Some(serde_json::json!("paginated")));
        let mut core = CodexSessionCore::new("thread");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), header.len() as u64);
        core.ingest(binding.source_generation, &header).unwrap();
        let mut restored = CodexSessionCore::new("thread");
        restored.restore_cache(&core.cache_blob().unwrap()).unwrap();
        let suffix = record(
            "event_msg",
            serde_json::json!({"type":"task_started","turn_id":"empty-turn"}),
        );
        let binding = restored.bind_source(
            "/rollout".into(),
            "1:2".into(),
            (header.len() + suffix.len()) as u64,
        );
        assert_eq!(binding.start_offset, header.len() as u64);
        let update = restored
            .ingest(binding.source_generation, &suffix)
            .unwrap()
            .update
            .unwrap();
        assert!(update.deltas.iter().any(|delta| matches!(delta,
            AgentTranscriptDelta::TurnUpserted { index: 0, turn } if turn.id == "empty-turn")));
        assert_eq!(restored.state().turns[0].id, "empty-turn");
        assert!(restored.state().messages.is_empty());
    }

    #[test]
    fn completed_items_cannot_select_a_mode_without_session_meta() {
        let bytes = history_turn(1, CodexHistoryMode::Paginated);
        let state = parse_codex_chunks(&bytes, bytes.len());
        assert!(state.messages.is_empty());
        assert!(state.turns.is_empty());
    }

    #[test]
    fn all_one_hundred_turns_survive_cache_resume_and_incremental_projection() {
        for (wire, mode) in [
            (None, CodexHistoryMode::Legacy),
            (Some(serde_json::json!("legacy")), CodexHistoryMode::Legacy),
            (
                Some(serde_json::json!("paginated")),
                CodexHistoryMode::Paginated,
            ),
        ] {
            let mut bytes = history_header(wire);
            for turn in 1..=50 {
                bytes.extend(history_turn(turn, mode));
            }
            let mut core = CodexSessionCore::new("thread");
            let binding = core.bind_source("/rollout".into(), "1:2".into(), bytes.len() as u64);
            core.ingest(binding.source_generation, &bytes).unwrap();
            let mut cache: Value = serde_json::from_slice(&core.cache_blob().unwrap()).unwrap();
            assert_eq!(cache["history_mode"], serde_json::to_value(mode).unwrap());
            let suffix: Vec<u8> = (51..=100)
                .flat_map(|turn| history_turn(turn, mode))
                .collect();
            // Schema 2 migration derives the mode only from its retained SessionMeta.
            for schema in [2, CODEX_CACHE_SCHEMA_VERSION] {
                cache["schema_version"] = serde_json::json!(schema);
                if schema == 2 {
                    cache.as_object_mut().unwrap().remove("history_mode");
                } else {
                    cache["history_mode"] = serde_json::to_value(mode).unwrap();
                }
                let mut restored = CodexSessionCore::new("thread");
                restored
                    .restore_cache(&serde_json::to_vec(&cache).unwrap())
                    .unwrap();
                assert_eq!(restored.adapter.history_mode, mode);
                let binding = restored.bind_source(
                    "/rollout".into(),
                    "1:2".into(),
                    (bytes.len() + suffix.len()) as u64,
                );
                assert_eq!(binding.start_offset, bytes.len() as u64);
                for turn in 51..=100 {
                    let update = restored
                        .ingest(binding.source_generation, &history_turn(turn, mode))
                        .unwrap()
                        .update
                        .unwrap();
                    if mode == CodexHistoryMode::Paginated {
                        assert!(
                            update
                                .deltas
                                .iter()
                                .all(|delta| !matches!(delta, AgentTranscriptDelta::Reset { .. }))
                        );
                    }
                    assert_eq!(restored.state().turns.len(), turn);
                }
                let state = restored.state();
                assert_eq!(state.turns.len(), 100);
                assert_eq!(
                    text_parts(&state, AgentMessageRole::User),
                    (1..=100)
                        .map(|turn| format!("question {turn}"))
                        .collect::<Vec<_>>()
                );
                assert_eq!(
                    text_parts(&state, AgentMessageRole::Assistant),
                    (1..=100)
                        .map(|turn| format!("answer {turn}"))
                        .collect::<Vec<_>>()
                );
                let full = parse_codex_chunks(&[bytes.clone(), suffix.clone()].concat(), 17);
                assert_eq!(state.messages, full.messages);
                assert_eq!(state.turns, full.turns);
            }
        }
    }

    #[test]
    fn cache_rejects_a_mode_that_disagrees_with_canonical_metadata() {
        let bytes = history_header(Some(serde_json::json!("paginated")));
        let mut core = CodexSessionCore::new("thread");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), bytes.len() as u64);
        core.ingest(binding.source_generation, &bytes).unwrap();
        let cache: Value = serde_json::from_slice(&core.cache_blob().unwrap()).unwrap();
        for mode in [
            Value::Null,
            serde_json::json!("legacy"),
            serde_json::json!("future"),
        ] {
            let mut invalid = cache.clone();
            invalid["history_mode"] = mode;
            assert!(
                CodexSessionCore::new("thread")
                    .restore_cache(&serde_json::to_vec(&invalid).unwrap())
                    .is_err()
            );
        }
    }

    fn lifecycle_event(kind: &str, item: Value) -> Value {
        serde_json::json!({
            "type": kind, "thread_id": "thread", "turn_id": "turn", "item": item,
            "started_at_ms": 1000, "completed_at_ms": 2000,
        })
    }

    #[test]
    fn paginated_raw_calls_supply_live_activity_without_duplicating_completed_history() {
        for (call, output_kind, expected_tool) in [
            (
                serde_json::json!({"type":"custom_tool_call", "call_id":"call", "name":"exec",
                "status":"completed", "input":"await Promise.all([tools.exec_command({cmd: 'cargo test'}), tools.apply_patch(patch)]);"}),
                "custom_tool_call_output",
                "exec",
            ),
            (
                serde_json::json!({"type":"function_call", "call_id":"call", "name":"exec_command",
                "arguments":"{\"cmd\":\"cargo test\",\"workdir\":\"/repo\"}"}),
                "function_call_output",
                "shell",
            ),
            (
                serde_json::json!({"type":"tool_search_call", "call_id":"call", "execution":"search_tools",
                "arguments":{"query":"calendar"}}),
                "tool_search_output",
                "search_tools",
            ),
        ] {
            let mut prefix = [
                history_header(Some(serde_json::json!("paginated"))),
                record(
                    "event_msg",
                    serde_json::json!({"type":"task_started","turn_id":"turn"}),
                ),
            ]
            .concat();
            let mut core = CodexSessionCore::new("thread");
            let binding = core.bind_source("/rollout".into(), "1:2".into(), prefix.len() as u64);
            core.ingest(binding.source_generation, &prefix).unwrap();
            let call = record("response_item", call);
            let update = core
                .ingest(binding.source_generation, &call)
                .unwrap()
                .update
                .unwrap();
            prefix.extend(call);
            let pending = core.state();
            let tools = tool_parts(&pending);
            assert_eq!(tools.len(), 1);
            assert_eq!((tools[0].0, tools[0].1), ("call", expected_tool));
            assert_eq!(tools[0].2.status, AgentToolStatus::Running);
            assert!(tools[0].2.completed_at_ms.is_none());
            assert!(update.deltas.iter().any(|delta| matches!(delta,
                AgentTranscriptDelta::MessageUpserted { message, .. }
                    if matches!(&message.parts[0], AgentTranscriptPart::Tool { state, .. }
                        if state.status == AgentToolStatus::Running))));
            if expected_tool == "exec" {
                assert!(tools[0].2.input.is_empty());
                assert!(
                    tools[0]
                        .2
                        .input_json
                        .as_ref()
                        .unwrap()
                        .contains("Promise.all")
                );
            } else if expected_tool == "shell" {
                assert!(tools[0].2.input.iter().any(|field| field.key == "command"
                    && field.value
                        == AgentScalarValue::String {
                            value: "cargo test".into()
                        }));
            }
            // Existing raw-only checkpoints reconstruct pending activity on reopen.
            let mut restored = CodexSessionCore::new("thread");
            restored.restore_cache(&core.cache_blob().unwrap()).unwrap();
            assert_eq!(restored.state().messages, pending.messages);
            assert_eq!(restored.state().turns, pending.turns);
            let rebound =
                restored.bind_source("/rollout".into(), "1:2".into(), prefix.len() as u64);
            let suffix = [
                record("event_msg", lifecycle_event("item_completed", serde_json::json!({
                    "type":"CommandExecution", "id":"exec-child", "command":["cargo","test"],
                    "status":"completed", "aggregated_output":"passed", "exit_code":0,
                }))),
                record("response_item", serde_json::json!({"type":output_kind,"call_id":"call","output":"done"})),
            ].concat();
            restored.ingest(rebound.source_generation, &suffix).unwrap();
            let finished = restored.state();
            let tools = tool_parts(&finished);
            assert_eq!(tools.len(), 1);
            assert_eq!((tools[0].0, tools[0].1), ("exec-child", "shell"));
            assert_eq!(tools[0].2.status, AgentToolStatus::Completed);
            assert_eq!(finished.turns[0].status, AgentTurnStatus::Working);
            let replay = parse_codex_chunks(&[prefix, suffix].concat(), 11);
            assert_eq!(finished.messages, replay.messages);
            assert_eq!(finished.turns, replay.turns);
        }
    }

    #[test]
    fn paginated_raw_activity_is_scoped_to_call_and_turn_lifecycles() {
        for terminal_event in [
            serde_json::json!({"type":"task_complete","turn_id":"turn"}),
            serde_json::json!({"type":"turn_aborted","turn_id":"turn"}),
            serde_json::json!({"type":"task_started","turn_id":"next-turn"}),
            serde_json::json!({"type":"thread_rolled_back","num_turns":1}),
        ] {
            let mut adapter = adapter_with_mode(CodexHistoryMode::Paginated);
            let call = |id| {
                serde_json::json!({"type":"response_item","payload":{
                    "type":"function_call","name":"exec_command","call_id":id,"arguments":{"cmd":"sleep 5"}
                }})
            };
            // A call without an active turn cannot create an orphan activity.
            adapter.accept(&call("orphan"));
            assert!(adapter.projected_messages().is_empty());
            adapter.accept(&serde_json::json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"turn"}}));
            adapter.accept(&call("first"));
            adapter.accept(&call("second"));
            adapter.accept(&call("second"));
            assert_eq!(
                tool_parts(&adapter.snapshot(1, AgentTranscriptStatus::Live, None)).len(),
                2
            );
            adapter.accept(&serde_json::json!({"type":"response_item","payload":{
                "type":"function_call_output","call_id":"first","output":"done"
            }}));
            let state = adapter.snapshot(1, AgentTranscriptStatus::Live, None);
            assert_eq!(tool_parts(&state).len(), 1);
            assert_eq!(tool_parts(&state)[0].0, "second");
            adapter.accept(&serde_json::json!({"type":"event_msg","payload":terminal_event}));
            assert!(tool_parts(&adapter.snapshot(1, AgentTranscriptStatus::Live, None)).is_empty());
        }
    }

    #[test]
    fn paginated_native_item_replaces_matching_raw_activity() {
        let mut adapter = adapter_with_mode(CodexHistoryMode::Paginated);
        adapter.accept(&serde_json::json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"turn"}}));
        adapter.accept(&serde_json::json!({"type":"response_item","payload":{
            "type":"function_call","call_id":"shell","name":"exec_command","arguments":{"cmd":"sleep 5"}
        }}));
        let command = serde_json::json!({"type":"CommandExecution","id":"shell","command":["sleep","5"],"status":"in_progress"});
        adapter.accept(&serde_json::json!({"type":"event_msg","payload":lifecycle_event("item_started", command.clone())}));
        // Repeated raw starts cannot duplicate an identified native item.
        adapter.accept(&serde_json::json!({"type":"response_item","payload":{
            "type":"function_call","call_id":"shell","name":"exec_command","arguments":{"cmd":"sleep 5"}
        }}));
        let state = adapter.snapshot(1, AgentTranscriptStatus::Live, None);
        assert_eq!(tool_parts(&state).len(), 1);
        assert_eq!(tool_parts(&state)[0].2.status, AgentToolStatus::Running);
        adapter.accept(&serde_json::json!({"type":"response_item","payload":{
            "type":"function_call_output","call_id":"shell","output":"done"
        }}));
        let mut completed = command;
        completed["status"] = serde_json::json!("completed");
        adapter.accept(&serde_json::json!({"type":"event_msg","payload":lifecycle_event("item_completed", completed)}));
        let state = adapter.snapshot(1, AgentTranscriptStatus::Live, None);
        assert_eq!(tool_parts(&state).len(), 1);
        assert_eq!(tool_parts(&state)[0].2.status, AgentToolStatus::Completed);
    }

    #[test]
    fn paginated_tool_start_is_published_and_completion_updates_in_place() {
        let mut core = CodexSessionCore::new("thread");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), 0);
        let initial = [
            history_header(Some(serde_json::json!("paginated"))),
            record("event_msg", serde_json::json!({"type":"turn_started","turn_id":"turn"})),
            record("event_msg", lifecycle_event("item_completed", serde_json::json!({
                "type":"AgentMessage", "id":"text", "content":[{"type":"Text","text":"I'll check that."}],
            }))),
        ].concat();
        core.ingest(binding.source_generation, &initial).unwrap();
        assert_eq!(core.state().turns[0].status, AgentTurnStatus::Working);
        assert!(core.state().messages[0].completed_at_ms.is_some());
        assert!(tool_parts(&core.state()).is_empty());

        let command = serde_json::json!({
            "type":"CommandExecution", "id":"shell-1", "command":["sleep","5"],
            "cwd":"/workspace", "status":"in_progress",
        });
        let start = record(
            "event_msg",
            lifecycle_event("item_started", command.clone()),
        );
        let update = core
            .ingest(binding.source_generation, &start)
            .unwrap()
            .update
            .unwrap();
        assert!(update.deltas.iter().any(|delta| matches!(delta,
            AgentTranscriptDelta::MessageUpserted { message, .. }
                if matches!(&message.parts[1], AgentTranscriptPart::Tool { state, .. }
                    if state.status == AgentToolStatus::Running)
        )));
        let state = core.state();
        let tools = tool_parts(&state);
        assert_eq!(tools.len(), 1);
        assert_eq!((tools[0].0, tools[0].1), ("shell-1", "shell"));
        assert_eq!(tools[0].2.started_at_ms, Some(1000));
        assert_eq!(tools[0].2.completed_at_ms, None);
        assert!(tools[0].2.input.iter().any(|field| field.key == "command"
            && field.value
                == AgentScalarValue::String {
                    value: "sleep 5".into()
                }));
        assert_eq!(
            state.messages[0]
                .parts
                .iter()
                .map(AgentTranscriptPart::id)
                .collect::<Vec<_>>(),
            ["text", "shell-1"]
        );

        // Cache replay and duplicate starts keep the same stable item slot.
        let mut restored = CodexSessionCore::new("thread");
        restored.restore_cache(&core.cache_blob().unwrap()).unwrap();
        assert_eq!(restored.state().messages, state.messages);
        core.ingest(binding.source_generation, &start).unwrap();
        // Later activity must stay after the tool even when it finishes first.
        core.ingest(binding.source_generation, &record("event_msg", lifecycle_event("item_completed", serde_json::json!({
            "type":"AgentMessage", "id":"later-text", "content":[{"type":"Text","text":"Still checking."}],
        })))).unwrap();
        let mut completed = lifecycle_event("item_completed", command);
        completed["item"]["status"] = serde_json::json!("completed");
        completed["item"]["aggregated_output"] = serde_json::json!("done");
        completed["item"]["exit_code"] = serde_json::json!(0);
        completed["started_at_ms"] = Value::Null;
        let end = record("event_msg", completed);
        core.ingest(binding.source_generation, &end).unwrap();
        core.ingest(binding.source_generation, &end).unwrap();
        core.ingest(binding.source_generation, &start).unwrap();
        let state = core.state();
        let tools = tool_parts(&state);
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].2.status, AgentToolStatus::Completed);
        assert_eq!(tools[0].2.started_at_ms, Some(1000));
        assert_eq!(tools[0].2.completed_at_ms, Some(2000));
        assert_eq!(tools[0].2.output.as_deref(), Some("done"));
        assert_eq!(tools[0].2.exit_code, Some(0));
        assert_eq!(
            state.messages[0]
                .parts
                .iter()
                .map(AgentTranscriptPart::id)
                .collect::<Vec<_>>(),
            ["text", "shell-1", "later-text"]
        );
    }

    #[test]
    fn paginated_supported_tools_share_start_and_completion_normalization() {
        let items = [
            (
                serde_json::json!({"type":"CommandExecution","id":"command","command":["pwd"]}),
                "shell",
                Some(("command", "pwd")),
            ),
            (
                serde_json::json!({"type":"McpToolCall","id":"mcp","server":"docs","tool":"lookup","arguments":{"query":"rust"}}),
                "docs · lookup",
                Some(("query", "rust")),
            ),
            (
                serde_json::json!({"type":"DynamicToolCall","id":"dynamic","namespace":"workspace","tool":"inspect","arguments":{"path":"src/lib.rs"}}),
                "workspace · inspect",
                Some(("path", "src/lib.rs")),
            ),
            (
                serde_json::json!({"type":"FileChange","id":"patch","changes":{"new.rs":{"type":"add","content":"new"}}}),
                "patch",
                None,
            ),
            (
                serde_json::json!({"type":"WebSearch","id":"search","query":"rust"}),
                "websearch",
                Some(("query", "rust")),
            ),
            (
                serde_json::json!({"type":"ImageGeneration","id":"image","revised_prompt":"a diagram"}),
                "image_generation",
                Some(("prompt", "a diagram")),
            ),
        ];
        let mut adapter = adapter_with_mode(CodexHistoryMode::Paginated);
        for (item, name, input) in &items {
            let mut payload = lifecycle_event("item_started", item.clone());
            payload["started_at_ms"] = Value::Null;
            adapter.accept(
                &serde_json::json!({"timestamp": 3000, "type":"event_msg","payload":payload}),
            );
            let part = adapter.projected_messages()[0].parts.last().unwrap();
            let AgentTranscriptPart::Tool { tool, state, .. } = part else {
                panic!("expected tool")
            };
            assert_eq!(tool, name);
            assert_eq!(state.status, AgentToolStatus::Running);
            assert_eq!(state.started_at_ms, Some(3000));
            assert_eq!(state.completed_at_ms, None);
            if let Some((key, value)) = input {
                assert!(state.input.iter().any(|field| field.key == *key
                    && field.value
                        == AgentScalarValue::String {
                            value: (*value).into()
                        }));
            }
            if *name == "patch" {
                assert_eq!(state.files[0].file, "new.rs");
            }
        }
        // Out-of-order completions replace slots without moving them.
        for (item, _, _) in items.iter().rev() {
            let mut completed = item.clone();
            completed["status"] = serde_json::json!("completed");
            adapter.accept(&serde_json::json!({"type":"event_msg","payload":lifecycle_event("item_completed", completed)}));
        }
        let parts = &adapter.projected_messages()[0].parts;
        assert_eq!(
            parts
                .iter()
                .map(AgentTranscriptPart::id)
                .collect::<Vec<_>>(),
            ["command", "mcp", "dynamic", "patch", "search", "image"]
        );
        assert!(parts.iter().all(|part| matches!(part, AgentTranscriptPart::Tool { state, .. } if state.status == AgentToolStatus::Completed)));
    }

    #[test]
    fn paginated_unidentified_or_unsupported_starts_do_not_invent_tools() {
        let mut adapter = adapter_with_mode(CodexHistoryMode::Paginated);
        for item in [
            serde_json::json!({"type":"CommandExecution"}),
            serde_json::json!({"type":"CommandExecution","id":""}),
            serde_json::json!({"type":"McpToolCall","id":"mcp","server":"docs"}),
            serde_json::json!({"type":"DynamicToolCall","id":"dynamic","tool":""}),
            serde_json::json!({"type":"FutureTool","id":"future"}),
            serde_json::json!({"type":"AgentMessage","id":"text","content":[]}),
            Value::Null,
        ] {
            let update = adapter.accept_incremental(&serde_json::json!({"type":"event_msg","payload":lifecycle_event("item_started", item)}));
            assert!(update.deltas.is_empty());
        }
        for field in ["thread_id", "turn_id"] {
            for value in [Value::Null, serde_json::json!("")] {
                let mut payload = lifecycle_event(
                    "item_started",
                    serde_json::json!({"type":"CommandExecution","id":"shell"}),
                );
                payload[field] = value;
                adapter.accept(&serde_json::json!({"type":"event_msg","payload":payload}));
            }
        }
        assert!(adapter.projected_messages().is_empty());
        assert!(adapter.projected_turns().unwrap().is_empty());
    }

    #[test]
    fn recorded_interactions_preserve_questions_and_approval_details_in_both_history_modes() {
        for mode in [CodexHistoryMode::Legacy, CodexHistoryMode::Paginated] {
            let mut adapter = adapter_with_mode(mode);
            adapter.accept(&serde_json::json!({"type":"event_msg", "payload":{
                "type":"turn_started", "turn_id":"turn"
            }}));
            for payload in [
                serde_json::json!({"type":"request_user_input_async", "turn_id":"turn", "questions":[{
                    "question":"Which database?", "options":[{"label":"SQLite", "description":"Local storage"}]
                }]}),
                serde_json::json!({"type":"exec_approval_request", "turn_id":"turn", "command":["cargo", "test"], "reason":"Run the project checks"}),
            ] {
                adapter.accept(&serde_json::json!({"type":"event_msg", "payload":payload}));
            }
            let notices = adapter
                .projected_messages()
                .iter()
                .flat_map(|message| &message.parts)
                .filter_map(|part| {
                    if let AgentTranscriptPart::Notice {
                        text, questions, ..
                    } = part
                    {
                        Some((text.as_str(), questions))
                    } else {
                        None
                    }
                })
                .collect::<Vec<_>>();
            assert_eq!(notices.len(), 2);
            assert_eq!(notices[0].1[0].question, "Which database?");
            assert_eq!(notices[0].1[0].options[0].label, "SQLite");
            assert_eq!(
                notices[0].1[0].options[0].description.as_deref(),
                Some("Local storage")
            );
            assert!(notices[0].0.contains("may continue working"));
            assert!(notices[1].0.contains("requested command approval"));
            assert!(
                notices[1]
                    .0
                    .contains("Run the project checks\n\ncargo test")
            );
            assert!(
                notices
                    .iter()
                    .all(|(text, _)| text.contains("if this request is still pending"))
            );
        }
    }

    #[test]
    fn paginated_interactive_requests_show_the_legacy_notice_without_inventing_tool_state() {
        for kind in [
            "exec_approval_request",
            "apply_patch_approval_request",
            "request_permissions",
            "request_user_input",
            "request_user_input_async",
            "elicitation_request",
        ] {
            let mut core = CodexSessionCore::new("thread");
            let binding = core.bind_source("/rollout".into(), "1:2".into(), 0);
            core.ingest(
                binding.source_generation,
                &[
                    history_header(Some(serde_json::json!("paginated"))),
                    record(
                        "event_msg",
                        serde_json::json!({"type":"turn_started","turn_id":"turn"}),
                    ),
                ]
                .concat(),
            )
            .unwrap();
            let update = core
                .ingest(
                    binding.source_generation,
                    &record(
                        "event_msg",
                        serde_json::json!({"type":kind,"call_id":"request"}),
                    ),
                )
                .unwrap()
                .update
                .unwrap();
            assert!(update.deltas.iter().any(|delta| matches!(delta,
                AgentTranscriptDelta::MessageUpserted { message, .. }
                if matches!(&message.parts[0], AgentTranscriptPart::Notice { text, .. } if text.contains("Open Terminal to respond"))
            )));
            // A question is only an attention hint. Herdr owns the pane lifecycle,
            // and the transcript turn keeps working until its own completion event.
            assert_eq!(core.state().turns[0].status, AgentTurnStatus::Working);
            assert_eq!(core.state().messages[0].parts.len(), 1);
        }
    }

    #[test]
    fn paginated_async_question_items_preserve_options_without_duplicate_markdown() {
        // Sanitized records from the reported rollout. Async calls are rendered
        // upstream as AgentMessage items, not DynamicToolCall items or events.
        let fixture = include_bytes!("../../tests/fixtures/codex/async-question.jsonl");
        let lines = fixture
            .split_inclusive(|byte| *byte == b'\n')
            .collect::<Vec<_>>();
        let mut core = CodexSessionCore::new("thread-fruit");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), 0);
        core.ingest(binding.source_generation, &lines[..5].concat())
            .unwrap();
        let state = core.state();
        let tools = tool_parts(&state);
        assert_eq!(tools.len(), 1);
        assert_eq!(
            (tools[0].0, tools[0].1),
            ("call-fruit", "request_user_input_async")
        );
        assert_eq!(tools[0].2.status, AgentToolStatus::Running);
        assert_eq!(tools[0].2.questions[0].question, "Orange or apple?");
        let update = core
            .ingest(binding.source_generation, lines[5])
            .unwrap()
            .update
            .unwrap();
        assert!(update.deltas.iter().any(|delta| matches!(delta,
            AgentTranscriptDelta::MessageUpserted { message, .. }
                if matches!(message.parts.last(), Some(AgentTranscriptPart::Tool { state, .. })
                    if state.questions.len() == 1)
        )));
        let state = core.state();
        let tools = tool_parts(&state);
        assert_eq!(tools.len(), 1);
        assert_eq!(
            (tools[0].0, tools[0].1),
            ("call-fruit", "request_user_input_async")
        );
        assert_eq!(tools[0].2.status, AgentToolStatus::Completed);
        assert_eq!(tools[0].2.questions[0].question, "Orange or apple?");
        assert_eq!(
            tools[0].2.questions[0]
                .options
                .iter()
                .map(|option| option.label.as_str())
                .collect::<Vec<_>>(),
            ["Orange", "Apple"]
        );
        // Tool completion means the async request was delivered, not answered.
        assert_eq!(state.turns[0].status, AgentTurnStatus::Working);
        assert_eq!(tools[0].2.started_at_ms, Some(1_791_468_467_919));
        assert_eq!(tools[0].2.completed_at_ms, Some(1_791_468_467_922));
        assert_eq!(text_parts(&state, AgentMessageRole::Assistant).len(), 1);
        let mut restored = CodexSessionCore::new("thread-fruit");
        restored.restore_cache(&core.cache_blob().unwrap()).unwrap();
        assert_eq!(restored.state().messages, state.messages);
        let resumed = restored.bind_source("/rollout".into(), "1:2".into(), fixture.len() as u64);
        core.ingest(binding.source_generation, &lines[6..].concat())
            .unwrap();
        restored
            .ingest(resumed.source_generation, &lines[6..].concat())
            .unwrap();
        let state = core.state();
        assert_eq!(restored.state().messages, state.messages);
        assert_eq!(parse_codex_chunks(fixture, 1).messages, state.messages);
        assert_eq!(state.turns[0].status, AgentTurnStatus::Idle);
        assert_eq!(tool_parts(&state).len(), 1);
        assert_eq!(
            text_parts(&state, AgentMessageRole::Assistant),
            [
                "I’ll ask your preference first, then check the current gold price.",
                "Gold price checked."
            ]
        );
        assert_eq!(
            state.messages[1]
                .parts
                .iter()
                .map(AgentTranscriptPart::id)
                .collect::<Vec<_>>(),
            ["text-fruit", "call-fruit", "text-price"]
        );
    }

    #[test]
    fn legacy_question_calls_decode_json_arguments_and_async_titles() {
        let mut adapter = adapter_with_mode(CodexHistoryMode::Legacy);
        for (name, question) in [
            (
                "request_user_input_async",
                serde_json::json!({
                    "title":"Orange or apple?", "options":["Orange", "Apple"]
                }),
            ),
            (
                "functions.request_user_input",
                serde_json::json!({
                    "header":"Fruit", "question":"Orange or apple?", "options":[
                        {"label":"Orange", "description":"Citrus"}, {"label":"Apple"}
                    ]
                }),
            ),
        ] {
            adapter.accept(&serde_json::json!({"type":"response_item", "payload":{
                "type":"function_call", "name":name, "call_id":name,
                "arguments":serde_json::json!({"questions":[question]}).to_string()
            }}));
        }
        let state = adapter.snapshot(0, AgentTranscriptStatus::Live, None);
        let tools = tool_parts(&state);
        assert_eq!(tools.len(), 2);
        for (_, _, tool) in &tools {
            assert_eq!(tool.questions.len(), 1);
            assert_eq!(tool.questions[0].question, "Orange or apple?");
            assert_eq!(tool.questions[0].options[0].label, "Orange");
            assert_eq!(tool.questions[0].options[1].label, "Apple");
        }
        assert_eq!(tools[0].2.questions[0].header, None);
        assert_eq!(tools[1].2.questions[0].header.as_deref(), Some("Fruit"));
        assert_eq!(
            tools[1].2.questions[0].options[0].description.as_deref(),
            Some("Citrus")
        );
    }

    #[test]
    fn paginated_extension_web_search_survives_ingestion_and_cache_replay() {
        // Sanitized shape captured from a real paginated rollout: nested web
        // calls use Extension/web.search and IDs unrelated to the outer exec.
        let fixture = include_bytes!("../../tests/fixtures/codex/extension-web-search.jsonl");
        let lines = fixture
            .split_inclusive(|byte| *byte == b'\n')
            .collect::<Vec<_>>();
        let mut core = CodexSessionCore::new("thread-search");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), 0);
        core.ingest(binding.source_generation, &lines[..4].concat())
            .unwrap();
        // Upstream rollout policy does not persist item_started or web_search_begin.
        // The outer call supplies activity without guessing a nested search ID.
        let state = core.state();
        let tools = tool_parts(&state);
        assert_eq!(tools.len(), 1);
        assert_eq!((tools[0].0, tools[0].1), ("outer-call", "exec"));
        assert_eq!(tools[0].2.status, AgentToolStatus::Running);
        assert!(tools[0].2.input.is_empty());
        for (index, line) in lines[4..6].iter().enumerate() {
            let update = core
                .ingest(binding.source_generation, line)
                .unwrap()
                .update
                .unwrap();
            assert!(update.deltas.iter().any(|delta| matches!(delta,
                AgentTranscriptDelta::MessageUpserted { message, .. }
                    if message.parts.len() == index + 3
            )));
        }
        core.ingest(binding.source_generation, lines[6]).unwrap();
        let state = core.state();
        let tools = tool_parts(&state);
        assert_eq!(tools.len(), 2);
        assert_eq!((tools[0].0, tools[0].1), ("exec-search", "websearch"));
        assert_eq!((tools[1].0, tools[1].1), ("exec-open", "websearch"));
        assert_eq!(tools[0].2.status, AgentToolStatus::Completed);
        assert_eq!(tools[0].2.started_at_ms, Some(1_789_473_603_000));
        assert_eq!(tools[0].2.completed_at_ms, Some(1_789_473_604_000));
        assert!(tools[0].2.input.iter().any(|field| field.key == "query"
            && field.value
                == AgentScalarValue::String {
                    value: "weather history".into()
                }));
        let results: Value = serde_json::from_str(tools[0].2.output.as_deref().unwrap()).unwrap();
        assert_eq!(results[0]["url"], "https://example.test/weather");
        assert_eq!(
            state.messages[0]
                .parts
                .iter()
                .map(AgentTranscriptPart::id)
                .collect::<Vec<_>>(),
            ["text-search", "exec-search", "exec-open"]
        );
        assert_eq!(state.turns[0].status, AgentTurnStatus::Working);
        let mut restored = CodexSessionCore::new("thread-search");
        restored.restore_cache(&core.cache_blob().unwrap()).unwrap();
        assert_eq!(restored.state().messages, state.messages);
        assert_eq!(parse_codex_chunks(fixture, 1).messages, state.messages);
    }

    #[test]
    fn web_search_extension_reuses_hosted_search_lifecycle_without_matching_other_extensions() {
        let mut adapter = adapter_with_mode(CodexHistoryMode::Paginated);
        let item = serde_json::json!({"type":"Extension","kind":"web.search","id":"search","query":"docs","action":{"type":"search","query":"docs"}});
        for event in ["item_started", "item_completed"] {
            adapter.accept(&serde_json::json!({"type":"event_msg","payload":lifecycle_event(event, item.clone())}));
            let parts = &adapter.projected_messages()[0].parts;
            assert_eq!(parts.len(), 1);
            assert!(
                matches!(&parts[0], AgentTranscriptPart::Tool { call_id, tool, state, .. }
                if call_id == "search" && tool == "websearch" && state.status == if event == "item_started" { AgentToolStatus::Running } else { AgentToolStatus::Completed })
            );
        }
        for item in [
            serde_json::json!({"type":"Extension","kind":"future.search","id":"unknown","query":"docs"}),
            serde_json::json!({"type":"Extension","id":"missing-kind","query":"docs"}),
            serde_json::json!({"type":"Extension","kind":"web.search","query":"missing ID"}),
        ] {
            adapter.accept(&serde_json::json!({"type":"event_msg","payload":lifecycle_event("item_completed", item)}));
        }
        assert_eq!(adapter.projected_messages()[0].parts.len(), 1);
    }

    #[test]
    fn paginated_completed_history_matches_projection_with_tool_starts() {
        let mut with_starts = Vec::new();
        for line in paginated_fixture().split_inclusive(|byte| *byte == b'\n') {
            let mut value: Value = serde_json::from_slice(line).unwrap();
            if value["payload"]["type"] == "item_completed" {
                value["payload"]["type"] = serde_json::json!("item_started");
                with_starts.extend(format!("{value}\n").into_bytes());
            }
            with_starts.extend_from_slice(line);
        }
        let history = parse_codex_chunks(paginated_fixture(), 31);
        let lifecycle = parse_codex_chunks(&with_starts, 31);
        assert_eq!(lifecycle.messages, history.messages);
        assert_eq!(lifecycle.turns, history.turns);
    }

    #[test]
    fn paginated_user_local_image_is_a_renderable_part() {
        let mut bytes = record(
            "session_meta",
            serde_json::json!({ "id": "requested", "history_mode": "paginated" }),
        );
        bytes.extend(record("event_msg", serde_json::json!({ "type": "item_completed", "thread_id": "requested", "turn_id": "turn", "item": {
            "type": "UserMessage", "id": "user-image", "content": [{ "type": "local_image", "path": "/repo/image.png" }]
        }})));
        let state = parse_codex_chunks(&bytes, 31);
        assert_eq!(state.messages.len(), 1);
        assert!(
            matches!(&state.messages[0].parts[..], [AgentTranscriptPart::Image { source, .. }] if source == "/repo/image.png")
        );
    }

    fn paginated_item_event(kind: &str, item: Value) -> Vec<u8> {
        record(
            "event_msg",
            serde_json::json!({
                "type": kind, "thread_id": "thread-current", "turn_id": "turn-current-1",
                "item": item, "started_at_ms": 10, "completed_at_ms": 20,
            }),
        )
    }

    #[test]
    fn compaction_markers_share_a_stable_notice_and_summary_across_reconnects() {
        let checkpoint = |summary| record("compacted", serde_json::json!({"message":summary}));
        let item = |event, id| {
            paginated_item_event(
                event,
                serde_json::json!({"type":"ContextCompaction","id":id}),
            )
        };
        let notices = |state: AgentTranscriptState| {
            state
                .messages
                .into_iter()
                .flat_map(|message| message.parts)
                .filter_map(|part| match part {
                    AgentTranscriptPart::Notice {
                        id, text, summary, ..
                    } if text == "Context compacted" => Some((id, summary)),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        let header = paginated_fixture()
            .split_inclusive(|byte| *byte == b'\n')
            .take(2)
            .collect::<Vec<_>>()
            .concat();
        for (first, second) in [
            (checkpoint("First summary"), item("item_completed", "first")),
            (item("item_completed", "first"), checkpoint("First summary")),
        ] {
            let prefix = [header.clone(), first].concat();
            let mut core = CodexSessionCore::new("thread-current");
            let binding = core.bind_source("/rollout".into(), "1:2".into(), 0);
            core.ingest(binding.source_generation, &prefix).unwrap();
            let first_notices = notices(core.state());
            assert_eq!(first_notices.len(), 1);
            let first_id = first_notices[0].0.clone();

            let mut restored = CodexSessionCore::new("thread-current");
            restored.restore_cache(&core.cache_blob().unwrap()).unwrap();
            let rebound =
                restored.bind_source("/rollout".into(), "1:2".into(), prefix.len() as u64);
            let suffix = [
                second,
                item("item_completed", "first"),
                item("item_started", "second"),
                checkpoint("Second summary"),
                item("item_completed", "second"),
                item("item_started", "third"),
                checkpoint("  "),
                item("item_completed", "third"),
                item("item_completed", "item-only"),
                item("item_started", "opaque"),
                record(
                    "compacted",
                    serde_json::json!({"replacement_history":[
                        {"type":"compaction", "encrypted_content":"opaque data"}
                    ]}),
                ),
                item("item_completed", "opaque"),
            ]
            .concat();
            restored.ingest(rebound.source_generation, &suffix).unwrap();
            assert_eq!(
                notices(restored.state()),
                [
                    (first_id, Some("First summary".into())),
                    ("second".into(), Some("Second summary".into())),
                    ("third".into(), None),
                    ("item-only".into(), None),
                    ("opaque".into(), None),
                ]
            );
            assert_eq!(
                notices(parse_codex_chunks(&[prefix, suffix].concat(), 17)),
                notices(restored.state())
            );
        }
    }

    #[test]
    fn paginated_follow_up_prompts_stay_in_order_during_live_updates_and_cache_replay() {
        let lines = paginated_fixture()
            .split_inclusive(|byte| *byte == b'\n')
            .collect::<Vec<_>>();
        let mut prefix = lines[..4].concat();
        let mut core = CodexSessionCore::new("requested");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), 0);
        core.ingest(binding.source_generation, &prefix).unwrap();

        // A tool can finish after queued input is consumed by the same turn.
        let mut command = serde_json::json!({
            "type": "CommandExecution", "id": "queued-shell", "command": ["cargo", "test"],
            "status": "inProgress",
        });
        let started = paginated_item_event("item_started", command.clone());
        core.ingest(binding.source_generation, &started).unwrap();
        prefix.extend(started);

        for id in ["queued-1", "queued-2"] {
            let prompt = paginated_item_event(
                "item_completed",
                serde_json::json!({
                    "type": "UserMessage", "id": id,
                    "content": [{"type": "text", "text": "Also cover errors"}],
                }),
            );
            let update = core
                .ingest(binding.source_generation, &prompt)
                .unwrap()
                .update
                .unwrap();
            assert!(update.deltas.iter().any(|delta| matches!(
                delta, AgentTranscriptDelta::TurnUpserted { index: 0, turn }
                    if turn.message_ids.last().map(String::as_str) == Some(id)
                        && turn.status == AgentTurnStatus::Working
            )));
            prefix.extend(prompt);
        }
        let cache = core.cache_blob().unwrap();
        let cached_cursor = prefix.len() as u64;

        let answer = paginated_item_event(
            "item_completed",
            serde_json::json!({
                "type": "AgentMessage", "id": "queued-answer",
                "content": [{"type": "Text", "text": "I will cover errors too."}],
            }),
        );
        command["status"] = serde_json::json!("completed");
        command["exit_code"] = serde_json::json!(0);
        let completed = paginated_item_event("item_completed", command);
        let suffix = [
            answer,
            completed,
            record(
                "event_msg",
                serde_json::json!({
                    "type": "task_complete", "turn_id": "turn-current-1",
                }),
            ),
        ]
        .concat();
        core.ingest(binding.source_generation, &suffix).unwrap();
        let state = core.state();
        assert_eq!(state.turns.len(), 1);
        assert_eq!(state.turns[0].status, AgentTurnStatus::Idle);
        assert_eq!(
            state.turns[0].message_ids,
            [
                "user-current-1",
                "assistant:turn-current-1",
                "queued-1",
                "queued-2",
                "assistant:turn-current-1:queued-2",
            ]
        );
        assert_eq!(state.messages[4].parent_id.as_deref(), Some("queued-2"));
        assert_eq!(
            text_parts_in_message(&state.messages[4]),
            "I will cover errors too."
        );
        assert!(matches!(state.messages[1].parts.last(),
            Some(AgentTranscriptPart::Tool { state, .. })
                if state.status == AgentToolStatus::Completed && state.started_at_ms == Some(10)
        ));
        assert_eq!(tool_parts(&state).len(), 1);

        let mut restored = CodexSessionCore::new("requested");
        restored.restore_cache(&cache).unwrap();
        let rebound = restored.bind_source("/rollout".into(), "1:2".into(), cached_cursor);
        assert_eq!(rebound.start_offset, cached_cursor);
        restored.ingest(rebound.source_generation, &suffix).unwrap();
        let restored_state = restored.state();
        assert_eq!(restored_state.messages, state.messages);
        assert_eq!(restored_state.turns, state.turns);

        prefix.extend(suffix);
        let replayed = parse_codex_chunks(&prefix, 31);
        assert_eq!(replayed.messages, state.messages);
        assert_eq!(replayed.turns, state.turns);

        // Backtracking removes every prompt and assistant segment owned by the turn.
        let rollback = record(
            "event_msg",
            serde_json::json!({
                "type": "thread_rolled_back", "num_turns": 1,
            }),
        );
        core.ingest(binding.source_generation, &rollback).unwrap();
        assert!(core.state().messages.is_empty());
        assert!(core.state().turns.is_empty());
    }

    #[test]
    fn current_paginated_rollout_projects_typed_items_and_canonical_turns() {
        let state = parse_codex_chunks(paginated_fixture(), paginated_fixture().len());
        assert_eq!(state.session_id, "thread-current");
        assert_eq!(
            state.info.as_ref().unwrap().directory.as_deref(),
            Some("/workspace/whip")
        );
        assert_eq!(
            state
                .turns
                .iter()
                .map(|turn| (turn.id.as_str(), turn.status))
                .collect::<Vec<_>>(),
            [
                ("turn-current-1", AgentTurnStatus::Idle),
                ("turn-current-2", AgentTurnStatus::Idle),
                ("turn-current-3", AgentTurnStatus::Interrupted),
            ]
        );
        assert_eq!(
            state.turns[0].user_message_id.as_deref(),
            Some("user-current-1")
        );
        assert_eq!(state.turns[0].started_at_ms, Some(1_787_745_601_000));
        assert_eq!(state.turns[0].completed_at_ms, Some(1_787_745_614_000));

        let users = state
            .messages
            .iter()
            .filter(|message| message.role == AgentMessageRole::User)
            .map(|message| (message.id.as_str(), text_parts_in_message(message)))
            .collect::<Vec<_>>();
        assert_eq!(
            users,
            [
                ("user-current-1", "Build it".to_owned()),
                ("user-continue-1", "continue".to_owned()),
                ("user-continue-2", "continue".to_owned()),
            ]
        );

        let assistant_parts = state
            .messages
            .iter()
            .filter(|message| message.role == AgentMessageRole::Assistant)
            .flat_map(|message| &message.parts)
            .collect::<Vec<_>>();
        assert!(assistant_parts.iter().any(|part| matches!(
            part,
            AgentTranscriptPart::Text { id, text, .. }
                if id == "agent-commentary-1" && text == "I am checking the protocol."
        )));
        assert!(!assistant_parts.iter().any(|part| matches!(
            part,
            AgentTranscriptPart::Reasoning { id, .. } if id == "agent-commentary-1"
        )));
        assert!(assistant_parts.iter().any(|part| matches!(
            part,
            AgentTranscriptPart::Reasoning { id, text, .. }
                if id == "reasoning-1" && text == "Inspected the persisted wire format."
        )));
        assert!(assistant_parts.iter().any(|part| matches!(
            part,
            AgentTranscriptPart::Plan { id, text, .. }
                if id == "plan-1" && text.contains("Decode records")
        )));
        assert!(assistant_parts.iter().any(|part| matches!(
            part,
            AgentTranscriptPart::Notice { id, text, .. }
                if id == "compaction-1" && text == "Context compacted"
        )));

        let tools = tool_parts(&state);
        let success = tools
            .iter()
            .find(|(call_id, _, _)| *call_id == "command-success")
            .unwrap();
        assert_eq!(success.1, "shell");
        assert_eq!(success.2.status, AgentToolStatus::Completed);
        assert_eq!(success.2.exit_code, Some(0));
        assert_eq!(success.2.output.as_deref(), Some("all tests passed\n"));
        assert!(success.2.input.iter().any(|field| {
            field.key == "process_id"
                && field.value
                    == (AgentScalarValue::String {
                        value: "4242".to_owned(),
                    })
        }));
        let failure = tools
            .iter()
            .find(|(call_id, _, _)| *call_id == "command-failure")
            .unwrap();
        assert_eq!(failure.2.status, AgentToolStatus::Error);
        assert_eq!(failure.2.exit_code, Some(101));
        assert_eq!(failure.2.error.as_deref(), Some("Exited with code 101"));
        assert!(tools.iter().any(|(id, tool, state)| {
            *id == "mcp-call-1"
                && *tool == "docs · lookup"
                && state.status == AgentToolStatus::Completed
        }));
        assert!(tools.iter().any(|(id, tool, state)| {
            *id == "dynamic-call-1"
                && *tool == "workspace · inspect"
                && state.output.as_deref() == Some("inspection complete")
        }));
        assert!(
            tools
                .iter()
                .any(|(id, tool, _)| { *id == "web-search-1" && *tool == "websearch" })
        );
        assert!(
            tools.iter().any(|(id, tool, _)| {
                *id == "image-generation-1" && *tool == "image_generation"
            })
        );
        let patch = tools
            .iter()
            .find(|(id, _, _)| *id == "file-change-1")
            .unwrap();
        assert_eq!(patch.2.files.len(), 3);
        let updated = patch
            .2
            .files
            .iter()
            .find(|diff| diff.file == "src/lib.rs")
            .unwrap();
        assert_eq!((updated.additions, updated.deletions), (1, 1));
        assert_eq!(state.turns[0].diffs.len(), 3);
    }

    #[test]
    fn current_paginated_full_and_chunked_parsing_are_equivalent() {
        let full = parse_codex_chunks(paginated_fixture(), paginated_fixture().len());
        for chunk_size in [1, 2, 7, 31, 257] {
            let mut chunked = parse_codex_chunks(paginated_fixture(), chunk_size);
            // Revisions count visible ingest batches, so transport chunking is
            // intentionally allowed to change only this monotonic counter.
            chunked.revision = full.revision;
            assert_eq!(chunked, full, "chunk size {chunk_size}");
        }
    }

    #[test]
    fn current_thread_rollback_removes_materialized_turns_and_messages() {
        let mut adapter = adapter_with_mode(CodexHistoryMode::Paginated);
        for index in 1..=3 {
            let turn_id = format!("turn-{index}");
            adapter.accept(&serde_json::json!({
                "type":"event_msg",
                "payload":{"type":"task_started","turn_id":turn_id,"model_context_window":null}
            }));
            adapter.accept(&serde_json::json!({
                "type":"event_msg",
                "payload":{
                    "type":"item_completed","thread_id":"thread","turn_id":turn_id,
                    "item":{"type":"UserMessage","id":format!("user-{index}"),"content":[{"type":"text","text":format!("message {index}")}]},
                    "completed_at_ms":index
                }
            }));
            adapter.accept(&serde_json::json!({
                "type":"event_msg",
                "payload":{"type":"task_complete","turn_id":turn_id,"last_agent_message":null}
            }));
        }
        adapter.accept(&serde_json::json!({
            "type":"event_msg",
            "payload":{"type":"thread_rolled_back","num_turns":2}
        }));
        let state = adapter.snapshot(1, AgentTranscriptStatus::Live, None);
        assert_eq!(
            state
                .turns
                .iter()
                .map(|turn| turn.id.as_str())
                .collect::<Vec<_>>(),
            ["turn-1"]
        );
        assert_eq!(text_parts(&state, AgentMessageRole::User), ["message 1"]);
    }

    #[test]
    fn unknown_current_records_are_counted_and_do_not_break_projection() {
        let mut adapter = adapter_with_mode(CodexHistoryMode::Paginated);
        adapter.accept(&serde_json::json!({"type":"future_rollout","payload":{}}));
        adapter.accept(&serde_json::json!({"type":"event_msg","payload":{"type":"future_event"}}));
        adapter.accept(&serde_json::json!({
            "type":"event_msg",
            "payload":{
                "type":"item_completed","thread_id":"thread","turn_id":"turn-1",
                "item":{"type":"FutureItem","id":"future-1"},"completed_at_ms":1
            }
        }));
        adapter.accept(
            &serde_json::json!({"type":"response_item","payload":{"type":"future_response"}}),
        );
        let state = adapter.snapshot(1, AgentTranscriptStatus::Live, None);
        assert_eq!(state.turns.len(), 1);
        assert!(state.messages.is_empty());
        assert_eq!(adapter.unsupported_counts(), (1, 1, 1, 1));
    }

    #[test]
    fn tool_search_output_completes_the_matching_legacy_tool() {
        let mut adapter = adapter_with_mode(CodexHistoryMode::Legacy);
        adapter.accept(&serde_json::json!({
            "type":"response_item",
            "payload":{"type":"tool_search_call","id":"search-item","call_id":"search-call","status":"in_progress","execution":"search_tools","arguments":{"query":"calendar"}}
        }));
        adapter.accept(&serde_json::json!({
            "type":"response_item",
            "payload":{"type":"tool_search_output","id":"search-output","call_id":"search-call","status":"completed","execution":"search_tools","tools":[{"name":"calendar.lookup"}]}
        }));
        let state = adapter.snapshot(1, AgentTranscriptStatus::Live, None);
        let tools = tool_parts(&state);
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].0, "search-call");
        assert_eq!(tools[0].2.status, AgentToolStatus::Completed);
        assert!(
            tools[0]
                .2
                .output
                .as_deref()
                .unwrap()
                .contains("calendar.lookup")
        );
    }

    #[test]
    fn current_turn_completion_error_marks_the_canonical_turn_failed() {
        let mut adapter = adapter_with_mode(CodexHistoryMode::Paginated);
        adapter.accept(&serde_json::json!({
            "type":"event_msg",
            "payload":{"type":"task_started","turn_id":"turn-error","model_context_window":null}
        }));
        adapter.accept(&serde_json::json!({
            "type":"event_msg",
            "payload":{
                "type":"item_completed","thread_id":"thread","turn_id":"turn-error",
                "item":{"type":"AgentMessage","id":"error-message","content":[{"type":"Text","text":"Partial answer"}]},"completed_at_ms":2
            }
        }));
        adapter.accept(&serde_json::json!({
            "type":"event_msg",
            "payload":{"type":"task_complete","turn_id":"turn-error","last_agent_message":"Partial answer","error":{"message":"model failed"}}
        }));
        let state = adapter.snapshot(1, AgentTranscriptStatus::Live, None);
        assert_eq!(state.turns[0].id, "turn-error");
        assert_eq!(state.turns[0].status, AgentTurnStatus::Error);
        assert_eq!(state.messages[0].error.as_deref(), Some("model failed"));
    }

    #[test]
    fn tool_lifecycle_retains_stable_identity() {
        let mut adapter = adapter_with_mode(CodexHistoryMode::Legacy);
        adapter.accept(&serde_json::json!({"type":"response_item","payload":{"type":"custom_tool_call","call_id":"call_1","name":"exec","input":{"cmd":"git status"}}}));
        adapter.accept(&serde_json::json!({"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call_1","output":"clean"}}));
        let state = adapter.snapshot(1, AgentTranscriptStatus::Live, None);
        let tools = state
            .messages
            .iter()
            .flat_map(|message| &message.parts)
            .filter_map(|part| match part {
                AgentTranscriptPart::Tool { id, state, .. } => Some((id, state)),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].0, "tool:call_1");
        assert_eq!(tools[0].1.status, AgentToolStatus::Completed);
        assert_eq!(tools[0].1.output.as_deref(), Some("clean"));
    }

    #[test]
    fn full_and_incremental_parsing_produce_equal_transcripts() {
        let bytes = [
            record(
                "event_msg",
                serde_json::json!({"type":"user_message","message":"hello"}),
            ),
            record(
                "event_msg",
                serde_json::json!({"type":"agent_message","message":"done"}),
            ),
        ]
        .concat();
        let parse = |chunks: Vec<&[u8]>| {
            let mut framer = TranscriptJsonlFramer::default();
            let mut adapter = adapter_with_mode(CodexHistoryMode::Legacy);
            for chunk in chunks {
                for line in framer.push(chunk).unwrap() {
                    if let Ok(value) = line.parsed
                        && !value.is_null()
                    {
                        adapter.accept(&value);
                    }
                }
            }
            adapter.snapshot(1, AgentTranscriptStatus::Live, None)
        };
        let full = parse(vec![&bytes]);
        for split in 0..=bytes.len() {
            assert_eq!(parse(vec![&bytes[..split], &bytes[split..]]), full);
        }
    }

    #[test]
    fn source_identity_distinguishes_path_file_and_session() {
        let source = CodexSourceIdentity {
            requested_session_id: "a".into(),
            rollout_path: "/a".into(),
            file_id: "1:2".into(),
        };
        assert_ne!(
            source,
            CodexSourceIdentity {
                rollout_path: "/b".into(),
                ..source.clone()
            }
        );
        assert_ne!(
            source,
            CodexSourceIdentity {
                file_id: "2:3".into(),
                ..source.clone()
            }
        );
        assert_ne!(
            source.clone(),
            CodexSourceIdentity {
                requested_session_id: "b".into(),
                ..source
            }
        );
    }

    #[test]
    fn checkpoint_advances_only_after_explicit_durable_confirmation() {
        let mut core = CodexSessionCore::new("thread");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), 0);
        let complete = legacy_prefix(
            "event_msg",
            serde_json::json!({"type":"user_message","message":"one"}),
        );
        core.ingest(binding.source_generation, &complete).unwrap();
        core.ingest(binding.source_generation, b"{\"partial\":")
            .unwrap();
        assert_eq!(core.committed_offset(), 0);
        assert_eq!(core.state().messages.len(), 1);
        let committable = core.cursor.framer.committable_offset();
        assert_eq!(committable, complete.len() as u64);
        assert!(core.confirm_cache(binding.source_generation, committable));
        assert_eq!(core.committed_offset(), complete.len() as u64);
    }

    #[test]
    fn initial_history_waits_for_the_opening_boundary_while_new_messages_arrive() {
        let first = legacy_prefix(
            "event_msg",
            serde_json::json!({"type":"user_message","message":"first"}),
        );
        let last = record(
            "event_msg",
            serde_json::json!({"type":"user_message","message":"last at open"}),
        );
        let incoming = record(
            "event_msg",
            serde_json::json!({"type":"user_message","message":"arrived later"}),
        );
        let mut core = CodexSessionCore::new("thread");
        let binding = core.bind_source(
            "/rollout".into(),
            "1:2".into(),
            (first.len() + last.len()) as u64,
        );

        let first_update = core.ingest(binding.source_generation, &first).unwrap();
        assert!(first_update.changed);
        assert_eq!(core.state().status, AgentTranscriptStatus::Loading);
        assert!(core.mark_live_update().is_none());

        // Even a nearly complete final record must be processed before reveal.
        core.ingest(binding.source_generation, &last[..last.len() - 1])
            .unwrap();
        assert_eq!(core.state().status, AgentTranscriptStatus::Loading);
        assert!(core.mark_live_update().is_none());

        // The next message is already streaming, but does not extend the gate.
        let update = core
            .ingest(
                binding.source_generation,
                &[&last[last.len() - 1..], &incoming[..incoming.len() / 2]].concat(),
            )
            .unwrap()
            .update
            .unwrap();
        assert_eq!(core.state().status, AgentTranscriptStatus::Live);
        assert!(update.deltas.iter().any(|delta| match delta {
            AgentTranscriptDelta::Reset { state } => state.status == AgentTranscriptStatus::Live,
            AgentTranscriptDelta::StatusChanged { status, .. } =>
                *status == AgentTranscriptStatus::Live,
            _ => false,
        }));
        assert_eq!(
            text_parts(&core.state(), AgentMessageRole::User),
            ["first", "last at open"]
        );

        core.ingest(binding.source_generation, &incoming[incoming.len() / 2..])
            .unwrap();
        assert_eq!(core.state().status, AgentTranscriptStatus::Live);
        assert_eq!(
            text_parts(&core.state(), AgentMessageRole::User),
            ["first", "last at open", "arrived later"]
        );
    }

    #[test]
    fn initial_history_can_finish_without_a_visible_record_at_the_boundary() {
        let first = legacy_prefix(
            "event_msg",
            serde_json::json!({"type":"user_message","message":"history"}),
        );
        for tail in [
            b"{\"type\":\"unknown\"}\n".as_slice(),
            b"not-json\n",
            b"{\"partial\":",
        ] {
            let mut core = CodexSessionCore::new("thread");
            let binding = core.bind_source(
                "/rollout".into(),
                "1:2".into(),
                (first.len() + tail.len()) as u64,
            );
            core.ingest(binding.source_generation, &first).unwrap();
            assert!(core.mark_live_update().is_none());
            let result = core.ingest(binding.source_generation, tail).unwrap();
            assert!(!result.changed);
            assert!(core.mark_live_update().is_some());
            assert_eq!(core.state().status, AgentTranscriptStatus::Live);
            assert_eq!(
                text_parts(&core.state(), AgentMessageRole::User),
                ["history"]
            );
        }
    }

    #[test]
    fn recent_history_seeks_inside_a_turn_then_resumes_at_the_physical_cursor() {
        let header = history_header(Some(serde_json::json!("paginated")));
        let answer = completed_item(
            9,
            serde_json::json!({
                "type":"AgentMessage", "id":"answer", "content":[{"type":"Text","text":"still working"}]
            }),
        );
        let size = 1_260_000_000;
        for fragment in [b"\n".as_slice(), b"\x80partial record\n"] {
            let limit = CodexHistoryLimit {
                max_bytes: 4096,
                recent_bytes: (fragment.len() + answer.len() - 1) as u64,
            };
            let open = |core: &mut CodexSessionCore, size| {
                core.bind_bounded_source(
                    "/rollout".into(),
                    "1:2".into(),
                    size,
                    CodexOpeningHistory::Recent {
                        header: header.clone(),
                    },
                    limit,
                )
                .unwrap()
            };
            let mut core = CodexSessionCore::new("thread");
            let binding = open(&mut core, size);
            assert_eq!(binding.start_offset, size - limit.recent_bytes - 1);
            for chunk in fragment.chunks(2).chain(answer.chunks(7)) {
                let result = core.ingest(binding.source_generation, chunk).unwrap();
                assert_eq!(result.malformed_records, 0);
            }
            let state = core.state();
            assert_eq!(state.status, AgentTranscriptStatus::Live);
            assert_eq!(
                text_parts(&state, AgentMessageRole::Assistant),
                ["still working"]
            );
            assert!(matches!(
                state.messages[0].parts[0],
                AgentTranscriptPart::Notice { .. }
            ));
            assert_eq!(state.turns.last().unwrap().status, AgentTurnStatus::Working);
            assert_eq!(core.committable_offset(), size);
            assert_eq!(
                core.history_boundary().unwrap().3,
                size - answer.len() as u64
            );
            assert!(core.cached_history_prefix(size).is_none());

            let mut resumed = CodexSessionCore::new("thread");
            let restored = resumed.restore_cache(&core.cache_blob().unwrap()).unwrap();
            assert_eq!(restored.messages, state.messages);
            assert_eq!(resumed.history_boundary(), core.history_boundary());
            let done = record(
                "event_msg",
                serde_json::json!({"type":"task_complete","turn_id":"turn-9"}),
            );
            let next = open(&mut resumed, size + done.len() as u64);
            assert_eq!(next.start_offset, size);
            resumed.ingest(next.source_generation, &done).unwrap();
            assert_eq!(resumed.status(), AgentTranscriptStatus::Live);
            assert_eq!(
                resumed.state().turns.last().unwrap().status,
                AgentTurnStatus::Idle
            );
            assert_eq!(resumed.state().messages, state.messages);
        }
    }

    #[test]
    fn growing_history_keeps_recent_turns_and_restores_a_bounded_checkpoint() {
        for mode in [CodexHistoryMode::Paginated, CodexHistoryMode::Legacy] {
            let mut core = CodexSessionCore::new("thread");
            let header = history_header(Some(serde_json::json!(mode)));
            let limit = CodexHistoryLimit {
                max_bytes: 8192,
                recent_bytes: 4096,
            };
            let binding = core
                .bind_bounded_source(
                    "/rollout".into(),
                    "1:2".into(),
                    header.len() as u64,
                    CodexOpeningHistory::Full(None),
                    limit,
                )
                .unwrap();
            let generation = binding.source_generation;
            core.ingest(generation, &header).unwrap();
            let mut total = header.len();
            for turn in 1..=100 {
                let bytes = history_turn(turn, mode);
                total += bytes.len();
                core.ingest(generation, &bytes).unwrap();
            }
            let blob = core.cache_blob().unwrap();
            assert!((blob.len() as u64) < 2 * limit.max_bytes);
            let mut restored = CodexSessionCore::new("thread");
            let state = restored.restore_cache(&blob).unwrap();
            assert_eq!(restored.committable_offset(), total as u64);
            assert_eq!(state.messages, core.state().messages);
            let prompts = text_parts(&state, AgentMessageRole::User);
            assert!(prompts.len() < 100);
            assert_eq!(prompts.last().unwrap(), "question 100");
        }
    }

    #[test]
    fn restored_history_waits_for_discovery_and_the_uncached_suffix() {
        let first = legacy_prefix(
            "event_msg",
            serde_json::json!({"type":"user_message","message":"cached"}),
        );
        let last = record(
            "event_msg",
            serde_json::json!({"type":"user_message","message":"uncached"}),
        );
        let mut original = CodexSessionCore::new("thread");
        let binding = original.bind_source("/rollout".into(), "1:2".into(), first.len() as u64);
        original.ingest(binding.source_generation, &first).unwrap();
        let cache = original.cache_blob().unwrap();

        for suffix in [last.as_slice(), b"".as_slice()] {
            let mut restored = CodexSessionCore::new("thread");
            let state = restored.restore_cache(&cache).unwrap();
            assert_eq!(state.status, AgentTranscriptStatus::Loading);
            assert!(restored.mark_live_update().is_none());
            restored.mark_restarting_update("Opening Codex transcript");
            assert_eq!(restored.state().status, AgentTranscriptStatus::Loading);
            let binding = restored.bind_source(
                "/rollout".into(),
                "1:2".into(),
                (first.len() + suffix.len()) as u64,
            );
            assert_eq!(binding.start_offset, first.len() as u64);
            assert!(!binding.rebuilt);
            if !suffix.is_empty() {
                assert!(restored.mark_live_update().is_none());
                restored.ingest(binding.source_generation, suffix).unwrap();
            } else {
                assert!(restored.mark_live_update().is_some());
            }
            assert_eq!(restored.state().status, AgentTranscriptStatus::Live);
            assert_eq!(
                restored.state().messages.len(),
                if suffix.is_empty() { 1 } else { 2 }
            );
        }
    }

    #[test]
    fn interrupted_initial_history_cannot_be_revealed_as_stale() {
        let first = legacy_prefix(
            "event_msg",
            serde_json::json!({"type":"user_message","message":"partial history"}),
        );
        let mut core = CodexSessionCore::new("thread");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), first.len() as u64 + 1);
        core.ingest(binding.source_generation, &first).unwrap();
        assert_eq!(
            core.mark_stale("disconnected").status,
            AgentTranscriptStatus::Error
        );
        core.mark_restarting_update("retrying");
        assert_eq!(core.state().status, AgentTranscriptStatus::Loading);
        core.mark_discovery_retry_update("rollout temporarily missing");
        assert_eq!(core.state().status, AgentTranscriptStatus::Loading);
        assert_eq!(
            core.mark_unavailable("missing").status,
            AgentTranscriptStatus::Unavailable
        );
        assert_eq!(
            text_parts(&core.state(), AgentMessageRole::User),
            ["partial history"]
        );
    }

    #[test]
    fn empty_initial_history_becomes_live_after_binding() {
        let mut core = CodexSessionCore::new("thread");
        assert!(core.mark_live_update().is_none());
        core.bind_source("/rollout".into(), "1:2".into(), 0);
        assert!(core.mark_live_update().is_some());
        assert_eq!(core.state().status, AgentTranscriptStatus::Live);
        assert!(core.state().turns.is_empty());
    }

    #[test]
    fn codex_ingest_only_requests_projection_for_visible_current_changes() {
        let mut core = CodexSessionCore::new("thread");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), 0);
        assert!(core.mark_live());

        let revision = core.revision();
        let ignored = core
            .ingest(binding.source_generation, b"{\"type\":\"unknown\"}\n")
            .unwrap();
        let should_emit = ignored.changed || core.mark_live();
        assert!(!should_emit);
        assert_eq!(core.revision(), revision);

        let changed = core
            .ingest(
                binding.source_generation,
                &legacy_prefix(
                    "event_msg",
                    serde_json::json!({"type":"user_message","message":"visible"}),
                ),
            )
            .unwrap();
        let should_emit = changed.changed || core.mark_live();
        assert!(should_emit);
        assert!(core.revision() > revision);
        assert_eq!(
            text_parts(&core.state(), AgentMessageRole::User),
            ["visible"]
        );

        let old_generation = binding.source_generation;
        core.bind_source("/rollout".into(), "1:2".into(), core.received_offset());
        let revision = core.revision();
        let stale = core.ingest(old_generation, b"ignored").unwrap();
        let current_generation = stale.source_generation == core.source_generation();
        let should_emit = stale.changed || (current_generation && core.mark_live());
        assert!(!should_emit);
        assert_eq!(core.revision(), revision);
        assert_eq!(core.state().status, AgentTranscriptStatus::Stale);
        assert_eq!(
            text_parts(&core.state(), AgentMessageRole::User),
            ["visible"]
        );
    }

    #[test]
    fn current_ingest_can_make_live_status_the_only_visible_change() {
        let mut core = CodexSessionCore::new("thread");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), 0);
        let revision = core.revision();
        let ignored = core
            .ingest(binding.source_generation, b"{\"type\":\"unknown\"}\n")
            .unwrap();
        assert!(!ignored.changed);
        assert!(core.mark_live());
        assert_eq!(core.revision(), revision + 1);
        assert_eq!(core.state().status, AgentTranscriptStatus::Live);
    }

    #[test]
    fn paginated_codex_append_emits_only_the_touched_message_and_turn() {
        let lines = paginated_fixture()
            .split_inclusive(|byte| *byte == b'\n')
            .collect::<Vec<_>>();
        let mut core = CodexSessionCore::new("requested");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), 0);
        let initial = lines[..3].concat();
        let reset = core.ingest(binding.source_generation, &initial).unwrap();
        assert!(matches!(
            reset.update.unwrap().deltas.as_slice(),
            [AgentTranscriptDelta::Reset { .. }]
        ));

        let appended = core.ingest(binding.source_generation, lines[3]).unwrap();
        let update = appended.update.expect("assistant item is visible");
        assert_eq!(update.deltas.len(), 2);
        assert!(matches!(
            &update.deltas[0],
            AgentTranscriptDelta::MessageUpserted { index: 1, message }
                if message.id == "assistant:turn-current-1" && message.parts.len() == 1
        ));
        assert!(matches!(
            &update.deltas[1],
            AgentTranscriptDelta::TurnUpserted { index: 0, turn }
                if turn.id == "turn-current-1"
        ));
    }

    #[test]
    fn cache_round_trip_replays_raw_lines_and_resumes_incrementally() {
        let first = legacy_prefix(
            "event_msg",
            serde_json::json!({"type":"user_message","message":"one"}),
        );
        let second = record(
            "event_msg",
            serde_json::json!({"type":"agent_message","message":"two"}),
        );
        let mut core = CodexSessionCore::new("thread");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), first.len() as u64);
        core.ingest(binding.source_generation, &first).unwrap();
        let cursor = core.cursor.framer.committable_offset();
        let blob = core.cache_blob().unwrap();
        assert!(core.confirm_cache(binding.source_generation, cursor));

        let mut restored = CodexSessionCore::new("thread");
        restored.restore_cache(&blob).unwrap();
        let binding = restored.bind_source(
            "/rollout".into(),
            "1:2".into(),
            (first.len() + second.len()) as u64,
        );
        assert_eq!(binding.start_offset, first.len() as u64);
        restored.ingest(binding.source_generation, &second).unwrap();

        let mut full = CodexSessionCore::new("thread");
        let binding = full.bind_source(
            "/rollout".into(),
            "1:2".into(),
            (first.len() + second.len()) as u64,
        );
        full.ingest(binding.source_generation, &[first, second].concat())
            .unwrap();
        assert_eq!(restored.state().messages, full.state().messages);
        assert_eq!(restored.state().turns, full.state().turns);
    }

    #[test]
    fn paginated_cache_replay_preserves_canonical_projection() {
        let fixture = paginated_fixture();
        let mut core = CodexSessionCore::new("requested");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), fixture.len() as u64);
        core.ingest(binding.source_generation, fixture).unwrap();
        let expected = core.state();
        let cache = core.cache_blob().unwrap();

        let mut restored = CodexSessionCore::new("requested");
        let actual = restored.restore_cache(&cache).unwrap();
        assert_eq!(actual.messages, expected.messages);
        assert_eq!(actual.turns, expected.turns);
    }

    #[test]
    fn codex_cache_keeps_schema_and_serializes_only_the_complete_prefix() {
        let complete = legacy_prefix(
            "event_msg",
            serde_json::json!({"type":"user_message","message":"cached"}),
        );
        let malformed = b"not-json\n";
        let partial = b"{\"partial\":";
        let mut core = CodexSessionCore::new("thread");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), 0);
        core.ingest(binding.source_generation, &complete).unwrap();
        core.ingest(binding.source_generation, malformed).unwrap();
        core.ingest(binding.source_generation, partial).unwrap();
        core.mark_live();

        let blob = core.cache_blob().unwrap();
        let cached: CachedCodexSession = serde_json::from_slice(&blob).unwrap();
        assert_eq!(cached.schema_version, CODEX_CACHE_SCHEMA_VERSION);
        assert_eq!(cached.lines.len(), 2);
        assert_eq!(
            cached.lines[1].raw_line,
            std::str::from_utf8(&complete)
                .unwrap()
                .lines()
                .last()
                .unwrap()
        );
        assert_eq!(cached.committed_offset, complete.len() as u64);
        assert_eq!(cached.revision, Some(core.revision()));
        assert!(cached.transcript.is_none());

        let legacy_blob = serde_json::to_vec(&CachedCodexSession {
            recent_from: None,
            schema_version: 1,
            requested_session_id: core.requested_session_id.clone(),
            source: core.cursor.source.clone(),
            committed_offset: cached.committed_offset,
            lines: cached.lines,
            history_mode: None,
            revision: None,
            transcript: Some(core.state()),
            inherited_history: None,
        })
        .unwrap();
        let mut restored = CodexSessionCore::new("thread");
        let restored_state = restored.restore_cache(&legacy_blob).unwrap();
        assert_eq!(restored_state.messages, core.state().messages);
        assert_eq!(restored_state.turns, core.state().turns);
    }

    #[test]
    fn incompatible_native_cache_versions_fail_safely() {
        let codex = CodexSessionCore::new("thread");
        let mut codex_blob: serde_json::Value =
            serde_json::from_slice(&codex.cache_blob().unwrap()).unwrap();
        codex_blob["schema_version"] = serde_json::json!(999);
        let mut restored_codex = CodexSessionCore::new("thread");
        assert!(matches!(
            restored_codex.restore_cache(&serde_json::to_vec(&codex_blob).unwrap()),
            Err(AgentCacheError::Malformed(_))
        ));

        let mut opencode = OpenCodeSessionCore::new("ses_cache");
        opencode.begin_sync_generation();
        opencode
            .bootstrap(
                0,
                &serde_json::json!({
                    "info": { "id": "ses_cache" },
                    "messages": []
                })
                .to_string(),
            )
            .unwrap();
        let mut opencode_blob: serde_json::Value =
            serde_json::from_slice(&opencode.cache_blob().unwrap()).unwrap();
        opencode_blob["schema_version"] = serde_json::json!(999);
        let mut restored_opencode = OpenCodeSessionCore::new("ses_cache");
        assert!(matches!(
            restored_opencode.restore_cache(&serde_json::to_vec(&opencode_blob).unwrap()),
            Err(AgentCacheError::Malformed(_))
        ));
    }

    #[test]
    fn reconnect_before_cache_confirmation_does_not_replay_incorporated_records() {
        let first = legacy_prefix(
            "event_msg",
            serde_json::json!({"type":"user_message","message":"one"}),
        );
        let mut core = CodexSessionCore::new("thread");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), first.len() as u64);
        core.ingest(binding.source_generation, &first).unwrap();
        assert_eq!(core.committed_offset(), 0);

        let rebound = core.bind_source("/rollout".into(), "1:2".into(), first.len() as u64);
        assert!(!rebound.rebuilt);
        assert_eq!(rebound.start_offset, first.len() as u64);
        assert_eq!(text_parts(&core.state(), AgentMessageRole::User), ["one"]);
    }

    #[test]
    fn replacement_truncation_and_stale_generation_are_isolated() {
        let first = legacy_prefix(
            "event_msg",
            serde_json::json!({"type":"user_message","message":"old"}),
        );
        let mut core = CodexSessionCore::new("thread");
        let old = core.bind_source("/rollout".into(), "1:2".into(), first.len() as u64);
        core.ingest(old.source_generation, &first).unwrap();
        let cursor = core.cursor.framer.committable_offset();
        core.confirm_cache(old.source_generation, cursor);

        let replacement = core.bind_source("/rollout".into(), "9:9".into(), 0);
        assert!(replacement.rebuilt);
        assert_eq!(replacement.start_offset, 0);
        assert!(core.state().messages.is_empty());
        let stale = core
            .ingest(old.source_generation, &first)
            .expect("stale input is harmless");
        assert!(!stale.changed);
        assert!(core.state().messages.is_empty());
    }

    #[test]
    fn transient_failure_retains_cached_transcript() {
        let first = legacy_prefix(
            "event_msg",
            serde_json::json!({"type":"user_message","message":"offline"}),
        );
        let mut core = CodexSessionCore::new("thread");
        let binding = core.bind_source("/rollout".into(), "1:2".into(), first.len() as u64);
        core.ingest(binding.source_generation, &first).unwrap();
        let state = core.mark_stale("network unavailable");
        assert_eq!(state.status, AgentTranscriptStatus::Stale);
        assert_eq!(text_parts(&state, AgentMessageRole::User), ["offline"]);
    }

    #[test]
    fn unavailable_source_is_distinct_from_a_successful_empty_transcript() {
        let mut core = CodexSessionCore::new("thread");
        let state = core.mark_unavailable("rollout not created");
        assert_eq!(state.status, AgentTranscriptStatus::Unavailable);
        assert!(state.messages.is_empty());
        assert_eq!(state.error.as_deref(), Some("rollout not created"));
    }

    #[test]
    fn retry_without_cached_history_returns_to_loading() {
        let mut core = CodexSessionCore::new("thread");
        core.mark_unavailable("rollout not created");

        core.mark_restarting_update("Opening Codex transcript");

        let state = core.state();
        assert_eq!(state.status, AgentTranscriptStatus::Loading);
        assert_eq!(state.error, None);
    }

    #[test]
    fn prompt_titles_follow_legacy_and_paginated_history_and_survive_replay() {
        for mode in [CodexHistoryMode::Legacy, CodexHistoryMode::Paginated] {
            let mut bytes = history_header(Some(serde_json::json!(mode)));
            let mut core = CodexSessionCore::new("thread");
            let source = core.bind_source("/rollout".into(), "1:2".into(), 0);
            core.ingest(source.source_generation, &bytes).unwrap();
            assert_eq!(core.state().info.unwrap().title, None);

            let user = |text: &str, index| match mode {
                CodexHistoryMode::Legacy => record(
                    "response_item",
                    serde_json::json!({
                        "type":"message", "role":"user", "id":format!("user-{index}"),
                        "content":[{"type":"input_text", "text":text}]
                    }),
                ),
                _ => completed_item(
                    index,
                    serde_json::json!({
                        "type":"UserMessage", "id":format!("user-{index}"),
                        "content":[{"type":"text", "text":text}]
                    }),
                ),
            };
            for (index, text) in [
                "  ",
                "# AGENTS.md instructions for /repo\n<INSTRUCTIONS>rules</INSTRUCTIONS>",
                "<environment_context>cwd</environment_context>",
                "/resume old-thread",
                "  Fix the\n login\t flow  ",
                "A later prompt must not replace the first",
            ]
            .into_iter()
            .enumerate()
            {
                let chunk = user(text, index);
                let update = core
                    .ingest(source.source_generation, &chunk)
                    .unwrap()
                    .update;
                if index == 4 {
                    assert!(update.unwrap().deltas.iter().any(|delta| matches!(delta,
                        AgentTranscriptDelta::Reset { state } if state.info.as_ref().and_then(|info| info.title.as_deref()) == Some("Fix the login flow")
                    ) || matches!(delta,
                        AgentTranscriptDelta::InfoChanged { info: Some(info) } if info.title.as_deref() == Some("Fix the login flow")
                    )));
                }
                bytes.extend(chunk);
            }
            assert_eq!(
                core.state().info.unwrap().title.as_deref(),
                Some("Fix the login flow")
            );
            let mut restored = CodexSessionCore::new("thread");
            restored.restore_cache(&core.cache_blob().unwrap()).unwrap();
            assert_eq!(restored.state().info, core.state().info);

            // Rotation / clear cannot carry the prior conversation's title.
            core.bind_source("/rollout".into(), "2:3".into(), 0);
            assert_eq!(core.state().info.unwrap().title, None);
        }
    }

    #[test]
    fn native_name_wins_until_cleared_and_updates_without_changing_history() {
        let mut core = CodexSessionCore::new("thread");
        let source = core.bind_source("/rollout".into(), "1:2".into(), 0);
        core.ingest(
            source.source_generation,
            &legacy_prefix(
                "event_msg",
                serde_json::json!({"type":"user_message","message":"First prompt"}),
            ),
        )
        .unwrap();
        let before = core.state().messages;
        let update = core
            .update_native_title("thread", Some("  My\n native title "))
            .unwrap();
        assert!(
            matches!(&update.deltas[..], [AgentTranscriptDelta::InfoChanged { info: Some(info) }]
            if info.title.as_deref() == Some("My native title"))
        );
        let revision = core.revision();
        assert!(
            core.update_native_title("thread", Some("My native title"))
                .is_none()
        );
        assert!(
            core.update_native_title("other-thread", Some("Wrong session"))
                .is_none()
        );
        assert_eq!(core.revision(), revision);
        core.ingest(
            source.source_generation,
            &record(
                "event_msg",
                serde_json::json!({"type":"user_message","message":"Later prompt"}),
            ),
        )
        .unwrap();
        assert_eq!(
            core.state().info.unwrap().title.as_deref(),
            Some("My native title")
        );

        // Remote name metadata is a memory-only override, outside the raw cache.
        let mut restored = CodexSessionCore::new("thread");
        restored.restore_cache(&core.cache_blob().unwrap()).unwrap();
        assert_eq!(
            restored.state().info.unwrap().title.as_deref(),
            Some("First prompt")
        );
        core.update_native_title("thread", Some(" \t ")).unwrap();
        assert_eq!(
            core.state().info.unwrap().title.as_deref(),
            Some("First prompt")
        );
        assert_eq!(core.state().messages[0], before[0]);
    }
}
