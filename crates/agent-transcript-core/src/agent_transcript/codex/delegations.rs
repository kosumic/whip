//! Codex can persist the same collaboration as a raw function call, a typed
//! tool item and legacy events. All three address one card by the spawn call ID.
use super::super::{
    delegation,
    model::{AgentToolState, AgentToolStatus, AgentTranscriptPart},
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, Default)]
pub(super) struct Delegations {
    cards: HashMap<String, AgentTranscriptPart>,
    children: HashMap<String, String>,
    controls: HashMap<String, Vec<String>>,
    interactions: HashSet<String>,
}

fn first<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| v[*k].as_str().filter(|s| !s.is_empty()))
}

fn child_status(state: &mut AgentToolState, status: &Value, at: Option<u64>) {
    if status.get("completed").is_some() || status == "completed" {
        delegation::finish(state, "completed", status["completed"].as_str(), at);
    } else if let Some(error) = status["errored"].as_str() {
        delegation::finish(state, "failed", Some(error), at);
    } else if matches!(status.as_str(), Some("interrupted" | "shutdown"))
        && state.status == AgentToolStatus::Running
    {
        delegation::finish(state, "cancelled", None, at);
    }
}

impl Delegations {
    fn spawn(&mut self, call: &str, value: &Value, at: Option<u64>) {
        let part = self
            .cards
            .entry(call.into())
            .or_insert_with(|| delegation::new_part(call, value, at));
        let AgentTranscriptPart::Tool { state, .. } = part else {
            return;
        };
        for (key, aliases) in [
            ("assignment", &["message", "prompt"][..]),
            ("agent", &["agent_type", "new_agent_role"]),
            ("name", &["new_agent_nickname", "nickname", "task_name"]),
        ] {
            if let Some(text) = first(value, aliases) {
                delegation::set(state, key, text);
            }
        }
        if let Some(text) = value["items"].as_array().and_then(|items| {
            let texts = items
                .iter()
                .filter(|i| i["type"] == "text")
                .filter_map(|i| i["text"].as_str())
                .collect::<Vec<_>>();
            (!texts.is_empty()).then(|| texts.join("\n"))
        }) {
            delegation::set(state, "assignment", &text);
        }
    }

    fn bind(&mut self, call: &str, child: &str) {
        if let Some(AgentTranscriptPart::Tool { state, .. }) = self.cards.get_mut(call) {
            self.children.insert(child.into(), call.into());
            delegation::set(state, "child_id", child);
        }
    }

    fn update_child(
        &mut self,
        child: &str,
        status: &Value,
        at: Option<u64>,
        dirty: &mut Vec<String>,
    ) {
        if let Some(call) = self.children.get(child)
            && let Some(AgentTranscriptPart::Tool { state, .. }) = self.cards.get_mut(call)
        {
            child_status(state, status, at);
            dirty.push(call.clone());
        }
    }

    fn record_wait(&mut self, child: &str, timed_out: bool, dirty: &mut Vec<String>) {
        if let Some(call) = self.children.get(child)
            && let Some(AgentTranscriptPart::Tool { state, .. }) = self.cards.get_mut(call)
        {
            delegation::set(
                state,
                "wait",
                if timed_out { "timed_out" } else { "requested" },
            );
            dirty.push(call.clone());
        }
    }

    fn interact(&mut self, child: &str, id: &str, prompt: Option<&str>, dirty: &mut Vec<String>) {
        if let Some(call) = self.children.get(child)
            && let Some(AgentTranscriptPart::Tool { state, .. }) = self.cards.get_mut(call)
            && let Some(text) = prompt.filter(|s| !s.is_empty())
            && self.interactions.insert(id.into())
        {
            delegation::followup(state, Some(text));
            dirty.push(call.clone());
        }
    }

