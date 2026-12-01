//! Client-local ownership and ordered input admission. Renderer bindings are
//! independent of bridge epochs: recovery preserves intent, replacement does not.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};

use super::{HostRuntime, HostRuntimeError, HostTerminalGeometry, HostTerminalState, RuntimeInner};

static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug)]
pub(super) struct Arbitration {
    generation: u64,
    renderer: Option<String>,
    ssh: bool,
    ready: bool,
    eligible: bool,
    geometry: HostTerminalGeometry,
    next_ticket: u64,
    pending: VecDeque<u64>,
    input_generation: u64,
    reconnect_generation: u64,
    consecutive_displacements: u32,
    pub(super) yielded: bool,
}

impl Arbitration {
    pub(super) fn cache_geometry(&mut self, geometry: HostTerminalGeometry) {
        self.geometry = geometry;
    }
    pub(super) fn transport_owned() -> Self {
        let mut admission = Self::new(String::new(), false);
        admission.renderer = None;
        admission.ready = true;
        admission.eligible = true;
        admission
    }
    pub(super) fn cancel_pending(&mut self) {
        self.cancel_inputs();
        self.eligible = false;
    }
    pub(super) fn cancel_inputs(&mut self) {
        self.pending.clear();
    }
    fn new(renderer: String, ssh: bool) -> Self {
        Self {
            generation: NEXT_GENERATION.fetch_add(1, Ordering::Relaxed),
            renderer: Some(renderer),
            ssh,
            ready: false,
            eligible: false,
            geometry: HostTerminalGeometry::normalized(80, 24, 0, 0),
            next_ticket: 0,
            pending: VecDeque::new(),
            input_generation: 0,
            reconnect_generation: 0,
            consecutive_displacements: 0,
            yielded: false,
        }
    }

    pub(super) fn displaced(&mut self) -> bool {
        if self.reconnect_generation != self.input_generation {
            self.reconnect_generation = self.input_generation;
            self.consecutive_displacements = 0;
        }
        self.consecutive_displacements = self.consecutive_displacements.saturating_add(1);
        self.yielded = self.pending.is_empty() && self.consecutive_displacements >= 2;
        self.yielded
    }

    fn resume(&mut self, user_input: bool) -> bool {
        let reclaim = self.yielded;
        if user_input {
            self.input_generation = self.input_generation.wrapping_add(1);
        }
        if user_input || reclaim {
            self.reconnect_generation = self.input_generation;
            self.consecutive_displacements = 0;
            self.yielded = false;
        }
        reclaim
    }

    pub(super) fn recovery_allowed(&self) -> bool {
        self.eligible && !self.yielded
    }
}

#[derive(Clone, Debug, uniffi::Record)]
pub struct TerminalAdmissionView {
    pub state: HostTerminalState,
    pub input_generation: u64,
    pub reconnect_generation: u64,
    pub consecutive_displacements: u32,
    pub pending_inputs: u32,
}

#[derive(uniffi::Object)]
pub struct TerminalInputPermit {
    inner: Weak<RuntimeInner>,
    terminal_id: String,
    generation: u64,
    ticket: u64,
    reclaim: bool,
    prepared: AtomicBool,
    finished: AtomicBool,
}

fn stale() -> HostRuntimeError {
    HostRuntimeError::StaleOperation(
        "terminal input was cancelled or its renderer was replaced".into(),
    )
}

impl TerminalInputPermit {
    async fn cancelled(&self, inner: &RuntimeInner) {
        loop {
            let notified = inner.terminal_settled.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.current(&inner.state.lock()).is_err() {
                return;
            }
            notified.await;
        }
    }
    fn current<'a>(
        &self,
        state: &'a super::RuntimeState,
    ) -> Result<&'a Arbitration, HostRuntimeError> {
        if self.finished.load(Ordering::Acquire) {
            return Err(stale());
        }
        state
            .terminal_admission
            .get(&self.terminal_id)
            .filter(|a| {
                a.generation == self.generation
                    && a.renderer.is_some()
                    && a.pending.contains(&self.ticket)
            })
            .ok_or_else(stale)
    }

    fn active(&self, state: &super::RuntimeState) -> bool {
        state.connection == super::HostConnectionState::Connected
            && self.prepared.load(Ordering::Acquire)
            && self.current(state).is_ok_and(|a| {
                a.pending.front() == Some(&self.ticket) && a.ready && a.eligible && !a.yielded
            })
    }
}

