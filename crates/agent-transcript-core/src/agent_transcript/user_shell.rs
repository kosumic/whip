//! Presentation shared by adapters for commands entered directly by the user.
use super::model::{
    AgentMessageRole, AgentToolState, AgentToolStatus, AgentTranscriptDetails,
    AgentTranscriptMessage, AgentTranscriptPart, AgentTurnOutcome,
};
use super::projection::fields;

pub(crate) const COMMAND_PART_PREFIX: &str = "shell-command:";
pub(crate) const PROMPT_PREFIX: &str = "shell-prompt:";

pub(crate) fn prompt_id(id: &str) -> String {
    format!("{PROMPT_PREFIX}{id}")
}

pub(crate) fn command_part(
    id: &str,
    command: &str,
    prefix: &str,
    at: Option<u64>,
) -> AgentTranscriptPart {
    AgentTranscriptPart::Text {
        id: format!("{COMMAND_PART_PREFIX}{id}"),
        text: format!("{prefix}{command}"),
        timestamp_ms: at,
    }
}

pub(crate) fn prompt(
    id: &str,
    command: &str,
    prefix: &str,
    at: Option<u64>,
) -> AgentTranscriptMessage {
    AgentTranscriptMessage {
        id: id.into(),
        role: AgentMessageRole::User,
        parent_id: None,
        created_at_ms: at,
        completed_at_ms: None,
        error: None,
        diffs: Vec::new(),
        details: None,
        parts: vec![command_part(&format!("{id}:command"), command, prefix, at)],
    }
}

#[derive(Default)]
pub(crate) struct ShellResult {
    pub output: Option<String>,
    pub exit_code: Option<i64>,
    pub error: Option<String>,
    pub interrupted: bool,
    pub running: bool,
    pub started: Option<u64>,
    pub completed: Option<u64>,
    pub duration_ms: Option<u64>,
}

impl ShellResult {
    pub fn message(
        self,
        id: &str,
        parent: &str,
        call_id: &str,
        command: &str,
    ) -> AgentTranscriptMessage {
        let at = self.started.or(self.completed);
        let failed = self.interrupted
            || self.error.is_some()
            || self.exit_code.is_some_and(|code| code != 0);
        AgentTranscriptMessage {
            id: id.into(),
            parent_id: Some(parent.into()),
            role: AgentMessageRole::Assistant,
            created_at_ms: at,
            completed_at_ms: self.completed,
            diffs: Vec::new(),
            error: None,
            details: self.interrupted.then(|| AgentTranscriptDetails {
                outcome: Some(AgentTurnOutcome::Interrupted),
                ..Default::default()
            }),
            parts: vec![AgentTranscriptPart::Tool {
                id: call_id.into(),
                call_id: call_id.into(),
                tool: "bash".into(),
                timestamp_ms: at,
                state: AgentToolState {
                    input: fields([("command", command.into())]),
                    input_json: None,
                    status: if self.running {
                        AgentToolStatus::Running
                    } else if failed {
                        AgentToolStatus::Error
                    } else {
                        AgentToolStatus::Completed
                    },
                    output: self.output,
                    exit_code: self.exit_code,
                    error: self
                        .error
                        .or_else(|| self.interrupted.then(|| "Command cancelled".into())),
                    started_at_ms: self.started,
                    completed_at_ms: self.completed,
                    duration_ms: self.duration_ms.or_else(|| {
                        self.completed
                            .zip(self.started)
                            .and_then(|(end, start)| end.checked_sub(start))
                    }),
                    title: None,
                    files: Vec::new(),
                    diagnostics: Vec::new(),
                    loaded: Vec::new(),
                    questions: Vec::new(),
                    viewed_images: Vec::new(),
                },
            }],
        }
    }
}
