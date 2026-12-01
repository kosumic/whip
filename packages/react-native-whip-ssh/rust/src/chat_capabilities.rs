//! Read-only pane policy shared by host presentation and native binding admission.
use crate::{AgentTranscriptKind, HerdrAgentSessionKind, HerdrPaneInfo};
use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Reason {
    Ready,
    MissingIdentity,
    UnsupportedIdentity,
    UnsupportedAgent,
    Shell,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Capability {
    pane_id: String,
    terminal_id: String,
    agent: Option<&'static str>,
    chat_supported: bool,
    identity_available: bool,
    reason: Reason,
    can_prewarm: bool,
    confirmed_exit: bool,
}

fn agent_kind(name: &str) -> Option<AgentTranscriptKind> {
    match name.to_ascii_lowercase().as_str() {
        "claude" => Some(AgentTranscriptKind::Claude),
        "codex" => Some(AgentTranscriptKind::Codex),
        "opencode" => Some(AgentTranscriptKind::OpenCode),
        "pi" => Some(AgentTranscriptKind::Pi),
        "agy" => Some(AgentTranscriptKind::Agy),
        _ => None,
    }
}

fn name(agent: AgentTranscriptKind) -> &'static str {
    match agent {
        AgentTranscriptKind::Claude => "claude",
        AgentTranscriptKind::Codex => "codex",
        AgentTranscriptKind::OpenCode => "opencode",
        AgentTranscriptKind::Pi => "pi",
        AgentTranscriptKind::Agy => "agy",
    }
}

/// Labels help offer setup, but never establish a native transcript identity.
fn recognized(pane: &HerdrPaneInfo) -> Option<AgentTranscriptKind> {
    if let Some(session) = &pane.agent_session
        && !session.agent.trim().is_empty()
    {
        return agent_kind(session.agent.trim());
    }
    let label = pane
        .agent
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .or(pane.display_agent.as_deref())
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    match label.as_str() {
        _ if label.strip_prefix("claude").is_some_and(|suffix| {
            suffix.starts_with(char::is_whitespace) && suffix.trim_start() == "code"
        }) =>
        {
            Some(AgentTranscriptKind::Claude)
        }
        "antigravity" | "antigravity cli" | "antigravity-cli" => Some(AgentTranscriptKind::Agy),
        _ if label.strip_prefix("open").is_some_and(|suffix| {
            suffix
                .trim_start()
                .strip_prefix('-')
                .unwrap_or(suffix)
                .trim_start()
                == "code"
        }) =>
        {
            Some(AgentTranscriptKind::OpenCode)
        }
        _ => agent_kind(&label),
    }
}

pub(crate) fn identity(pane: &HerdrPaneInfo) -> Option<(AgentTranscriptKind, &str)> {
    let session = pane.agent_session.as_ref()?;
    // Preserve the binding contract: aliases and whitespace-normalized labels
    // are presentation recognition only, never authority for a native binding.
    let agent = agent_kind(&session.agent)?;
    let supported = session.kind == HerdrAgentSessionKind::Id
        || (matches!(agent, AgentTranscriptKind::Pi | AgentTranscriptKind::Agy)
            && session.kind == HerdrAgentSessionKind::Path);
    let value = session.value.trim();
    (supported && !value.is_empty()).then_some((agent, value))
}

pub(crate) fn capability(pane: &HerdrPaneInfo, fresh: bool) -> Capability {
    let agent = recognized(pane);
    let identity_available = identity(pane).is_some();
    let reason = if identity_available {
        Reason::Ready
    } else if agent.is_some() {
        if pane
            .agent_session
            .as_ref()
            .is_some_and(|session| !session.value.trim().is_empty())
        {
            Reason::UnsupportedIdentity
        } else {
            Reason::MissingIdentity
        }
    } else if pane.agent_session.is_some() {
        Reason::UnsupportedAgent
    } else {
        Reason::Shell
    };
    Capability {
        pane_id: pane.pane_id.clone(),
        terminal_id: pane.terminal_id.clone(),
        agent: agent.map(name),
        chat_supported: agent.is_some(),
        identity_available,
        reason,
        can_prewarm: fresh && identity_available,
        confirmed_exit: fresh && agent.is_none(),
    }
}

pub(crate) fn projection(snapshot: Option<&crate::HerdrSessionSnapshot>, fresh: bool) -> String {
    serde_json::json!({ "version": 1, "authoritative": fresh && snapshot.is_some(),
        "panes": snapshot.map(|snapshot| snapshot.panes.iter().map(|pane| capability(pane, fresh)).collect::<Vec<_>>()).unwrap_or_default()
    }).to_string()
}

/// Herd's saved-chat affordance historically recognizes its agent-row display
/// metadata, including when pane labels are absent. That presentation hint
/// cannot grant live prewarming or override the pane's authoritative identity.
pub(crate) fn herd_projection(
    snapshot: Option<&crate::HerdrSessionSnapshot>,
    agents: &[crate::HerdrAgentInfo],
) -> String {
    let panes: Vec<_> = agents
        .iter()
        .filter_map(|agent| {
            let mut pane = snapshot?
                .panes
                .iter()
                .find(|pane| pane.pane_id == agent.pane_id)?
                .clone();
            pane.agent.clone_from(&agent.agent);
            pane.display_agent.clone_from(&agent.display_agent);
            Some(capability(&pane, false))
        })
        .collect();
    serde_json::json!({"version":1,"authoritative":false,"panes":panes}).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn shared_frontend_contract_covers_recognition_identity_and_stale_state() {
        let cases: Vec<Value> = serde_json::from_str(include_str!(
            "../../../../__tests__/fixtures/chatCapabilities.json"
        ))
        .unwrap();
        for case in cases {
            let mut input = json!({"pane_id":"pane", "terminal_id":"terminal", "workspace_id":"workspace", "tab_id":"tab", "focused":true, "revision":1, "agent_status":"idle"});
            input
                .as_object_mut()
                .unwrap()
                .extend(case["input"].as_object().unwrap().clone());
            let pane = herdr_protocol::control::pane(&input, "pane").unwrap();
            let view = capability(&pane, true);
            assert_eq!(
                serde_json::to_value(&view).unwrap(),
                case["chat"],
                "{}",
                case["name"]
            );
            assert_eq!(identity(&pane).is_some(), view.identity_available);
            let stale = capability(&pane, false);
            assert!(!stale.can_prewarm);
            assert!(!stale.confirmed_exit);
            assert_eq!(stale.agent, view.agent);
            assert_eq!(stale.identity_available, view.identity_available);
        }
        let empty = projection(None, true);
        assert_eq!(
            serde_json::from_str::<Value>(&empty).unwrap()["authoritative"],
            false
        );
    }
}