    /// None leaves unrelated functions (including shell waits) on the usual path.
    pub(super) fn accept(
        &mut self,
        raw: &Value,
        at: Option<u64>,
    ) -> Option<Vec<AgentTranscriptPart>> {
        let p = &raw["payload"];
        let ty = p["type"].as_str()?;
        let mut dirty = Vec::new();
        match raw["type"].as_str()? {
            "response_item" => self.accept_response(p, ty, at, &mut dirty)?,
            "event_msg" => self.accept_event(p, ty, at, &mut dirty)?,
            _ => return None,
        }
        dirty.sort_unstable();
        dirty.dedup();
        Some(
            dirty
                .iter()
                .filter_map(|id| self.cards.get(id).cloned())
                .collect(),
        )
    }
    fn accept_response(
        &mut self,
        p: &Value,
        ty: &str,
        at: Option<u64>,
        dirty: &mut Vec<String>,
    ) -> Option<()> {
        if ty == "message" && p["role"] == "user" {
            let [item] = p["content"].as_array()?.as_slice() else {
                return None;
            };
            return self.notification(item["text"].as_str()?, at, dirty);
        }
        let call = p["call_id"].as_str()?;
        match ty {
            "function_call" => {
                let name = p["name"].as_str()?;
                let name = name
                    .strip_prefix("collaboration.")
                    .or_else(|| name.strip_prefix("functions."))
                    .unwrap_or(name);
                if !matches!(
                    name,
                    "spawn_agent"
                        | "followup_task"
                        | "send_message"
                        | "send_input"
                        | "wait"
                        | "wait_agent"
                ) {
                    return None;
                }
                let decoded = p["arguments"]
                    .as_str()
                    .and_then(|s| serde_json::from_str(s).ok());
                let args = decoded.as_ref().unwrap_or(&p["arguments"]);
                match name {
                    "spawn_agent" => {
                        self.spawn(call, args, at);
                        dirty.push(call.into());
                    }
                    "followup_task" | "send_input" | "send_message" => {
                        let child = first(args, &["target", "id"])?;
                        if !self.children.contains_key(child) {
                            return None;
                        }
                        self.interact(child, call, args["message"].as_str(), dirty);
                        self.controls.entry(call.into()).or_default();
                    }
                    _ if args["targets"].is_array()
                        || args["ids"].is_array()
                        || name == "wait_agent" =>
                    {
                        let targets: Vec<_> = args["targets"]
                            .as_array()
                            .or_else(|| args["ids"].as_array())
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .collect();
                        for child in &targets {
                            self.record_wait(child, false, dirty);
                        }
                        self.controls.insert(call.into(), targets);
                    }
                    _ => return None,
                }
            }
            "function_call_output"
                if self.cards.contains_key(call) || self.controls.contains_key(call) =>
            {
                let decoded = p["output"]
                    .as_str()
                    .and_then(|s| serde_json::from_str(s).ok());
                let out = decoded.as_ref().unwrap_or(&p["output"]);
                if self.cards.contains_key(call) {
                    if let Some(child) = first(out, &["agent_id", "task_name"]) {
                        self.bind(call, child);
                    }
                    if let Some(AgentTranscriptPart::Tool { state, .. }) = self.cards.get_mut(call)
                    {
                        if let Some(name) = out["nickname"].as_str() {
                            delegation::set(state, "name", name);
                        }
                        if let Some(error) = out["error"].as_str() {
                            delegation::finish(state, "failed", Some(error), at);
                        }
                    }
                    dirty.push(call.into());
                }
                if out["timed_out"] == true
                    && let Some(targets) = self.controls.get(call).cloned()
                {
                    for child in targets {
                        self.record_wait(&child, true, dirty);
                    }
                }
                if let Some(statuses) = out["status"].as_object() {
                    for (child, status) in statuses {
                        self.update_child(child, status, at, dirty);
                    }
                }
            }
            _ => return None,
        }

        Some(())
    }

    fn notification(&mut self, text: &str, at: Option<u64>, dirty: &mut Vec<String>) -> Option<()> {
        let body = text
            .trim()
            .strip_prefix("<subagent_notification>")?
            .strip_suffix("</subagent_notification>")?;
        let v: Value = serde_json::from_str(body).ok()?;
        self.update_child(
            first(&v, &["agent_id", "agent_path"])?,
            &v["status"],
            at,
            dirty,
        );
        (!dirty.is_empty()).then_some(())
    }

