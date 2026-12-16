//! Rust-owned lifecycle for remote coding-agent transcript sessions.

pub(crate) mod agy;
mod codex_history;
mod history_page;
pub use history_page::AgentTranscriptPage;
mod codex_title;
mod diagnostics;
mod file_source;
pub(crate) mod ids;
mod pi;
mod presentation;
use pi::{pi_transcript_find_command, resolve_pi_path, validate_pi_session};
#[cfg(test)]
mod automatic_speech_tests;
mod opencode_v2;
#[cfg(test)]
mod row_restore_tests;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant};

use agent_transcript_core::SessionCore as AgentSessionCore;
use chrono::NaiveDateTime;
use parking_lot::{Mutex, RwLock};

use ids::{PaneId, SessionId, TerminalId, TranscriptKey};

use crate::agent_transcript::{
    AgentCacheError, AgentTranscriptDelta, AgentTranscriptKind, AgentTranscriptState,
    AgentTranscriptStatus, AgentTranscriptUpdate, AgentTurnStatus, CodexOpeningHistory,
    FileTranscriptCore, OpenCodeProtocol, OpenCodeV2Page, OpenCodeV2Snapshot, OpenCodeV2Sync,
    parse_open_code_cursor,
};
#[cfg(test)]
use crate::agent_transcript::{
    ClaudeSessionCore, CodexSessionCore, OpenCodeSessionCore, PiSessionCore,
};
use crate::herdr_api::HerdrAgentStatus;
use crate::herdr_connection::{ConnectionExecStream, HerdrConnection};
use crate::transcript_database::{TranscriptDatabase, TranscriptIdentity};

const RETRY_DELAY: Duration = Duration::from_millis(1_500);
const CODEX_DISCOVERY_RETRY_DELAYS: [Duration; 4] = [
    Duration::from_millis(250),
    Duration::from_millis(500),
    Duration::from_secs(1),
    Duration::from_secs(2),
];
const FILE_SOURCE_POLL_DELAY: Duration = Duration::from_secs(2);
const TRANSCRIPT_COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
const OPENCODE_POLL_DELAY: Duration = Duration::from_millis(1_200);
const TRANSCRIPT_DRAIN_DELAY: Duration = Duration::from_secs(5);
const IDLE_TRANSCRIPT_POLL_DELAY: Duration = Duration::from_secs(60);
// Leave SSH session slots for SFTP, shells and short commands. Additional file
// transcripts use bounded reads rather than waiting for a persistent tail.
const MAX_FILE_STREAMS: usize = 4;
const FILE_CHECKPOINT_BYTES: u64 = 256 * 1024;
const OPENCODE_CHECKPOINT_EVENTS: u64 = 64;
const OPENCODE_V2_PAGE_SIZE: usize = 200;
static NEXT_STREAM_CONTEXT: AtomicU64 = AtomicU64::new(1);
static NEXT_OPERATION_EPOCH: AtomicU64 = AtomicU64::new(1);
static NEXT_CONTINUITY_EPOCH: AtomicU64 = AtomicU64::new(1);
static STREAMS: OnceLock<RwLock<HashMap<u64, StreamContext>>> = OnceLock::new();
static EVENT_SINK: OnceLock<RwLock<Option<Arc<dyn AgentTranscriptEventSink>>>> = OnceLock::new();

fn streams() -> &'static RwLock<HashMap<u64, StreamContext>> {
    STREAMS.get_or_init(|| RwLock::new(HashMap::new()))
}

fn event_sink() -> &'static RwLock<Option<Arc<dyn AgentTranscriptEventSink>>> {
    EVENT_SINK.get_or_init(|| RwLock::new(None))
}

/// Opaque cache identities still present in a fresh authoritative host projection.
#[derive(Clone, Debug, PartialEq, uniffi::Record)]
pub struct AgentTranscriptRetention {
    pub namespace: String,
    pub runtime_incarnation: u64,
    pub revision: u64,
    pub retained_keys: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, uniffi::Record)]
pub struct AgentTranscriptEvent {
    pub runtime_id: String,
    pub runtime_incarnation: u64,
    pub operation_epoch: u64,
    pub key: String,
    /// Revision immediately before the first incremental update in this batch.
    pub base_revision: u64,
    pub update: AgentTranscriptUpdate,
}

#[derive(Clone, Debug, PartialEq, uniffi::Record)]
pub struct AgentChatBinding {
    pub runtime_incarnation: u64,
    pub binding_token: String,
    pub binding_generation: u64,
    pub terminal_id: String,
    pub pane_id: String,
    pub agent: AgentTranscriptKind,
    pub session_id: String,
    pub transcript_key: String,
    pub state: AgentTranscriptState,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct BoundAgentChat {
    pub runtime_incarnation: u64,
    pub binding_token: String,
    pub binding_generation: u64,
    pub terminal_id: TerminalId,
    pub pane_id: PaneId,
    pub agent: AgentTranscriptKind,
    pub session_id: SessionId,
    pub transcript_key: TranscriptKey,
    pub state: AgentTranscriptState,
}

/// Immutable binding authority without a transcript snapshot. Voice validation
/// must never clone conversation bodies merely to check identity or liveness.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AgentBindingIdentity {
    pub runtime_incarnation: u64,
    pub binding_token: String,
    pub binding_generation: u64,
    pub terminal_id: TerminalId,
    pub pane_id: PaneId,
    pub agent: AgentTranscriptKind,
    pub session_id: SessionId,
    pub transcript_key: TranscriptKey,
}

impl From<BoundAgentChat> for AgentChatBinding {
    fn from(binding: BoundAgentChat) -> Self {
        Self {
            runtime_incarnation: binding.runtime_incarnation,
            binding_token: binding.binding_token,
            binding_generation: binding.binding_generation,
            terminal_id: binding.terminal_id.into(),
            pane_id: binding.pane_id.into(),
            agent: binding.agent,
            session_id: binding.session_id.into(),
            transcript_key: binding.transcript_key.into(),
            state: binding.state,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum AgentChatUnavailableReason {
    HostStateUnavailable,
    TerminalNotFound,
    UnsupportedPane,
}

#[derive(Clone, Debug, PartialEq, uniffi::Enum)]
#[allow(
    clippy::large_enum_variant,
    reason = "UniFFI records cannot be boxed across the generated mobile boundary"
)]
pub enum AgentChatOpenResult {
    Bound {
        binding: AgentChatBinding,
    },
    NoChat {
        terminal_id: String,
        reason: AgentChatUnavailableReason,
    },
}

#[derive(Clone, Debug, PartialEq, uniffi::Enum)]
#[allow(
    clippy::large_enum_variant,
    reason = "UniFFI records cannot be boxed across the generated mobile boundary"
)]
pub enum AgentChatStartResult {
    Started { state: AgentTranscriptState },
    StaleBinding,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AuthoritativeAgentChatIdentity {
    pub terminal_id: TerminalId,
    pub pane_id: PaneId,
    pub agent: AgentTranscriptKind,
    pub session_id: SessionId,
}

#[uniffi::export(with_foreign)]
pub trait AgentTranscriptEventSink: Send + Sync {
    fn event(&self, event: AgentTranscriptEvent);
}

#[uniffi::export]
pub fn set_agent_transcript_event_sink(sink: Arc<dyn AgentTranscriptEventSink>) {
    *event_sink().write() = Some(sink);
}

#[uniffi::export]
pub fn clear_agent_transcript_event_sink() {
    *event_sink().write() = None;
}

#[derive(Clone, Debug, thiserror::Error, uniffi::Error, PartialEq, Eq)]
pub enum AgentSessionError {
    #[error("unsupported agent session: {0}")]
    UnsupportedAgent(String),
    #[error("invalid agent session: {0}")]
    InvalidSession(String),
    #[error("agent transcript source is unavailable: {0}")]
    SourceUnavailable(String),
    #[error("agent transcript read failed: {0}")]
    ReadFailed(String),
    #[error("agent transcript cache is corrupt: {0}")]
    CorruptedCache(String),
    #[error("agent transcript storage failed: {0}")]
    CacheStorage(String),
    #[error("agent transcript session is closed: {0}")]
    SessionClosed(String),
    #[error("agent transcript operation is stale: {0}")]
    StaleGeneration(String),
    #[error("host transport is disconnected: {0}")]
    TransportDisconnected(String),
}

impl From<AgentCacheError> for AgentSessionError {
    fn from(error: AgentCacheError) -> Self {
        Self::CorruptedCache(error.to_string())
    }
}

/// Restore a saved conversation without opening a host transport or a live
/// session. The cache decoder still validates its agent and session identity.
pub(crate) fn decode_cached_agent_transcript(
    agent: AgentTranscriptKind,
    session_id: String,
    cache_blob: Vec<u8>,
) -> Result<AgentTranscriptState, AgentSessionError> {
    agent_transcript_core::decode_cached_transcript(agent, session_id, &cache_blob)
        .map_err(Into::into)
}

#[derive(Debug)]
struct SessionRuntime {
    key: TranscriptKey,
    session_id: SessionId,
    terminals: HashSet<TerminalId>,
    core: AgentSessionCore,
    operation_epoch: u64,
    // Voice receipts identify history, independently of the reader opening it.
    continuity_epoch: u64,
    stream_context: Option<u64>,
    stream: Option<Arc<ConnectionExecStream>>,
    retry_running: bool,
    discovery_retries: usize,
    pending_cache_offset: Option<u64>,
    started: bool,
    closed: bool,
    explicit_restart_pending: bool,
    opencode_protocol: Option<OpenCodeProtocol>,
    activity: TranscriptActivity,
}

/// Host status controls scheduling, never transcript readiness or retention.
#[derive(Debug)]
struct TranscriptActivity {
    active: bool,
    done: bool,
    quiet_since: Instant,
    paused: bool,
}

impl TranscriptActivity {
    fn new(active: bool, done: bool) -> Self {
        Self {
            active,
            done,
            quiet_since: Instant::now(),
            paused: false,
        }
    }

    fn touch(&mut self, now: Instant) -> bool {
        self.quiet_since = now;
        std::mem::replace(&mut self.paused, false)
    }

    fn set_active(&mut self, active: bool, now: Instant) -> bool {
        if self.active == active {
            return false;
        }
        self.active = active;
        self.touch(now)
    }

    fn pause_if_quiet(&mut self, now: Instant) -> bool {
        // Done can arrive before the final transcript write or its SSH bytes.
        if !self.active && now.saturating_duration_since(self.quiet_since) >= TRANSCRIPT_DRAIN_DELAY
        {
            self.paused = true;
        }
        self.paused
    }

    fn poll_delay(&self, normal: Duration) -> Duration {
        if self.paused {
            IDLE_TRANSCRIPT_POLL_DELAY
        } else {
            normal
        }
    }
}

fn transcript_active(
    terminals: &HashSet<TerminalId>,
    statuses: &HashMap<TerminalId, HerdrAgentStatus>,
) -> bool {
    terminals.iter().any(|terminal| {
        matches!(
            statuses
                .get(terminal)
                .copied()
                .unwrap_or(HerdrAgentStatus::Unknown),
            HerdrAgentStatus::Working | HerdrAgentStatus::Unknown
        )
    })
}

fn transcript_done(
    terminals: &HashSet<TerminalId>,
    statuses: &HashMap<TerminalId, HerdrAgentStatus>,
    previously_done: bool,
) -> bool {
    !terminals.is_empty()
        && terminals.iter().all(|terminal| {
            statuses
                .get(terminal)
                .map_or(previously_done, |status| *status == HerdrAgentStatus::Done)
        })
}

impl SessionRuntime {
    fn invalidate_continuity(&mut self) {
        self.continuity_epoch = NEXT_CONTINUITY_EPOCH.fetch_add(1, Ordering::Relaxed);
    }

    fn invalidate_file_source(&mut self) {
        self.invalidate_continuity();
        if let Some(core) = self.core.file() {
            core.invalidate_source();
        }
    }

