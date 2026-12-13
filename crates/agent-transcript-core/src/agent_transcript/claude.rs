//! Tolerant Claude Code JSONL adaptation. Wire values never cross the native API.
//!
//! The checkpoint stores bounded normalized nodes, not Claude's unstable wire
//! schema. Keeping ancestry separate from presentation lets a later branch or
//! late parent change the projection without losing tool results or stable IDs.
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::content::{MAX_BLOCKS, MAX_TEXT_BYTES, bounded, input_fields, result_text, string};
use super::metadata::{provider_details, tool_input_json};
use super::model::{
    AgentCacheError, AgentFileDiff, AgentMessageRole, AgentNoticeLevel, AgentToolState,
    AgentToolStatus, AgentTranscriptDetails, AgentTranscriptInfo, AgentTranscriptKind,
    AgentTranscriptMessage, AgentTranscriptPart, AgentTranscriptState, AgentTranscriptStatus,
    AgentTurnOutcome, AgentTurnStatus,
};
use super::projection::{
    canonical_tool_input, image_source, normalize_user_images, project_turns, questions_from_input,
    timestamp_ms,
};

use super::user_shell::{self, ShellResult};

const CACHE_VERSION: u32 = 11;

#[derive(Clone, Debug, Serialize, Deserialize)]
enum ShellEntry {
    Input,
    Output { failed: bool },
}

// Claude wraps the raw command verbatim and escapes output text. Parse the
// outer records before bounding their contents so large outputs retain their ending.
fn shell_entry(text: &str) -> Option<(ShellEntry, String)> {
    if let Some(command) = text
        .strip_prefix("<bash-input>")
        .and_then(|s| s.strip_suffix("</bash-input>"))
    {
        return Some((ShellEntry::Input, bounded(command)));
    }
    let (stdout, stderr) = if let Some(pair) = text
        .strip_prefix("<bash-stdout>")
        .and_then(|s| s.strip_suffix("</bash-stderr>"))
    {
        pair.rsplit_once("</bash-stdout><bash-stderr>")?
    } else {
        (
            "",
            text.strip_prefix("<bash-stderr>")?
                .strip_suffix("</bash-stderr>")?,
        )
    };
    let output =
        super::joined_output(Some(&bounded(stdout)), Some(&bounded(stderr))).unwrap_or_default();
    let output = bounded(
        &output
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&amp;", "&"),
    );
    Some((
        ShellEntry::Output {
            failed: stderr.starts_with("Command failed: "),
        },
        output,
    ))
}

// Mid-turn input is persisted as a delivered attachment, rather than a user
// row. Queue operations alone do not establish delivery.
fn queued_command_prompt(record: &Value) -> Option<&Value> {
    (record["type"] == "attachment" && record["attachment"]["type"] == "queued_command")
        .then_some(&record["attachment"]["prompt"])
}

fn task_notification(
    text: &str,
    calls: &HashSet<String>,
    child_calls: &HashMap<&str, &str>,
    at: Option<u64>,
) -> Option<AgentTranscriptPart> {
    let body = text
        .trim()
        .strip_prefix("<task-notification>")?
        .split_once("</task-notification>")?
        .0;
    let tag = |key: &str| {
        body.split_once(&format!("<{key}>"))
            .and_then(|(_, value)| value.split_once(&format!("</{key}>")))
            .map(|(text, _)| text.trim())
    };
    let call = tag("tool-use-id").or_else(|| child_calls.get(tag("task-id")?).copied())?;
    if !calls.contains(call) {
        return None;
    }
    let status = match tag("status")? {
        "completed" => "completed",
        "failed" => "failed",
        "stopped" | "killed" | "cancelled" => "cancelled",
        _ => return None,
    };
    Some(super::delegation::report(
        call,
        Some(call),
        tag("task-id"),
        status,
        tag("result").or_else(|| tag("summary")),
        at,
    ))
}

