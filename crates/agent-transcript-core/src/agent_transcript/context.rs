//! Incremental native context accounting. No text counting or model-name tables.
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::metadata::provider_details;
use super::model::{
    AgentContextAccuracy, AgentContextUsage, AgentMessageRole, AgentTranscriptKind,
    AgentTranscriptMessage, AgentTranscriptPart, CONTEXT_COMPACTED_TEXT,
};
use super::projection::timestamp_ms;

// Codex protocol::TokenUsage::percent_of_context_window_remaining.
const CODEX_BASELINE: u64 = 12_000;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(super) struct ContextTracker {
    pub snapshot: Option<AgentContextUsage>,
    model: Option<String>,
    last_response: Option<String>,
    last_native: Option<Value>,
    barrier_at: Option<u64>,
}

impl ContextTracker {
    pub fn invalidate(&mut self, at: Option<u64>) {
        if let Some(snapshot) = &mut self.snapshot {
            snapshot.stale = true;
        }
        self.barrier_at = self.barrier_at.max(at);
    }

    fn switch_model(&mut self, model: Option<&str>, at: Option<u64>) {
        if let Some(model) = model {
            if self.model.as_deref().is_some_and(|old| old != model) {
                self.invalidate(at);
                // An old model's denominator must never be reused.
                if let Some(snapshot) = &mut self.snapshot {
                    snapshot.context_window = None;
                    snapshot.compaction_threshold = None;
                    snapshot.used_percent = None;
                }
            }
            self.model = Some(model.to_owned());
        }
    }

    fn is_older(&self, at: Option<u64>) -> bool {
        at.zip(self.barrier_at)
            .is_some_and(|(at, barrier)| at < barrier)
            || at
                .zip(self.snapshot.as_ref().and_then(|s| s.observed_at_ms))
                .is_some_and(|(at, previous)| at < previous)
    }

    fn publish(
        &mut self,
        session: &str,
        source: AgentTranscriptKind,
        used: u64,
        window: Option<u64>,
        at: Option<u64>,
    ) {
        let window = window.filter(|window| *window > 0);
        let percent = window.map(|window| {
            if source == AgentTranscriptKind::Codex {
                if window <= CODEX_BASELINE {
                    return 100;
                }
                let remaining = window
                    .saturating_sub(CODEX_BASELINE)
                    .saturating_sub(used.saturating_sub(CODEX_BASELINE));
                100 - rounded_percent(remaining, window - CODEX_BASELINE)
            } else {
                rounded_percent(used, window)
            }
        });
        self.snapshot = Some(AgentContextUsage {
            session_id: session.to_owned(),
            source,
            model: self.model.clone(),
            used_tokens: used,
            context_window: window,
            compaction_threshold: None,
            used_percent: percent,
            accuracy: if source == AgentTranscriptKind::Claude {
                AgentContextAccuracy::Estimated
            } else {
                AgentContextAccuracy::Native
            },
            observed_at_ms: at,
            stale: false,
        });
    }

