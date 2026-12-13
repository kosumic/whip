//! Agent-independent transcript domain model and agent-specific adapters.

mod agy;
mod claude;
mod codex;
mod content;
mod context;
mod delegation;
pub use delegation::DELEGATION_TOOL;
mod file_session;
mod history_gate;
pub(crate) mod images;
mod jsonl;
mod metadata;
mod model;
mod opencode;
mod pi;
mod projection;
mod title;
pub(crate) mod user_shell;

pub use agy::*;
pub use claude::*;
pub use codex::*;
pub(crate) use content::joined_output;
pub use jsonl::*;
pub(crate) use metadata::{CodexUsageTracker, tool_duration, tool_input_json};
pub use model::*;
pub use opencode::*;
pub use pi::*;
pub(crate) use projection::{
    canonical_tool_name, codex_prompt_content, command_title, injected_user_context,
    question_tool_input, questions_from_input, tool_input, transcript_questions, user_prompt_parts,
};

pub use file_session::{JsonlSessionCore, JsonlTranscriptAdapter};
pub use projection::{is_question_tool, normalize_user_images};