#[cfg(test)]
mod tests;

#[uniffi::export]
impl TerminalInputPermit {
    /// Wait for earlier IME/paste work, a writable transport, and geometry.
    /// No bytes are replayed here: once a write is accepted, its caller owns it.
    pub async fn prepare(&self) -> Result<(), HostRuntimeError> {
        let inner = self.inner.upgrade().ok_or_else(stale)?;
        loop {
            let notified = inner.terminal_settled.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let (turn, ssh, geometry) = {
                let state = inner.state.lock();
                let a = self.current(&state)?;
                if matches!(
                    state.connection,
                    super::HostConnectionState::Disconnected
                        | super::HostConnectionState::Disconnecting
                        | super::HostConnectionState::Failed
                ) {
                    return Err(HostRuntimeError::RuntimeDisconnected(
                        "host runtime is not connected".into(),
                    ));
                }
                let result = (
                    state.connection == super::HostConnectionState::Connected
                        && a.pending.front() == Some(&self.ticket)
                        && a.ready
                        && a.eligible,
                    a.ssh,
                    a.geometry,
                );
                drop(state);
                result
            };
            if !turn {
                notified.await;
                continue;
            }
            let runtime = HostRuntime {
                inner: inner.clone(),
            };
            let writable = if ssh {
                runtime.has_ssh_shell(self.terminal_id.clone())
            } else {
                super::terminal::live_terminal_bridge_id(&inner, &self.terminal_id).is_some()
            };
            if !writable {
                tokio::select! {
                    result = async {
                        if ssh {
                            runtime.open_ssh_shell(self.terminal_id.clone(), geometry.columns, geometry.rows,
                                geometry.cell_width_px, geometry.cell_height_px).await
                        } else {
                            runtime.open_terminal(self.terminal_id.clone(), true, geometry.columns, geometry.rows,
                                geometry.cell_width_px, geometry.cell_height_px).await
                        }
                    } => result?,
                    () = self.cancelled(&inner) => return Err(stale()),
                }
            }
            // Geometry may have changed during reconnect. Validate the binding
            // and queue the latest resize under the same lock as close/rebind.
            let mut state = inner.state.lock();
            let a = self.current(&state)?;
            if !a.ready || !a.eligible {
                drop(state);
                continue;
            }
            let geometry = a.geometry;
            let force = self.reclaim && !self.prepared.load(Ordering::Acquire);
            if ssh {
                let shell = state
                    .ssh_shells
                    .get_mut(&self.terminal_id)
                    .ok_or_else(stale)?;
                if force || shell.dispatched_geometry != Some(geometry) {
                    super::current_ssh(&inner)?.resize_shell(
                        &self.terminal_id,
                        geometry.columns,
                        geometry.rows,
                    )?;
                    shell.geometry = geometry;
                    shell.dispatched_geometry = Some(geometry);
                }
            } else {
                let t = state.terminals.get(&self.terminal_id).ok_or_else(stale)?;
                if t.state != HostTerminalState::Attached {
                    drop(state);
                    continue;
                }
                if force
                    || state.terminal_dispatched_geometries.get(&self.terminal_id)
                        != Some(&geometry)
                {
                    crate::herdr_terminal::herdr_terminal_resize(
                        inner.id.clone(),
                        self.terminal_id.clone(),
                        geometry.columns,
                        geometry.rows,
                        geometry.cell_width_px,
                        geometry.cell_height_px,
                    )
                    .map_err(|e| HostRuntimeError::TerminalUnavailable(e.to_string()))?;
                    state
                        .terminal_dispatched_geometries
                        .insert(self.terminal_id.clone(), geometry);
                }
            }
            self.prepared.store(true, Ordering::Release);
            drop(state);
            return Ok(());
        }
    }

    pub fn check_active(&self) -> Result<(), HostRuntimeError> {
        let inner = self.inner.upgrade().ok_or_else(stale)?;
        if self.active(&inner.state.lock()) {
            Ok(())
        } else {
            Err(stale())
        }
    }