    pub fn codex(&mut self, session: &str, record: &Value) {
        let at = timestamp_ms(record.get("timestamp"));
        if self.is_older(at) {
            return;
        }
        let payload = &record["payload"];
        match record["type"].as_str() {
            Some("turn_context") => self.switch_model(payload["model"].as_str(), at),
            Some("compacted") => self.invalidate(at),
            Some("event_msg") => match payload["type"].as_str() {
                Some("context_compacted" | "thread_rolled_back") => self.invalidate(at),
                Some("item_completed") if payload["item"]["type"] == "ContextCompaction" => {
                    self.invalidate(at);
                }
                Some("token_count") => {
                    let info = &payload["info"];
                    if info.is_null() || self.last_native.as_ref() == Some(info) {
                        return;
                    }
                    self.last_native = Some(info.clone());
                    let usage = &info["last_token_usage"];
                    let used = usage["total_tokens"].as_u64().or_else(|| {
                        usage["input_tokens"]
                            .as_u64()?
                            .checked_add(usage["output_tokens"].as_u64()?)
                    });
                    if let Some(used) = used {
                        self.publish(
                            session,
                            AgentTranscriptKind::Codex,
                            used,
                            info["model_context_window"].as_u64(),
                            at,
                        );
                        // recompute_token_usage emits a local post-compaction
                        // estimate in total_tokens with zero input/output fields.
                        if usage["input_tokens"] == 0
                            && usage["output_tokens"] == 0
                            && used > 0
                            && let Some(snapshot) = &mut self.snapshot
                        {
                            snapshot.accuracy = AgentContextAccuracy::Estimated;
                        }
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }

    pub fn claude(&mut self, session: &str, record: &Value) {
        if record["isSidechain"] == true {
            return;
        }
        let at = timestamp_ms(record.get("timestamp"));
        if self.is_older(at) {
            return;
        }
        if (record["type"] == "system" && record["subtype"] == "compact_boundary")
            || record["isCompactSummary"] == true
        {
            self.invalidate(at);
            return;
        }
        if record["type"] != "assistant" {
            return;
        }
        let message = &record["message"];
        let Some(details) = provider_details(message, true) else {
            return;
        };
        self.switch_model(details.model.as_deref(), at);
        let Some(usage) = details.usage else { return };
        // Synthetic errors and incomplete usage cannot establish occupancy.
        let Some(used) = usage
            .input
            .zip(usage.output)
            .map(|(a, b)| a.saturating_add(b))
        else {
            return;
        };
        let response = message["id"].as_str();
        if response.is_some()
            && response == self.last_response.as_deref()
            && self
                .snapshot
                .as_ref()
                .is_some_and(|snapshot| snapshot.stale || used <= snapshot.used_tokens)
        {
            return;
        }
        self.last_response = response.map(str::to_owned);
        // Claude's JSONL does not persist the status-line effective limit.
        self.publish(session, AgentTranscriptKind::Claude, used, None, at);
    }

    pub fn pi(&mut self, session: &str, record: &Value) {
        let at = timestamp_ms(record.get("timestamp"));
        if self.is_older(at) {
            return;
        }
        match record["type"].as_str() {
            Some("compaction" | "branch_summary" | "context_edit") => self.invalidate(at),
            Some("model_change") => self.switch_model(record["modelId"].as_str(), at),
            Some("message") if record["message"]["role"] == "assistant" => {
                let message = &record["message"];
                self.switch_model(message["model"].as_str(), at);
                if matches!(message["stopReason"].as_str(), Some("error" | "aborted")) {
                    return;
                }
                let usage = &message["usage"];
                // Pi providers expose non-cached input separately from cache reads/writes.
                let used = usage["totalTokens"]
                    .as_u64()
                    .filter(|total| *total > 0)
                    .or_else(|| {
                        usage["input"].as_u64().zip(usage["output"].as_u64()).map(
                            |(input, output)| {
                                input
                                    .saturating_add(output)
                                    .saturating_add(usage["cacheRead"].as_u64().unwrap_or(0))
                                    .saturating_add(usage["cacheWrite"].as_u64().unwrap_or(0))
                            },
                        )
                    });
                let Some(used) = used.filter(|used| *used > 0) else {
                    return;
                };
                self.publish(session, AgentTranscriptKind::Pi, used, None, at);
            }
            _ => {}
        }
    }

    pub fn open_code(&mut self, session: &str, message: &AgentTranscriptMessage) {
        let at = message.created_at_ms;
        if self.is_older(at) {
            return;
        }
        if message.parts.iter().any(|part| {
            matches!(part,
            AgentTranscriptPart::Notice { text, .. } if text == CONTEXT_COMPACTED_TEXT)
        }) {
            self.invalidate(at);
            return;
        }
        if message.role != AgentMessageRole::Assistant || message.error.is_some() {
            return;
        }
        let Some(details) = &message.details else {
            return;
        };
        self.switch_model(details.model.as_deref(), at);
        let Some(usage) = &details.usage else { return };
        let Some(used) = usage.total else { return };
        if used == 0 {
            return;
        }
        if self.last_response.as_deref() == Some(&message.id)
            && self
                .snapshot
                .as_ref()
                .is_some_and(|s| s.stale || s.used_tokens == used)
        {
            return;
        }
        self.last_response = Some(message.id.clone());
        self.publish(session, AgentTranscriptKind::OpenCode, used, None, at);
    }

    pub fn agy(&mut self, session: &str, message: &AgentTranscriptMessage) {
        let at = message.created_at_ms;
        if message.parts.iter().any(|part| {
            matches!(part,
            AgentTranscriptPart::Notice { text, .. } if text == CONTEXT_COMPACTED_TEXT)
        }) {
            self.invalidate(at);
            return;
        }
        if message.role != AgentMessageRole::Assistant {
            return;
        }
        let Some(details) = &message.details else {
            return;
        };
        self.switch_model(details.model.as_deref(), at);
        let Some(usage) = &details.usage else { return };
        // The closed-source harness's persisted cache semantics are unverified.
        // The real public captures establish only the explicit zero-cache case.
        if usage.cache_read != Some(0) {
            self.invalidate(at);
            return;
        }
        if let Some(used) = usage.total.filter(|used| *used > 0) {
            self.publish(session, AgentTranscriptKind::Agy, used, None, at);
            if let Some(snapshot) = &mut self.snapshot {
                snapshot.accuracy = AgentContextAccuracy::Estimated;
            }
        }
    }
}

fn rounded_percent(used: u64, window: u64) -> u32 {
    let value = (u128::from(used.min(window)) * 100 + u128::from(window / 2)) / u128::from(window);
    u32::try_from(value).unwrap_or(100)
}