    fn accept_event(
        &mut self,
        p: &Value,
        ty: &str,
        at: Option<u64>,
        dirty: &mut Vec<String>,
    ) -> Option<()> {
        let typed = matches!(ty, "item_started" | "item_completed");
        let v = if typed { &p["item"] } else { p };
        let kind = v["type"].as_str()?;
        if kind == "user_message" {
            return self.notification(v["message"].as_str()?, at, dirty);
        }
        if kind == "UserMessage" {
            let [item] = v["content"].as_array()?.as_slice() else {
                return None;
            };
            return self.notification(item["text"].as_str()?, at, dirty);
        }
        if matches!(kind, "SubAgentActivity" | "sub_agent_activity") {
            let child = v["agent_thread_id"].as_str()?;
            if v["kind"] == "started"
                && let Some(call) = first(v, &["id", "event_id"])
            {
                self.spawn(call, &Value::Null, at);
                self.bind(call, child);
                if let Some(path) = v["agent_path"].as_str() {
                    self.children.insert(path.into(), call.into());
                    if let Some(AgentTranscriptPart::Tool { state, .. }) = self.cards.get_mut(call)
                    {
                        delegation::set(state, "name", path);
                    }
                }
                dirty.push(call.into());
            } else if let Some(call) = self.children.get(child).cloned() {
                if let Some(path) = v["agent_path"].as_str() {
                    self.bind(&call, path);
                }
                self.update_child(child, &v["kind"], at, dirty);
            } else if let Some(path) = v["agent_path"].as_str()
                && let Some(call) = self.children.get(path).cloned()
            {
                self.bind(&call, child);
                self.update_child(child, &v["kind"], at, dirty);
            }
        } else {
            let op = match kind {
                "CollabAgentToolCall" => v["tool"].as_str()?,
                "collab_agent_spawn_begin" | "collab_agent_spawn_end" => "spawn_agent",
                "collab_agent_interaction_begin" | "collab_agent_interaction_end" => "send_input",
                "collab_waiting_begin" | "collab_waiting_end" => "wait",
                "collab_close_end" => "close_agent",
                _ => return None,
            };
            let call = first(v, &["call_id", "id"])?;
            let receivers = v["receiver_thread_ids"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .chain(first(v, &["new_thread_id", "receiver_thread_id"]));
            if op == "spawn_agent" {
                self.spawn(call, v, at);
                if let Some(AgentTranscriptPart::Tool { state, .. }) = self.cards.get_mut(call) {
                    if typed && v["status"] == "failed" {
                        delegation::finish(state, "failed", None, at);
                    }
                    if !typed {
                        child_status(state, &v["status"], at);
                    }
                }
                dirty.push(call.into());
            }
            for child in receivers {
                if op == "wait" {
                    self.record_wait(child, false, dirty);
                }
                if op == "spawn_agent" {
                    self.bind(call, child);
                }
                if matches!(op, "followup_task" | "send_input" | "send_message") {
                    self.interact(child, call, v["prompt"].as_str(), dirty);
                }
                if !typed {
                    self.update_child(child, &v["status"], at, dirty);
                }
            }
            for entry in ["receiver_agents", "agent_statuses"]
                .iter()
                .filter_map(|k| v[*k].as_array())
                .flatten()
            {
                if let Some(child) = entry["thread_id"].as_str()
                    && let Some(origin) = self.children.get(child)
                    && let Some(AgentTranscriptPart::Tool { state, .. }) =
                        self.cards.get_mut(origin)
                {
                    for (key, alias) in [("name", "agent_nickname"), ("agent", "agent_role")] {
                        if let Some(text) = entry[alias].as_str() {
                            delegation::set(state, key, text);
                        }
                    }
                    child_status(state, &entry["status"], at);
                    dirty.push(origin.clone());
                }
            }
            for (child, status) in ["agents_states", "statuses"]
                .iter()
                .filter_map(|k| v[*k].as_object())
                .flatten()
            {
                self.update_child(child, status, at, dirty);
            }
        }

        Some(())
    }
}
use super::{CodexHistoryMode, CodexProjectionChanges, CodexTranscriptAdapter};

impl CodexTranscriptAdapter {
    pub(super) fn delegation_record_owner(&self, value: &Value) -> Option<String> {
        if self.history_mode == CodexHistoryMode::Paginated {
            value["payload"]["turn_id"]
                .as_str()
                .or_else(|| self.rollout_reducer.delegation_turn())
                .or_else(|| self.rollout_reducer.turns().last().map(|t| t.id.as_str()))
                .map(str::to_owned)
        } else {
            self.active_user_message_id
                .clone()
                .or_else(|| self.active_assistant_message_id.clone())
        }
    }

    pub(super) fn publish_delegation(
        &mut self,
        part: AgentTranscriptPart,
        turn: Option<&str>,
        at: Option<u64>,
    ) {
        let AgentTranscriptPart::Tool {
            ref call_id,
            timestamp_ms,
            ..
        } = part
        else {
            return;
        };
        let origin = self.delegation_origins.get(call_id).cloned().or_else(|| {
            if self.history_mode == CodexHistoryMode::Paginated {
                turn.map(str::to_owned)
            } else {
                Some(self.assistant_message_id(at))
            }
        });
        let Some(origin) = origin else { return };
        self.delegation_origins
            .insert(call_id.clone(), origin.clone());
        if self.history_mode == CodexHistoryMode::Paginated {
            self.rollout_reducer
                .put_assistant_part(&origin, part, timestamp_ms, None);
        } else if let Some(message) = self.message_mut(&origin) {
            if let Some(old) = message.parts.iter_mut().find(|p| p.id() == part.id()) {
                *old = part;
            } else {
                message.parts.push(part);
            }
        }
    }

    pub(super) fn restore_delegations_after_rollback(
        &mut self,
        projection: &mut CodexProjectionChanges,
    ) {
        if self.delegation_records.is_empty() {
            return;
        }
        let exists = |id: &str| {
            if self.history_mode == CodexHistoryMode::Paginated {
                self.rollout_reducer.turns().iter().any(|t| t.id == id)
            } else {
                self.message_indexes.contains_key(id)
            }
        };
        self.delegation_origins.retain(|_, id| exists(id));
        self.delegation_records.retain(|(id, _, _)| exists(id));
        self.delegations = Delegations::default();
        for (_, at, value) in &self.delegation_records {
            self.delegations.accept(value, *at);
        }
        let parts: Vec<_> = self.delegations.cards.values().cloned().collect();
        for part in parts {
            self.publish_delegation(part, None, None);
        }
        let changed = self.rollout_reducer.take_changes();
        projection.message_indexes.extend(changed.message_indexes);
        projection.turn_indexes.extend(changed.turn_indexes);
    }
}