    /// Validate renderer generation at the same boundary as the native write.
    pub async fn write(&self, text: String) -> Result<(), HostRuntimeError> {
        self.prepare().await?;
        let inner = self.inner.upgrade().ok_or_else(stale)?;
        let state = inner.state.lock();
        if !self.active(&state) {
            return Err(stale());
        }
        if self.current(&state)?.ssh {
            super::current_ssh(&inner)?.shell_input(&self.terminal_id, text.into_bytes())?;
        } else {
            let terminal = state.terminals.get(&self.terminal_id).ok_or_else(stale)?;
            if terminal.state != HostTerminalState::Attached {
                return Err(stale());
            }
            crate::herdr_terminal::herdr_terminal_input(
                inner.id.clone(),
                self.terminal_id.clone(),
                text,
            )
            .map_err(|e| HostRuntimeError::TerminalUnavailable(e.to_string()))?;
        }
        drop(state);
        Ok(())
    }

    pub fn bind_submission(
        self: Arc<Self>,
        permit: Arc<crate::TerminalSubmissionPermit>,
    ) -> Result<(), HostRuntimeError> {
        self.check_active()?;
        permit.bind_terminal_input(&self);
        Ok(())
    }

    pub async fn paste(
        self: Arc<Self>,
        parts: Vec<String>,
        enter: bool,
    ) -> Result<(), HostRuntimeError> {
        crate::runtime()
            .map_err(HostRuntimeError::SshTransportFailure)?
            .spawn(async move {
                self.prepare().await?;
                let inner = self.inner.upgrade().ok_or_else(stale)?;
                let (generation, pane_id) = {
                    let state = inner.state.lock();
                    if !self.active(&state) {
                        return Err(stale());
                    }
                    let pane = state
                        .host_state
                        .begin_pane_scroll_read(&self.terminal_id)
                        .map(|token| token.pane_id);
                    (state.generation, pane)
                };
                let pane_id = pane_id.ok_or_else(stale)?;
                let requests = if enter {
                    super::agents::pane_submission_requests(pane_id, parts)
                } else {
                    vec![(
                        crate::herdr_api::HerdrControlRequest::PaneSendInput {
                            pane_id,
                            text: parts.join(" "),
                            keys: Vec::new(),
                        },
                        false,
                    )]
                };
                for (request, _) in requests {
                    let bytes = request
                        .encode(&uuid::Uuid::new_v4().to_string())
                        .map_err(|e| HostRuntimeError::TerminalUnavailable(e.to_string()))?;
                    let response = inner
                        .herdr
                        .submission_request(generation, &bytes, &|| {
                            let state = inner.state.lock();
                            state.generation == generation && self.active(&state)
                        })
                        .await
                        .map_err(|_| {
                            HostRuntimeError::TerminalUnavailable(
                                "terminal paste failed; delivery may be ambiguous".into(),
                            )
                        })?;
                    crate::herdr_api::parse_response(&request, &response)
                        .map_err(|e| HostRuntimeError::TerminalUnavailable(e.to_string()))?;
                }
                Ok(())
            })
            .await
            .map_err(|e| HostRuntimeError::TerminalUnavailable(e.to_string()))?
    }

    pub fn finish(&self) {
        if self.finished.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Some(inner) = self.inner.upgrade() {
            if let Some(a) = inner
                .state
                .lock()
                .terminal_admission
                .get_mut(&self.terminal_id)
                && a.generation == self.generation
            {
                a.pending.retain(|ticket| *ticket != self.ticket);
            }
            inner.terminal_settled.notify_waiters();
        }
    }
}

impl Drop for TerminalInputPermit {
    fn drop(&mut self) {
        self.finish();
    }
}