fn tool_use_part(block: &Value, at: Option<u64>) -> Option<AgentTranscriptPart> {
    let call_id = string(block, "id")?;
    let tool = string(block, "name")?;
    let input = canonical_tool_input(&tool.to_ascii_lowercase(), input_fields(&block["input"]));
    Some(AgentTranscriptPart::Tool {
        id: format!("claude-tool:{call_id}"),
        call_id,
        tool,
        timestamp_ms: at,
        state: AgentToolState {
            viewed_images: Vec::new(),
            duration_ms: None,
            input_json: tool_input_json(block.get("input")),
            status: AgentToolStatus::Running,
            questions: questions_from_input(&input),
            input,
            output: None,
            error: None,
            title: string(&block["input"], "description"),
            started_at_ms: at,
            completed_at_ms: None,
            exit_code: None,
            files: Vec::new(),
            diagnostics: Vec::new(),
            loaded: Vec::new(),
        },
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct ToolCompletion {
    #[serde(default)]
    agent_id: Option<String>,
    #[serde(default)]
    agent_status: Option<String>,
    #[serde(default)]
    directory: Option<String>,
    #[serde(default)]
    images: Vec<super::model::AgentViewedImage>,
    call_id: String,
    output: Option<String>,
    error: Option<String>,
    at: Option<u64>,
    exit_code: Option<i64>,
    interrupted: bool,
    files: Vec<AgentFileDiff>,
}

impl ToolCompletion {
    fn parse(block: &Value, rich: Option<&Value>, at: Option<u64>) -> Option<Self> {
        let call_id = string(block, "tool_use_id")?;
        let rich = rich.unwrap_or(&Value::Null);
        let output = result_text(rich).or_else(|| result_text(&block["content"]));
        let exit_code = rich
            .get("exitCode")
            .or_else(|| rich.get("exit_code"))
            .and_then(Value::as_i64);
        let interrupted = rich["interrupted"].as_bool() == Some(true);
        let failed = block["is_error"].as_bool() == Some(true)
            || exit_code.is_some_and(|code| code != 0)
            || interrupted;
        let error = failed.then(|| {
            string(rich, "stderr")
                .or_else(|| output.clone())
                .unwrap_or_else(|| {
                    if interrupted {
                        "Tool interrupted"
                    } else {
                        "Tool failed"
                    }
                    .to_owned()
                })
        });
        // Edit/Write results provide an explicit path and structured patch. Do
        // not infer file changes from prose or shell output.
        let files = string(rich, "filePath")
            .or_else(|| string(rich, "file_path"))
            .map(|file| {
                let patch = string(rich, "patch").or_else(|| structured_patch(rich));
                AgentFileDiff::normalized(file, patch, None, None, None, None)
            })
            .into_iter()
            .collect();
        Some(Self {
            agent_id: string(rich, "agentId"),
            agent_status: string(rich, "status"),
            directory: None,
            images: {
                let images = super::images::result_images(&block["content"]);
                if images.is_empty() {
                    super::images::result_images(rich)
                } else {
                    images
                }
            },
            call_id,
            output,
            error,
            at,
            exit_code,
            interrupted,
            files,
        })
    }
}

fn structured_patch(rich: &Value) -> Option<String> {
    let hunks = rich["structuredPatch"].as_array()?;
    let mut patch = String::new();
    for hunk in hunks.iter().take(MAX_BLOCKS) {
        let (Some(old_start), Some(old_lines), Some(new_start), Some(new_lines)) = (
            hunk["oldStart"].as_u64(),
            hunk["oldLines"].as_u64(),
            hunk["newStart"].as_u64(),
            hunk["newLines"].as_u64(),
        ) else {
            continue;
        };
        let _ = writeln!(
            patch,
            "@@ -{old_start},{old_lines} +{new_start},{new_lines} @@"
        );
        if let Some(lines) = hunk["lines"].as_array() {
            for line in lines.iter().take(MAX_BLOCKS).filter_map(Value::as_str) {
                patch.push_str(&bounded(line));
                patch.push('\n');
                if patch.len() >= MAX_TEXT_BYTES {
                    break;
                }
            }
        }
        if patch.len() >= MAX_TEXT_BYTES {
            break;
        }
    }
    (!patch.is_empty()).then(|| bounded(&patch))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
enum CompactionRecord {
    Boundary,
    Summary,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct ClaudeNode {
    #[serde(default)]
    task_notice: bool,
    uuid: String,
    parent: Option<String>,
    /// Missing/malformed differs from an explicit root (parentUuid: null).
    root: bool,
    sidechain: bool,
    interrupted: bool,
    order: u64,
    message: Option<AgentTranscriptMessage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    compaction: Option<CompactionRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    shell: Option<ShellEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    attachment: Option<AgentTranscriptPart>,
    results: Vec<ToolCompletion>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ClaudeTranscriptAdapter {
    #[serde(default)]
    context: super::context::ContextTracker,
    #[serde(default)]
    context_leaf: Option<String>,
    session_id: String,
    nodes: Vec<ClaudeNode>,
    custom_title: Option<String>,
    ai_title: Option<String>,
    directory: Option<String>,
    leaf: Option<String>,
    #[serde(skip)]
    indexes: HashMap<String, usize>,
}

impl ClaudeTranscriptAdapter {
    pub fn new(session_id: impl Into<String>) -> Self {
        Self {
            session_id: session_id.into(),
            context: super::context::ContextTracker::default(),
            context_leaf: None,
            nodes: Vec::new(),
            indexes: HashMap::new(),
            custom_title: None,
            ai_title: None,
            directory: None,
            leaf: None,
        }
    }

    /// A physical end offset is a stable fallback ID even for records lacking
    /// UUIDs. Every persisted assistant row is a completed content block; a null
    /// stop_reason does not mean this row is an SDK text delta.
    fn accept(&mut self, record: &Value, order: u64) {
        if record
            .get("sessionId")
            .and_then(Value::as_str)
            .is_some_and(|id| id != self.session_id)
        {
            return;
        }
        let sidechain = record["isSidechain"].as_bool() == Some(true);
        let kind = record["type"].as_str().unwrap_or_default();
        if !sidechain {
            let at = timestamp_ms(record.get("timestamp"));
            let selected = record["leafUuid"].as_str();
            let parent = record["parentUuid"].as_str();
            let branch_changed = kind == "last-prompt"
                && selected.is_some_and(|id| self.indexes.contains_key(id))
                && selected != self.context_leaf.as_deref();
            let new_branch = kind == "user"
                && record["isCompactSummary"] != true
                && parent.is_some_and(|id| self.indexes.contains_key(id))
                && parent != self.context_leaf.as_deref();
            if branch_changed || new_branch {
                self.context.invalidate(at);
            }
            if kind == "last-prompt" {
                if branch_changed {
                    self.context_leaf = selected.map(str::to_owned);
                }
            } else if let Some(id) = record["uuid"].as_str() {
                self.context_leaf = Some(id.to_owned());
            }
            self.context.claude(&self.session_id, record);
        }
        let compact_boundary =
            !sidechain && kind == "system" && record["subtype"] == "compact_boundary";
        let history_parent = compact_boundary
            .then(|| self.compaction_parent(record))
            .flatten();
        if !sidechain {
            if let Some(cwd) = string(record, "cwd") {
                self.directory = Some(cwd);
            }
            match kind {
                "custom-title" => {
                    self.custom_title = record["customTitle"]
                        .as_str()
                        .and_then(super::title::session_title);
                }
                "ai-title" => {
                    self.ai_title = record["aiTitle"]
                        .as_str()
                        .and_then(super::title::session_title);
                }
                "last-prompt" => self.leaf = string(record, "leafUuid"),
                _ if compact_boundary => self.leaf = None,
                _ => {}
            }
        }
        let queued_prompt = queued_command_prompt(record);
        let chat = matches!(kind, "user" | "assistant") || queued_prompt.is_some();
        let Some(uuid) =
            string(record, "uuid").or_else(|| chat.then(|| format!("claude-offset-{order}")))
        else {
            return;
        };
        let parent = history_parent.or_else(|| string(record, "parentUuid"));
        let root = parent.is_none() && record.get("parentUuid") == Some(&Value::Null);
        let at = timestamp_ms(record.get("timestamp"));
        let compact_summary = !sidechain && kind == "user" && record["isCompactSummary"] == true;
        let mut node = ClaudeNode {
            task_notice: record["origin"]["kind"] == "task-notification"
                || record["attachment"]["origin"]["kind"] == "task-notification"
                || record["isMeta"] == true,
            uuid,
            parent,
            root,
            sidechain,
            order,
            interrupted: false,
            results: Vec::new(),
            message: None,
            compaction: None,
            shell: None,
            attachment: None,
        };
        if compact_boundary || compact_summary {
            let summary = compact_summary
                .then(|| result_text(&record["message"]["content"]))
                .flatten();
            node.message = Some(AgentTranscriptMessage::context_compaction(
                &node.uuid, summary, at,
            ));
            node.compaction = Some(if compact_boundary {
                CompactionRecord::Boundary
            } else {
                CompactionRecord::Summary
            });
        } else if !sidechain && kind == "attachment" && queued_prompt.is_none() {
            let file = &record["attachment"];
            let pdf = file["type"] == "pdf_reference";
            if (pdf || file["type"] == "file")
                && file["content"]["type"] != "image"
                && let Some(path) = file["filename"].as_str()
            {
                node.attachment = Some(AgentTranscriptPart::attachment(
                    format!("{}:file", node.uuid),
                    file["displayPath"].as_str(),
                    pdf.then_some("application/pdf"),
                    Some(path),
                    at,
                ));
            }
        } else if chat && !sidechain {
            Self::project_chat(
                &mut node,
                record,
                kind,
                queued_prompt.unwrap_or(&record["message"]["content"]),
                at,
            );
        }
        self.insert_node(node);
    }

    fn project_chat(
        node: &mut ClaudeNode,
        record: &Value,
        kind: &str,
        content: &Value,
        at: Option<u64>,
    ) {
        let uuid = &node.uuid;
        let mut role = if kind == "assistant" {
            AgentMessageRole::Assistant
        } else {
            AgentMessageRole::User
        };
        let mut parts = Vec::new();
        let blocks = match content {
            Value::Array(blocks) => blocks.iter().take(MAX_BLOCKS).collect::<Vec<_>>(),
            _ => vec![content],
        };
        let result_count = blocks
            .iter()
            .filter(|block| block["type"] == "tool_result")
            .count();
        for (index, block) in blocks.into_iter().enumerate() {
            let id = format!("{uuid}:{index}");
            if kind == "user"
                && record["isMeta"] != true
                && let Some(text) = block.as_str().or_else(|| {
                    (block["type"] == "text")
                        .then(|| block["text"].as_str())
                        .flatten()
                })
                && let Some((entry, text)) = shell_entry(text)
            {
                let part = match entry {
                    ShellEntry::Input => user_shell::command_part(&id, &text, "!", at),
                    ShellEntry::Output { .. } => {
                        role = AgentMessageRole::Assistant;
                        AgentTranscriptPart::Text {
                            id,
                            text,
                            timestamp_ms: at,
                        }
                    }
                };
                node.shell = Some(entry);
                parts.push(part);
                continue;
            }
            match block["type"].as_str().unwrap_or_default() {
                "document" => {
                    let source = &block["source"];
                    parts.push(AgentTranscriptPart::attachment(
                        id,
                        block["title"].as_str(),
                        source["media_type"].as_str(),
                        source["url"]
                            .as_str()
                            .or_else(|| source["file_id"].as_str()),
                        at,
                    ));
                }
                "image" if role == AgentMessageRole::User => {
                    if let Some(source) = image_source(block) {
                        parts.push(AgentTranscriptPart::Image {
                            id,
                            source,
                            timestamp_ms: at,
                        });
                    }
                }
                "tool_result" => {
                    // A single rich result cannot safely be assigned to
                    // several parallel calls without an explicit call ID.
                    let rich = record.get("toolUseResult").filter(|rich| {
                        result_count == 1 || rich["tool_use_id"] == block["tool_use_id"]
                    });
                    if let Some(mut result) = ToolCompletion::parse(block, rich, at) {
                        result.directory = string(record, "cwd");
                        node.results.push(result);
                    }
                }
                "tool_use" if role == AgentMessageRole::Assistant => {
                    if let Some(part) = tool_use_part(block, at) {
                        parts.push(part);
                    }
                }
                "thinking" if role == AgentMessageRole::Assistant => {
                    if let Some(text) = string(block, "thinking") {
                        parts.push(AgentTranscriptPart::Reasoning {
                            id,
                            text,
                            timestamp_ms: at,
                        });
                    }
                }
                "text" => {
                    if let Some(text) = string(block, "text") {
                        parts.push(AgentTranscriptPart::Text {
                            id,
                            text,
                            timestamp_ms: at,
                        });
                    }
                }
                "" if block.is_string() => {
                    if let Some(text) = block.as_str().filter(|text| !text.trim().is_empty()) {
                        parts.push(AgentTranscriptPart::Text {
                            id,
                            text: bounded(text),
                            timestamp_ms: at,
                        });
                    }
                }
                _ => {}
            }
        }
        // Meta prompts and tool responses (including accompanying annotations)
        // are not user input. They still participate in the ancestry graph.
        let tool_response = record["message"]["content"]
            .as_array()
            .is_some_and(|blocks| blocks.iter().any(|block| block["type"] == "tool_result"));
        if role == AgentMessageRole::User && (tool_response || record["isMeta"] == true) {
            parts.clear();
        }
        // Claude persists interruption markers as structured user records.
        // They end the current turn rather than starting another user turn.
        let interruption = record["message"]["content"]
            .as_array()
            .filter(|blocks| blocks.len() == 1 && blocks[0]["type"] == "text")
            .and_then(|blocks| blocks[0]["text"].as_str())
            .filter(|text| {
                matches!(
                    *text,
                    "[Request interrupted by user]" | "[Request interrupted by user for tool use]"
                )
            })
            .filter(|_| kind == "user");
        let interrupted = interruption.is_some();
        let error = (kind == "assistant" && record["isApiErrorMessage"] == true).then(|| {
            result_text(&record["message"]["content"])
                .unwrap_or_else(|| "Claude API error".to_owned())
        });
        let notice = error
            .clone()
            .or_else(|| interruption.map(|text| text.trim_matches(['[', ']']).to_owned()));
        if let Some(text) = notice {
            role = AgentMessageRole::Assistant;
            parts = vec![AgentTranscriptPart::Notice {
                id: format!("{uuid}:notice"),
                level: if interrupted {
                    AgentNoticeLevel::Warning
                } else {
                    AgentNoticeLevel::Error
                },
                text,
                summary: None,
                timestamp_ms: at,
                questions: Vec::new(),
            }];
        }
        let mut details = provider_details(&record["message"], true);
        if error.is_some() || interrupted {
            details
                .get_or_insert_with(AgentTranscriptDetails::default)
                .outcome = Some(if interrupted {
                AgentTurnOutcome::Interrupted
            } else {
                AgentTurnOutcome::Failed
            });
        }
        let accounting_only = role == AgentMessageRole::Assistant
            && details
                .as_ref()
                .is_some_and(|details| details.usage.is_some() || details.outcome.is_some());
        node.interrupted = interrupted;
        node.message = (!parts.is_empty() || accounting_only).then(|| {
            let mut message = AgentTranscriptMessage {
                details,
                id: uuid.clone(),
                role,
                parent_id: None,
                created_at_ms: at,
                completed_at_ms: (role == AgentMessageRole::Assistant)
                    .then_some(at)
                    .flatten(),
                error,
                parts,
                diffs: Vec::new(),
            };
            normalize_user_images(&mut message);
            message
        });
    }

    fn compaction_parent(&self, record: &Value) -> Option<String> {
        // A logical parent may name a preserved tail written after the boundary.
        // Bridge to the current branch until those records become available.
        string(record, "logicalParentUuid")
            .filter(|id| self.indexes.contains_key(id))
            .or_else(|| {
                self.main_chain()
                    .last()
                    .map(|index| self.nodes[*index].uuid.clone())
            })
    }

    fn insert_node(&mut self, mut node: ClaudeNode) {
        if let Some(index) = self.indexes.get(&node.uuid).copied() {
            if let Some(ancestors) = node
                .parent
                .as_ref()
                .and_then(|id| self.indexes.get(id))
                .map(|parent| self.ancestry(*parent).0)
                && let Some(head) = ancestors.iter().position(|ancestor| *ancestor == index)
            {
                let old_parent = self.nodes[index].parent.clone();
                let old_root = self.nodes[index].root;
                // A replayed suffix can already be an ancestor of its new
                // boundary. Splice the boundary before the suffix exactly once.
                if let Some(boundary) = ancestors[..head].iter().find(|i| {
                    matches!(self.nodes[**i].compaction, Some(CompactionRecord::Boundary))
                }) {
                    self.nodes[*boundary].parent = old_parent;
                    self.nodes[*boundary].root = old_root;
                } else {
                    node.parent = old_parent;
                    node.root = old_root;
                }
            }
            self.nodes[index] = node;
        } else {
            self.indexes.insert(node.uuid.clone(), self.nodes.len());
            self.nodes.push(node);
        }
    }

    fn ancestry(&self, start: usize) -> (Vec<usize>, bool) {
        let mut chain = Vec::new();
        let mut seen = HashSet::new();
        let mut current = start;
        loop {
            if !seen.insert(current) {
                return (chain, true);
            }
            chain.push(current);
            let node = &self.nodes[current];
            match node
                .parent
                .as_ref()
                .and_then(|id| self.indexes.get(id))
                .copied()
            {
                Some(parent) => current = parent,
                None => return (chain, !node.root),
            }
        }
    }

    fn main_chain(&self) -> Vec<usize> {
        let main = self
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, node)| {
                !node.sidechain
                    && (node.message.is_some()
                        || node.attachment.is_some()
                        || !node.results.is_empty())
            })
            .map(|(i, _)| i)
            .collect::<Vec<_>>();
        // Only ancestors of main chat records disqualify a leaf. Trailing
        // progress/metadata must not make an abandoned sibling become active.
        // Stop at visited ancestors so this pass remains linear in graph size.
        let parent_of = |index: usize| {
            self.nodes[index]
                .parent
                .as_ref()
                .and_then(|id| self.indexes.get(id))
                .copied()
        };
        let mut parents = HashSet::new();
        for index in &main {
            let mut parent = parent_of(*index);
            while let Some(index) = parent {
                if !parents.insert(index) {
                    break;
                }
                parent = parent_of(index);
            }
        }
        let latest = main
            .iter()
            .copied()
            .filter(|i| !parents.contains(i))
            .max_by_key(|i| self.nodes[*i].order)
            .or_else(|| main.last().copied());
        let newest = main.iter().copied().max_by_key(|i| self.nodes[*i].order);
        let latest = newest.filter(|i| self.ancestry(*i).1).or(latest);
        let Some(latest) = latest else {
            return Vec::new();
        };
        let stamped = self
            .leaf
            .as_ref()
            .and_then(|id| self.indexes.get(id))
            .copied()
            .filter(|i| !self.nodes[*i].sidechain);
        let latest_chain = self.ancestry(latest);
        let leaf = stamped
            .filter(|stamp| !latest_chain.0.contains(stamp))
            .unwrap_or(latest);
        let (mut chain, broken) = self.ancestry(leaf);
        chain.reverse();
        if !broken {
            return chain;
        }
        // Broken links must not erase otherwise usable history. Keep known
        // ancestry order, and fill gaps chronologically; prune sibling branches
        // where the active path gives an unambiguous choice.
        let chosen = chain
            .windows(2)
            .map(|pair| (pair[0], pair[1]))
            .collect::<HashMap<_, _>>();
        let mut ordered = Vec::new();
        let mut seen = HashSet::new();
        let mut candidates = main;
        candidates.sort_by_key(|i| self.nodes[*i].order);
        for index in candidates {
            let (mut ancestors, _) = self.ancestry(index);
            ancestors.reverse();
            if ancestors
                .windows(2)
                .any(|pair| chosen.get(&pair[0]).is_some_and(|child| *child != pair[1]))
            {
                continue;
            }
            for index in ancestors {
                if seen.insert(index) {
                    ordered.push(index);
                }
            }
        }
        ordered
    }

    /// Pair summaries only on the selected branch, across intervening metadata.
    fn transcript_chain(&self) -> Vec<(&ClaudeNode, Option<&str>)> {
        let mut chain = Vec::<(&ClaudeNode, Option<&str>)>::new();
        let mut boundary: Option<usize> = None;
        for index in self.main_chain() {
            let node = &self.nodes[index];
            if node.sidechain {
                continue;
            }
            if let Some(message) = &node.message {
                if matches!(node.compaction, Some(CompactionRecord::Summary))
                    && let Some(index) = boundary.take()
                    && let [AgentTranscriptPart::Notice { summary, .. }] = message.parts.as_slice()
                {
                    chain[index].1 = summary.as_deref();
                    continue;
                }
                if matches!(node.compaction, Some(CompactionRecord::Boundary)) {
                    boundary = Some(chain.len());
                }
            }
            chain.push((node, None));
        }
        chain
    }

    pub fn snapshot(
        &self,
        revision: u64,
        status: AgentTranscriptStatus,
        error: Option<String>,
    ) -> AgentTranscriptState {
        let mut messages = Vec::new();
        let mut user = None;
        let mut prompt_index: Option<usize> = None;
        let mut shell: Option<(&str, &str, Option<u64>)> = None;
        let mut results = Vec::new();
        let mut interrupted = HashSet::new();
        let mut delegations = HashSet::new();
        let mut child_calls = HashMap::new();
        for (node, compact_summary) in self.transcript_chain() {
            if let Some(mut message) = node.message.clone() {
                if let Some(text) = compact_summary
                    && let [AgentTranscriptPart::Notice { summary, .. }] =
                        message.parts.as_mut_slice()
                {
                    *summary = Some(text.to_owned());
                }
                if matches!(node.shell, Some(ShellEntry::Input)) {
                    shell = node.message.as_ref().and_then(|m| {
                        m.parts.iter().rev().find_map(|part| match part {
                            AgentTranscriptPart::Text { text, .. } => text
                                .strip_prefix('!')
                                .map(|command| (node.uuid.as_str(), command, m.created_at_ms)),
                            _ => None,
                        })
                    });
                    messages.push(message);
                    continue;
                }
                if let Some((parent, command, started)) = shell.take()
                    && (node.interrupted || matches!(node.shell, Some(ShellEntry::Output { .. })))
                {
                    let output = match message.parts.first() {
                        Some(AgentTranscriptPart::Text { text, .. }) => Some(text.clone()),
                        _ => None,
                    };
                    let error = if matches!(node.shell, Some(ShellEntry::Output { failed: true })) {
                        output.clone()
                    } else {
                        None
                    };
                    let result = ShellResult {
                        output,
                        error,
                        interrupted: node.interrupted,
                        started,
                        completed: message.created_at_ms,
                        ..Default::default()
                    };
                    messages.push(result.message(
                        &node.uuid,
                        parent,
                        &format!("{parent}:bash"),
                        command,
                    ));
                    continue;
                }
                for part in &mut message.parts {
                    super::delegation::normalize(part, AgentTranscriptKind::Claude);
                    if let AgentTranscriptPart::Tool {
                        tool,
                        call_id,
                        state,
                        ..
                    } = part
                        && tool == super::DELEGATION_TOOL
                    {
                        delegations.insert(call_id.clone());
                        if let Some(child) = super::delegation::field(state, "resume") {
                            super::delegation::set(state, "continuation", &child);
                        }
                    }
                }
                if let [AgentTranscriptPart::Text { text, .. }] = message.parts.as_slice()
                    && node.task_notice
                    && message.role == AgentMessageRole::User
                    && let Some(report) =
                        task_notification(text, &delegations, &child_calls, message.created_at_ms)
                {
                    message.parts = vec![report];
                    message.role = AgentMessageRole::Assistant;
                }
                if node.interrupted {
                    interrupted.insert(message.id.clone());
                }
                if message.role == AgentMessageRole::User {
                    prompt_index = Some(messages.len());
                    user = Some(message.id.clone());
                } else {
                    message.parent_id.clone_from(&user);
                }
                messages.push(message);
            }
            if let (Some(part), Some(index)) = (&node.attachment, prompt_index) {
                messages[index].parts.push(part.clone());
            }
            for result in &node.results {
                if let Some(child) = &result.agent_id
                    && delegations.contains(&result.call_id)
                {
                    child_calls.insert(child.as_str(), result.call_id.as_str());
                }
                results.push(result);
            }
        }
        let mut locations = HashMap::new();
        for (mi, message) in messages.iter().enumerate() {
            for (pi, part) in message.parts.iter().enumerate() {
                if let AgentTranscriptPart::Tool { call_id, tool, .. } = part
                    && tool != super::delegation::REPORT
                {
                    locations.insert(call_id.clone(), (mi, pi));
                }
            }
        }
        for result in results {
            let Some(&(mi, pi)) = locations.get(&result.call_id) else {
                continue;
            };
            let message = &mut messages[mi];
            if let AgentTranscriptPart::Tool { tool, state, .. } = &mut message.parts[pi] {
                state.viewed_images = if result.error.is_none() {
                    super::images::inspected_images(tool, &state.input, &result.images)
                } else {
                    Vec::new()
                };
                super::images::resolve_sources(
                    &mut state.viewed_images,
                    result.directory.as_deref(),
                );
                state.status = if result.error.is_some() {
                    AgentToolStatus::Error
                } else {
                    AgentToolStatus::Completed
                };
                state.output.clone_from(&result.output);
                state.error.clone_from(&result.error);
                state.completed_at_ms = result.at;
                state.duration_ms = result
                    .at
                    .zip(state.started_at_ms)
                    .and_then(|(end, start)| end.checked_sub(start));
                state.exit_code = result.exit_code;
                state.files.clone_from(&result.files);
                if tool == super::DELEGATION_TOOL {
                    if let Some(id) = &result.agent_id {
                        super::delegation::set(state, "child_id", id);
                    }
                    if result.interrupted {
                        super::delegation::set(state, "outcome", "cancelled");
                    }
                    if state.status != AgentToolStatus::Error
                        && (result.agent_status.as_deref() == Some("async_launched")
                            || (result.agent_status.is_none()
                                && super::delegation::flag(state, "run_in_background")))
                    {
                        super::delegation::running(state);
                    }
                }
            }
            message.diffs.extend(result.files.iter().cloned());
            if result.interrupted {
                interrupted.insert(message.id.clone());
            }
        }
        super::delegation::reconcile(&mut messages);
        let mut turns = project_turns(&messages);
        for turn in &mut turns {
            if turn
                .assistant_message_ids
                .iter()
                .any(|id| interrupted.contains(id))
            {
                turn.status = AgentTurnStatus::Interrupted;
                turn.details
                    .get_or_insert_with(AgentTranscriptDetails::default)
                    .outcome = Some(AgentTurnOutcome::Interrupted);
            } else if turn.assistant_message_ids.is_empty() {
                turn.status = AgentTurnStatus::Working;
            }
        }
        AgentTranscriptState {
            session_id: self.session_id.clone(),
            agent: AgentTranscriptKind::Claude,
            revision,
            status,
            error,
            info: Some(AgentTranscriptInfo {
                id: self.session_id.clone(),
                title: self.custom_title.clone().or_else(|| self.ai_title.clone()),
                directory: self.directory.clone(),
                created_at_ms: messages.first().and_then(|m| m.created_at_ms),
                updated_at_ms: messages.last().and_then(|m| m.created_at_ms),
                context_usage: self.context.snapshot.clone(),
            }),
            messages,
            turns,
        }
    }
}

pub type ClaudeSessionCore = super::file_session::JsonlSessionCore<ClaudeTranscriptAdapter>;

impl super::file_session::JsonlTranscriptAdapter for ClaudeTranscriptAdapter {
    const AGENT: AgentTranscriptKind = AgentTranscriptKind::Claude;
    const CACHE_VERSION: u32 = CACHE_VERSION;
    fn new(session_id: impl Into<String>) -> Self {
        Self::new(session_id)
    }
    fn session_id(&self) -> &str {
        &self.session_id
    }
    fn recent_message_refs(&self, limit: usize) -> Vec<&AgentTranscriptMessage> {
        let mut messages: Vec<_> = self
            .transcript_chain()
            .into_iter()
            .rev()
            .filter_map(|(node, _)| node.message.as_ref())
            .take(limit)
            .collect();
        messages.reverse();
        messages
    }
    fn accept(&mut self, record: &Value, order: u64) {
        self.accept(record, order);
    }
    fn snapshot(
        &self,
        revision: u64,
        status: AgentTranscriptStatus,
        error: Option<String>,
    ) -> AgentTranscriptState {
        self.snapshot(revision, status, error)
    }
    fn supports_cache(version: u32) -> bool {
        matches!(version, 2..=CACHE_VERSION)
    }
    fn restore(&mut self, offset: u64) -> Result<(), AgentCacheError> {
        for (index, node) in self.nodes.iter_mut().enumerate() {
            if let Some(message) = &mut node.message {
                normalize_user_images(message);
                for part in &mut message.parts {
                    if let AgentTranscriptPart::Tool { tool, state, .. } = part {
                        state.input = canonical_tool_input(tool, std::mem::take(&mut state.input));
                        state.questions = questions_from_input(&state.input);
                    }
                }
            }
            if node.order > offset || self.indexes.insert(node.uuid.clone(), index).is_some() {
                return Err(AgentCacheError::Malformed(
                    "invalid Claude node offsets/IDs".into(),
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
