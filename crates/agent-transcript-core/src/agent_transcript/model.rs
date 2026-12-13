//! Neutral transcript types shared by every supported agent.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub(super) const CONTEXT_COMPACTED_TEXT: &str = "Context compacted";

macro_rules! define_type {
    ($kind:ident, $item:item) => {
        $item
    };
}
crate::transcript_type_schema!(define_type);

impl AgentScalarValue {
    pub(crate) fn from_json_primitive(value: &Value) -> Option<Self> {
        match value {
            Value::String(value) => Some(Self::String {
                value: value.clone(),
            }),
            Value::Number(value) => value.as_f64().map(|value| Self::Number { value }),
            Value::Bool(value) => Some(Self::Boolean { value: *value }),
            _ => None,
        }
    }
}

#[derive(Deserialize)]
struct UnnormalizedAgentFileDiff {
    file: String,
    patch: Option<String>,
    before: Option<String>,
    after: Option<String>,
    additions: Option<u32>,
    deletions: Option<u32>,
}

impl AgentFileDiff {
    pub fn normalized(
        file: String,
        patch: Option<String>,
        before: Option<String>,
        after: Option<String>,
        additions: Option<u32>,
        deletions: Option<u32>,
    ) -> Self {
        let (calculated_additions, calculated_deletions) = match patch.as_deref() {
            Some(patch) => diff_counts(patch),
            None => (
                after.as_deref().map(content_line_count).unwrap_or(0),
                before.as_deref().map(content_line_count).unwrap_or(0),
            ),
        };
        Self {
            file,
            patch,
            before,
            after,
            additions: additions.unwrap_or(calculated_additions),
            deletions: deletions.unwrap_or(calculated_deletions),
        }
    }
}

fn diff_counts(patch: &str) -> (u32, u32) {
    patch.lines().fold((0, 0), |(additions, deletions), line| {
        (
            additions + u32::from(line.starts_with('+') && !line.starts_with("+++")),
            deletions + u32::from(line.starts_with('-') && !line.starts_with("---")),
        )
    })
}

fn content_line_count(content: &str) -> u32 {
    u32::try_from(content.lines().count()).unwrap_or(u32::MAX)
}

impl<'de> Deserialize<'de> for AgentFileDiff {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = UnnormalizedAgentFileDiff::deserialize(deserializer)?;
        Ok(Self::normalized(
            value.file,
            value.patch,
            value.before,
            value.after,
            value.additions,
            value.deletions,
        ))
    }
}

impl AgentTranscriptPart {
    pub(crate) fn media_part(
        id: String,
        name: Option<&str>,
        mime: Option<&str>,
        uri: Option<&str>,
        image_data: Option<&str>,
        at: Option<u64>,
    ) -> Option<Self> {
        if let Some(mime) = mime.filter(|mime| mime.starts_with("image/")) {
            let source = uri
                .map(str::to_owned)
                .or_else(|| image_data.map(|data| format!("data:{mime};base64,{data}")))?;
            Some(Self::Image {
                id,
                source,
                timestamp_ms: at,
            })
        } else {
            Some(Self::attachment(id, name, mime, uri, at))
        }
    }

    pub(crate) fn audio_attachment(
        id: String,
        source: &str,
        file_id: bool,
        at: Option<u64>,
    ) -> Self {
        let inline = source.strip_prefix("data:");
        let mime = inline
            .and_then(|body| body.split_once(';'))
            .map(|(mime, _)| mime)
            .filter(|mime| mime.starts_with("audio/"));
        let label = (inline.is_some() || file_id).then_some("Audio attachment");
        Self::attachment(id, label, mime, Some(source), at)
    }

    /// Retain identifying metadata without copying inline attachment bodies.
    pub(crate) fn attachment(
        id: String,
        name: Option<&str>,
        mime: Option<&str>,
        source: Option<&str>,
        at: Option<u64>,
    ) -> Self {
        let source = source.filter(|s| {
            !s.is_empty() && !s.get(..5).is_some_and(|p| p.eq_ignore_ascii_case("data:"))
        });
        let path_name = source
            .and_then(|s| s.split(['?', '#']).next())
            .and_then(|s| s.rsplit(['/', '\\']).next())
            .filter(|s| !s.is_empty());
        let mime_type = mime.filter(|s| !s.is_empty()).map(super::content::bounded);
        let name = name
            .filter(|s| !s.is_empty())
            .or(path_name)
            .unwrap_or("Attachment");
        Self::Attachment {
            id,
            name: super::content::bounded(name),
            mime_type,
            source: source.map(super::content::bounded),
            timestamp_ms: at,
        }
    }

    pub(crate) fn context_compaction(
        id: String,
        summary: Option<String>,
        timestamp_ms: Option<u64>,
    ) -> Self {
        Self::Notice {
            id,
            level: AgentNoticeLevel::Info,
            text: CONTEXT_COMPACTED_TEXT.into(),
            summary: summary.filter(|text| !text.trim().is_empty()),
            timestamp_ms,
            questions: Vec::new(),
        }
    }

    pub fn id(&self) -> &str {
        match self {
            Self::Text { id, .. }
            | Self::Image { id, .. }
            | Self::Attachment { id, .. }
            | Self::Reasoning { id, .. }
            | Self::Tool { id, .. }
            | Self::Plan { id, .. }
            | Self::Notice { id, .. } => id,
        }
    }
}

impl AgentTranscriptMessage {
    pub(super) fn context_compaction(id: &str, summary: Option<String>, at: Option<u64>) -> Self {
        Self {
            id: id.to_owned(),
            role: AgentMessageRole::Assistant,
            parent_id: None,
            created_at_ms: at,
            completed_at_ms: at,
            error: None,
            parts: vec![AgentTranscriptPart::context_compaction(
                format!("{id}:compaction"),
                summary,
                at,
            )],
            diffs: Vec::new(),
            details: None,
        }
    }
}

/// Borrowed input for projection without copying the full transcript state.
#[derive(Clone, Copy)]
pub struct AgentTranscriptView<'a> {
    pub revision: u64,
    pub messages: &'a [AgentTranscriptMessage],
    pub turns: &'a [AgentTranscriptTurn],
    /// True only when turn identities, membership and outcomes come from the
    /// provider protocol. Display grouping alone is not a completion receipt.
    pub provider_turns: bool,
}

impl<'a> From<&'a AgentTranscriptState> for AgentTranscriptView<'a> {
    fn from(state: &'a AgentTranscriptState) -> Self {
        Self {
            revision: state.revision,
            messages: &state.messages,
            turns: &state.turns,
            provider_turns: false,
        }
    }
}

impl AgentTranscriptUpdate {
    pub fn reset(state: AgentTranscriptState) -> Self {
        Self {
            revision: state.revision,
            deltas: vec![AgentTranscriptDelta::Reset { state }],
        }
    }
}

impl AgentTranscriptState {
    pub fn empty(session_id: String, agent: AgentTranscriptKind) -> Self {
        Self {
            info: Some(AgentTranscriptInfo {
                id: session_id.clone(),
                title: None,
                directory: None,
                created_at_ms: None,
                updated_at_ms: None,
                context_usage: None,
            }),
            session_id,
            agent,
            revision: 0,
            status: AgentTranscriptStatus::Loading,
            messages: Vec::new(),
            turns: Vec::new(),
            error: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum AgentCacheError {
    #[error("agent transcript cache is malformed: {0}")]
    Malformed(String),
    #[error("agent transcript cache belongs to a different session")]
    SessionMismatch,
    #[error("agent transcript cache raw replay diverged from its projection")]
    ReplayDiverged,
}