#[uniffi::export]
impl HostRuntime {
    pub fn resume_terminal(
        &self,
        terminal_id: String,
        renderer: String,
    ) -> Result<(), HostRuntimeError> {
        let mut state = self.inner.state.lock();
        let a = state
            .terminal_admission
            .get_mut(&terminal_id)
            .filter(|a| a.renderer.as_ref() == Some(&renderer))
            .ok_or_else(stale)?;
        a.resume(false);
        a.consecutive_displacements = 0;
        if let Some(t) = state.terminals.get_mut(&terminal_id)
            && t.state == HostTerminalState::Yielded
        {
            t.state = HostTerminalState::Failed;
        }
        drop(state);
        self.inner.terminal_settled.notify_waiters();
        Ok(())
    }
    pub fn bind_terminal_renderer(&self, terminal_id: String, renderer: String, ssh: bool) {
        let mut state = self.inner.state.lock();
        if let Some(a) = state.terminal_admission.get_mut(&terminal_id) {
            if a.renderer.as_ref() == Some(&renderer) {
                return;
            }
            a.generation = NEXT_GENERATION.fetch_add(1, Ordering::Relaxed);
            a.renderer = Some(renderer);
            a.pending.clear();
            a.ready = false;
        } else {
            state
                .terminal_admission
                .insert(terminal_id, Arbitration::new(renderer, ssh));
        }
        drop(state);
        self.inner.terminal_settled.notify_waiters();
    }

    pub fn update_terminal_renderer(
        &self,
        terminal_id: String,
        renderer: String,
        ready: bool,
        eligible: bool,
        geometry: HostTerminalGeometry,
    ) {
        if let Some(a) = self
            .inner
            .state
            .lock()
            .terminal_admission
            .get_mut(&terminal_id)
            && a.renderer.as_ref() == Some(&renderer)
        {
            a.ready = ready;
            a.eligible = eligible;
            a.geometry = HostTerminalGeometry::normalized(
                geometry.columns,
                geometry.rows,
                geometry.cell_width_px,
                geometry.cell_height_px,
            );
        }
        self.inner.terminal_settled.notify_waiters();
    }

    pub fn detach_terminal_renderer(&self, terminal_id: String, renderer: String) {
        if let Some(a) = self
            .inner
            .state
            .lock()
            .terminal_admission
            .get_mut(&terminal_id)
            && a.renderer.as_ref() == Some(&renderer)
        {
            a.renderer = None;
            a.pending.clear();
        }
        self.inner.terminal_settled.notify_waiters();
    }

    pub fn reserve_terminal_input(
        &self,
        terminal_id: String,
        renderer: String,
        user_input: bool,
    ) -> Result<Arc<TerminalInputPermit>, HostRuntimeError> {
        let mut state = self.inner.state.lock();
        let a = state
            .terminal_admission
            .get_mut(&terminal_id)
            .filter(|a| a.renderer.as_ref() == Some(&renderer))
            .ok_or_else(stale)?;
        let reclaim = a.resume(user_input);
        let ticket = a.next_ticket;
        a.next_ticket += 1;
        a.pending.push_back(ticket);
        let generation = a.generation;
        if reclaim && let Some(t) = state.terminals.get_mut(&terminal_id) {
            t.state = HostTerminalState::Failed;
            t.retry_running = false;
        }
        drop(state);
        self.inner.terminal_settled.notify_waiters();
        Ok(Arc::new(TerminalInputPermit {
            inner: Arc::downgrade(&self.inner),
            terminal_id,
            generation,
            ticket,
            reclaim,
            prepared: AtomicBool::new(false),
            finished: AtomicBool::new(false),
        }))
    }

    pub fn terminal_admission(&self, terminal_id: String) -> Option<TerminalAdmissionView> {
        let state = self.inner.state.lock();
        let a = state.terminal_admission.get(&terminal_id)?;
        Some(TerminalAdmissionView {
            state: if a.yielded {
                HostTerminalState::Yielded
            } else if a.ssh {
                state
                    .ssh_shells
                    .get(&terminal_id)
                    .map_or(HostTerminalState::Closed, |t| t.state)
            } else {
                state
                    .terminals
                    .get(&terminal_id)
                    .map_or(HostTerminalState::Closed, |t| t.state)
            },
            input_generation: a.input_generation,
            reconnect_generation: a.reconnect_generation,
            consecutive_displacements: a.consecutive_displacements,
            pending_inputs: u32::try_from(a.pending.len()).unwrap_or(u32::MAX),
        })
    }
}