    fn pause_file_if_quiet(&mut self, remote_size: u64, now: Instant) {
        let Some(core) = self.core.file() else {
            return;
        };
        // Never close during history catch-up, or while tail still owes bytes
        // observed by stat. Partial JSONL is replayed from its complete boundary.
        if !core.initial_history_caught_up() || core.received_offset() < remote_size {
            return;
        }
        if self.activity.pause_if_quiet(now) {
            if let Some(context) = self.stream_context.take() {
                streams().write().remove(&context);
            }
            if let Some(stream) = self.stream.take() {
                let _ = stream.close();
            }
        }
    }
}

enum OpenCodeSync<'a> {
    Export { cursor: u64, payload: &'a str },
    Events { cursor: u64, payload: &'a str },
    V2(OpenCodeV2Sync),
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct TerminalBinding {
    token: String,
    generation: u64,
    key: TranscriptKey,
    pane_id: PaneId,
    agent: AgentTranscriptKind,
    session_id: SessionId,
}

#[derive(Clone, Debug)]
struct PendingCheckpoint {
    session_key: TranscriptKey,
    source_generation: u64,
    offset: u64,
}

#[derive(Debug)]
struct ManagerState {
    // Invariants:
    // - one terminal has at most one binding;
    // - every binding token names exactly one runtime incarnation, terminal,
    //   pane, agent kind, and agent session;
    // - operations may mutate only the session epoch that created them;
    // - authoritative HostState replacement invalidates or replaces bindings;
    // - release closes resources, while only explicit bind/start reopens them.
    connected: bool,
    sessions: HashMap<TranscriptKey, SessionRuntime>,
    terminal_bindings: HashMap<TerminalId, TerminalBinding>,
    checkpoints: HashMap<String, PendingCheckpoint>,
    next_checkpoint: u64,
    next_binding_generation: u64,
    closed: bool,
    retention_revision: Option<u64>,
    agent_statuses: HashMap<TerminalId, HerdrAgentStatus>,
    activity_revision: u64,
}

struct AgentSessionManagerInner {
    reconciliation: Mutex<()>,
    runtime_id: String,
    runtime_incarnation: u64,
    connection: Arc<HerdrConnection>,
    file_stream_slots: Arc<tokio::sync::Semaphore>,
    state: Mutex<ManagerState>,
    database: Option<TranscriptDatabase>,
    rows: Mutex<HashMap<TranscriptKey, Vec<Weak<crate::AgentChatRows>>>>,
}

impl Drop for AgentSessionManagerInner {
    fn drop(&mut self) {
        crate::realtime_voice::observer::unbound(&self.runtime_id, self.runtime_incarnation, None);
        crate::automatic_speech::runtime_removed(&self.runtime_id, self.runtime_incarnation);
    }
}

/// A weak, process-owned route to the authoritative baseline. Speech does not
/// keep a host, connection, or transcript alive after its owner releases it.
#[derive(Clone)]
pub(crate) struct AutomaticSpeechSource {
    manager: Weak<AgentSessionManagerInner>,
    key: TranscriptKey,
}

impl AutomaticSpeechSource {
    pub(crate) fn voice_baseline(
        &self,
        apply: impl FnOnce(u64, AgentTranscriptStatus, crate::realtime_voice::observer::Window<'_>),
    ) {
        let Some(manager) = self.manager.upgrade() else {
            return;
        };
        let state = manager.state.lock();
        let Some(session) = state.sessions.get(&self.key) else {
            return;
        };
        apply(
            session.continuity_epoch,
            session.core.status(),
            crate::realtime_voice::observer::Window::from_core(&session.core),
        );
        drop(state);
    }
    #[cfg(test)]
    pub(crate) fn unavailable_for_test() -> Self {
        Self {
            manager: Weak::new(),
            key: "test".into(),
        }
    }
    pub(crate) fn baseline(
        &self,
        apply: impl FnOnce(u64, AgentTranscriptStatus, crate::AgentTranscriptView<'_>),
    ) {
        let Some(manager) = self.manager.upgrade() else {
            return;
        };
        let state = manager.state.lock();
        let Some(session) = state.sessions.get(&self.key) else {
            return;
        };
        let snapshot;
        let view = match session.core.projection_view() {
            Some(view) => view,
            None => {
                snapshot = session.core.state();
                (&snapshot).into()
            }
        };
        apply(session.operation_epoch, session.core.status(), view);
        drop(state);
    }
}

#[derive(Clone)]
pub(crate) struct AgentSessionManager {
    inner: Arc<AgentSessionManagerInner>,
}

#[derive(Clone)]
struct StreamContext {
    manager: Weak<AgentSessionManagerInner>,
    session_key: TranscriptKey,
    source_generation: u64,
    operation_epoch: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SessionFailureKind {
    SourceUnavailable,
    Transient,
}

impl AgentSessionManager {
    pub(crate) fn observe_local_voice(
        &self,
        key: &TranscriptKey,
        apply: impl FnOnce(u64, AgentTranscriptStatus, crate::realtime_voice::observer::Window<'_>),
    ) {
        let state = self.inner.state.lock();
        if let Some(session) = state.sessions.get(key) {
            apply(
                session.operation_epoch,
                session.core.status(),
                crate::realtime_voice::observer::Window::from_core(&session.core),
            );
        }
    }
    pub(crate) fn register_rows(&self, key: &TranscriptKey, owner: &Arc<crate::AgentChatRows>) {
        let mut registry = self.inner.rows.lock();
        let owners = registry.entry(key.to_owned()).or_default();
        owners.retain(|owner| owner.strong_count() != 0);
        owners.push(Arc::downgrade(owner));
        drop(registry);
    }

    pub(crate) fn restore_rows(
        &self,
        key: &TranscriptKey,
        owner: &crate::AgentChatRows,
    ) -> Result<(), AgentSessionError> {
        let state = self.inner.state.lock();
        let session = state.sessions.get(key).ok_or_else(|| {
            AgentSessionError::SessionClosed("chat projection session is closed".into())
        })?;
        // Borrow materialized history. Claude and legacy Codex still reconstruct
        // snapshots; keep that work outside the viewport lock so disposal does
        // not wait for transcript reconstruction.
        let snapshot;
        let view = match session.core.projection_view() {
            Some(view) => view,
            None => {
                snapshot = session.core.state();
                (&snapshot).into()
            }
        };
        let mut projection = owner.projection.lock();
        if !projection.is_disposed() {
            projection.restore_view(view);
        }
        drop(projection);
        drop(state);
        Ok(())
    }

    pub(crate) fn unregister_rows(&self, key: &TranscriptKey, owner: &crate::AgentChatRows) {
        let mut registry = self.inner.rows.lock();
        if let Some(owners) = registry.get_mut(key) {
            owners.retain(|entry| {
                entry.as_ptr() != std::ptr::from_ref(owner) && entry.strong_count() != 0
            });
            if owners.is_empty() {
                registry.remove(key);
            }
        }
    }

    pub(crate) fn new(
        runtime_id: String,
        runtime_incarnation: u64,
        connection: Arc<HerdrConnection>,
    ) -> Self {
        let database = crate::transcript_database::database().ok();
        if let Some(database) = &database {
            database.activate(runtime_id.clone(), runtime_incarnation);
        }
        Self {
            inner: Arc::new(AgentSessionManagerInner {
                rows: Mutex::default(),
                reconciliation: Mutex::new(()),
                runtime_id,
                runtime_incarnation,
                connection,
                file_stream_slots: Arc::new(tokio::sync::Semaphore::new(MAX_FILE_STREAMS)),
                database,
                state: Mutex::new(ManagerState {
                    connected: false,
                    sessions: HashMap::new(),
                    terminal_bindings: HashMap::new(),
                    checkpoints: HashMap::new(),
                    next_checkpoint: 1,
                    next_binding_generation: 1,
                    closed: false,
                    retention_revision: None,
                    agent_statuses: HashMap::new(),
                    activity_revision: 0,
                }),
            }),
        }
    }

    pub(crate) fn connected(&self) {
        let keys = {
            let mut state = self.inner.state.lock();
            state.connected = true;
            state.closed = false;
            state
                .sessions
                .iter()
                .filter(|(_, session)| session.started && !session.activity.done)
                .map(|(key, _)| key.clone())
                .collect::<Vec<_>>()
        };
        for key in keys {
            self.restart(key, "Host connection was replaced".to_owned());
        }
    }

    pub(crate) fn disconnected(&self, closed: bool, reason: &str) {
        let emissions = {
            let mut state = self.inner.state.lock();
            state.connected = false;
            state.closed = closed;
            let mut emissions = Vec::new();
            for session in state.sessions.values_mut() {
                session.operation_epoch = NEXT_OPERATION_EPOCH.fetch_add(1, Ordering::Relaxed);
                session.invalidate_continuity();
                session.retry_running = false;
                if let Some(context) = session.stream_context.take() {
                    streams().write().remove(&context);
                }
                if let Some(stream) = session.stream.take() {
                    let _ = stream.close();
                }
                let update = if closed {
                    session.closed = true;
                    session.core.close_update()
                } else {
                    session.core.mark_stale_update(reason)
                };
                emissions.push((session.key.clone(), session.operation_epoch, update));
            }
            drop(state);
            emissions
        };
        for (key, operation_epoch, update) in emissions {
            emit(&self.inner, key, operation_epoch, update);
        }
    }

    #[cfg(test)]
    pub(crate) fn bind_codex(
        &self,
        terminal_id: String,
        session_id: String,
    ) -> Result<BoundAgentChat, AgentSessionError> {
        self.bind_authoritative(AuthoritativeAgentChatIdentity {
            pane_id: format!("pane-{terminal_id}").into(),
            terminal_id: terminal_id.into(),
            agent: AgentTranscriptKind::Codex,
            session_id: session_id.into(),
        })
    }

    #[cfg(test)]
    pub(crate) fn bind_opencode(
        &self,
        terminal_id: String,
        session_id: String,
    ) -> Result<BoundAgentChat, AgentSessionError> {
        self.bind_authoritative(AuthoritativeAgentChatIdentity {
            pane_id: format!("pane-{terminal_id}").into(),
            terminal_id: terminal_id.into(),
            agent: AgentTranscriptKind::OpenCode,
            session_id: session_id.into(),
        })
    }

    pub(crate) fn bind_authoritative(
        &self,
        identity: AuthoritativeAgentChatIdentity,
    ) -> Result<BoundAgentChat, AgentSessionError> {
        let _reconciliation = self.inner.reconciliation.lock();
        self.bind_authoritative_inner(identity)
    }

    fn bind_authoritative_inner(
        &self,
        identity: AuthoritativeAgentChatIdentity,
    ) -> Result<BoundAgentChat, AgentSessionError> {
        match identity.agent {
            AgentTranscriptKind::Agy => agy::validate(identity.session_id.as_str())?,
            AgentTranscriptKind::Pi => validate_pi_session(identity.session_id.as_str())?,
            AgentTranscriptKind::Claude => {
                validate_claude_session_id(identity.session_id.as_str())?;
            }
            AgentTranscriptKind::Codex => validate_codex_session_id(identity.session_id.as_str())?,
            AgentTranscriptKind::OpenCode => {
                validate_opencode_session_id(identity.session_id.as_str())?;
            }
        }
        let key = self.transcript_key(&identity);
        let (binding, state_snapshot, orphaned) = {
            let mut state = self.inner.state.lock();
            if state.closed {
                return Err(AgentSessionError::SessionClosed(
                    "host runtime is closed".to_owned(),
                ));
            }
            let retained = state
                .terminal_bindings
                .get(&identity.terminal_id)
                .filter(|binding| {
                    binding.key == key
                        && binding.pane_id == identity.pane_id
                        && binding.agent == identity.agent
                        && binding.session_id == identity.session_id
                })
                .cloned();
            let old_binding = if retained.is_none() {
                state.terminal_bindings.remove(&identity.terminal_id)
            } else {
                None
            };
            if let Some(old) = &old_binding {
                crate::realtime_voice::observer::unbound(
                    &self.inner.runtime_id,
                    self.inner.runtime_incarnation,
                    Some(identity.terminal_id.as_str()),
                );
                crate::automatic_speech::unbound(
                    self.inner.runtime_incarnation,
                    old.key.as_str(),
                    identity.terminal_id.as_str(),
                );
            }
            let orphaned = old_binding.and_then(|old_binding| {
                let old = state.sessions.get_mut(&old_binding.key)?;
                old.terminals.remove(&identity.terminal_id);
                old.terminals.is_empty().then_some(old_binding.key)
            });
            let binding = retained.unwrap_or_else(|| {
                let generation = state.next_binding_generation;
                state.next_binding_generation = state.next_binding_generation.saturating_add(1);
                TerminalBinding {
                    token: format!("agent-chat-{}-{generation}", self.inner.runtime_incarnation),
                    generation,
                    key: key.clone(),
                    pane_id: identity.pane_id.clone(),
                    agent: identity.agent,
                    session_id: identity.session_id.clone(),
                }
            });
            let mut terminals = state
                .sessions
                .get(&key)
                .map(|session| session.terminals.clone())
                .unwrap_or_default();
            terminals.insert(identity.terminal_id.clone());
            let active = transcript_active(&terminals, &state.agent_statuses);
            let done = transcript_done(&terminals, &state.agent_statuses, false);
            let session = state.sessions.entry(key.clone()).or_insert_with(|| {
                let core = AgentSessionCore::new(identity.agent, identity.session_id.clone());
                SessionRuntime {
                    key: key.clone(),
                    session_id: identity.session_id.clone(),
                    terminals: HashSet::new(),
                    core,
                    operation_epoch: NEXT_OPERATION_EPOCH.fetch_add(1, Ordering::Relaxed),
                    continuity_epoch: NEXT_CONTINUITY_EPOCH.fetch_add(1, Ordering::Relaxed),
                    stream_context: None,
                    stream: None,
                    retry_running: false,
                    discovery_retries: 0,
                    pending_cache_offset: None,
                    started: false,
                    closed: false,
                    explicit_restart_pending: false,
                    opencode_protocol: None,
                    activity: TranscriptActivity::new(active, done),
                }
            });
            session.terminals.insert(identity.terminal_id.clone());
            session.activity.active = active;
            session.activity.done = done;
            if session.closed || session.core.status() == AgentTranscriptStatus::Closed {
                session.closed = false;
                session.explicit_restart_pending = true;
                let _ = session
                    .core
                    .mark_restarting_update("Reopening released transcript");
            }
            let state_snapshot = session.core.state();
            state
                .terminal_bindings
                .insert(identity.terminal_id.clone(), binding.clone());
            let epoch = state
                .sessions
                .get(&key)
                .map_or(0, |session| session.operation_epoch);
            let continuity = state.sessions[&key].continuity_epoch;
            crate::automatic_speech::bound(
                &self.inner.runtime_id,
                self.inner.runtime_incarnation,
                key.as_str(),
                epoch,
                identity.terminal_id.as_str(),
                identity.pane_id.as_str(),
                &binding.token,
                &state_snapshot,
                AutomaticSpeechSource {
                    manager: Arc::downgrade(&self.inner),
                    key: key.clone(),
                },
            );
            crate::realtime_voice::observer::bound(
                crate::realtime_voice::observer::SourceId {
                    host_id: self.inner.runtime_id.clone(),
                    runtime_incarnation: self.inner.runtime_incarnation,
                    transcript_key: key.as_str().into(),
                    terminal_id: identity.terminal_id.as_str().into(),
                    pane_id: identity.pane_id.as_str().into(),
                    binding_token: binding.token.clone(),
                    binding_generation: binding.generation,
                },
                identity.agent,
                AutomaticSpeechSource {
                    manager: Arc::downgrade(&self.inner),
                    key: key.clone(),
                },
                continuity,
                &state_snapshot,
            );
            drop(state);
            (binding, state_snapshot, orphaned)
        };
        if let Some(orphaned) = orphaned {
            self.release_session(&orphaned);
        }
        Ok(BoundAgentChat {
            runtime_incarnation: self.inner.runtime_incarnation,
            binding_token: binding.token,
            binding_generation: binding.generation,
            terminal_id: identity.terminal_id,
            pane_id: identity.pane_id,
            agent: identity.agent,
            session_id: identity.session_id,
            transcript_key: key,
            state: state_snapshot,
        })
    }

    pub(crate) async fn start_bound(
        &self,
        binding_token: &str,
    ) -> Result<AgentChatStartResult, AgentSessionError> {
        let restore = {
            let state = self.inner.state.lock();
            state
                .terminal_bindings
                .values()
                .find(|binding| binding.token == binding_token)
                .and_then(|binding| {
                    state.sessions.get(&binding.key).map(|session| {
                        (
                            binding.key.clone(),
                            !session.started,
                            session.operation_epoch,
                        )
                    })
                })
        };
        let Some((key, first_start, epoch)) = restore else {
            return Ok(AgentChatStartResult::StaleBinding);
        };
        let lookup_started = Instant::now();
        let blob = if first_start && let Some(database) = &self.inner.database {
            match database.load(key.clone().into()).await {
                Ok(blob) => blob,
                Err(error) => {
                    crate::host_runtime::record_transcript_cache_failure(&error.to_string());
                    None
                }
            }
        } else {
            None
        };
        diagnostics::timing(
            &self.inner,
            &key,
            epoch,
            diagnostics::StartupStage::CacheLookup,
            lookup_started,
            &format!("bytes={}", blob.as_ref().map_or(0, Vec::len)),
        );
        let manager = self.clone();
        let token = binding_token.to_owned();
        let scheduled = Instant::now();
        crate::runtime()
            .map_err(AgentSessionError::CacheStorage)?
            .spawn_blocking(move || {
                diagnostics::timing(
                    &manager.inner,
                    &key,
                    epoch,
                    diagnostics::StartupStage::CacheWorker,
                    scheduled,
                    "",
                );
                manager.start_restored(&token, blob)
            })
            .await
            .map_err(|error| AgentSessionError::CacheStorage(error.to_string()))?
    }

    fn start_restored(
        &self,
        binding_token: &str,
        cache_blob: Option<Vec<u8>>,
    ) -> Result<AgentChatStartResult, AgentSessionError> {
        let restore_started = Instant::now();
        let (key, state_snapshot, should_start, kind, cache_restored) = {
            let mut state = self.inner.state.lock();
            if state.closed {
                return Err(AgentSessionError::SessionClosed(
                    "host runtime is closed".to_owned(),
                ));
            }
            let Some(binding) = state
                .terminal_bindings
                .values()
                .find(|binding| binding.token == binding_token)
                .cloned()
            else {
                return Ok(AgentChatStartResult::StaleBinding);
            };
            let key = binding.key;
            let connected = state.connected;
            let active = state
                .sessions
                .get(&key)
                .map(|session| transcript_active(&session.terminals, &state.agent_statuses));
            let Some(session) = state.sessions.get_mut(&key) else {
                return Ok(AgentChatStartResult::StaleBinding);
            };
            let first_start = !session.started;
            let mut cache_restored = None;
            if first_start {
                if let Some(blob) = cache_blob.as_deref() {
                    cache_restored = Some((
                        session.core.restore_cache(blob).is_ok(),
                        session.operation_epoch,
                    ));
                }
                session.started = true;
            }
            let state_snapshot = session.core.state();
            session.activity.active = active.unwrap_or(true);
            let was_paused = session.activity.touch(Instant::now());
            let should_start = session.explicit_restart_pending
                || (connected && was_paused)
                || should_restart_on_start(connected, first_start, state_snapshot.status)
                || (connected && session.discovery_retries > 0);
            session.explicit_restart_pending = false;
            let result = (
                key,
                state_snapshot,
                should_start,
                session.core.kind(),
                cache_restored,
            );
            drop(state);
            result
        };
        diagnostics::timing(
            &self.inner,
            &key,
            0,
            diagnostics::StartupStage::CacheRestore,
            restore_started,
            "",
        );
        if let Some((restored, epoch)) = cache_restored {
            diagnostics::record(
                &self.inner,
                &key,
                epoch,
                "cache-restore",
                if restored { "accepted" } else { "rejected" },
            );
        }
        if should_start {
            let label = match kind {
                AgentTranscriptKind::Claude => "Opening Claude transcript",
                AgentTranscriptKind::Agy => "Opening Antigravity CLI transcript",
                AgentTranscriptKind::Pi => "Opening Pi transcript",
                AgentTranscriptKind::Codex => "Opening Codex transcript",
                AgentTranscriptKind::OpenCode => "Opening OpenCode transcript",
            };
            self.restart(key, label.to_owned());
        }
        Ok(AgentChatStartResult::Started {
            state: state_snapshot,
        })
    }

    pub(crate) fn state(&self, key: &TranscriptKey) -> Option<AgentTranscriptState> {
        self.inner
            .state
            .lock()
            .sessions
            .get(key)
            .map(|session| session.core.state())
    }

    /// Lifecycle correlation reads the canonical provider view and continuity
    /// atomically. Public history and event forwarding use the bounded reader.
    pub(crate) fn project_live_transcript<T>(
        &self,
        key: &TranscriptKey,
        revision: Option<u64>,
        project: impl FnOnce(crate::agent_transcript::AgentTranscriptView<'_>) -> T,
    ) -> Option<(u64, T)> {
        let state = self.inner.state.lock();
        let session = state.sessions.get(key)?;
        if session.core.status() != AgentTranscriptStatus::Live
            || revision == Some(session.core.revision())
        {
            return None;
        }
        let snapshot;
        let view = match session.core.projection_view() {
            Some(view) => view,
            None => {
                snapshot = session.core.state();
                (&snapshot).into()
            }
        };
        let projected = project(view);
        let epoch = session.continuity_epoch;
        drop(state);
        Some((epoch, projected))
    }

    /// Project bounded public history without materializing private payloads.
    pub(crate) fn project_voice_transcript<T>(
        &self,
        key: &TranscriptKey,
        project: impl FnOnce(&crate::realtime_voice::observer::Window<'_>) -> T,
    ) -> Option<T> {
        let state = self.inner.state.lock();
        let session = state.sessions.get(key)?;
        if session.core.status() != AgentTranscriptStatus::Live {
            return None;
        }
        let result = project(&crate::realtime_voice::observer::Window::from_core(
            &session.core,
        ));
        drop(state);
        Some(result)
    }

    /// Search only clones history when the native projection has changed.
    pub(crate) fn search_snapshot(
        &self,
        key: &TranscriptKey,
        revision: Option<u64>,
    ) -> Result<Option<AgentTranscriptState>, AgentSessionError> {
        let state = self.inner.state.lock();
        let session = state.sessions.get(key).ok_or_else(|| {
            AgentSessionError::SessionClosed("chat search session is closed".into())
        })?;
        let snapshot = (revision != Some(session.core.revision())).then(|| session.core.state());
        drop(state);
        Ok(snapshot)
    }

    pub(crate) fn update_agent_statuses(
        &self,
        statuses: HashMap<TerminalId, HerdrAgentStatus>,
        revision: u64,
    ) {
        let wake = {
            let mut state = self.inner.state.lock();
            if revision < state.activity_revision {
                return;
            }
            state.activity_revision = revision;
            let now = Instant::now();
            let mut wake = Vec::new();
            for session in state.sessions.values_mut() {
                // A stale host snapshot is not an authoritative status change.
                let done = transcript_done(&session.terminals, &statuses, session.activity.done);
                let active = !done && transcript_active(&session.terminals, &statuses);
                let resumed_done = session.activity.done && !done;
                let became_done = !session.activity.done && done;
                session.activity.done = done;
                let became_active = active && !session.activity.active;
                let mut was_paused = session.activity.set_active(active, now);
                if resumed_done || became_done {
                    was_paused |= session.activity.touch(now);
                }
                if done {
                    session.pause_file_if_quiet(0, now);
                }
                let unavailable = became_active
                    && matches!(
                        session.core.status(),
                        AgentTranscriptStatus::Unavailable | AgentTranscriptStatus::Error
                    );
                if resumed_done || was_paused || unavailable {
                    if became_active {
                        session.discovery_retries = 0;
                    }
                    wake.push((session.key.clone(), session.operation_epoch));
                }
            }
            state.agent_statuses = statuses;
            drop(state);
            wake
        };
        for (key, epoch) in wake {
            self.restart_operation(key, "Agent activity resumed".to_owned(), Some(epoch));
        }
    }

    /// Input can precede the host's working event, or leave status unchanged.
    pub(crate) fn wake_pane(&self, pane_id: &str) {
        let wake = {
            let mut state = self.inner.state.lock();
            let keys = state
                .terminal_bindings
                .values()
                .filter(|binding| binding.pane_id.as_str() == pane_id)
                .map(|binding| binding.key.clone())
                .collect::<HashSet<_>>();
            let now = Instant::now();
            let wake = keys
                .into_iter()
                .filter_map(|key| {
                    let session = state.sessions.get_mut(&key)?;
                    session
                        .activity
                        .touch(now)
                        .then_some((key, session.operation_epoch))
                })
                .collect::<Vec<_>>();
            drop(state);
            wake
        };
        for (key, epoch) in wake {
            self.restart_operation(key, "Chat input submitted".to_owned(), Some(epoch));
        }
    }

    /// Wake a paused reader and read the same source immediately when terminal
    /// status gets ahead of its persisted lifecycle events.
    pub(crate) fn catch_up_voice_transcript(&self, key: &TranscriptKey) {
        let epoch = {
            let state = self.inner.state.lock();
            state.sessions.get(key).and_then(|session| {
                (session.core.status() == AgentTranscriptStatus::Live
                    && session.core.kind() != AgentTranscriptKind::OpenCode)
                    .then_some(session.operation_epoch)
            })
        };
        if let Some(epoch) = epoch {
            self.restart_operation(
                key.clone(),
                "Voice handoff transcript catch-up".into(),
                Some(epoch),
            );
        }
    }

    pub(crate) fn accepts_event(&self, key: &TranscriptKey, operation_epoch: u64) -> bool {
        self.inner
            .state
            .lock()
            .sessions
            .get(key)
            .is_some_and(|session| session.operation_epoch == operation_epoch)
    }

    pub(crate) fn has_terminal_binding(&self, terminal_id: &str) -> bool {
        self.inner
            .state
            .lock()
            .terminal_bindings
            .contains_key(terminal_id)
    }

    /// Residency inspection borrows the core; it never copies transcript bodies.
    pub(crate) fn cache_bindings(&self) -> Vec<(AgentBindingIdentity, bool)> {
        let state = self.inner.state.lock();
        state
            .terminal_bindings
            .iter()
            .filter_map(|(terminal, binding)| {
                let session = state.sessions.get(&binding.key)?;
                let failed = matches!(
                    session.core.status(),
                    AgentTranscriptStatus::Unavailable | AgentTranscriptStatus::Error
                ) && session.core.recent_message_refs(1).is_empty();
                Some((
                    AgentBindingIdentity {
                        runtime_incarnation: self.inner.runtime_incarnation,
                        binding_token: binding.token.clone(),
                        binding_generation: binding.generation,
                        terminal_id: terminal.clone(),
                        pane_id: binding.pane_id.clone(),
                        agent: binding.agent,
                        session_id: binding.session_id.clone(),
                        transcript_key: binding.key.clone(),
                    },
                    failed,
                ))
            })
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn set_cached_test_transcript(
        &self,
        terminal: &str,
        text: Option<&str>,
        failed: bool,
    ) {
        let session_id = self.terminal_binding_metadata(terminal).unwrap().session_id;
        let mut core = OpenCodeSessionCore::new(session_id.clone());
        let messages = text.map_or_else(Vec::new, |text| {
            vec![serde_json::json!({
                "info": { "id": "answer", "role": "assistant" },
                "parts": [{ "id": "text", "type": "text", "text": text }]
            })]
        });
        core.bootstrap(
            1,
            &serde_json::json!({ "info": { "id": session_id.as_str() }, "messages": messages })
                .to_string(),
        )
        .unwrap();
        if failed {
            let _ = core.mark_unavailable_update("transient discovery failure");
        }
        let mut state = self.inner.state.lock();
        let key = state.terminal_bindings[&TerminalId::from(terminal)]
            .key
            .clone();
        let session = state.sessions.get_mut(&key).unwrap();
        session.core = AgentSessionCore::OpenCode(Box::new(core));
        session.started = true;
        drop(state);
    }

    pub(crate) fn terminal_binding(&self, terminal_id: &str) -> Option<BoundAgentChat> {
        let state = self.inner.state.lock();
        let binding = state.terminal_bindings.get(terminal_id)?.clone();
        let transcript_state = state.sessions.get(&binding.key)?.core.state();
        drop(state);
        Some(BoundAgentChat {
            runtime_incarnation: self.inner.runtime_incarnation,
            binding_token: binding.token.clone(),
            binding_generation: binding.generation,
            terminal_id: terminal_id.into(),
            pane_id: binding.pane_id,
            agent: binding.agent,
            session_id: binding.session_id,
            transcript_key: binding.key,
            state: transcript_state,
        })
    }

    pub(crate) fn terminal_binding_metadata(
        &self,
        terminal_id: &str,
    ) -> Option<AgentBindingIdentity> {
        let state = self.inner.state.lock();
        let binding = state.terminal_bindings.get(terminal_id)?;
        let identity = AgentBindingIdentity {
            runtime_incarnation: self.inner.runtime_incarnation,
            binding_token: binding.token.clone(),
            binding_generation: binding.generation,
            terminal_id: terminal_id.into(),
            pane_id: binding.pane_id.clone(),
            agent: binding.agent,
            session_id: binding.session_id.clone(),
            transcript_key: binding.key.clone(),
        };
        drop(state);
        Some(identity)
    }

    pub(crate) fn binding_needs_start(&self, token: &str) -> bool {
        let state = self.inner.state.lock();
        let needed = state
            .terminal_bindings
            .values()
            .find(|binding| binding.token == token)
            .and_then(|binding| state.sessions.get(&binding.key))
            .is_none_or(|session| {
                !session.started || session.closed || session.explicit_restart_pending
            });
        drop(state);
        needed
    }

    /// Check the UI's projection without cloning or serializing its history.
    pub(crate) fn terminal_binding_is_current(
        &self,
        terminal_id: &TerminalId,
        binding_token: &str,
        revision: u64,
    ) -> bool {
        let state = self.inner.state.lock();
        state
            .terminal_bindings
            .get(terminal_id)
            .is_some_and(|binding| {
                binding.token == binding_token
                    && state
                        .sessions
                        .get(&binding.key)
                        .is_some_and(|session| session.core.revision() == revision)
            })
    }

    #[cfg(test)]
    pub(crate) fn close_terminal(&self, terminal_id: &TerminalId) -> Option<TranscriptKey> {
        let _reconciliation = self.inner.reconciliation.lock();
        self.close_terminal_inner(terminal_id)
    }

    pub(crate) fn detach_terminal(
        &self,
        terminal_id: &TerminalId,
    ) -> Result<(), AgentSessionError> {
        let _reconciliation = self.inner.reconciliation.lock();
        let admitted = {
            let mut state = self.inner.state.lock();
            let Some(binding) = state.terminal_bindings.get(terminal_id) else {
                return Ok(());
            };
            let key = binding.key.clone();
            let Some(session) = state.sessions.get_mut(&key) else {
                return Err(AgentSessionError::SessionClosed(key.into()));
            };
            let archive = if session.terminals.len() == 1 {
                let blob = match &session.core {
                    AgentSessionCore::Agy(core) if core.committable_offset() > 0 => {
                        Some(core.cache_blob()?)
                    }
                    AgentSessionCore::Pi(core) if core.committable_offset() > 0 => {
                        Some(core.cache_blob()?)
                    }
                    AgentSessionCore::Claude(core) if core.committable_offset() > 0 => {
                        Some(core.cache_blob()?)
                    }
                    AgentSessionCore::Codex(core) if core.committable_offset() > 0 => {
                        Some(core.cache_blob()?)
                    }
                    AgentSessionCore::OpenCode(core) if core.cursor().is_some() => {
                        Some(core.cache_blob()?)
                    }
                    _ => None,
                };
                // Freeze stream callbacks before admission; a late callback
                // cannot overwrite the final checkpoint after session eviction.
                session.operation_epoch = NEXT_OPERATION_EPOCH.fetch_add(1, Ordering::Relaxed);
                blob.map(|blob| {
                    (
                        TranscriptIdentity {
                            namespace: self.inner.runtime_id.clone(),
                            agent: session.core.kind(),
                            session_id: session.session_id.clone().into(),
                        },
                        blob,
                    )
                })
            } else {
                None
            };
            let admitted = match (archive, &self.inner.database) {
                (Some((identity, blob)), Some(database)) => {
                    database.save(identity, self.inner.runtime_incarnation, blob, |result| {
                        if let Err(error) = result {
                            crate::host_runtime::record_transcript_cache_failure(
                                &error.to_string(),
                            );
                        }
                    })
                }
                _ => Ok(()),
            };
            drop(state);
            admitted
        };
        self.close_terminal_inner(terminal_id);
        admitted
    }

    fn close_terminal_inner(&self, terminal_id: &TerminalId) -> Option<TranscriptKey> {
        let close = {
            let mut state = self.inner.state.lock();
            let binding = state.terminal_bindings.remove(terminal_id)?;
            crate::realtime_voice::observer::unbound(
                &self.inner.runtime_id,
                self.inner.runtime_incarnation,
                Some(terminal_id.as_str()),
            );
            crate::automatic_speech::unbound(
                self.inner.runtime_incarnation,
                binding.key.as_str(),
                terminal_id.as_str(),
            );
            let key = binding.key;
            let session = state.sessions.get_mut(&key)?;
            session.terminals.remove(terminal_id);
            let close = session.terminals.is_empty().then_some(key);
            drop(state);
            close
        };
        if let Some(key) = close {
            self.release_session(&key);
            return Some(key);
        }
        crate::automatic_speech::wake();
        None
    }

    fn release_session(&self, key: &TranscriptKey) {
        let mut state = self.inner.state.lock();
        let Some(session) = state.sessions.get_mut(key) else {
            return;
        };
        if !session.terminals.is_empty() {
            return;
        }
        session.operation_epoch = NEXT_OPERATION_EPOCH.fetch_add(1, Ordering::Relaxed);
        let released_epoch = session.operation_epoch;
        session.retry_running = false;
        session.pending_cache_offset = None;
        if let Some(context) = session.stream_context.take() {
            streams().write().remove(&context);
        }
        if let Some(stream) = session.stream.take() {
            let _ = stream.close();
        }
        session.closed = true;
        session.explicit_restart_pending = false;
        let _ = session.core.close_update();
        state
            .checkpoints
            .retain(|_, value| &value.session_key != key);
        // Inactive transcript memory budget: zero. Turso owns durable history;
        // reopening creates a core and restores its persisted checkpoint.
        state.sessions.remove(key);
        drop(state);
        crate::automatic_speech::removed(
            self.inner.runtime_incarnation,
            key.as_str(),
            released_epoch,
        );
    }

    pub(crate) fn reconcile_authoritative_bindings(
        &self,
        identities: &HashMap<TerminalId, AuthoritativeAgentChatIdentity>,
        revision: u64,
    ) -> Option<AgentTranscriptRetention> {
        let _reconciliation = self.inner.reconciliation.lock();
        let retained: HashSet<_> = identities
            .values()
            .map(|identity| self.transcript_key(identity))
            .collect();
        let changes = {
            let mut state = self.inner.state.lock();
            if state.closed || state.retention_revision.is_some_and(|last| last > revision) {
                return None;
            }
            if state.retention_revision == Some(revision) {
                if let Some(database) = &self.inner.database {
                    database.retain(
                        self.inner.runtime_id.clone(),
                        self.inner.runtime_incarnation,
                        revision,
                        retained.into_iter().map(Into::into).collect(),
                    );
                }
                return None;
            }
            state.retention_revision = Some(revision);
            state
                .terminal_bindings
                .iter()
                .filter_map(|(terminal_id, binding)| {
                    let current = identities.get(terminal_id);
                    let retained = current.is_some_and(|identity| {
                        binding.pane_id == identity.pane_id
                            && binding.agent == identity.agent
                            && binding.session_id == identity.session_id
                    });
                    if retained {
                        None
                    } else {
                        Some((terminal_id.clone(), current.cloned()))
                    }
                })
                .collect::<Vec<_>>()
        };
        for (terminal_id, identity) in changes {
            if let Some(identity) = identity {
                // `bind_authoritative` replaces the terminal mapping under one
                // manager lock, then releases an orphaned old transcript.
                if self.bind_authoritative_inner(identity).is_err() {
                    self.close_terminal_inner(&terminal_id);
                }
            } else {
                self.close_terminal_inner(&terminal_id);
            }
        }
        // Include unopened agents: absence of a local binding is not evidence
        // that a remote session disappeared. This also reconciles caches from
        // previous application runs, whose keys are only known to the database.
        let mut state = self.inner.state.lock();
        state.sessions.retain(|key, _| retained.contains(key));
        state
            .checkpoints
            .retain(|_, checkpoint| retained.contains(&checkpoint.session_key));
        drop(state);
        let mut retained_keys: Vec<String> = retained.into_iter().map(Into::into).collect();
        retained_keys.sort_unstable();
        if let Some(database) = &self.inner.database {
            database.retain(
                self.inner.runtime_id.clone(),
                self.inner.runtime_incarnation,
                revision,
                retained_keys.iter().cloned().collect(),
            );
        }
        Some(AgentTranscriptRetention {
            namespace: self.inner.runtime_id.clone(),
            runtime_incarnation: self.inner.runtime_incarnation,
            revision,
            retained_keys,
        })
    }

    fn transcript_key(&self, identity: &AuthoritativeAgentChatIdentity) -> TranscriptKey {
        TranscriptIdentity {
            namespace: self.inner.runtime_id.clone(),
            agent: identity.agent,
            session_id: identity.session_id.clone().into(),
        }
        .key()
        .into()
    }

    pub(crate) fn cache_identity(
        &self,
        identity: &AuthoritativeAgentChatIdentity,
    ) -> TranscriptKey {
        self.transcript_key(identity)
    }

    pub(crate) fn confirm_cache(&self, token: &str) -> bool {
        let mut state = self.inner.state.lock();
        let Some(checkpoint) = state.checkpoints.remove(token) else {
            return false;
        };
        let Some(session) = state.sessions.get_mut(&checkpoint.session_key) else {
            return false;
        };
        let confirmed = session
            .core
            .confirm_cache(checkpoint.source_generation, checkpoint.offset);
        if confirmed
            && session
                .pending_cache_offset
                .is_some_and(|offset| offset <= checkpoint.offset)
        {
            session.pending_cache_offset = None;
        }
        drop(state);
        confirmed
    }

    fn restart(&self, key: TranscriptKey, reason: String) {
        self.restart_operation(key, reason, None);
    }

    fn prepare_restart(
        &self,
        key: &TranscriptKey,
        reason: String,
        expected_epoch: Option<u64>,
    ) -> Option<(u64, SessionId, AgentTranscriptUpdate, AgentTranscriptKind)> {
        let operation = {
            let mut state = self.inner.state.lock();
            if !state.connected {
                return None;
            }
            let session = state.sessions.get_mut(key)?;
            if !session.started
                || session.closed
                || session.terminals.is_empty()
                || expected_epoch.is_some_and(|epoch| epoch != session.operation_epoch)
            {
                return None;
            }
            if expected_epoch.is_none() {
                session.discovery_retries = 0;
            }
            session.operation_epoch = NEXT_OPERATION_EPOCH.fetch_add(1, Ordering::Relaxed);
            session.retry_running = false;
            session.pending_cache_offset = None;
            session.opencode_protocol = None;
            session.activity.touch(Instant::now());
            if let Some(context) = session.stream_context.take() {
                streams().write().remove(&context);
            }
            if let Some(stream) = session.stream.take() {
                let _ = stream.close();
            }
            let kind = session.core.kind();
            if let AgentSessionCore::OpenCode(core) = &mut session.core {
                core.begin_sync_generation();
                session.invalidate_continuity();
            }
            let update = session.core.mark_restarting_update(reason);
            let operation = (
                session.operation_epoch,
                session.session_id.clone(),
                update,
                kind,
            );
            drop(state);
            operation
        };
        Some(operation)
    }

    fn restart_operation(&self, key: TranscriptKey, reason: String, expected_epoch: Option<u64>) {
        let Some(operation) = self.prepare_restart(&key, reason.clone(), expected_epoch) else {
            return;
        };
        diagnostics::record(&self.inner, &key, operation.0, "rebind", &reason);
        emit(&self.inner, key.clone(), operation.0, operation.2);
        let manager = self.clone();
        if let Ok(runtime) = crate::runtime() {
            runtime.spawn(async move {
                match operation.3 {
                    AgentTranscriptKind::Claude
                    | AgentTranscriptKind::Codex
                    | AgentTranscriptKind::Pi => {
                        manager
                            .resolve_and_open(key, operation.0, operation.1, operation.3)
                            .await;
                    }
                    AgentTranscriptKind::Agy => {
                        agy::follow(manager, key, operation.0, operation.1).await;
                    }
                    AgentTranscriptKind::OpenCode => {
                        manager.sync_opencode(key, operation.0, operation.1).await;
                    }
                }
            });
        }
    }

    async fn resolve_and_open(
        &self,
        key: TranscriptKey,
        operation_epoch: u64,
        session_id: SessionId,
        agent: AgentTranscriptKind,
    ) {
        let result = async {
            let command = match agent {
                AgentTranscriptKind::Pi => pi_transcript_find_command(session_id.as_str()),
                AgentTranscriptKind::Claude => claude_transcript_find_command(session_id.as_str()),
                _ => codex_rollout_find_command(session_id.as_str()),
            };
            let output = diagnostics::execute(
                &self.inner,
                &key,
                operation_epoch,
                diagnostics::StartupStage::Discovery,
                command,
            )
            .await
            .map_err(|error| {
                diagnostics::read_error(
                    &self.inner,
                    &key,
                    operation_epoch,
                    diagnostics::ReadPhase::DiscoveryExec,
                    error,
                )
            })?;
            let path = match agent {
                AgentTranscriptKind::Pi => resolve_pi_path(&output, session_id.as_str()),
                AgentTranscriptKind::Claude => resolve_claude_path(&output, session_id.as_str()),
                _ => resolve_rollout_path(&output, session_id.as_str()),
            }
            .map_err(|error| {
                diagnostics::read_error(
                    &self.inner,
                    &key,
                    operation_epoch,
                    diagnostics::ReadPhase::DiscoveryParse,
                    error,
                )
            })?;
            let Some(path) = path else {
                return Err(AgentSessionError::SourceUnavailable(
                    if agent == AgentTranscriptKind::Codex {
                        "Codex has not created this rollout yet.".to_owned()
                    } else {
                        format!("{agent:?} has not created this transcript yet.")
                    },
                ));
            };
            let metadata_command = file_metadata_command(&path);
            let metadata_command = if agent == AgentTranscriptKind::Codex {
                codex_title::with_title_read(metadata_command, &path, session_id.as_str(), None)
            } else {
                metadata_command
            };
            let metadata = diagnostics::execute(
                &self.inner,
                &key,
                operation_epoch,
                diagnostics::StartupStage::Metadata,
                metadata_command,
            )
            .await
            .map_err(|error| {
                diagnostics::read_error(
                    &self.inner,
                    &key,
                    operation_epoch,
                    diagnostics::ReadPhase::MetadataExec,
                    error,
                )
            })?;
            let metadata = parse_file_source_poll(
                &metadata,
                (agent == AgentTranscriptKind::Codex).then_some(session_id.as_str()),
            )
            .map_err(|error| {
                diagnostics::read_error(
                    &self.inner,
                    &key,
                    operation_epoch,
                    diagnostics::ReadPhase::MetadataParse,
                    error,
                )
            })?;
            let history_started = Instant::now();
            let history = if agent == AgentTranscriptKind::Codex {
                codex_history::open(
                    &path,
                    metadata.size,
                    |position| {
                        let mut state = self.inner.state.lock();
                        let session = current_session_mut(&mut state, &key, operation_epoch)?;
                        let prefix = match &session.core {
                            AgentSessionCore::Codex(core) => {
                                codex_history::cached_prefix(core, position)
                            }
                            _ => None,
                        };
                        drop(state);
                        prefix
                    },
                    |command| {
                        diagnostics::execute_bytes(
                            &self.inner,
                            &key,
                            operation_epoch,
                            diagnostics::StartupStage::HistoryCommand,
                            command,
                        )
                    },
                )
                .await
                .map_err(|error| {
                    diagnostics::read_error(
                        &self.inner,
                        &key,
                        operation_epoch,
                        diagnostics::ReadPhase::HistoryRead,
                        error,
                    )
                })?
            } else {
                CodexOpeningHistory::Full(None)
            };
            diagnostics::timing(
                &self.inner,
                &key,
                operation_epoch,
                diagnostics::StartupStage::History,
                history_started,
                "includes_history_commands=true",
            );
            Ok::<_, AgentSessionError>((path, metadata, history))
        }
        .await;
        let (path, metadata, history) = match result {
            Ok(result) => result,
            Err(error) => {
                let kind = if matches!(error, AgentSessionError::SourceUnavailable(_)) {
                    SessionFailureKind::SourceUnavailable
                } else {
                    SessionFailureKind::Transient
                };
                self.fail_session(key, operation_epoch, error.to_string(), kind);
                return;
            }
        };
        let opened = match self.bind_discovered_file_with_history(
            &key,
            operation_epoch,
            &path,
            &metadata.file_id,
            metadata.size,
            history,
        ) {
            Ok(Some(opened)) => opened,
            Ok(None) => return,
            Err(error) => {
                self.fail_session(
                    key,
                    operation_epoch,
                    error.to_string(),
                    SessionFailureKind::Transient,
                );
                return;
            }
        };
        if let Some(update) = opened.2 {
            emit(&self.inner, key.clone(), operation_epoch, update);
        }
        if let Some(title) = &metadata.codex_title {
            self.update_codex_title(&key, operation_epoch, &session_id, title.title.as_deref());
        }
        self.follow_file(
            key,
            operation_epoch,
            (agent == AgentTranscriptKind::Codex).then_some(session_id),
            path,
            metadata,
            (opened.0, opened.1),
        )
        .await;
    }

    async fn follow_file(
        &self,
        key: TranscriptKey,
        operation_epoch: u64,
        session_id: Option<SessionId>,
        path: String,
        metadata: FileSourceMetadata,
        opened: (u64, u64),
    ) {
        let connection = self.inner.connection.clone();
        let size = metadata.size;
        let done = {
            let mut state = self.inner.state.lock();
            current_session_mut(&mut state, &key, operation_epoch)
                .is_some_and(|session| session.activity.done)
        };
        if done {
            // Read without a persistent tail, then monitor through the drain
            // period so writes following the Done event still reach speech.
            if let Err(error) =
                file_source::read_available(self, &key, operation_epoch, &path, size).await
            {
                self.fail_session(
                    key,
                    operation_epoch,
                    error.to_string(),
                    SessionFailureKind::Transient,
                );
            } else {
                self.monitor_file_source(key, operation_epoch, path, metadata, session_id);
            }
            return;
        }
        let Ok(permit) = self.inner.file_stream_slots.clone().try_acquire_owned() else {
            diagnostics::record(
                &self.inner,
                &key,
                operation_epoch,
                "polling-fallback",
                "persistent stream budget reached; using bounded reads",
            );
            match file_source::read_available(self, &key, operation_epoch, &path, size).await {
                Ok(()) => {
                    self.monitor_file_source(key, operation_epoch, path, metadata, session_id);
                }
                Err(error) => self.fail_session(
                    key,
                    operation_epoch,
                    error.to_string(),
                    SessionFailureKind::Transient,
                ),
            }
            return;
        };
        let command = file_stream_command(&path, opened.1);
        let context = opened.0;
        let data = Arc::new(move |bytes| stream_data(context, bytes));
        let closed = Arc::new(move |reason| {
            // The SSH reader owns this callback until the channel closes,
            // including cancellation and stale-operation cleanup.
            let _permit = &permit;
            stream_failed(context, reason);
        });
        let stream_started = Instant::now();
        let stream_requested = match connection
            .open_exec_stream("agent-transcript", &command, data, closed)
            .await
        {
            Err(error) => {
                streams().write().remove(&opened.0);
                let error = diagnostics::read_error(
                    &self.inner,
                    &key,
                    operation_epoch,
                    diagnostics::ReadPhase::StreamOpen,
                    error,
                );
                self.fail_session(
                    key.clone(),
                    operation_epoch,
                    error.to_string(),
                    SessionFailureKind::Transient,
                );
                false
            }
            Ok(stream) => {
                let accepted = stream.is_current() && {
                    let mut state = self.inner.state.lock();
                    current_session_mut(&mut state, &key, operation_epoch)
                        .map(|session| session.stream = Some(stream.clone()))
                        .is_some()
                };
                if !accepted {
                    streams().write().remove(&opened.0);
                    let _ = stream.close();
                }
                accepted
            }
        };
        diagnostics::timing(
            &self.inner,
            &key,
            operation_epoch,
            diagnostics::StartupStage::StreamOpen,
            stream_started,
            if stream_requested {
                "outcome=ok"
            } else {
                "outcome=error"
            },
        );
        if stream_requested {
            self.monitor_file_source(key.clone(), operation_epoch, path, metadata, session_id);
        }
        if stream_requested && size == opened.1 {
            let emission = {
                let mut state = self.inner.state.lock();
                current_session_mut(&mut state, &key, operation_epoch).and_then(|session| {
                    session
                        .core
                        .file()
                        .and_then(FileTranscriptCore::mark_live_update)
                })
            };
            if let Some(update) = emission {
                emit(&self.inner, key, operation_epoch, update);
            }
        }
    }

    #[cfg(test)]
    fn bind_discovered_file(
        &self,
        key: &TranscriptKey,
        operation_epoch: u64,
        path: &str,
        file_id: &str,
        size: u64,
    ) -> Option<(u64, u64, Option<AgentTranscriptUpdate>)> {
        self.bind_discovered_file_with_history(
            key,
            operation_epoch,
            path,
            file_id,
            size,
            CodexOpeningHistory::Full(None),
        )
        .ok()
        .flatten()
    }

    fn bind_discovered_file_with_history(
        &self,
        key: &TranscriptKey,
        operation_epoch: u64,
        path: &str,
        file_id: &str,
        size: u64,
        history: CodexOpeningHistory,
    ) -> Result<Option<(u64, u64, Option<AgentTranscriptUpdate>)>, AgentCacheError> {
        let opened = {
            let mut state = self.inner.state.lock();
            if !state.connected {
                return Ok(None);
            }
            let Some(session) = state.sessions.get_mut(key) else {
                return Ok(None);
            };
            if session.operation_epoch != operation_epoch
                || session.closed
                || session.terminals.is_empty()
            {
                return Ok(None);
            }
            session.discovery_retries = 0;
            session.pending_cache_offset = None;
            let binding = match &mut session.core {
                AgentSessionCore::Codex(core) => core.bind_bounded_source(
                    path.to_owned(),
                    file_id.to_owned(),
                    size,
                    history,
                    codex_history::HISTORY_LIMIT,
                )?,
                core => {
                    let Some(core) = core.file() else {
                        return Ok(None);
                    };
                    core.bind_source(path.to_owned(), file_id.to_owned(), size)
                }
            };
            let Some(core) = session.core.file() else {
                return Ok(None);
            };
            let reset = binding
                .rebuilt
                .then(|| AgentTranscriptUpdate::reset(core.state()));
            if binding.rebuilt {
                session.invalidate_continuity();
            }
            if let Some(reset) = &reset {
                crate::automatic_speech::source_replaced(
                    self.inner.runtime_incarnation,
                    key.as_str(),
                    operation_epoch,
                    reset.revision,
                );
            }
            let context = NEXT_STREAM_CONTEXT.fetch_add(1, Ordering::Relaxed);
            streams().write().insert(
                context,
                StreamContext {
                    manager: Arc::downgrade(&self.inner),
                    session_key: key.to_owned(),
                    source_generation: binding.source_generation,
                    operation_epoch,
                },
            );
            session.stream_context = Some(context);
            let opened = (context, binding.start_offset, reset);
            drop(state);
            opened
        };
        Ok(Some(opened))
    }

    fn monitor_file_source(
        &self,
        key: TranscriptKey,
        epoch: u64,
        path: String,
        metadata: FileSourceMetadata,
        rollout_session_id: Option<SessionId>,
    ) {
        let manager = self.clone();
        if let Ok(runtime) = crate::runtime() {
            runtime.spawn(file_source::Monitor::new(path, metadata).run(
                manager,
                key,
                epoch,
                rollout_session_id,
            ));
        }
    }

    fn update_codex_title(
        &self,
        key: &TranscriptKey,
        epoch: u64,
        session_id: &SessionId,
        title: Option<&str>,
    ) {
        let update = {
            let mut state = self.inner.state.lock();
            let Some(session) = current_session_mut(&mut state, key, epoch) else {
                return;
            };
            let AgentSessionCore::Codex(core) = &mut session.core else {
                return;
            };
            core.update_native_title(session_id.as_str(), title)
        };
        if let Some(update) = update {
            emit(&self.inner, key.to_owned(), epoch, update);
        }
    }

    async fn sync_opencode(&self, key: TranscriptKey, operation_epoch: u64, session_id: SessionId) {
        let protocol = match self.resolve_opencode_protocol(&key, operation_epoch).await {
            Ok(protocol) => protocol,
            Err(error) => {
                self.fail_session(
                    key,
                    operation_epoch,
                    error.to_string(),
                    SessionFailureKind::Transient,
                );
                return;
            }
        };
        if protocol == OpenCodeProtocol::V2 {
            match self
                .read_opencode_v2_sync(&key, operation_epoch, &session_id)
                .await
            {
                Ok(sync) => {
                    if let Err(error) =
                        self.finish_opencode_sync(&key, operation_epoch, OpenCodeSync::V2(sync))
                    {
                        self.fail_session(
                            key,
                            operation_epoch,
                            error,
                            SessionFailureKind::Transient,
                        );
                        return;
                    }
                    self.schedule_opencode_poll(key, operation_epoch, session_id);
                }
                Err(error) => self.fail_session(
                    key,
                    operation_epoch,
                    error.to_string(),
                    SessionFailureKind::Transient,
                ),
            }
            return;
        }
        let connection = self.inner.connection.clone();
        let cursor_output = match execute(
            &connection,
            opencode_login_command(&opencode_cursor_command(session_id.as_str())),
        )
        .await
        {
            Ok(output) => output,
            Err(error) => {
                self.fail_session(
                    key,
                    operation_epoch,
                    error.to_string(),
                    SessionFailureKind::Transient,
                );
                return;
            }
        };
        let remote_cursor = match parse_open_code_cursor(&cursor_output) {
            Ok(cursor) => cursor,
            Err(error) => {
                self.fail_session(
                    key,
                    operation_epoch,
                    error.to_string(),
                    SessionFailureKind::Transient,
                );
                return;
            }
        };
        let local_cursor = {
            let mut state = self.inner.state.lock();
            let Some(session) = current_session_mut(&mut state, &key, operation_epoch) else {
                return;
            };
            let AgentSessionCore::OpenCode(core) = &mut session.core else {
                return;
            };
            core.cursor()
        };

        if local_cursor == Some(remote_cursor) {
            let update = {
                let mut state = self.inner.state.lock();
                current_session_mut(&mut state, &key, operation_epoch).and_then(|session| {
                    match &mut session.core {
                        AgentSessionCore::OpenCode(core) => Some(core.mark_live_update()),
                        AgentSessionCore::Claude(_)
                        | AgentSessionCore::Codex(_)
                        | AgentSessionCore::Agy(_)
                        | AgentSessionCore::Pi(_) => None,
                    }
                })
            };
            if let Some(update) = update {
                if let Some(update) = update {
                    emit(&self.inner, key.clone(), operation_epoch, update);
                }
                self.schedule_opencode_poll(key, operation_epoch, session_id);
            }
            return;
        }

        let needs_full = local_cursor.is_none_or(|cursor| remote_cursor < cursor);
        let command = if needs_full {
            opencode_export_command(session_id.as_str())
        } else {
            opencode_events_command(session_id.as_str(), local_cursor.unwrap_or_default())
        };
        let payload = match execute(&connection, opencode_login_command(&command)).await {
            Ok(output) => output,
            Err(error) => {
                self.fail_session(
                    key,
                    operation_epoch,
                    error.to_string(),
                    SessionFailureKind::Transient,
                );
                return;
            }
        };
        let sync = if needs_full {
            OpenCodeSync::Export {
                cursor: remote_cursor,
                payload: &payload,
            }
        } else {
            OpenCodeSync::Events {
                cursor: remote_cursor,
                payload: &payload,
            }
        };
        let applied = self.finish_opencode_sync(&key, operation_epoch, sync);
        if let Err(error) = applied {
            if needs_full {
                self.fail_session(key, operation_epoch, error, SessionFailureKind::Transient);
                return;
            }
            let export = execute(
                &connection,
                opencode_login_command(&opencode_export_command(session_id.as_str())),
            )
            .await;
            match export {
                Ok(export) => {
                    if let Err(export_error) = self.finish_opencode_sync(
                        &key,
                        operation_epoch,
                        OpenCodeSync::Export {
                            cursor: remote_cursor,
                            payload: &export,
                        },
                    ) {
                        self.fail_session(
                            key,
                            operation_epoch,
                            export_error,
                            SessionFailureKind::Transient,
                        );
                        return;
                    }
                }
                Err(export_error) => {
                    self.fail_session(
                        key,
                        operation_epoch,
                        format!("{error}; fallback export failed: {export_error}"),
                        SessionFailureKind::Transient,
                    );
                    return;
                }
            }
        }
        self.schedule_opencode_poll(key, operation_epoch, session_id);
    }

    async fn resolve_opencode_protocol(
        &self,
        key: &TranscriptKey,
        operation_epoch: u64,
    ) -> Result<OpenCodeProtocol, AgentSessionError> {
        {
            let mut state = self.inner.state.lock();
            let session = current_session_mut(&mut state, key, operation_epoch)
                .ok_or_else(|| AgentSessionError::StaleGeneration(key.to_string()))?;
            let protocol = session.opencode_protocol;
            drop(state);
            if let Some(protocol) = protocol {
                return Ok(protocol);
            }
        }
        let version = diagnostics::execute(
            &self.inner,
            key,
            operation_epoch,
            diagnostics::StartupStage::OpenCodeVersion,
            opencode_login_command("opencode --version"),
        )
        .await?;
        let protocol = parse_opencode_protocol(&version)?;
        let mut state = self.inner.state.lock();
        let session = current_session_mut(&mut state, key, operation_epoch)
            .ok_or_else(|| AgentSessionError::StaleGeneration(key.to_string()))?;
        if let AgentSessionCore::OpenCode(core) = &mut session.core {
            core.set_protocol(protocol);
        }
        session.opencode_protocol = Some(protocol);
        drop(state);
        Ok(protocol)
    }

    async fn read_opencode_v2_sync(
        &self,
        key: &TranscriptKey,
        operation_epoch: u64,
        session_id: &SessionId,
    ) -> Result<OpenCodeV2Sync, AgentSessionError> {
        let cached = {
            let mut state = self.inner.state.lock();
            let session = current_session_mut(&mut state, key, operation_epoch)
                .ok_or_else(|| AgentSessionError::StaleGeneration(key.to_string()))?;
            let cached = match &session.core {
                AgentSessionCore::OpenCode(core) => core.v2_read_state(),
                _ => return Err(AgentSessionError::StaleGeneration(key.to_string())),
            };
            drop(state);
            cached
        };
        let profile_startup = cached.is_none();
        opencode_v2::fetch(session_id.as_str(), cached, |command| async move {
            // Don't keep paging a transcript after the user switches sessions.
            {
                let mut state = self.inner.state.lock();
                if current_session_mut(&mut state, key, operation_epoch).is_none() {
                    return Err(AgentSessionError::StaleGeneration(key.to_string()));
                }
            }
            let stage = if command.contains("/log?") {
                diagnostics::StartupStage::OpenCodeLog
            } else if command.contains("/message") {
                diagnostics::StartupStage::OpenCodeMessages
            } else {
                diagnostics::StartupStage::OpenCodeInfo
            };
            if profile_startup {
                diagnostics::execute(
                    &self.inner,
                    key,
                    operation_epoch,
                    stage,
                    opencode_login_command(&command),
                )
                .await
            } else {
                execute(&self.inner.connection, opencode_login_command(&command)).await
            }
        })
        .await
    }

    fn finish_opencode_sync(
        &self,
        key: &TranscriptKey,
        operation_epoch: u64,
        sync: OpenCodeSync<'_>,
    ) -> Result<(), String> {
        let emission = {
            let mut state = self.inner.state.lock();
            let (update, cache_candidate) = {
                let session = current_session_mut(&mut state, key, operation_epoch)
                    .ok_or_else(|| "OpenCode transcript operation became stale".to_owned())?;
                let AgentSessionCore::OpenCode(core) = &mut session.core else {
                    return Err("OpenCode transcript was rebound to another agent".to_owned());
                };
                let full = matches!(&sync, OpenCodeSync::Export { .. })
                    || (matches!(&sync, OpenCodeSync::V2(_)) && core.cursor().is_none())
                    || (matches!(
                        &sync,
                        OpenCodeSync::V2(OpenCodeV2Sync::Full {
                            sequence: Some(_),
                            ..
                        })
                    ) && core.v2_sequence().is_none());
                let transcript_update = match sync {
                    OpenCodeSync::Export { cursor, payload } => {
                        core.bootstrap(cursor, payload).map(|changed| {
                            changed.then(|| AgentTranscriptUpdate {
                                revision: core.revision(),
                                deltas: Vec::new(),
                            })
                        })
                    }
                    OpenCodeSync::Events { cursor, payload } => {
                        core.apply_events_incremental(cursor, payload)
                    }
                    OpenCodeSync::V2(sync) => core.apply_v2_sync(sync),
                }
                .map_err(|error| error.to_string())?;
                if transcript_update.is_some() {
                    session.activity.touch(Instant::now());
                }
                let mut update = core.finish_live_update(transcript_update);
                if full && let Some(update) = &mut update {
                    update.deltas = vec![AgentTranscriptDelta::Reset {
                        state: core.state(),
                    }];
                }
                let cursor = core.cursor().unwrap_or_default();
                let checkpoint_base = session.pending_cache_offset.or(core.committed_cursor());
                let checkpoint_due = full
                    || update.as_ref().is_some_and(completes_turn)
                    || checkpoint_base.is_none_or(|base| {
                        cursor.saturating_sub(base) >= OPENCODE_CHECKPOINT_EVENTS
                    });
                // A checkpoint serializes the entire transcript. Wait for database
                // confirmation before producing another full copy of it.
                let new_checkpoint = session.pending_cache_offset.is_none()
                    && checkpoint_due
                    && (full || checkpoint_base.is_none_or(|base| cursor > base));
                let cache = new_checkpoint
                    .then(|| core.cache_blob().ok())
                    .flatten()
                    .map(|blob| {
                        session.pending_cache_offset = Some(cursor);
                        (blob, core.source_generation(), cursor)
                    });
                (update, cache)
            };
            if let Some((blob, source_generation, cursor)) = cache_candidate {
                queue_checkpoint(
                    &self.inner,
                    &mut state,
                    key,
                    source_generation,
                    cursor,
                    blob,
                );
            }
            let emission = update;
            drop(state);
            emission
        };
        if let Some(update) = emission {
            emit(&self.inner, key.to_owned(), operation_epoch, update);
        }
        Ok(())
    }

    fn schedule_opencode_poll(
        &self,
        key: TranscriptKey,
        operation_epoch: u64,
        session_id: SessionId,
    ) {
        let delay = {
            let mut state = self.inner.state.lock();
            let Some(session) = current_session_mut(&mut state, &key, operation_epoch) else {
                return;
            };
            if session.retry_running || session.terminals.is_empty() || session.activity.done {
                None
            } else {
                session.retry_running = true;
                session.activity.pause_if_quiet(Instant::now());
                Some(session.activity.poll_delay(OPENCODE_POLL_DELAY))
            }
        };
        let Some(delay) = delay else {
            return;
        };
        let manager = self.clone();
        if let Ok(runtime) = crate::runtime() {
            runtime.spawn(async move {
                tokio::time::sleep(delay).await;
                let should_poll = {
                    let mut state = manager.inner.state.lock();
                    let Some(session) = current_session_mut(&mut state, &key, operation_epoch)
                    else {
                        return;
                    };
                    session.retry_running = false;
                    !session.terminals.is_empty() && !session.closed && !session.activity.done
                };
                if should_poll {
                    manager
                        .sync_opencode(key, operation_epoch, session_id)
                        .await;
                }
            });
        }
    }

    fn fail_session(
        &self,
        key: TranscriptKey,
        operation_epoch: u64,
        reason: String,
        kind: SessionFailureKind,
    ) {
        self.fail_session_inner(key, operation_epoch, reason, kind, None);
    }

    fn fail_session_inner(
        &self,
        key: TranscriptKey,
        operation_epoch: u64,
        reason: String,
        kind: SessionFailureKind,
        stream_context: Option<u64>,
    ) {
        let (emission, retry_delay) = {
            let mut state = self.inner.state.lock();
            let session = current_session_mut(&mut state, &key, operation_epoch);
            let Some(session) = session else {
                return;
            };
            if session.retry_running || session.terminals.is_empty() {
                return;
            }
            if stream_context.is_some_and(|context| session.stream_context != Some(context)) {
                return;
            }
            let result = match (&mut session.core, kind) {
                (core, SessionFailureKind::SourceUnavailable) if session.activity.done => {
                    (core.mark_unavailable_update(reason), None)
                }
                (core, SessionFailureKind::Transient) if session.activity.done => {
                    (core.mark_stale_update(reason), None)
                }
                (AgentSessionCore::Codex(core), SessionFailureKind::SourceUnavailable)
                    if session.discovery_retries < CODEX_DISCOVERY_RETRY_DELAYS.len() =>
                {
                    let delay = CODEX_DISCOVERY_RETRY_DELAYS[session.discovery_retries];
                    session.discovery_retries += 1;
                    session.retry_running = true;
                    (core.mark_discovery_retry_update(reason), Some(delay))
                }
                (AgentSessionCore::Agy(core), SessionFailureKind::SourceUnavailable) => {
                    session.retry_running = true;
                    let delay = session.activity.poll_delay(FILE_SOURCE_POLL_DELAY);
                    (core.mark_unavailable_update(reason), Some(delay))
                }
                (core, SessionFailureKind::SourceUnavailable) => {
                    (core.mark_unavailable_update(reason), None)
                }
                (core, SessionFailureKind::Transient) => {
                    session.retry_running = true;
                    (core.mark_stale_update(reason), Some(RETRY_DELAY))
                }
            };
            drop(state);
            result
        };
        emit(&self.inner, key.clone(), operation_epoch, emission);
        let Some(retry_delay) = retry_delay else {
            return;
        };
        let manager = self.clone();
        if let Ok(runtime) = crate::runtime() {
            runtime.spawn(async move {
                tokio::time::sleep(retry_delay).await;
                {
                    let mut state = manager.inner.state.lock();
                    let Some(session) = current_session_mut(&mut state, &key, operation_epoch)
                    else {
                        return;
                    };
                    if session.activity.done {
                        session.retry_running = false;
                        return;
                    }
                }
                // Validate and replace the epoch under one lock. An explicit
                // open, reconnect, or detach supersedes this pending retry.
                manager.restart_operation(
                    key,
                    "Rebinding remote transcript".to_owned(),
                    Some(operation_epoch),
                );
            });
        }
    }
}

fn should_restart_on_start(
    connected: bool,
    first_start: bool,
    status: AgentTranscriptStatus,
) -> bool {
    connected
        && (first_start
            || matches!(
                status,
                AgentTranscriptStatus::Unavailable | AgentTranscriptStatus::Error
            ))
}

fn current_session_mut<'a>(
    state: &'a mut ManagerState,
    key: &TranscriptKey,
    operation_epoch: u64,
) -> Option<&'a mut SessionRuntime> {
    if !state.connected {
        return None;
    }
    state
        .sessions
        .get_mut(key)
        .filter(|session| session.operation_epoch == operation_epoch && !session.closed)
}

fn merge_updates(
    first: Option<AgentTranscriptUpdate>,
    second: Option<AgentTranscriptUpdate>,
) -> Option<AgentTranscriptUpdate> {
    match (first, second) {
        (Some(mut first), Some(second)) => {
            first.revision = second.revision;
            first.deltas.extend(second.deltas);
            Some(first)
        }
        (Some(first), None) => Some(first),
        (None, Some(second)) => Some(second),
        (None, None) => None,
    }
}

fn completes_turn(update: &AgentTranscriptUpdate) -> bool {
    update.deltas.iter().any(|delta| {
        matches!(
            delta,
            AgentTranscriptDelta::TurnUpserted { turn, .. }
                if turn.completed_at_ms.is_some()
                    && matches!(turn.status, AgentTurnStatus::Idle | AgentTurnStatus::Error | AgentTurnStatus::Interrupted)
        )
    })
}

fn queue_checkpoint(
    manager: &Arc<AgentSessionManagerInner>,
    state: &mut ManagerState,
    key: &TranscriptKey,
    source_generation: u64,
    offset: u64,
    blob: Vec<u8>,
) {
    let token = format!("checkpoint-{}", state.next_checkpoint);
    state.next_checkpoint = state.next_checkpoint.saturating_add(1);
    state.checkpoints.insert(
        token.clone(),
        PendingCheckpoint {
            session_key: key.clone(),
            source_generation,
            offset,
        },
    );
    persist_checkpoint(manager, state, key, token, blob);
}

fn persist_checkpoint(
    manager: &Arc<AgentSessionManagerInner>,
    state: &ManagerState,
    key: &TranscriptKey,
    token: String,
    blob: Vec<u8>,
) {
    let Some(database) = &manager.database else {
        return;
    };
    let Some(session) = state.sessions.get(key) else {
        return;
    };
    let identity = TranscriptIdentity {
        namespace: manager.runtime_id.clone(),
        agent: session.core.kind(),
        session_id: session.session_id.clone().into(),
    };
    let weak = Arc::downgrade(manager);
    let _ = database.save(identity, manager.runtime_incarnation, blob, move |result| {
        let Some(inner) = weak.upgrade() else {
            return;
        };
        let manager = AgentSessionManager { inner };
        match result {
            Ok(true) => {
                manager.confirm_cache(&token);
            }
            Ok(false) | Err(_) => {
                let failure = {
                    let mut state = manager.inner.state.lock();
                    let checkpoint = state.checkpoints.remove(&token);
                    let failure = checkpoint.and_then(|checkpoint| {
                        let session = state.sessions.get_mut(&checkpoint.session_key)?;
                        if session.pending_cache_offset != Some(checkpoint.offset)
                            || session.core.source_generation() != checkpoint.source_generation
                        {
                            return None;
                        }
                        session.pending_cache_offset = None;
                        result.err().map(|error| {
                            let update = session.core.mark_stale_update(format!(
                                "Could not persist transcript: {error}"
                            ));
                            (checkpoint.session_key, session.operation_epoch, update)
                        })
                    });
                    drop(state);
                    failure
                };
                if let Some((key, epoch, update)) = failure {
                    emit(&manager.inner, key, epoch, update);
                }
            }
        }
    });
}

fn emit(
    manager: &Arc<AgentSessionManagerInner>,
    key: TranscriptKey,
    operation_epoch: u64,
    update: AgentTranscriptUpdate,
) {
    let state = manager.state.lock();
    let session = state
        .sessions
        .get(&key)
        .filter(|session| session.operation_epoch == operation_epoch);
    let current = session.is_some();
    if let Some(session) = session {
        if crate::voice_chat::transcript::tracking() {
            crate::voice_chat::transcript::accept(
                &manager.runtime_id,
                manager.runtime_incarnation,
                key.as_str(),
                operation_epoch,
                session.core.status(),
                &crate::realtime_voice::observer::Window::from_core(&session.core),
            );
        }

        if update.deltas.iter().any(|delta| {
            matches!(
                delta,
                AgentTranscriptDelta::MessageRemoved { .. }
                    | AgentTranscriptDelta::MessagesTruncated { .. }
            )
        }) {
            crate::automatic_speech::source_replaced(
                manager.runtime_incarnation,
                key.as_str(),
                operation_epoch,
                update.revision,
            );
        }
        if crate::realtime_voice::observer::tracking() {
            let recovery;
            let view = if session.core.projection_view().is_none()
                && session.core.revision() != update.revision
            {
                // A concurrent producer passed this event. A canonical snapshot
                // is permitted only here to recover missed tool-result merges.
                recovery = session.core.state();
                crate::realtime_voice::observer::Window::from(crate::AgentTranscriptView::from(
                    &recovery,
                ))
            } else {
                crate::realtime_voice::observer::Window::from_core(&session.core)
            };
            crate::realtime_voice::observer::accept(
                &manager.runtime_id,
                manager.runtime_incarnation,
                key.as_str(),
                session.continuity_epoch,
                session.core.status(),
                &view,
                &update,
            );
        }
        let reset = crate::automatic_speech::needs_baseline(
            manager.runtime_incarnation,
            key.as_str(),
            operation_epoch,
            session.core.status(),
        ) || update.deltas.iter().any(|delta| {
            matches!(
                delta,
                AgentTranscriptDelta::Reset { .. }
                    | AgentTranscriptDelta::MessageRemoved { .. }
                    | AgentTranscriptDelta::MessagesTruncated { .. }
            )
        });
        // Concurrent producers can emit after a newer revision committed. In
        // that case borrow the latest authoritative view rather than lose an
        // earlier delta or apply stale content over a newer message.
        if !crate::automatic_speech::tracking_enabled() {
            crate::automatic_speech::accept(
                manager.runtime_incarnation,
                key.as_str(),
                operation_epoch,
                session.core.revision(),
                session.core.status(),
                std::iter::empty(),
                false,
            );
        } else if reset || session.core.revision() != update.revision {
            let snapshot;
            let view = match session.core.projection_view() {
                Some(view) => view,
                None => {
                    snapshot = session.core.state();
                    (&snapshot).into()
                }
            };
            crate::automatic_speech::accept(
                manager.runtime_incarnation,
                key.as_str(),
                operation_epoch,
                view.revision,
                session.core.status(),
                view.messages.iter(),
                reset,
            );
        } else {
            crate::automatic_speech::accept(
                manager.runtime_incarnation,
                key.as_str(),
                operation_epoch,
                update.revision,
                session.core.status(),
                update.deltas.iter().filter_map(|delta| match delta {
                    AgentTranscriptDelta::MessageUpserted { message, .. } => Some(message),
                    _ => None,
                }),
                false,
            );
        }
    }
    drop(state);
    if current {
        crate::automatic_speech::wake();
    }
    if current {
        let mut registry = manager.rows.lock();
        if let Some(owners) = registry.get_mut(&key) {
            owners.retain(|owner| {
                let Some(owner) = owner.upgrade() else {
                    return false;
                };
                let mut projection = owner.projection.lock();
                if projection.is_disposed() {
                    return false;
                }
                projection.accept(&update);
                true
            });
            if owners.is_empty() {
                registry.remove(&key);
            }
        }
    }
    if current {
        if update
            .deltas
            .iter()
            .any(|delta| matches!(delta, AgentTranscriptDelta::StatusChanged { .. }))
        {
            crate::app_core::transcript_cache_changed();
        }
        presentation::enqueue(manager, key, operation_epoch, update);
    }
}

fn stream_data(context: u64, bytes: Vec<u8>) {
    let ingest_started = Instant::now();
    let Some(context_value) = streams().read().get(&context).cloned() else {
        return;
    };
    let Some(manager) = context_value.manager.upgrade() else {
        streams().write().remove(&context);
        return;
    };
    let mut became_live = false;
    let initial_ingest;
    let mut parse_error = None;
    let emission = {
        let mut state = manager.state.lock();
        let (update, cache_candidate) = {
            let Some(session) = current_session_mut(
                &mut state,
                &context_value.session_key,
                context_value.operation_epoch,
            ) else {
                return;
            };
            // A callback may have copied its context before an idle pause.
            if session.stream_context != Some(context) {
                return;
            }
            if !bytes.is_empty() {
                session.activity.touch(Instant::now());
            }
            let was_live = session.core.status() == AgentTranscriptStatus::Live;
            initial_ingest = !was_live;
            let Some(core) = session.core.file() else {
                return;
            };
            match core.ingest(context_value.source_generation, &bytes) {
                Ok(result) => {
                    let current_generation = result.source_generation == core.source_generation();
                    let live_update = current_generation
                        .then(|| core.mark_live_update())
                        .flatten();
                    became_live = !was_live && live_update.is_some();
                    let update = merge_updates(result.update, live_update);
                    let checkpoint_base = session
                        .pending_cache_offset
                        .unwrap_or_else(|| core.committed_offset());
                    let checkpoint_due = update.as_ref().is_some_and(completes_turn)
                        || result.committable_offset.saturating_sub(checkpoint_base)
                            >= FILE_CHECKPOINT_BYTES;
                    // Keep at most one full checkpoint in flight per session.
                    // Its durable cursor advances only after the worker commits.
                    let new_checkpoint = core.initial_history_caught_up()
                        && session.pending_cache_offset.is_none()
                        && checkpoint_due
                        && result.committable_offset > checkpoint_base;
                    let cache = new_checkpoint
                        .then(|| core.cache_blob().ok())
                        .flatten()
                        .map(|blob| {
                            session.pending_cache_offset = Some(result.committable_offset);
                            (blob, result.committable_offset)
                        });
                    if update.as_ref().is_some_and(|update| {
                        update.deltas.iter().any(|delta| {
                            matches!(
                                delta,
                                AgentTranscriptDelta::MessageRemoved { .. }
                                    | AgentTranscriptDelta::MessagesTruncated { .. }
                                    | AgentTranscriptDelta::TurnsTruncated { .. }
                            )
                        })
                    }) {
                        session.invalidate_continuity();
                    }
                    (update, cache)
                }
                Err(error) => {
                    parse_error = Some(error.to_string());
                    (
                        Some(session.core.mark_stale_update(error.to_string())),
                        None,
                    )
                }
            }
        };
        if let Some((blob, offset)) = cache_candidate {
            queue_checkpoint(
                &manager,
                &mut state,
                &context_value.session_key,
                context_value.source_generation,
                offset,
                blob,
            );
        }
        drop(state);
        update
    };
    if initial_ingest {
        diagnostics::timing(
            &manager,
            &context_value.session_key,
            context_value.operation_epoch,
            diagnostics::StartupStage::InitialIngest,
            ingest_started,
            &format!("bytes={}", bytes.len()),
        );
    }
    if became_live {
        diagnostics::record(
            &manager,
            &context_value.session_key,
            context_value.operation_epoch,
            "live-ingest",
            "initial boundary caught up",
        );
    }
    if let Some(error) = parse_error {
        diagnostics::record(
            &manager,
            &context_value.session_key,
            context_value.operation_epoch,
            "ingest-parse",
            &error,
        );
    }
    if let Some(update) = emission {
        emit(
            &manager,
            context_value.session_key,
            context_value.operation_epoch,
            update,
        );
    }
}

fn stream_failed(context: u64, reason: String) {
    let Some(context_value) = streams().write().remove(&context) else {
        return;
    };
    let Some(manager) = context_value.manager.upgrade() else {
        return;
    };
    diagnostics::record(
        &manager,
        &context_value.session_key,
        context_value.operation_epoch,
        "stream-read",
        &reason,
    );
    AgentSessionManager { inner: manager }.fail_session_inner(
        context_value.session_key,
        context_value.operation_epoch,
        "Transcript stream interrupted; retrying automatically".into(),
        SessionFailureKind::Transient,
        Some(context),
    );
}

async fn execute(
    connection: &HerdrConnection,
    command: String,
) -> Result<String, AgentSessionError> {
    let bytes = execute_bytes(connection, command).await?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

async fn execute_bytes(
    connection: &HerdrConnection,
    command: String,
) -> Result<Vec<u8>, AgentSessionError> {
    let output = connection
        .execute_with_timeout(&command, TRANSCRIPT_COMMAND_TIMEOUT)
        .await
        .map_err(|error| AgentSessionError::ReadFailed(format!("{error:?}")))?;
    command_bytes(output)
}

fn command_bytes(output: crate::ssh::CommandOutput) -> Result<Vec<u8>, AgentSessionError> {
    if output.exit_status != Some(0) {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stderr = stderr.trim();
        return Err(AgentSessionError::ReadFailed(format!(
            "remote transcript command exit_status={:?} stdout_truncated={} stderr={stderr}",
            output.exit_status, output.stdout_truncated,
        )));
    }
    if output.stdout_truncated {
        return Err(AgentSessionError::ReadFailed(
            "remote transcript output was truncated".into(),
        ));
    }
    Ok(output.stdout)
}

fn validate_codex_session_id(value: &str) -> Result<(), AgentSessionError> {
    let valid = value.len() == 36
        && value
            .chars()
            .enumerate()
            .all(|(index, character)| match index {
                8 | 13 | 18 | 23 => character == '-',
                _ => character.is_ascii_hexdigit(),
            });
    if valid {
        Ok(())
    } else {
        Err(AgentSessionError::InvalidSession(
            "Codex session ID must be a UUID".to_owned(),
        ))
    }
}

fn validate_opencode_session_id(value: &str) -> Result<(), AgentSessionError> {
    let valid = value.strip_prefix("ses_").is_some_and(|suffix| {
        !suffix.is_empty() && suffix.chars().all(|value| value.is_ascii_alphanumeric())
    });
    if valid {
        Ok(())
    } else {
        Err(AgentSessionError::InvalidSession(
            "OpenCode session ID must match ses_[A-Za-z0-9]+".to_owned(),
        ))
    }
}

fn shell_quote(value: &str) -> String {
    // Fish interprets backslash escapes even in single quotes. Keep both
    // backslashes and apostrophes in double-quoted segments so nesting this
    // argument inside another sh command preserves every byte in either shell.
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('\'');
    for character in value.chars() {
        match character {
            '\'' => quoted.push_str("'\"'\"'"),
            '\\' => quoted.push_str("'\"\\\\\"'"),
            character => quoted.push(character),
        }
    }
    quoted.push('\'');
    quoted
}

pub(crate) fn opencode_login_command(command: &str) -> String {
    // SSH hands this string to the user's login shell first. Keep that outer
    // layer valid in Bash and Fish, then let POSIX sh select the configured
    // login shell so its PATH setup remains available to OpenCode.
    let login_dispatch = r#"exec "${SHELL:-/bin/sh}" -lc "$1""#;
    format!(
        "exec /bin/sh -c {} whip-opencode {}",
        shell_quote(login_dispatch),
        shell_quote(command)
    )
}

fn opencode_export_command(session_id: &str) -> String {
    format!("opencode export {}", shell_quote(session_id))
}

pub(crate) fn parse_opencode_protocol(
    version: &str,
) -> Result<OpenCodeProtocol, AgentSessionError> {
    let version = version.trim();
    let version = version
        .strip_prefix("opencode ")
        .unwrap_or(version)
        .trim_start();
    let version = version.strip_prefix('v').unwrap_or(version);
    match version.split_once('.').map(|(major, _)| major) {
        Some("1") => Ok(OpenCodeProtocol::V1),
        Some("2") => Ok(OpenCodeProtocol::V2),
        _ => Err(AgentSessionError::SourceUnavailable(format!(
            "Unsupported OpenCode version: {version}"
        ))),
    }
}

fn opencode_v2_api_command(path: &str) -> String {
    // The CLI resolves the local service and its authentication itself. No
    // service passwords, HTTP ports, or additional remote runtimes are needed.
    // OpenCode can exit before draining large stdout writes to a pipe/socket.
    // A regular file makes the CLI write synchronously; cat then drains the
    // complete response over SSH. mktemp creates a private file, and the trap
    // removes transcript data on both success and CLI failure.
    let script = r#"whip_output=$(mktemp) || exit $?; trap 'rm -f "$whip_output"' EXIT; opencode api GET "$1" > "$whip_output" || exit $?; cat "$whip_output""#;
    format!(
        "/bin/sh -c {} whip-opencode-api {}",
        shell_quote(script),
        shell_quote(path)
    )
}

fn opencode_v2_messages_command(session_id: &str, cursor: Option<&str>) -> String {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query.append_pair("limit", &OPENCODE_V2_PAGE_SIZE.to_string());
    if let Some(cursor) = cursor {
        query.append_pair("cursor", cursor);
    } else {
        query.append_pair("order", "asc");
    }
    opencode_v2_api_command(&format!(
        "/api/session/{session_id}/message?{}",
        query.finish()
    ))
}

async fn fetch_opencode_v2_info<F, Fut>(
    session_id: &str,
    mut execute: F,
) -> Result<serde_json::Value, AgentSessionError>
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = Result<String, AgentSessionError>>,
{
    #[derive(serde::Deserialize)]
    struct SessionResponse {
        data: serde_json::Value,
    }
    let output = execute(opencode_v2_api_command(&format!(
        "/api/session/{session_id}"
    )))
    .await?;
    let info = serde_json::from_str::<SessionResponse>(&output)
        .map_err(|error| {
            AgentSessionError::ReadFailed(format!("Invalid OpenCode v2 session: {error}"))
        })?
        .data;
    if info.get("id").and_then(serde_json::Value::as_str) != Some(session_id) {
        return Err(AgentSessionError::ReadFailed(
            "OpenCode v2 returned a different session".to_owned(),
        ));
    }
    Ok(info)
}

async fn fetch_opencode_v2_snapshot<F, Fut>(
    session_id: &str,
    mut execute: F,
) -> Result<OpenCodeV2Snapshot, AgentSessionError>
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = Result<String, AgentSessionError>>,
{
    let mut snapshot = OpenCodeV2Snapshot {
        info: fetch_opencode_v2_info(session_id, &mut execute).await?,
        messages: Vec::new(),
    };
    let mut cursor = None;
    let mut seen = HashSet::new();
    loop {
        let output = execute(opencode_v2_messages_command(session_id, cursor.as_deref())).await?;
        let page = serde_json::from_str::<OpenCodeV2Page>(&output).map_err(|error| {
            AgentSessionError::ReadFailed(format!("Invalid OpenCode v2 messages: {error}"))
        })?;
        if page.data.is_empty() {
            break;
        }
        snapshot.messages.extend(page.data);
        let Some(next) = page.cursor.next else { break };
        if next.is_empty() || !seen.insert(next.clone()) {
            return Err(AgentSessionError::ReadFailed(
                "OpenCode v2 returned a repeated pagination cursor".to_owned(),
            ));
        }
        cursor = Some(next);
    }
    Ok(snapshot)
}

fn sqlite_text_literal(value: &str) -> String {
    let mut literal = String::from("char(");
    for (index, byte) in value.bytes().enumerate() {
        if index != 0 {
            literal.push(',');
        }
        literal.push_str(&byte.to_string());
    }
    literal.push(')');
    literal
}

fn opencode_cursor_command(session_id: &str) -> String {
    let session_id = sqlite_text_literal(session_id);
    let query =
        format!("SELECT COALESCE(MAX(seq), 0) AS seq FROM event WHERE aggregate_id = {session_id}");
    format!("opencode db {} --format json", shell_quote(&query))
}

fn opencode_events_command(session_id: &str, after_sequence: u64) -> String {
    let session_id = sqlite_text_literal(session_id);
    let query = format!(
        "SELECT seq, type, data FROM event WHERE aggregate_id = {session_id} AND seq > {after_sequence} ORDER BY seq"
    );
    format!("opencode db {} --format json", shell_quote(&query))
}

fn validate_claude_session_id(value: &str) -> Result<(), AgentSessionError> {
    if parse_uuid_bytes(value).is_some() {
        Ok(())
    } else {
        Err(AgentSessionError::InvalidSession(
            "Claude session ID must be a UUID".to_owned(),
        ))
    }
}

fn claude_transcript_find_command(session_id: &str) -> String {
    let name = shell_quote(&format!("{session_id}.jsonl"));
    // GNU and BSD stat both work; separate the numeric mtime from the exact
    // pathname with a tab. All dynamic arguments remain shell-quoted.
    format!(
        r#"find "$HOME/.claude/projects" -type f -name {name} -exec sh -c 'for p do t=$(stat -c %Y "$p" 2>/dev/null || stat -f %m "$p") || continue; printf "%s\t%s\n" "$t" "$p"; done' sh {{}} +"#
    )
}

fn resolve_claude_path(
    output: &str,
    session_id: &str,
) -> Result<Option<String>, AgentSessionError> {
    validate_claude_session_id(session_id)?;
    let filename = format!("{session_id}.jsonl");
    let candidate = output
        .lines()
        .filter_map(|line| {
            let (mtime, path) = line.split_once('\t')?;
            let mtime = mtime.parse::<i64>().ok()?;
            if !path.starts_with('/')
                || !path.contains("/.claude/projects/")
                || path.chars().any(char::is_control)
                || path.rsplit('/').next() != Some(filename.as_str())
                || path
                    .split('/')
                    .any(|part| matches!(part, ".." | "subagents" | "tool-results"))
            {
                return None;
            }
            Some((mtime, path))
        })
        .max();
    if candidate.is_none() && !output.trim().is_empty() {
        return Err(AgentSessionError::SourceUnavailable(
            "Claude returned no valid transcript for the session ID".into(),
        ));
    }
    Ok(candidate.map(|(_, path)| path.to_owned()))
}

fn codex_rollout_find_command(session_id: &str) -> String {
    let ordinary = shell_quote(&format!("rollout-*-{session_id}.jsonl"));
    let reverted = shell_quote(&format!("rollout-*-{session_id}_*.jsonl"));
    format!(
        "find \"$HOME/.codex/sessions\" -type f \\( -name {ordinary} -o -name {reverted} \\) -print"
    )
}

/// Stream raw rollout bytes immediately after the committed byte cursor.
///
/// Tie the reader to SSH stdin: closing a non-PTY channel does not terminate an
/// idle `tail` on macOS. Without an EOF watcher, replaced readers keep consuming
/// the server's session slots until the file is written again. Use POSIX sh even
/// when the login shell is Fish, and reap both children before exiting.
fn file_stream_command(path: &str, offset: u64) -> String {
    let start = shell_quote(&format!("+{}", offset.saturating_add(1)));
    // POSIX shells may replace stdin with /dev/null before a background
    // command applies its redirections. Preserve the SSH input separately.
    let script = format!(
        r#"exec 3<&0
tail -c {start} -F {} 3<&- &
tail_pid=$!
(while IFS= read -r line; do :; done; kill "$tail_pid" 2>/dev/null) <&3 3<&- &
watcher_pid=$!
exec 3<&-
trap 'kill "$tail_pid" "$watcher_pid" 2>/dev/null' HUP INT TERM
wait "$tail_pid"
result=$?
kill "$watcher_pid" 2>/dev/null
wait "$watcher_pid" 2>/dev/null
exit "$result""#,
        shell_quote(path)
    );
    format!("exec sh -c {}", shell_quote(&script))
}

fn resolve_rollout_path(
    output: &str,
    session_id: &str,
) -> Result<Option<String>, AgentSessionError> {
    let paths = output
        .lines()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>();
    if paths.is_empty() {
        return Ok(None);
    }

    // Codex keeps the thread ID stable across thread/revert, but writes the
    // replacement as `<thread-id>_<rollout-id>`. Mirror Codex's filesystem
    // fallback: select the newest filename timestamp and use the rollout UUID
    // as a deterministic tie-breaker for files created in the same second.
    let expected_thread = parse_uuid_bytes(session_id).ok_or_else(|| {
        AgentSessionError::InvalidSession("Codex session ID must be a UUID".to_owned())
    })?;
    let mut newest: Option<(NaiveDateTime, [u8; 16], &str)> = None;
    for path in paths {
        let Some((timestamp, thread_id, rollout_id)) = parse_rollout_filename(path) else {
            continue;
        };
        if thread_id != expected_thread {
            continue;
        }
        let replace = newest
            .as_ref()
            .is_none_or(|(current_timestamp, current_rollout, _)| {
                timestamp > *current_timestamp
                    || (timestamp == *current_timestamp && rollout_id > *current_rollout)
            });
        if replace {
            newest = Some((timestamp, rollout_id, path));
        }
    }

    newest
        .map(|(_, _, path)| Some(path.to_owned()))
        .ok_or_else(|| {
            AgentSessionError::SourceUnavailable(
                "Codex returned no valid rollout path for the session ID".to_owned(),
            )
        })
}

fn parse_rollout_filename(path: &str) -> Option<(NaiveDateTime, [u8; 16], [u8; 16])> {
    let name = path.rsplit('/').next()?;
    let core = name.strip_prefix("rollout-")?.strip_suffix(".jsonl")?;
    let timestamp = core.get(..19)?;
    if core.get(19..20)? != "-" {
        return None;
    }
    let timestamp = NaiveDateTime::parse_from_str(timestamp, "%Y-%m-%dT%H-%M-%S").ok()?;
    let ids = core.get(20..)?;
    let (thread_id, rollout_id) = ids.split_once('_').unwrap_or((ids, ids));
    Some((
        timestamp,
        parse_uuid_bytes(thread_id)?,
        parse_uuid_bytes(rollout_id)?,
    ))
}

fn parse_uuid_bytes(value: &str) -> Option<[u8; 16]> {
    if value.len() != 36 {
        return None;
    }
    let mut bytes = [0_u8; 16];
    let mut nibble_index = 0_usize;
    for (index, character) in value.bytes().enumerate() {
        if matches!(index, 8 | 13 | 18 | 23) {
            if character != b'-' {
                return None;
            }
            continue;
        }
        let nibble = match character {
            b'0'..=b'9' => character - b'0',
            b'a'..=b'f' => character - b'a' + 10,
            b'A'..=b'F' => character - b'A' + 10,
            _ => return None,
        };
        let byte = bytes.get_mut(nibble_index / 2)?;
        if nibble_index.is_multiple_of(2) {
            *byte = nibble << 4;
        } else {
            *byte |= nibble;
        }
        nibble_index += 1;
    }
    (nibble_index == 32).then_some(bytes)
}

fn file_metadata_command(path: &str) -> String {
    let path = shell_quote(path);
    format!("stat -c '%d:%i %s' {path} 2>/dev/null || stat -f '%d:%i %z' {path}")
}

fn file_source_poll_command(path: &str, rollout_session_id: Option<&str>) -> String {
    let metadata = file_metadata_command(path);
    match rollout_session_id {
        // SSH parses this in the user's shell. Parenthesized grouping is a
        // command substitution in Fish. Both POSIX shells and Fish evaluate
        // &&/|| left-to-right, so discovery runs only if either stat succeeds.
        // Keep one SSH exec per poll and Claude's stat-only behavior.
        Some(session_id) => format!("{metadata} && {}", codex_rollout_find_command(session_id)),
        None => metadata,
    }
}

struct FileSourceMetadata {
    file_id: String,
    size: u64,
    rollout_path: Option<String>,
    codex_title: Option<codex_title::CodexTitleMetadata>,
}

impl FileSourceMetadata {
    fn changed(&self, path: &str, file_id: &str, previous_size: u64, received: u64) -> bool {
        self.rollout_path.as_deref().is_some_and(|new| new != path)
            || self.file_changed(file_id, previous_size, received)
    }

    fn file_changed(&self, file_id: &str, previous_size: u64, received: u64) -> bool {
        self.file_id != file_id || self.size < previous_size || self.size < received
    }
}

fn parse_file_source_poll(
    output: &str,
    rollout_session_id: Option<&str>,
) -> Result<FileSourceMetadata, AgentSessionError> {
    let (output, codex_title) = rollout_session_id.map_or((output, None), |session_id| {
        codex_title::split_output(output, session_id)
    });
    let (metadata, paths) = if rollout_session_id.is_some() {
        output.split_once('\n').unwrap_or((output, ""))
    } else {
        (output, "")
    };
    let (file_id, size) = parse_metadata(metadata)?;
    let rollout_path = rollout_session_id
        .map(|session_id| resolve_rollout_path(paths, session_id))
        .transpose()?
        .flatten();
    Ok(FileSourceMetadata {
        file_id,
        size,
        rollout_path,
        codex_title,
    })
}

fn parse_metadata(output: &str) -> Result<(String, u64), AgentSessionError> {
    let mut fields = output.split_whitespace();
    let file_id = fields.next().unwrap_or_default();
    let size = fields.next().and_then(|value| value.parse::<u64>().ok());
    let file_id_valid = file_id.split_once(':').is_some_and(|(device, inode)| {
        !device.is_empty()
            && !inode.is_empty()
            && device.chars().all(|value| value.is_ascii_digit())
            && inode.chars().all(|value| value.is_ascii_digit())
    });
    if !file_id_valid || fields.next().is_some() {
        return Err(AgentSessionError::SourceUnavailable(
            "Invalid transcript file metadata".to_owned(),
        ));
    }
    let size = size.ok_or_else(|| {
        AgentSessionError::SourceUnavailable("Invalid transcript file metadata".to_owned())
    })?;
    Ok((file_id.to_owned(), size))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fmt::Write as _;

    pub(super) const SESSION: &str = "11111111-1111-4111-8111-111111111111";

    #[test]
    fn transcript_status_reads_do_not_allocate() {
        fn assert_status(core: &AgentSessionCore, expected: AgentTranscriptStatus) {
            let (status, _, allocations, bytes) =
                crate::test_allocations::measured(|| std::hint::black_box(core).status());
            assert_eq!(status, expected, "{:?}", core.kind());
            assert_eq!(status, core.state().status);
            assert_eq!((allocations, bytes), (0, 0), "{:?}", core.kind());
        }

        for (mut core, fixture) in [
            (
                AgentSessionCore::Claude(Box::new(ClaudeSessionCore::new(SESSION))),
                &include_bytes!(
                    "../../../../crates/agent-transcript-core/tests/fixtures/claude/main.jsonl"
                )[..],
            ),
            (
                AgentSessionCore::Codex(Box::new(CodexSessionCore::new("thread-current"))),
                &include_bytes!(
                    "../../../../crates/agent-transcript-core/tests/fixtures/codex/paginated-rollout.jsonl"
                )[..],
            ),
            (
                AgentSessionCore::OpenCode(Box::new(OpenCodeSessionCore::new(SESSION))),
                &[][..],
            ),
        ] {
            assert_status(&core, AgentTranscriptStatus::Loading);
            core.mark_unavailable_update("missing source");
            assert_status(&core, AgentTranscriptStatus::Unavailable);
            core.mark_stale_update("offline");
            assert_status(&core, AgentTranscriptStatus::Error);
            core.mark_restarting_update("retrying");
            assert_status(&core, AgentTranscriptStatus::Loading);

            if let Some(file) = core.file() {
                let binding =
                    file.bind_source("/transcript".into(), "1:2".into(), fixture.len() as u64);
                file.ingest(binding.source_generation, fixture).unwrap();
                file.mark_live_update();
            } else if let AgentSessionCore::OpenCode(core) = &mut core {
                let export = serde_json::json!({
                    "info": { "id": SESSION },
                    "messages": [{
                        "info": { "id": "user", "role": "user" },
                        "parts": [{ "id": "text", "type": "text", "text": "Hello" }]
                    }]
                });
                core.bootstrap(1, &export.to_string()).unwrap();
                core.mark_live_update();
            }
            let snapshot = core.state();
            assert!(!snapshot.messages.is_empty());
            assert!(!snapshot.turns.is_empty());
            assert_status(&core, AgentTranscriptStatus::Live);
            core.mark_stale_update("offline");
            assert_status(&core, AgentTranscriptStatus::Stale);
            core.close_update();
            assert_status(&core, AgentTranscriptStatus::Closed);
        }
    }

    pub(super) fn test_manager(runtime_id: &str) -> AgentSessionManager {
        AgentSessionManager::new(
            runtime_id.to_owned(),
            1,
            HerdrConnection::new(runtime_id.to_owned(), String::new(), None, None, true),
        )
    }

    #[test]
    fn late_codex_title_reads_cannot_update_rebound_or_unloaded_conversations() {
        let manager = test_manager("title-host");
        manager.inner.state.lock().connected = true;
        let first = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        let epoch = manager.inner.state.lock().sessions[&first.transcript_key].operation_epoch;
        manager.update_codex_title(
            &first.transcript_key,
            epoch,
            &first.session_id,
            Some("First title"),
        );
        assert_eq!(
            manager
                .state(&first.transcript_key)
                .unwrap()
                .info
                .unwrap()
                .title
                .as_deref(),
            Some("First title")
        );
        manager.update_codex_title(
            &first.transcript_key,
            epoch + 1,
            &first.session_id,
            Some("Stale operation"),
        );
        assert_eq!(
            manager
                .state(&first.transcript_key)
                .unwrap()
                .info
                .unwrap()
                .title
                .as_deref(),
            Some("First title")
        );
        let next_id = "22222222-2222-4222-8222-222222222222";
        let second = manager
            .bind_codex("terminal".into(), next_id.into())
            .unwrap();
        manager.update_codex_title(
            &first.transcript_key,
            epoch,
            &first.session_id,
            Some("Late first title"),
        );
        assert_eq!(
            manager
                .state(&second.transcript_key)
                .unwrap()
                .info
                .unwrap()
                .title,
            None
        );
        manager.close_terminal(&"terminal".into());
        manager.update_codex_title(
            &first.transcript_key,
            epoch,
            &first.session_id,
            Some("Detached title"),
        );
        assert!(manager.state(&first.transcript_key).is_none());
        assert!(manager.state(&second.transcript_key).is_none());
    }

    #[test]
    fn chat_search_reads_native_history_reconciles_replacements_and_rejects_detachment() {
        let manager = test_manager("search-host");
        let binding = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        let index =
            crate::ChatSearchIndex::for_live(manager.clone(), binding.transcript_key.clone());
        let replace = |file: &str, prompt: &str| {
            let lines = format!(
                "{}\n{}\n",
                serde_json::json!({"type":"session_meta","payload":{}}),
                serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":prompt}}),
            );
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
            let AgentSessionCore::Codex(core) = &mut session.core else {
                panic!("expected Codex core");
            };
            let source = core.bind_source("/rollout".into(), file.into(), lines.len() as u64);
            core.ingest(source.source_generation, lines.as_bytes())
                .unwrap();
            drop(state);
        };
        replace("1:2", "native needle");
        let results =
            futures::executor::block_on(index.clone().search("needle".into(), None)).unwrap();
        assert_eq!(results.matches.len(), 1);
        let revision = manager.state(&binding.transcript_key).unwrap().revision;
        assert!(
            manager
                .search_snapshot(&binding.transcript_key, Some(revision))
                .unwrap()
                .is_none()
        );
        replace("1:3", "replacement prompt");
        let results =
            futures::executor::block_on(index.clone().search("needle".into(), None)).unwrap();
        assert!(results.matches.is_empty());
        let results =
            futures::executor::block_on(index.clone().search("replacement".into(), None)).unwrap();
        assert_eq!(results.matches.len(), 1);
        manager.detach_terminal(&"terminal".into()).unwrap();
        assert!(matches!(
            futures::executor::block_on(index.search("replacement".into(), None)),
            Err(AgentSessionError::SessionClosed(_))
        ));
    }

    fn persisted_test_manager(runtime_id: &str) -> (tempfile::TempDir, AgentSessionManager) {
        let directory = tempfile::tempdir().unwrap();
        let mut manager = test_manager(runtime_id);
        let database =
            TranscriptDatabase::open(directory.path().join("conversations.db"), Vec::new())
                .unwrap();
        database.activate(runtime_id.to_owned(), 1);
        Arc::get_mut(&mut manager.inner).unwrap().database = Some(database);
        (directory, manager)
    }

    #[test]
    fn native_chat_rows_follow_deltas_rebind_dispose_and_restore_offline() {
        use crate::{AgentChatRowPatch, AgentChatRows};
        let (_directory, manager) = persisted_test_manager("row-owner-test");
        let binding = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        let (database, identity) = {
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
            let AgentSessionCore::Codex(core) = &mut session.core else {
                panic!("expected Codex");
            };
            let lines = concat!(
                "{\"type\":\"session_meta\",\"payload\":{}}\n",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"Initial prompt\"}}\n"
            );
            let source = core.bind_source("/rollout".into(), "1:2".into(), lines.len() as u64);
            core.ingest(source.source_generation, lines.as_bytes())
                .unwrap();
            drop(state);
            (
                manager.inner.database.clone().unwrap(),
                TranscriptIdentity {
                    namespace: "row-owner-test".into(),
                    agent: AgentTranscriptKind::Codex,
                    session_id: SESSION.into(),
                },
            )
        };
        let owner = AgentChatRows::for_live(manager.clone(), binding.transcript_key.clone());
        let initial = futures::executor::block_on(owner.clone().poll(0, 0, false, vec![])).unwrap();
        assert!(
            matches!(&initial.patches[..], [AgentChatRowPatch::Reset { rows }] if rows.len() == 2)
        );
        let (epoch, delta, blob) = {
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
            let AgentSessionCore::Codex(core) = &mut session.core else {
                panic!("expected Codex");
            };
            let line = "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"Next prompt\"}}\n";
            let update = core
                .ingest(core.source_generation(), line.as_bytes())
                .unwrap()
                .update
                .unwrap();
            let emission = (session.operation_epoch, update, core.cache_blob().unwrap());
            drop(state);
            emission
        };
        let revision = delta.revision;
        emit(&manager.inner, binding.transcript_key.clone(), epoch, delta);
        let appended = futures::executor::block_on(owner.clone().poll(
            initial.revision,
            revision,
            false,
            vec![],
        ))
        .unwrap();
        assert!(
            appended
                .patches
                .iter()
                .all(|patch| matches!(patch, AgentChatRowPatch::Splice { .. }))
        );
        assert!(!appended.patches.is_empty());
        owner.dispose();
        assert!(
            !manager
                .inner
                .rows
                .lock()
                .contains_key(&binding.transcript_key)
        );
        assert!(
            futures::executor::block_on(owner.poll(appended.revision, revision, false, vec![]))
                .is_err()
        );
        let replacement = AgentChatRows::for_live(manager.clone(), binding.transcript_key.clone());
        let reopened =
            futures::executor::block_on(replacement.clone().poll(0, revision, false, vec![]))
                .unwrap();
        emit(
            &manager.inner,
            binding.transcript_key,
            epoch + 1,
            AgentTranscriptUpdate::reset(AgentTranscriptState::empty(
                SESSION.into(),
                AgentTranscriptKind::Codex,
            )),
        );
        let stale = futures::executor::block_on(replacement.clone().poll(
            reopened.revision,
            revision,
            false,
            vec![],
        ))
        .unwrap();
        assert!(stale.patches.is_empty());
        replacement.dispose();
        let (done, saved) = std::sync::mpsc::channel();
        database
            .save(identity.clone(), 1, blob, move |result| {
                done.send(result).unwrap();
            })
            .unwrap();
        assert!(saved.recv().unwrap().unwrap());
        manager.detach_terminal(&"terminal".into()).unwrap();
        let offline = AgentChatRows::for_checkpoint(database, identity);
        let restored =
            futures::executor::block_on(offline.clone().poll(0, 0, false, vec![])).unwrap();
        assert_eq!(restored.patches, reopened.patches);
        offline.dispose();
    }

    #[test]
    fn idle_transcripts_drain_late_writes_and_use_slow_fallback() {
        let now = Instant::now();
        let mut activity = TranscriptActivity::new(true, false);
        activity.set_active(false, now);
        assert!(!activity.pause_if_quiet(now + TRANSCRIPT_DRAIN_DELAY / 2));
        let late_write = now + TRANSCRIPT_DRAIN_DELAY / 2;
        activity.touch(late_write);
        // Repeated idle snapshots must not keep extending the drain period.
        activity.set_active(false, late_write + TRANSCRIPT_DRAIN_DELAY / 2);
        assert!(!activity.pause_if_quiet(now + TRANSCRIPT_DRAIN_DELAY));
        assert!(activity.pause_if_quiet(late_write + TRANSCRIPT_DRAIN_DELAY));
        for normal in [FILE_SOURCE_POLL_DELAY, OPENCODE_POLL_DELAY] {
            assert_eq!(activity.poll_delay(normal), IDLE_TRANSCRIPT_POLL_DELAY);
        }
        assert!(activity.set_active(true, late_write + TRANSCRIPT_DRAIN_DELAY));
        assert!(!activity.pause_if_quiet(now + IDLE_TRANSCRIPT_POLL_DELAY));
        assert_eq!(
            activity.poll_delay(FILE_SOURCE_POLL_DELAY),
            FILE_SOURCE_POLL_DELAY
        );
    }

    #[test]
    fn shared_transcripts_poll_if_any_terminal_is_working_or_unknown() {
        let terminals = HashSet::from(["one".into(), "two".into()]);
        for idle in [
            HerdrAgentStatus::Idle,
            HerdrAgentStatus::Done,
            HerdrAgentStatus::Blocked,
        ] {
            let mut statuses = HashMap::from([("one".into(), idle), ("two".into(), idle)]);
            assert!(!transcript_active(&terminals, &statuses));
            statuses.insert("two".into(), HerdrAgentStatus::Working);
            assert!(transcript_active(&terminals, &statuses));
            statuses.insert("two".into(), HerdrAgentStatus::Unknown);
            assert!(transcript_active(&terminals, &statuses));
            statuses.remove("two");
            assert!(transcript_active(&terminals, &statuses));
        }
    }

    #[test]
    fn idle_opencode_fallback_stays_slow_until_content_changes() {
        for protocol in [OpenCodeProtocol::V1, OpenCodeProtocol::V2] {
            let manager = test_manager("idle-opencode");
            manager.inner.state.lock().connected = true;
            manager.update_agent_statuses(
                HashMap::from([("terminal".into(), HerdrAgentStatus::Idle)]),
                1,
            );
            let binding = manager
                .bind_opencode("terminal".into(), "ses_idle".into())
                .unwrap();
            let epoch =
                manager.inner.state.lock().sessions[&binding.transcript_key].operation_epoch;
            let apply = |text: &str| {
                match protocol {
                    OpenCodeProtocol::V1 => manager.finish_opencode_sync(&binding.transcript_key, epoch,
                        OpenCodeSync::Export { cursor: 1, payload: &serde_json::json!({
                            "info":{"id":"ses_idle"},
                            "messages":[{"info":{"id":"msg_user", "sessionID":"ses_idle", "role":"user"},
                                "parts":[{"id":"part_user", "type":"text", "text":text}]}]
                        }).to_string() }),
                    OpenCodeProtocol::V2 => manager.finish_opencode_sync(&binding.transcript_key, epoch,
                        OpenCodeSync::V2(OpenCodeV2Sync::Full { snapshot: OpenCodeV2Snapshot {
                            info: serde_json::json!({"id":"ses_idle"}),
                            messages: vec![serde_json::json!({"id":"msg_user", "type":"user", "text":text})],
                        }, sequence: None })),
                }.unwrap();
            };
            apply("hello");
            let quiet_since = Instant::now().checked_sub(TRANSCRIPT_DRAIN_DELAY).unwrap();
            {
                let mut state = manager.inner.state.lock();
                let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
                session.activity.quiet_since = quiet_since;
                assert!(session.activity.pause_if_quiet(Instant::now()));
                drop(state);
            }
            apply("hello");
            {
                let state = manager.inner.state.lock();
                let activity = &state.sessions[&binding.transcript_key].activity;
                assert!(
                    activity.paused,
                    "{protocol:?}: unchanged fallback stays paused"
                );
                assert_eq!(activity.quiet_since, quiet_since);
                assert_eq!(
                    activity.poll_delay(OPENCODE_POLL_DELAY),
                    IDLE_TRANSCRIPT_POLL_DELAY
                );
                drop(state);
            }
            apply("updated from another client");
            {
                let state = manager.inner.state.lock();
                let session = &state.sessions[&binding.transcript_key];
                assert!(!session.activity.paused);
                assert_eq!(
                    session.activity.poll_delay(OPENCODE_POLL_DELAY),
                    OPENCODE_POLL_DELAY
                );
                assert_eq!(session.core.state().messages.len(), 1);
                drop(state);
            }
            manager.disconnected(false, "test finished");
        }
    }

    #[test]
    fn idle_file_pause_preserves_history_and_replays_partial_record_on_resume() {
        let (manager, binding, epoch) = discovery_fixture();
        discovered_history(&manager, &binding.transcript_key, epoch);
        let line = format!(
            "{}\n",
            serde_json::json!({
                "type":"event_msg", "payload":{"type":"user_message", "message":"late reply"}
            })
        );
        let (context, complete_offset) = {
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
            let offset = session.core.file().unwrap().received_offset();
            let result = (session.stream_context.unwrap(), offset);
            drop(state);
            result
        };
        let partial = line.as_bytes()[..line.len() / 2].to_vec();
        stream_data(context, partial.clone());
        let before = manager.state(&binding.transcript_key).unwrap();
        let now = Instant::now();
        {
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
            session.activity.set_active(false, now);
            session.pause_file_if_quiet(
                complete_offset + line.len() as u64,
                now + TRANSCRIPT_DRAIN_DELAY,
            );
            assert!(
                !session.activity.paused,
                "unreceived bytes prevent closing tail"
            );
            session.pause_file_if_quiet(
                complete_offset + partial.len() as u64,
                now + TRANSCRIPT_DRAIN_DELAY,
            );
            assert!(session.activity.paused);
            assert!(session.stream_context.is_none());
            drop(state);
        }
        assert!(!streams().read().contains_key(&context));
        stream_data(context, line.as_bytes().to_vec());
        // Also reject a close callback that already copied the old context.
        manager.fail_session_inner(
            binding.transcript_key.clone(),
            epoch,
            "closed for idle".into(),
            SessionFailureKind::Transient,
            Some(context),
        );
        assert_eq!(manager.state(&binding.transcript_key).unwrap(), before);
        let reopened = manager
            .bind_discovered_file(
                &binding.transcript_key,
                epoch,
                "/rollout",
                "1:2",
                complete_offset + line.len() as u64,
            )
            .unwrap();
        assert_eq!(reopened.1, complete_offset);
        assert!(
            reopened.2.is_none(),
            "append resumes without resetting history"
        );
        stream_data(reopened.0, line.into_bytes());
        let after = manager.state(&binding.transcript_key).unwrap();
        assert_eq!(after.messages.len(), before.messages.len() + 1);
        assert_eq!(after.status, AgentTranscriptStatus::Live);
        manager.disconnected(false, "test finished");
    }

    #[test]
    fn idle_pause_waits_for_initial_history() {
        let (manager, binding, epoch) = discovery_fixture();
        let opened = manager
            .bind_discovered_file(&binding.transcript_key, epoch, "/rollout", "1:2", 100)
            .unwrap();
        let now = Instant::now();
        {
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
            session.activity.set_active(false, now);
            session.pause_file_if_quiet(0, now + TRANSCRIPT_DRAIN_DELAY);
            assert!(!session.activity.paused);
            assert_eq!(session.stream_context, Some(opened.0));
            drop(state);
        }
        manager.disconnected(false, "test finished");
    }

    #[test]
    fn working_status_input_and_explicit_open_wake_idle_sessions() {
        for trigger in ["working", "input", "open", "unknown"] {
            let (manager, binding, epoch) = discovery_fixture();
            discovered_history(&manager, &binding.transcript_key, epoch);
            manager.update_agent_statuses(
                HashMap::from([("terminal".into(), HerdrAgentStatus::Idle)]),
                2,
            );
            let now = Instant::now();
            {
                let mut state = manager.inner.state.lock();
                let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
                let size = session.core.file().unwrap().received_offset();
                session.pause_file_if_quiet(size, now + TRANSCRIPT_DRAIN_DELAY);
                assert!(session.activity.paused);
                drop(state);
            }
            // An older status snapshot must neither wake nor change the policy.
            manager.update_agent_statuses(HashMap::new(), 1);
            assert!(
                manager.inner.state.lock().sessions[&binding.transcript_key]
                    .activity
                    .paused
            );
            match trigger {
                "working" => manager.update_agent_statuses(
                    HashMap::from([("terminal".into(), HerdrAgentStatus::Working)]),
                    3,
                ),
                "unknown" => manager.update_agent_statuses(HashMap::new(), 3),
                "input" => manager.wake_pane(binding.pane_id.as_str()),
                "open" => {
                    manager
                        .start_restored(&binding.binding_token, None)
                        .unwrap();
                }
                _ => unreachable!(),
            }
            {
                let state = manager.inner.state.lock();
                let session = &state.sessions[&binding.transcript_key];
                assert!(!session.activity.paused, "{trigger}");
                assert_ne!(
                    session.operation_epoch, epoch,
                    "{trigger} replaces sleeping operations"
                );
                drop(state);
            }
            manager.disconnected(false, "test finished");
        }
    }

    #[test]
    fn working_status_retries_an_exhausted_rollout_discovery() {
        let (manager, binding, epoch) = discovery_fixture();
        manager.update_agent_statuses(
            HashMap::from([("terminal".into(), HerdrAgentStatus::Idle)]),
            1,
        );
        {
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
            session.discovery_retries = CODEX_DISCOVERY_RETRY_DELAYS.len();
            drop(state);
        }
        missing_rollout(&manager, &binding.transcript_key, epoch);
        assert_eq!(
            manager.state(&binding.transcript_key).unwrap().status,
            AgentTranscriptStatus::Unavailable
        );
        manager.update_agent_statuses(
            HashMap::from([("terminal".into(), HerdrAgentStatus::Working)]),
            2,
        );
        {
            let state = manager.inner.state.lock();
            let session = &state.sessions[&binding.transcript_key];
            assert_ne!(session.operation_epoch, epoch);
            assert_eq!(session.discovery_retries, 0);
            drop(state);
        }
        manager.disconnected(false, "test finished");
    }

    #[test]
    fn opencode_versions_select_separate_transports() {
        for version in ["1.18.31\n", "v1.2.0", "opencode v1.2.0"] {
            assert_eq!(
                parse_opencode_protocol(version).unwrap(),
                OpenCodeProtocol::V1
            );
        }
        for version in ["2.0.19\n", "v2.0.0-beta.1", "opencode v2.0.29+042d083\n"] {
            assert_eq!(
                parse_opencode_protocol(version).unwrap(),
                OpenCodeProtocol::V2
            );
        }
        assert!(parse_opencode_protocol("3.0.0").is_err());
        assert!(parse_opencode_protocol("opencode v3.0.0").is_err());
        assert!(parse_opencode_protocol("other v2.0.29").is_err());
        assert!(parse_opencode_protocol("command not found").is_err());
    }

    #[test]
    fn opencode_v2_pagination_reads_all_pages_and_encodes_opaque_cursors() {
        let cursor = "opaque/+?&'$(false)";
        let mut responses = [
            serde_json::json!({ "data": { "id": "ses_v2" } }),
            serde_json::json!({ "data": [{ "id": "msg_one", "type": "user", "text": "hello" }], "cursor": { "next": cursor } }),
            serde_json::json!({ "data": [{ "id": "msg_two", "type": "assistant", "content": [] }], "cursor": { "next": "last" } }),
            serde_json::json!({ "data": [], "cursor": {} }),
        ].into_iter();
        let mut commands = Vec::new();
        let snapshot =
            futures::executor::block_on(fetch_opencode_v2_snapshot("ses_v2", |command| {
                commands.push(command);
                std::future::ready(Ok(responses.next().unwrap().to_string()))
            }))
            .unwrap();
        assert_eq!(snapshot.messages.len(), 2);
        assert_eq!(commands.len(), 4);
        let request = |command: &str| {
            let argv = shlex::split(command).unwrap();
            url::Url::parse(&format!("http://localhost{}", argv.last().unwrap())).unwrap()
        };
        let first = request(&commands[1]);
        assert_eq!(first.path(), "/api/session/ses_v2/message");
        assert_eq!(
            first
                .query_pairs()
                .collect::<HashMap<_, _>>()
                .get("order")
                .unwrap(),
            "asc"
        );
        let second = request(&commands[2]);
        let query = second.query_pairs().collect::<HashMap<_, _>>();
        assert_eq!(query.get("cursor").unwrap(), cursor);
        assert!(!query.contains_key("order"));
        assert_eq!(query.get("limit").unwrap(), "200");
    }

    #[test]
    fn opencode_v2_pagination_rejects_cycles_and_incomplete_reads() {
        for fail_read in [false, true] {
            let mut calls = 0;
            let result = futures::executor::block_on(fetch_opencode_v2_snapshot("ses_v2", |_| {
                calls += 1;
                std::future::ready(if calls == 1 {
                    Ok(serde_json::json!({ "data": { "id": "ses_v2" } }).to_string())
                } else if fail_read && calls == 3 {
                    Err(AgentSessionError::ReadFailed("SSH disconnected".into()))
                } else {
                    Ok(serde_json::json!({ "data": [{ "id": "msg_one" }], "cursor": { "next": "same" } }).to_string())
                })
            }));
            assert!(result.is_err());
            assert_eq!(calls, 3);
        }
    }

    #[test]
    fn opencode_v2_sync_becomes_live_and_checkpoints_without_rewriting_unchanged_history() {
        let manager = test_manager("v2-sync");
        manager.inner.state.lock().connected = true;
        let binding = manager
            .bind_opencode("terminal".into(), "ses_v2".into())
            .unwrap();
        let epoch = manager.inner.state.lock().sessions[&binding.transcript_key].operation_epoch;
        let snapshot = || OpenCodeV2Snapshot {
            info: serde_json::json!({ "id": "ses_v2" }),
            messages: vec![
                serde_json::json!({ "id": "msg_user", "type": "user", "text": "Hello" }),
            ],
        };
        manager
            .finish_opencode_sync(
                &binding.transcript_key,
                epoch,
                OpenCodeSync::V2(OpenCodeV2Sync::Full {
                    snapshot: snapshot(),
                    sequence: None,
                }),
            )
            .unwrap();
        let state = manager.state(&binding.transcript_key).unwrap();
        assert_eq!(state.status, AgentTranscriptStatus::Live);
        assert_eq!(state.messages.len(), 1);
        let token = manager
            .inner
            .state
            .lock()
            .checkpoints
            .keys()
            .next()
            .unwrap()
            .clone();
        assert!(manager.confirm_cache(&token));
        manager
            .finish_opencode_sync(
                &binding.transcript_key,
                epoch,
                OpenCodeSync::V2(OpenCodeV2Sync::Full {
                    snapshot: snapshot(),
                    sequence: None,
                }),
            )
            .unwrap();
        assert_eq!(manager.state(&binding.transcript_key).unwrap(), state);
        assert!(manager.inner.state.lock().checkpoints.is_empty());
        assert!(
            manager
                .finish_opencode_sync(
                    &binding.transcript_key,
                    epoch + 1,
                    OpenCodeSync::V2(OpenCodeV2Sync::Full {
                        snapshot: snapshot(),
                        sequence: None
                    })
                )
                .is_err()
        );
    }

    #[test]
    fn saved_transcripts_open_without_a_host_runtime_and_validate_identity() {
        let codex_lines = [
            serde_json::json!({"type":"session_meta","payload":{}}),
            serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":"hello"}}),
        ]
        .into_iter()
        .fold(String::new(), |mut lines, line| {
            writeln!(lines, "{line}").unwrap();
            lines
        });
        let mut codex = CodexSessionCore::new(SESSION);
        let source = codex.bind_source("/rollout".into(), "1:2".into(), codex_lines.len() as u64);
        codex
            .ingest(source.source_generation, codex_lines.as_bytes())
            .unwrap();
        let blob = codex.cache_blob().unwrap();
        let saved = decode_cached_agent_transcript(
            AgentTranscriptKind::Codex,
            SESSION.into(),
            blob.clone(),
        )
        .unwrap();
        assert_eq!(saved.status, AgentTranscriptStatus::Stale);
        assert!(!saved.messages.is_empty());
        assert!(matches!(
            decode_cached_agent_transcript(AgentTranscriptKind::Codex, "other".into(), blob),
            Err(AgentSessionError::CorruptedCache(_))
        ));

        let mut opencode = OpenCodeSessionCore::new("ses_saved");
        opencode
            .bootstrap(1, r#"{"info":{"id":"ses_saved"},"messages":[]}"#)
            .unwrap();
        let saved = decode_cached_agent_transcript(
            AgentTranscriptKind::OpenCode,
            "ses_saved".into(),
            opencode.cache_blob().unwrap(),
        )
        .unwrap();
        assert_eq!(saved.status, AgentTranscriptStatus::Stale);
    }

    #[test]
    fn validates_session_ids_before_building_remote_commands() {
        assert!(validate_codex_session_id(SESSION).is_ok());
        assert!(validate_codex_session_id(&format!("{SESSION}; uname -a")).is_err());
        assert!(validate_opencode_session_id("ses_abc123").is_ok());
        assert!(validate_opencode_session_id("ses_x'; DROP TABLE event;--").is_err());
    }

    #[test]
    fn claude_discovery_selects_newest_exact_session_and_rejects_unsafe_candidates() {
        let older = format!("/home/me/.claude/projects/old/{SESSION}.jsonl");
        let newer = format!("/home/me/.claude/projects/new/{SESSION}.jsonl");
        let listing =
            format!("1\t{older}\n2\t{newer}\n99\t/home/me/.claude/projects/x/other.jsonl\n");
        assert_eq!(
            resolve_claude_path(&listing, SESSION).unwrap(),
            Some(newer.clone())
        );
        let tied = format!("2\t{older}\n2\t{newer}\n");
        assert_eq!(resolve_claude_path(&tied, SESSION).unwrap(), Some(older));
        assert!(resolve_claude_path("", SESSION).unwrap().is_none());
        for path in [
            format!("/tmp/{SESSION}.jsonl"),
            format!("/home/me/.claude/projects/x/subagents/{SESSION}.jsonl"),
            format!("/home/me/.claude/projects/../{SESSION}.jsonl"),
        ] {
            assert!(resolve_claude_path(&format!("1\t{path}\n"), SESSION).is_err());
        }
        for id in ["../escape", "*", "$(uname)", "id'; echo oops", "a\nb"] {
            assert!(validate_claude_session_id(id).is_err());
        }
    }

    #[test]
    fn claude_find_and_metadata_commands_work_with_shell_metacharacters_in_paths() {
        let root = tempfile::tempdir().unwrap();
        let projects = root.path().join(".claude/projects");
        let project = projects.join("a 'quoted' $project");
        std::fs::create_dir_all(&project).unwrap();
        let path = project.join(format!("{SESSION}.jsonl"));
        std::fs::write(&path, b"{}\n").unwrap();
        let command = claude_transcript_find_command(SESSION).replace(
            "\"$HOME/.claude/projects\"",
            &shell_quote(projects.to_str().unwrap()),
        );
        let output = std::process::Command::new("sh")
            .args(["-c", &command])
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(
            resolve_claude_path(std::str::from_utf8(&output.stdout).unwrap(), SESSION).unwrap(),
            Some(path.to_str().unwrap().to_owned())
        );
        let output = std::process::Command::new("sh")
            .args(["-c", &file_metadata_command(path.to_str().unwrap())])
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(
            parse_metadata(std::str::from_utf8(&output.stdout).unwrap())
                .unwrap()
                .1,
            3
        );
    }

    #[test]
    fn claude_checkpoint_opens_offline_and_archives_from_the_same_pane() {
        let fixture = include_bytes!(
            "../../../../crates/agent-transcript-core/tests/fixtures/claude/main.jsonl"
        );
        let mut core = ClaudeSessionCore::new(SESSION);
        let binding = core.bind_source("/transcript".into(), "1:2".into(), fixture.len() as u64);
        core.ingest(binding.source_generation, fixture).unwrap();
        let blob = core.cache_blob().unwrap();
        let saved = decode_cached_agent_transcript(
            AgentTranscriptKind::Claude,
            SESSION.into(),
            blob.clone(),
        )
        .unwrap();
        assert_eq!(saved.agent, AgentTranscriptKind::Claude);
        assert_eq!(saved.status, AgentTranscriptStatus::Stale);
        assert_eq!(saved.messages.len(), 5);
        assert!(
            decode_cached_agent_transcript(AgentTranscriptKind::Codex, SESSION.into(), blob)
                .is_err()
        );
        let (_directory, manager) = persisted_test_manager("claude-cache");
        let identity = AuthoritativeAgentChatIdentity {
            terminal_id: "terminal".into(),
            pane_id: "pane".into(),
            agent: AgentTranscriptKind::Claude,
            session_id: SESSION.into(),
        };
        let binding = manager.bind_authoritative(identity).unwrap();
        {
            let mut state = manager.inner.state.lock();
            state
                .sessions
                .get_mut(&binding.transcript_key)
                .unwrap()
                .core = AgentSessionCore::Claude(Box::new(core));
        }
        manager.detach_terminal(&"terminal".into()).unwrap();
        assert_eq!(
            decode_cached_agent_transcript(
                AgentTranscriptKind::Claude,
                SESSION.into(),
                crate::runtime()
                    .unwrap()
                    .block_on(
                        manager
                            .inner
                            .database
                            .as_ref()
                            .unwrap()
                            .load(binding.transcript_key.into())
                    )
                    .unwrap()
                    .unwrap()
            )
            .unwrap()
            .messages,
            saved.messages
        );
    }

    #[test]
    fn rollout_resolution_accepts_an_ordinary_rollout() {
        let path = format!(
            "/home/me/.codex/sessions/2026/08/26/rollout-2026-08-26T10-20-30-{SESSION}.jsonl"
        );
        assert_eq!(
            resolve_rollout_path(&format!("{path}\n"), SESSION).unwrap(),
            Some(path)
        );
        assert!(resolve_rollout_path("/wrong.jsonl\n", SESSION).is_err());
        assert!(resolve_rollout_path("", SESSION).unwrap().is_none());
    }

    #[test]
    fn rollout_resolution_follows_the_newest_reverted_rollout() {
        let older = format!(
            "/home/me/.codex/sessions/2026/08/26/rollout-2026-08-26T10-20-30-{SESSION}.jsonl"
        );
        let rollout = "0198e6cc-9d62-7000-8000-000000000001";
        let newer = format!(
            "/home/me/.codex/sessions/2026/08/26/rollout-2026-08-26T10-21-30-{SESSION}_{rollout}.jsonl"
        );
        assert_eq!(
            resolve_rollout_path(&format!("{older}\n{newer}\n"), SESSION).unwrap(),
            Some(newer)
        );
    }

    fn run_file_source_poll(
        path: &std::path::Path,
        sessions: &std::path::Path,
    ) -> std::process::Output {
        let command = file_source_poll_command(path.to_str().unwrap(), Some(SESSION)).replace(
            "\"$HOME/.codex/sessions\"",
            &shell_quote(sessions.to_str().unwrap()),
        );
        // Exercise the actual SSH command under another login shell too,
        // e.g. WHIP_TEST_REMOTE_SHELL=fish; CI defaults to POSIX sh.
        let shell = std::env::var_os("WHIP_TEST_REMOTE_SHELL").unwrap_or_else(|| "sh".into());
        std::process::Command::new(shell)
            .args(["-c", &command])
            .output()
            .unwrap()
    }

    #[test]
    fn file_source_poll_does_not_discover_rollouts_when_stat_fails() {
        let root = tempfile::tempdir().unwrap();
        let sibling = root
            .path()
            .join(format!("rollout-2026-08-26T10-20-30-{SESSION}.jsonl"));
        std::fs::write(&sibling, b"{}\n").unwrap();
        let output = run_file_source_poll(&root.path().join("missing.jsonl"), root.path());
        assert!(!output.status.success(), "{output:?}");
        // A successful find would print this existing sibling despite failed stat.
        assert!(!String::from_utf8_lossy(&output.stdout).contains(sibling.to_str().unwrap()));
    }

    fn assert_live_codex_switches_to_reverted_rollout(timestamp: &str, rollout_id: &str) {
        use std::io::Write as _;

        let root = tempfile::tempdir().unwrap();
        let sessions = root.path().join(".codex/sessions");
        let directory = sessions.join("a 'quoted' $directory");
        std::fs::create_dir_all(&directory).unwrap();
        let ordinary = directory.join(format!("rollout-2026-08-26T10-20-30-{SESSION}.jsonl"));
        let reverted = directory.join(format!("rollout-{timestamp}-{SESSION}_{rollout_id}.jsonl"));
        let original_bytes = include_str!(
            "../../../../crates/agent-transcript-core/tests/fixtures/codex/paginated-rollout.jsonl"
        )
        .replace("thread-current", SESSION);
        let reverted_bytes = original_bytes
            .lines()
            .take(15)
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        std::fs::write(&ordinary, &reverted_bytes).unwrap();

        // Run the same combined command and change detection as the live
        // monitor, against real files rather than mocked discovery output.
        let poll = |path: &std::path::Path| {
            let output = run_file_source_poll(path, &sessions);
            assert!(output.status.success(), "{output:?}");
            parse_file_source_poll(std::str::from_utf8(&output.stdout).unwrap(), Some(SESSION))
                .unwrap()
        };
        let original = poll(&ordinary);
        assert_eq!(original.rollout_path.as_deref(), ordinary.to_str());
        let mut core = CodexSessionCore::new(SESSION);
        let binding = core.bind_source(
            original.rollout_path.clone().unwrap(),
            original.file_id.clone(),
            original.size,
        );
        core.ingest(binding.source_generation, reverted_bytes.as_bytes())
            .unwrap();
        let retained = core.state();
        assert_eq!(retained.turns.len(), 1);
        let unchanged = poll(&ordinary);
        assert!(!unchanged.changed(
            ordinary.to_str().unwrap(),
            &original.file_id,
            original.size,
            core.received_offset(),
        ));

        let appended_bytes = &original_bytes.as_bytes()[reverted_bytes.len()..];
        std::fs::OpenOptions::new()
            .append(true)
            .open(&ordinary)
            .unwrap()
            .write_all(appended_bytes)
            .unwrap();
        let appended = poll(&ordinary);
        assert!(appended.size > original.size);
        assert!(!appended.changed(
            ordinary.to_str().unwrap(),
            &original.file_id,
            original.size,
            core.received_offset(),
        ));
        core.ingest(binding.source_generation, appended_bytes)
            .unwrap();
        assert_eq!(core.state().turns.len(), 3);
        let original = appended;

        // The old file is still intact: identity and size alone cannot detect
        // the revert. Only the newly selected rollout triggers invalidation.
        std::fs::write(&reverted, &reverted_bytes).unwrap();
        let changed = poll(&ordinary);
        assert_eq!(changed.file_id, original.file_id);
        assert_eq!(changed.size, original.size);
        assert_eq!(std::fs::read_to_string(&ordinary).unwrap(), original_bytes);
        assert_eq!(changed.rollout_path.as_deref(), reverted.to_str());
        assert!(changed.changed(
            ordinary.to_str().unwrap(),
            &original.file_id,
            original.size,
            core.received_offset(),
        ));
        assert!(!changed.file_changed(&original.file_id, original.size, core.received_offset()));
        assert_eq!(core.rollout_path(), ordinary.to_str());

        let replacement = poll(&reverted);
        let rebound = core.bind_source(
            replacement.rollout_path.unwrap(),
            replacement.file_id,
            replacement.size,
        );
        assert!(rebound.rebuilt);
        assert_eq!(rebound.start_offset, 0);
        let reset = AgentTranscriptUpdate::reset(core.state());
        assert!(matches!(
            &reset.deltas[..],
            [AgentTranscriptDelta::Reset { state }] if state.messages.is_empty() && state.turns.is_empty()
        ));
        core.ingest(rebound.source_generation, reverted_bytes.as_bytes())
            .unwrap();
        let state = core.state();
        assert_eq!(state.status, AgentTranscriptStatus::Live);
        assert_eq!(state.turns.len(), 1);
        assert_eq!(state.turns[0].id, "turn-current-1");
        assert_eq!(state.messages, retained.messages);
        assert_eq!(state.turns, retained.turns);
        assert!(!state.messages.iter().any(|message| {
            matches!(
                message.id.as_str(),
                "user-continue-1" | "user-continue-2" | "agent-current-2"
            )
        }));
        // Late bytes from the old tail cannot reintroduce reverted turns.
        assert!(
            !core
                .ingest(binding.source_generation, original_bytes.as_bytes())
                .unwrap()
                .changed
        );
        assert_eq!(core.state(), state);
        let saved = decode_cached_agent_transcript(
            AgentTranscriptKind::Codex,
            SESSION.into(),
            core.cache_blob().unwrap(),
        )
        .unwrap();
        assert_eq!(saved.messages, state.messages);
        assert_eq!(saved.turns, state.turns);
    }

    #[test]
    fn live_codex_poll_switches_to_newer_reverted_sibling_and_removes_turns() {
        assert_live_codex_switches_to_reverted_rollout(
            "2026-08-26T10-21-30",
            "0198e6cc-9d62-7000-8000-000000000001",
        );
    }

    #[test]
    fn live_codex_poll_switches_to_reverted_sibling_created_in_the_same_second() {
        assert_live_codex_switches_to_reverted_rollout(
            "2026-08-26T10-20-30",
            "ffffffff-ffff-4fff-8fff-ffffffffffff",
        );
    }

    #[test]
    fn rollout_resolution_uses_rollout_uuid_to_break_timestamp_ties() {
        let first_rollout = "0198e6cc-9d62-7000-8000-000000000001";
        let second_rollout = "0198e6cc-9d62-7000-8000-000000000002";
        let first =
            format!("/sessions/rollout-2026-08-26T10-20-30-{SESSION}_{first_rollout}.jsonl");
        let second =
            format!("/sessions/rollout-2026-08-26T10-20-30-{SESSION}_{second_rollout}.jsonl");
        assert_eq!(
            resolve_rollout_path(&format!("{second}\n{first}\n"), SESSION).unwrap(),
            Some(second)
        );
    }

    #[test]
    fn rollout_resolution_rejects_invalid_revert_suffixes_and_other_threads() {
        let other_thread = "22222222-2222-4222-8222-222222222222";
        let invalid = format!("/sessions/rollout-2026-08-26T10-20-30-{SESSION}_not-a-uuid.jsonl");
        let other = format!("/sessions/rollout-2026-08-26T10-20-30-{other_thread}.jsonl");
        assert!(resolve_rollout_path(&format!("{invalid}\n{other}\n"), SESSION).is_err());
    }

    #[test]
    fn metadata_validation_preserves_file_identity_and_size() {
        assert_eq!(
            parse_metadata("12:34 456\n").unwrap(),
            ("12:34".to_owned(), 456)
        );
        assert!(parse_metadata("bad 456").is_err());
        assert!(matches!(
            parse_metadata("12:34 nope"),
            Err(AgentSessionError::SourceUnavailable(message))
                if message == "Invalid transcript file metadata"
        ));
    }

    #[test]
    fn file_source_poll_preserves_stat_only_append_and_truncation_checks() {
        let path = "/claude/transcript.jsonl";
        let appended = parse_file_source_poll("12:34 101\n", None).unwrap();
        assert!(!appended.changed(path, "12:34", 100, 100));
        assert!(appended.changed(path, "12:35", 100, 100));
        assert!(appended.changed(path, "12:34", 102, 100));
        assert!(appended.changed(path, "12:34", 100, 102));
        assert!(parse_file_source_poll("12:34 nope\n", None).is_err());
    }

    #[test]
    fn binding_revision_check_rejects_changed_replaced_and_closed_transcripts() {
        let manager = test_manager("host");
        let binding = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        let token = &binding.binding_token;
        let revision = binding.state.revision;
        assert!(manager.terminal_binding_is_current(&"terminal".into(), token, revision));
        assert!(!manager.terminal_binding_is_current(&"missing".into(), token, revision));
        assert!(!manager.terminal_binding_is_current(&"terminal".into(), "old-token", revision));
        {
            let mut state = manager.inner.state.lock();
            state
                .sessions
                .get_mut(&binding.transcript_key)
                .unwrap()
                .core
                .mark_stale_update("connection interrupted");
        }
        assert!(!manager.terminal_binding_is_current(&"terminal".into(), token, revision));
        let updated = manager.terminal_binding("terminal").unwrap();
        assert!(manager.terminal_binding_is_current(
            &"terminal".into(),
            token,
            updated.state.revision
        ));
        let replacement = manager
            .bind_codex(
                "terminal".into(),
                "22222222-2222-4222-8222-222222222222".into(),
            )
            .unwrap();
        assert!(!manager.terminal_binding_is_current(
            &"terminal".into(),
            token,
            updated.state.revision
        ));
        assert!(manager.terminal_binding_is_current(
            &"terminal".into(),
            &replacement.binding_token,
            replacement.state.revision,
        ));
        manager.close_terminal(&"terminal".into());
        assert!(!manager.terminal_binding_is_current(
            &"terminal".into(),
            &replacement.binding_token,
            replacement.state.revision,
        ));
    }

    #[test]
    fn two_sessions_and_terminal_bindings_are_independent() {
        let manager = test_manager("host");
        let second = "22222222-2222-4222-8222-222222222222";
        let first = manager
            .bind_codex("terminal-1".into(), SESSION.into())
            .unwrap();
        let second = manager
            .bind_codex("terminal-2".into(), second.into())
            .unwrap();
        assert_ne!(first.transcript_key, second.transcript_key);
        manager.close_terminal(&"terminal-1".into());
        assert!(manager.state(&first.transcript_key).is_none());
        assert!(manager.state(&second.transcript_key).is_some());
    }

    #[test]
    fn cache_identity_is_host_qualified_agent_qualified_and_reconnect_stable() {
        let first_host = test_manager("host-a");
        let second_host = test_manager("host-b");
        first_host.connected();
        second_host.connected();

        let codex = first_host
            .bind_codex("terminal-codex".into(), SESSION.into())
            .unwrap();
        let opencode = first_host
            .bind_opencode("terminal-opencode".into(), "ses_abc123".into())
            .unwrap();
        let other_host = second_host
            .bind_codex("terminal-codex".into(), SESSION.into())
            .unwrap();

        assert_eq!(
            codex.transcript_key.as_str(),
            format!("host-a\ncodex\n{SESSION}")
        );
        assert_eq!(
            opencode.transcript_key.as_str(),
            "host-a\nopencode\nses_abc123"
        );
        assert_ne!(codex.transcript_key, opencode.transcript_key);
        assert_ne!(codex.transcript_key, other_host.transcript_key);

        first_host.disconnected(false, "network changed");
        first_host.connected();
        let rebound = first_host
            .bind_codex("terminal-rebound".into(), SESSION.into())
            .unwrap();
        assert_eq!(rebound.transcript_key, codex.transcript_key);
    }

    #[test]
    fn codex_stream_checkpoints_after_history_and_waits_for_confirmation() {
        let manager = test_manager("checkpoint-host");
        manager.connected();
        let binding = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        let context = NEXT_STREAM_CONTEXT.fetch_add(1, Ordering::Relaxed);
        let chunk = format!(
            "{{\"type\":\"ignored\",\"data\":\"{}\"}}\n",
            "x".repeat(usize::try_from(FILE_CHECKPOINT_BYTES).unwrap())
        )
        .into_bytes();
        let stream_context = {
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
            session.stream_context = Some(context);
            let AgentSessionCore::Codex(core) = &mut session.core else {
                panic!("expected Codex core");
            };
            let source =
                core.bind_source("/rollout".into(), "1:2".into(), (chunk.len() * 3) as u64);
            let stream_context = StreamContext {
                manager: Arc::downgrade(&manager.inner),
                session_key: binding.transcript_key.clone(),
                source_generation: source.source_generation,
                operation_epoch: session.operation_epoch,
            };
            drop(state);
            stream_context
        };
        streams().write().insert(context, stream_context);

        stream_data(context, chunk.clone());
        stream_data(context, chunk.clone());
        assert!(manager.inner.state.lock().checkpoints.is_empty());
        stream_data(context, chunk.clone());
        let first_token = {
            let state = manager.inner.state.lock();
            assert_eq!(state.checkpoints.len(), 1);
            state.checkpoints.keys().next().unwrap().clone()
        };
        stream_data(context, chunk.clone());
        assert_eq!(manager.inner.state.lock().checkpoints.len(), 1);

        assert!(manager.confirm_cache(&first_token));
        stream_data(context, chunk);
        assert_eq!(manager.inner.state.lock().checkpoints.len(), 1);
        streams().write().remove(&context);
    }

    #[test]
    fn database_commit_confirms_the_cursor_and_restores_offline_without_a_platform_ack() {
        let (_directory, manager) = persisted_test_manager("durable-host");
        manager.inner.state.lock().connected = true;
        let binding = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        let database = manager.inner.database.as_ref().unwrap();
        let release = database.hold_worker();
        let mut bytes = include_bytes!(
            "../../../../crates/agent-transcript-core/tests/fixtures/codex/paginated-rollout.jsonl"
        )
        .to_vec();
        bytes.extend_from_slice(
            format!(
                "{{\"type\":\"ignored\",\"data\":\"{}\"}}\n",
                "x".repeat(usize::try_from(FILE_CHECKPOINT_BYTES).unwrap())
            )
            .as_bytes(),
        );
        let context = NEXT_STREAM_CONTEXT.fetch_add(1, Ordering::Relaxed);
        let stream_context = {
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
            session.stream_context = Some(context);
            let AgentSessionCore::Codex(core) = &mut session.core else {
                unreachable!()
            };
            let source = core.bind_source("/rollout".into(), "1:2".into(), bytes.len() as u64);
            let context = StreamContext {
                manager: Arc::downgrade(&manager.inner),
                session_key: binding.transcript_key.clone(),
                source_generation: source.source_generation,
                operation_epoch: session.operation_epoch,
            };
            drop(state);
            context
        };
        streams().write().insert(context, stream_context);
        stream_data(context, bytes.clone());
        {
            let state = manager.inner.state.lock();
            let AgentSessionCore::Codex(core) = &state.sessions[&binding.transcript_key].core
            else {
                unreachable!()
            };
            assert_eq!(core.committed_offset(), 0);
            assert_eq!(state.checkpoints.len(), 1);
            drop(state);
        }
        release.send(()).unwrap();
        crate::runtime().unwrap().block_on(database.list()).unwrap();
        {
            let state = manager.inner.state.lock();
            let AgentSessionCore::Codex(core) = &state.sessions[&binding.transcript_key].core
            else {
                unreachable!()
            };
            assert_eq!(core.committed_offset(), bytes.len() as u64);
            assert!(state.checkpoints.is_empty());
            drop(state);
        }
        let expected = manager.state(&binding.transcript_key).unwrap().messages;
        manager.detach_terminal(&"terminal".into()).unwrap();
        manager.inner.state.lock().connected = false;
        let reopened = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        let AgentChatStartResult::Started { state } = crate::runtime()
            .unwrap()
            .block_on(manager.start_bound(&reopened.binding_token))
            .unwrap()
        else {
            unreachable!()
        };
        assert_eq!(state.messages, expected);
        assert!(!state.messages.is_empty());
        // Live-session readiness still requires remote boundary validation;
        // saved offline projections independently expose this content as Stale.
        assert_eq!(state.status, AgentTranscriptStatus::Loading);
    }

    #[test]
    fn shared_session_lives_until_its_last_terminal_detaches() {
        let manager = test_manager("host");
        let first = manager
            .bind_codex("terminal-1".into(), SESSION.into())
            .unwrap();
        let second = manager
            .bind_codex("terminal-2".into(), SESSION.into())
            .unwrap();
        assert_eq!(second.transcript_key, first.transcript_key);
        manager.start_restored(&first.binding_token, None).unwrap();

        manager.detach_terminal(&"terminal-1".into()).unwrap();
        assert!(manager.state(&first.transcript_key).is_some());
        assert_eq!(
            manager.close_terminal(&"terminal-2".into()),
            Some(first.transcript_key.clone())
        );
        assert!(manager.state(&first.transcript_key).is_none());
    }

    #[test]
    fn inactive_codex_history_is_archived_and_restores_without_retaining_a_core() {
        let (_directory, manager) = persisted_test_manager("host");
        let binding = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        let other = manager
            .bind_codex(
                "active".into(),
                "22222222-2222-4222-8222-222222222222".into(),
            )
            .unwrap();
        let bytes = include_bytes!(
            "../../../../crates/agent-transcript-core/tests/fixtures/codex/paginated-rollout.jsonl"
        );
        let expected = {
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
            let AgentSessionCore::Codex(core) = &mut session.core else {
                unreachable!()
            };
            let source = core.bind_source("/rollout".into(), "1:2".into(), bytes.len() as u64);
            core.ingest(source.source_generation, bytes).unwrap();
            // A partial last record must not corrupt the durable checkpoint.
            core.ingest(source.source_generation, b"{\"type\":")
                .unwrap();
            let snapshot = core.state();
            drop(state);
            snapshot
        };
        assert!(!expected.messages.is_empty());
        manager.detach_terminal(&"terminal".into()).unwrap();
        assert!(manager.state(&binding.transcript_key).is_none());
        assert!(manager.state(&other.transcript_key).is_some());
        assert_eq!(manager.inner.state.lock().sessions.len(), 1);
        let reopened = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        assert_ne!(reopened.binding_token, binding.binding_token);
        let AgentChatStartResult::Started { state } = crate::runtime()
            .unwrap()
            .block_on(manager.start_bound(&reopened.binding_token))
            .unwrap()
        else {
            panic!("expected restored session")
        };
        assert_eq!(state.messages, expected.messages);
        assert_eq!(state.turns, expected.turns);
        let state = manager.inner.state.lock();
        let AgentSessionCore::Codex(core) = &state.sessions[&reopened.transcript_key].core else {
            unreachable!()
        };
        let offset = core.committed_offset();
        drop(state);
        assert_eq!(offset, bytes.len() as u64);
    }

    #[test]
    fn detaching_before_cache_load_does_not_replace_durable_history_with_an_empty_archive() {
        let manager = test_manager("host");
        let binding = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        manager.detach_terminal(&"terminal".into()).unwrap();
        assert!(manager.state(&binding.transcript_key).is_none());
        assert!(matches!(
            manager
                .start_restored(&binding.binding_token, None)
                .unwrap(),
            AgentChatStartResult::StaleBinding
        ));
    }

    #[test]
    fn evicted_operation_cannot_deliver_queued_events_to_the_reopened_session() {
        let manager = test_manager("host");
        let binding = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        let epoch = manager.inner.state.lock().sessions[&binding.transcript_key].operation_epoch;
        assert!(manager.accepts_event(&binding.transcript_key, epoch));
        manager.detach_terminal(&"terminal".into()).unwrap();
        assert!(!manager.accepts_event(&binding.transcript_key, epoch));
        manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        assert!(!manager.accepts_event(&binding.transcript_key, epoch));
    }

    #[test]
    fn inactive_opencode_history_restores_its_messages_and_cursor() {
        let (_directory, manager) = persisted_test_manager("host");
        let binding = manager
            .bind_opencode("terminal".into(), "ses_cache".into())
            .unwrap();
        let expected = {
            let mut state = manager.inner.state.lock();
            let AgentSessionCore::OpenCode(core) = &mut state
                .sessions
                .get_mut(&binding.transcript_key)
                .unwrap()
                .core
            else {
                unreachable!()
            };
            core.bootstrap(
                4,
                &serde_json::json!({
                    "info": { "id": "ses_cache" },
                    "messages": [{
                        "info": { "id": "user", "role": "user" },
                        "parts": [{ "id": "text", "type": "text", "text": "saved history" }]
                    }]
                })
                .to_string(),
            )
            .unwrap();
            let snapshot = core.state();
            drop(state);
            snapshot
        };
        manager.detach_terminal(&"terminal".into()).unwrap();
        assert!(manager.inner.state.lock().sessions.is_empty());
        let reopened = manager
            .bind_opencode("terminal".into(), "ses_cache".into())
            .unwrap();
        let AgentChatStartResult::Started { state } = crate::runtime()
            .unwrap()
            .block_on(manager.start_bound(&reopened.binding_token))
            .unwrap()
        else {
            panic!("expected restored session")
        };
        assert_eq!(state.messages, expected.messages);
        let state = manager.inner.state.lock();
        let AgentSessionCore::OpenCode(core) = &state.sessions[&reopened.transcript_key].core
        else {
            unreachable!()
        };
        let cursor = core.cursor();
        drop(state);
        assert_eq!(cursor, Some(4));
    }

    fn identity(terminal_id: &str, session_id: &str) -> AuthoritativeAgentChatIdentity {
        AuthoritativeAgentChatIdentity {
            terminal_id: terminal_id.into(),
            pane_id: format!("pane-{terminal_id}").into(),
            agent: AgentTranscriptKind::Codex,
            session_id: session_id.into(),
        }
    }

    #[test]
    fn admitted_transcript_preload_restores_retained_history() {
        let (_directory, manager) = persisted_test_manager("host");
        let binding = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        let expected = {
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
            let file = session.core.file().unwrap();
            let bytes = b"{\"type\":\"session_meta\",\"payload\":{}}\n{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"Hello\"}}\n";
            let source = file.bind_source("/rollout".into(), "1:2".into(), bytes.len() as u64);
            file.ingest(source.source_generation, bytes).unwrap();
            let messages = session.core.state().messages;
            drop(state);
            messages
        };
        assert!(!expected.is_empty());
        manager.detach_terminal(&"terminal".into()).unwrap();
        manager.update_agent_statuses(
            HashMap::from([("terminal".into(), HerdrAgentStatus::Done)]),
            1,
        );
        manager.reconcile_authoritative_bindings(
            &HashMap::from([("terminal".into(), identity("terminal", SESSION))]),
            1,
        );
        assert!(manager.terminal_binding("terminal").is_none());
        let admitted = manager
            .bind_authoritative(identity("terminal", SESSION))
            .unwrap();
        crate::runtime()
            .unwrap()
            .block_on(manager.start_bound(&admitted.binding_token))
            .unwrap();
        assert_eq!(
            manager.state(&binding.transcript_key).unwrap().messages,
            expected
        );
    }

    #[test]
    fn authoritative_retention_preserves_shared_and_unopened_sessions() {
        let manager = test_manager("host");
        let first = manager.bind_codex("first".into(), SESSION.into()).unwrap();
        manager.bind_codex("second".into(), SESSION.into()).unwrap();
        let unopened = "22222222-2222-4222-8222-222222222222";
        let identities = HashMap::from([
            ("second".into(), identity("second", SESSION)),
            ("unopened".into(), identity("unopened", unopened)),
        ]);
        let retention = manager
            .reconcile_authoritative_bindings(&identities, 2)
            .unwrap();
        assert_eq!(
            retention.retained_keys,
            vec![
                first.transcript_key.to_string(),
                format!("host\ncodex\n{unopened}"),
            ]
        );
        assert!(!manager.has_terminal_binding("first"));
        assert!(manager.has_terminal_binding("second"));
        assert!(manager.state(&first.transcript_key).is_some());
        assert!(
            manager
                .reconcile_authoritative_bindings(&HashMap::new(), 1)
                .is_none()
        );
        assert!(manager.state(&first.transcript_key).is_some());

        manager.close_terminal(&"second".into());
        manager.reconcile_authoritative_bindings(&identities, 3);
        assert!(
            manager.state(&first.transcript_key).is_none(),
            "local detach frees memory without removing the SQLite retention key"
        );
        let removed = manager
            .reconcile_authoritative_bindings(&HashMap::new(), 4)
            .unwrap();
        assert!(removed.retained_keys.is_empty());
        assert!(
            manager.state(&first.transcript_key).is_none(),
            "remote removal frees retained history"
        );
    }

    #[test]
    fn removal_invalidates_checkpoints_and_callbacks_even_if_session_is_recreated() {
        let manager = test_manager("host");
        manager.connected();
        let first = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        manager.start_restored(&first.binding_token, None).unwrap();
        let old_epoch = {
            let mut state = manager.inner.state.lock();
            state.checkpoints.insert(
                "pending".into(),
                PendingCheckpoint {
                    session_key: first.transcript_key.clone(),
                    source_generation: 0,
                    offset: 1,
                },
            );
            state.sessions[&first.transcript_key].operation_epoch
        };
        manager.reconcile_authoritative_bindings(&HashMap::new(), 1);
        assert!(!manager.confirm_cache("pending"));
        let reopened = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        manager
            .start_restored(&reopened.binding_token, None)
            .unwrap();
        let mut state = manager.inner.state.lock();
        assert!(current_session_mut(&mut state, &reopened.transcript_key, old_epoch).is_none());
        drop(state);
        assert!(matches!(
            manager.start_restored(&first.binding_token, None),
            Ok(AgentChatStartResult::StaleBinding)
        ));
    }

    #[test]
    fn late_cache_start_cannot_restore_a_rebound_terminal() {
        let manager = test_manager("host");
        let old = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        let replacement = "22222222-2222-4222-8222-222222222222";
        let new = manager
            .bind_codex("terminal".into(), replacement.into())
            .unwrap();

        assert!(matches!(
            manager.start_restored(&old.binding_token, None),
            Ok(AgentChatStartResult::StaleBinding)
        ));
        assert!(manager.state(&old.transcript_key).is_none());
        assert!(matches!(
            manager.start_restored(&new.binding_token, None),
            Ok(AgentChatStartResult::Started { .. })
        ));
    }

    #[test]
    fn released_session_only_restarts_after_an_explicit_reopen() {
        let manager = test_manager("host");
        let first = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        manager.start_restored(&first.binding_token, None).unwrap();
        {
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&first.transcript_key).unwrap();
            let AgentSessionCore::Codex(core) = &mut session.core else {
                panic!("expected Codex core");
            };
            core.bind_source("/rollout".into(), "1:2".into(), 0);
            let _ = core.mark_live_update();
            drop(state);
        }
        manager.close_terminal(&"terminal".into());

        assert!(manager.state(&first.transcript_key).is_none());
        let reopened = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        assert_eq!(reopened.state.status, AgentTranscriptStatus::Loading);
        assert_ne!(reopened.binding_token, first.binding_token);
        assert!(matches!(
            manager.start_restored(&reopened.binding_token, None),
            Ok(AgentChatStartResult::Started { .. })
        ));
        {
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&reopened.transcript_key).unwrap();
            let AgentSessionCore::Codex(core) = &mut session.core else {
                panic!("expected Codex core");
            };
            core.bind_source("/rollout".into(), "1:2".into(), 0);
            let _ = core.mark_live_update();
            drop(state);
        }
        assert_eq!(
            manager.state(&reopened.transcript_key).unwrap().status,
            AgentTranscriptStatus::Live
        );
    }

    #[test]
    fn callbacks_from_rebound_session_epoch_cannot_mutate_replacement() {
        let manager = test_manager("host");
        manager.connected();
        let old = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        let old_epoch = manager
            .inner
            .state
            .lock()
            .sessions
            .get(&old.transcript_key)
            .unwrap()
            .operation_epoch;
        let replacement = manager
            .bind_codex(
                "terminal".into(),
                "22222222-2222-4222-8222-222222222222".into(),
            )
            .unwrap();
        let before = manager.state(&replacement.transcript_key).unwrap();

        manager.fail_session(
            old.transcript_key,
            old_epoch,
            "late callback".to_owned(),
            SessionFailureKind::Transient,
        );

        assert_eq!(manager.state(&replacement.transcript_key).unwrap(), before);
    }

    #[test]
    fn voice_continuity_preserves_restarts_and_rejects_history_replacement() {
        use serde_json::json;
        let jsonl = |records: &[serde_json::Value]| {
            let mut text = String::new();
            for record in records {
                writeln!(text, "{record}").unwrap();
            }
            text
        };
        for change in ["replacement", "truncation", "rollback"] {
            let (manager, binding, operation) = discovery_fixture();
            let key = &binding.transcript_key;
            let initial = jsonl(&[
                json!({"type":"session_meta","payload":{"id":SESSION,"history_mode":"paginated"}}),
                json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"handoff"}}),
                json!({"type":"event_msg","payload":{"type":"item_completed","thread_id":SESSION,"turn_id":"handoff","item":{
                    "type":"UserMessage","id":"request","content":[{"type":"text","text":"A unique handoff request"}]}}}),
            ]);
            let opened = manager
                .bind_discovered_file(key, operation, "/rollout", "1:2", initial.len() as u64)
                .unwrap();
            stream_data(opened.0, initial.as_bytes().to_vec());
            let (continuity, _) = manager.project_live_transcript(key, None, |_| ()).unwrap();
            // The reader restarts while the same pinned conversation stays live.
            let restarted = manager
                .prepare_restart(key, "Reader resumed".into(), Some(operation))
                .unwrap();
            assert_ne!(restarted.0, operation);
            let resumed = manager
                .bind_discovered_file(key, restarted.0, "/rollout", "1:2", initial.len() as u64)
                .unwrap();
            assert!(resumed.2.is_none());
            stream_data(resumed.0, Vec::new());
            assert_eq!(
                manager
                    .project_live_transcript(key, None, |_| ())
                    .unwrap()
                    .0,
                continuity
            );
            let records = [
                json!({"type":"event_msg","payload":{"type":"item_completed","thread_id":SESSION,"turn_id":"handoff","item":{
                    "type":"AgentMessage","id":"answer","content":[{"type":"Text","text":"The result arrived after the reader resumed."}]}}}),
                json!({"type":"event_msg","payload":{"type":"task_complete","turn_id":"handoff"}}),
            ];
            let appended = jsonl(&records);
            stream_data(resumed.0, appended.as_bytes().to_vec());
            let observed = manager
                .project_live_transcript(key, None, |view| {
                    assert!(view.provider_turns);
                    assert_eq!(view.turns[0].id, "handoff");
                    assert_eq!(
                        view.turns[0].details.as_ref().unwrap().outcome,
                        Some(crate::AgentTurnOutcome::Completed)
                    );
                    view.messages.len()
                })
                .unwrap();
            assert_eq!(observed.0, continuity);
            let before = manager.state(key).unwrap();
            stream_data(opened.0, b"stale callback\n".to_vec());
            assert_eq!(manager.state(key).unwrap(), before);
            match change {
                "rollback" => stream_data(resumed.0, format!("{}\n", json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}})).into_bytes()),
                _ => {
                    let bytes = if change == "truncation" { initial } else { format!("{initial}{appended}") };
                    let file = if change == "replacement" { "1:3" } else { "1:2" };
                    let replacement = manager.bind_discovered_file(key, restarted.0, "/rollout", file, bytes.len() as u64).unwrap();
                    assert!(replacement.2.is_some());
                    stream_data(replacement.0, bytes.into_bytes());
                }
            }
            assert_ne!(
                manager
                    .project_live_transcript(key, None, |_| ())
                    .unwrap()
                    .0,
                continuity
            );
            manager.disconnected(true, "test finished");
        }
    }

    fn discovery_fixture() -> (AgentSessionManager, BoundAgentChat, u64) {
        let manager = test_manager("discovery");
        manager.inner.state.lock().connected = true;
        let binding = manager
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();
        let epoch = {
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
            session.started = true;
            let epoch = session.operation_epoch;
            drop(state);
            epoch
        };
        (manager, binding, epoch)
    }

    fn missing_rollout(manager: &AgentSessionManager, key: &TranscriptKey, epoch: u64) {
        manager.fail_session(
            key.to_owned(),
            epoch,
            "Codex has not created this rollout yet.".into(),
            SessionFailureKind::SourceUnavailable,
        );
    }

    fn discovered_history(manager: &AgentSessionManager, key: &TranscriptKey, epoch: u64) {
        let bytes = format!(
            "{}\n{}\n",
            serde_json::json!({"type":"session_meta","payload":{"id":SESSION}}),
            serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":"history"}})
        );
        let opened = manager
            .bind_discovered_file(key, epoch, "/rollout", "1:2", bytes.len() as u64)
            .unwrap();
        stream_data(opened.0, bytes.into_bytes());
    }

    #[test]
    fn missing_codex_rollout_appears_on_automatic_retry() {
        let (manager, binding, epoch) = discovery_fixture();
        assert_eq!(resolve_rollout_path("", SESSION).unwrap(), None);
        missing_rollout(&manager, &binding.transcript_key, epoch);
        let before = manager.state(&binding.transcript_key).unwrap();
        assert_eq!(before.status, AgentTranscriptStatus::Loading);
        assert_eq!(before.error, None);
        // Duplicate failures cannot schedule a second loop for this epoch.
        missing_rollout(&manager, &binding.transcript_key, epoch);
        assert_eq!(manager.state(&binding.transcript_key).unwrap(), before);
        assert_eq!(
            manager.inner.state.lock().sessions[&binding.transcript_key].discovery_retries,
            1
        );

        let retry = manager
            .prepare_restart(&binding.transcript_key, "retry".into(), Some(epoch))
            .unwrap();
        discovered_history(&manager, &binding.transcript_key, retry.0);
        let recovered = manager.state(&binding.transcript_key).unwrap();
        assert_eq!(recovered.status, AgentTranscriptStatus::Live);
        assert_eq!(recovered.messages.len(), 1);
        assert_eq!(
            manager.inner.state.lock().sessions[&binding.transcript_key].discovery_retries,
            0
        );
        manager.close_terminal(&"terminal".into());
    }

    #[test]
    fn undiscoverable_existing_or_cached_codex_history_stays_stale_through_retry() {
        for cached in [false, true] {
            let (manager, binding, epoch) = discovery_fixture();
            discovered_history(&manager, &binding.transcript_key, epoch);
            let usable = manager.state(&binding.transcript_key).unwrap();
            if cached {
                let mut state = manager.inner.state.lock();
                let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
                let AgentSessionCore::Codex(core) = &mut session.core else {
                    panic!("Codex");
                };
                let blob = core.cache_blob().unwrap();
                **core = CodexSessionCore::new(SESSION);
                core.restore_cache(&blob).unwrap();
                drop(state);
            }
            let opening = manager
                .prepare_restart(&binding.transcript_key, "reconnect".into(), None)
                .unwrap();
            missing_rollout(&manager, &binding.transcript_key, opening.0);
            let stale = manager.state(&binding.transcript_key).unwrap();
            assert_eq!(stale.status, AgentTranscriptStatus::Stale);
            assert_eq!(stale.messages, usable.messages);
            assert_eq!(stale.turns, usable.turns);
            let retry = manager
                .prepare_restart(&binding.transcript_key, "retry".into(), Some(opening.0))
                .unwrap();
            let size = manager
                .inner
                .state
                .lock()
                .sessions
                .get_mut(&binding.transcript_key)
                .unwrap()
                .core
                .file()
                .unwrap()
                .received_offset();
            manager
                .bind_discovered_file(
                    &binding.transcript_key,
                    retry.0,
                    "/rollout",
                    "1:2",
                    size + 1,
                )
                .unwrap();
            // Even while an appended suffix is pending, rebinding the same file
            // must not revoke eligibility of the already displayed history.
            assert_eq!(
                manager.state(&binding.transcript_key).unwrap().status,
                AgentTranscriptStatus::Stale
            );
            let mut state = manager.inner.state.lock();
            let session = state.sessions.get_mut(&binding.transcript_key).unwrap();
            let AgentSessionCore::Codex(core) = &mut session.core else {
                panic!("Codex");
            };
            core.ingest(core.source_generation(), b"\n").unwrap();
            core.mark_live_update();
            drop(state);
            let recovered = manager.state(&binding.transcript_key).unwrap();
            assert_eq!(recovered.status, AgentTranscriptStatus::Live);
            assert_eq!(recovered.messages, usable.messages);
            assert_eq!(recovered.turns, usable.turns);
            manager.close_terminal(&"terminal".into());
        }
    }

    #[test]
    fn codex_discovery_exhausts_its_bounded_budget() {
        assert!(CODEX_DISCOVERY_RETRY_DELAYS.iter().sum::<Duration>() < Duration::from_secs(5));
        for usable in [false, true] {
            let (manager, binding, mut epoch) = discovery_fixture();
            if usable {
                discovered_history(&manager, &binding.transcript_key, epoch);
            }
            let history = manager.state(&binding.transcript_key).unwrap();
            for _ in CODEX_DISCOVERY_RETRY_DELAYS {
                missing_rollout(&manager, &binding.transcript_key, epoch);
                assert_eq!(
                    manager.state(&binding.transcript_key).unwrap().status,
                    if usable {
                        AgentTranscriptStatus::Stale
                    } else {
                        AgentTranscriptStatus::Loading
                    }
                );
                epoch = manager
                    .prepare_restart(&binding.transcript_key, "retry".into(), Some(epoch))
                    .unwrap()
                    .0;
            }
            missing_rollout(&manager, &binding.transcript_key, epoch);
            let state = manager.inner.state.lock();
            let session = &state.sessions[&binding.transcript_key];
            assert_eq!(
                session.core.state().status,
                if usable {
                    AgentTranscriptStatus::Stale
                } else {
                    AgentTranscriptStatus::Unavailable
                }
            );
            assert_eq!(session.core.state().messages, history.messages);
            assert!(!session.retry_running);
            assert_eq!(
                session.discovery_retries,
                CODEX_DISCOVERY_RETRY_DELAYS.len()
            );
            drop(state);
            // Even retained stale history can explicitly restart an exhausted
            // discovery budget without waiting for a host reconnect.
            manager
                .start_restored(&binding.binding_token, None)
                .unwrap();
            let state = manager.inner.state.lock();
            let session = &state.sessions[&binding.transcript_key];
            assert_ne!(session.operation_epoch, epoch);
            assert_eq!(session.discovery_retries, 0);
            drop(state);
            manager.close_terminal(&"terminal".into());
        }
    }

    #[test]
    fn explicit_reopen_supersedes_pending_codex_discovery_retry() {
        let (manager, binding, epoch) = discovery_fixture();
        missing_rollout(&manager, &binding.transcript_key, epoch);
        // start_bound invokes the same immediate restart even though the current
        // status is Loading rather than Error/Unavailable.
        manager
            .start_restored(&binding.binding_token, None)
            .unwrap();
        let state = manager.inner.state.lock();
        let session = &state.sessions[&binding.transcript_key];
        assert_ne!(session.operation_epoch, epoch);
        assert_eq!(session.discovery_retries, 0);
        let new_epoch = session.operation_epoch;
        drop(state);
        assert!(
            manager
                .prepare_restart(&binding.transcript_key, "old timer".into(), Some(epoch))
                .is_none()
        );
        assert!(
            manager
                .bind_discovered_file(&binding.transcript_key, epoch, "/old", "1:2", 0)
                .is_none()
        );
        missing_rollout(&manager, &binding.transcript_key, epoch);
        assert_eq!(
            manager.inner.state.lock().sessions[&binding.transcript_key].operation_epoch,
            new_epoch
        );
        manager.close_terminal(&"terminal".into());
    }

    #[test]
    fn detached_replaced_or_disconnected_bindings_reject_pending_retry_results() {
        for action in ["detach", "replace", "disconnect", "teardown"] {
            let (manager, binding, epoch) = discovery_fixture();
            missing_rollout(&manager, &binding.transcript_key, epoch);
            match action {
                "detach" => {
                    manager.detach_terminal(&"terminal".into()).unwrap();
                }
                "replace" => {
                    manager
                        .bind_codex(
                            "terminal".into(),
                            "22222222-2222-4222-8222-222222222222".into(),
                        )
                        .unwrap();
                }
                "disconnect" => manager.disconnected(false, "offline"),
                "teardown" => manager.disconnected(true, "closed"),
                _ => unreachable!(),
            }
            let before = manager.terminal_binding("terminal");
            assert!(
                manager
                    .prepare_restart(&binding.transcript_key, "old timer".into(), Some(epoch))
                    .is_none()
            );
            assert!(
                manager
                    .bind_discovered_file(&binding.transcript_key, epoch, "/old", "1:2", 0)
                    .is_none()
            );
            missing_rollout(&manager, &binding.transcript_key, epoch);
            assert_eq!(manager.terminal_binding("terminal"), before);
            manager.close_terminal(&"terminal".into());
        }
    }

    #[test]
    fn missing_claude_transcript_keeps_its_existing_failure_policy() {
        let manager = test_manager("claude");
        manager.inner.state.lock().connected = true;
        let binding = manager
            .bind_authoritative(AuthoritativeAgentChatIdentity {
                terminal_id: "terminal".into(),
                pane_id: "pane-terminal".into(),
                agent: AgentTranscriptKind::Claude,
                session_id: SESSION.into(),
            })
            .unwrap();
        let epoch = manager.inner.state.lock().sessions[&binding.transcript_key].operation_epoch;
        missing_rollout(&manager, &binding.transcript_key, epoch);
        assert_eq!(
            manager.state(&binding.transcript_key).unwrap().status,
            AgentTranscriptStatus::Unavailable
        );
        assert!(!manager.inner.state.lock().sessions[&binding.transcript_key].retry_running);
        manager.close_terminal(&"terminal".into());
    }

    #[test]
    fn binding_tokens_are_scoped_to_runtime_incarnation() {
        let old = AgentSessionManager::new(
            "host".to_owned(),
            1,
            HerdrConnection::new("host-old".to_owned(), String::new(), None, None, true),
        );
        let replacement = AgentSessionManager::new(
            "host".to_owned(),
            2,
            HerdrConnection::new("host-new".to_owned(), String::new(), None, None, true),
        );
        let old_binding = old.bind_codex("terminal".into(), SESSION.into()).unwrap();
        let replacement_binding = replacement
            .bind_codex("terminal".into(), SESSION.into())
            .unwrap();

        assert_ne!(old_binding.binding_token, replacement_binding.binding_token);
        assert!(matches!(
            replacement.start_restored(&old_binding.binding_token, None),
            Ok(AgentChatStartResult::StaleBinding)
        ));
    }

    #[test]
    fn explicit_start_retries_failed_sessions() {
        assert!(should_restart_on_start(
            true,
            false,
            AgentTranscriptStatus::Unavailable
        ));
        assert!(should_restart_on_start(
            true,
            false,
            AgentTranscriptStatus::Error
        ));
        assert!(!should_restart_on_start(
            true,
            false,
            AgentTranscriptStatus::Loading
        ));
        assert!(!should_restart_on_start(
            true,
            false,
            AgentTranscriptStatus::Live
        ));
        assert!(!should_restart_on_start(
            true,
            false,
            AgentTranscriptStatus::Stale
        ));
        assert!(!should_restart_on_start(
            true,
            false,
            AgentTranscriptStatus::Closed
        ));
        assert!(!should_restart_on_start(
            false,
            false,
            AgentTranscriptStatus::Unavailable
        ));
        assert!(should_restart_on_start(
            true,
            true,
            AgentTranscriptStatus::Loading
        ));
    }
}
