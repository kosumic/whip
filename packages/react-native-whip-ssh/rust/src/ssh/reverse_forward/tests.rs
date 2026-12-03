use super::*;
use crate::ssh::{AgentState, ConnectionLifecycle, RusshHandler, SshSession};
use std::error::Error;
use std::future::{Future, ready};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};

use russh::server;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::TcpListener;

pub(crate) const STALLED_STREAM_COMMAND: &str = "whip-test-stalled-stream";
pub(crate) const STALLED_STREAM_SOCKET: &str = "/whip-test-stalled-stream";

enum ExecFault {
    Reject,
    Hang,
    Response {
        stdout: Vec<u8>,
        stderr: Vec<u8>,
        status: Option<u32>,
    },
}

#[derive(Default)]
struct ServerState {
    auth_key: Option<russh::keys::PublicKey>,
    auth_hashes: Vec<Option<russh::keys::HashAlg>>,
    listeners: RwLock<HashMap<u16, watch::Sender<bool>>>,
    handle: RwLock<Option<server::Handle>>,
    allocated: AtomicUsize,
    cancelled: AtomicUsize,
    home: RwLock<String>,
    home_lookups: AtomicUsize,
    fail_home: AtomicBool,
    sftp_requests: AtomicUsize,
    sftp_bytes_read: AtomicUsize,
    sftp_started: tokio::sync::Notify,
    sftp_gate: RwLock<Option<Arc<Semaphore>>>,
    fail_sftp: AtomicBool,
    command_env: Option<std::collections::BTreeMap<String, String>>,
    deny_streamlocal: AtomicBool,
    tcp_confirmation: parking_lot::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
    reject_sessions: AtomicUsize,
    session_attempts: AtomicUsize,
    session_limit: AtomicUsize,
    session_channels: RwLock<std::collections::HashSet<russh::ChannelId>>,
    session_started: tokio::sync::Notify,
    exec_faults: parking_lot::Mutex<std::collections::VecDeque<ExecFault>>,
    exec_requests: AtomicUsize,
    exec_started: tokio::sync::Notify,
    command_cancellations: RwLock<HashMap<russh::ChannelId, watch::Sender<bool>>>,
    tail_channels: RwLock<Vec<russh::ChannelId>>,
    closed_commands: AtomicUsize,
    next_session_delay_ms: AtomicU64,
    stalled_channels: RwLock<std::collections::HashSet<russh::ChannelId>>,
    stalled_bytes: AtomicUsize,
}

struct KeyAuthentication {
    key: Arc<russh::keys::PrivateKey>,
    hashes: Vec<Option<russh::keys::HashAlg>>,
    advertise: bool,
}

/// A real SSH server on loopback, with actual remote TCP listeners. Tests use
/// the production forwarded-channel handler and owned forward implementation.
pub(crate) struct Fixture {
    pub(crate) ssh: Arc<SshSession>,
    state: Arc<ServerState>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
        for cancel in self
            .state
            .listeners
            .write()
            .drain()
            .map(|(_, cancel)| cancel)
        {
            cancel.send_replace(true);
        }
        let ssh = self.ssh.clone();
        if let Ok(runtime) = crate::runtime() {
            runtime.spawn(async move { ssh.disconnect().await });
        }
    }
}

impl Fixture {
    pub(crate) fn live_session_channels(&self) -> usize {
        self.state.session_channels.read().len()
    }

    pub(crate) fn stalled_channels(&self) -> usize {
        self.state.stalled_channels.read().len()
    }

    pub(crate) fn stalled_bytes(&self) -> usize {
        self.state.stalled_bytes.load(Ordering::Relaxed)
    }

    pub(crate) async fn send_stalled_output(&self, bytes: &[u8]) {
        tokio::time::timeout(Duration::from_secs(3), async {
            while self.stalled_channels() == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("stalled channel must be established before sending output");
        let handle = self.state.handle.read().clone().unwrap();
        let channels: Vec<_> = self.state.stalled_channels.read().iter().copied().collect();
        for channel in channels {
            handle.data(channel, bytes.to_vec()).await.unwrap();
        }
    }

    pub(crate) fn delay_next_session(&self, delay: Duration) {
        self.state
            .next_session_delay_ms
            .store(u64::try_from(delay.as_millis()).unwrap(), Ordering::Relaxed);
    }

    pub(crate) fn reject_next_exec(&self) {
        self.state.exec_faults.lock().push_back(ExecFault::Reject);
    }

    pub(crate) fn hang_next_exec(&self) {
        self.state.exec_faults.lock().push_back(ExecFault::Hang);
    }

    pub(crate) fn respond_next_exec(&self, stdout: &[u8], stderr: &[u8], status: Option<u32>) {
        self.state
            .exec_faults
            .lock()
            .push_back(ExecFault::Response {
                stdout: stdout.to_vec(),
                stderr: stderr.to_vec(),
                status,
            });
    }

    pub(crate) fn closed_commands(&self) -> usize {
        self.state.closed_commands.load(Ordering::Relaxed)
    }

    pub(crate) async fn close_tails(&self) {
        let channels = std::mem::take(&mut *self.state.tail_channels.write());
        let handle = self.state.handle.read().clone().unwrap();
        for channel in channels {
            self.state.session_channels.write().remove(&channel);
            let _ = handle.close(channel).await;
        }
    }

    pub(crate) fn reject_session_channels(&self, count: usize) {
        self.state.reject_sessions.store(count, Ordering::Relaxed);
    }

    pub(crate) fn session_attempts(&self) -> usize {
        self.state.session_attempts.load(Ordering::Relaxed)
    }

    pub(crate) fn limit_sessions(&self, limit: usize) {
        self.state.session_limit.store(limit, Ordering::Relaxed);
    }

    pub(crate) async fn wait_for_session_attempts(&self, count: usize) {
        while self.session_attempts() < count {
            self.state.session_started.notified().await;
        }
    }

    pub(crate) fn exec_requests(&self) -> usize {
        self.state.exec_requests.load(Ordering::Relaxed)
    }

    pub(crate) async fn wait_for_exec_requests(&self, count: usize) {
        while self.exec_requests() < count {
            self.state.exec_started.notified().await;
        }
    }

    pub(crate) async fn new(allow: bool, delay: Duration) -> Result<Self, Box<dyn Error>> {
        Self::with_commands(allow, delay, None).await
    }
    pub(crate) async fn with_commands(
        allow: bool,
        delay: Duration,
        command_env: Option<std::collections::BTreeMap<String, String>>,
    ) -> Result<Self, Box<dyn Error>> {
        Self::with_authentication(allow, delay, command_env, None).await
    }

    pub(crate) async fn with_rsa_authentication(
        key: russh::keys::PrivateKey,
    ) -> Result<Self, Box<dyn Error>> {
        Self::with_rsa_policy(
            key,
            vec![
                Some(russh::keys::HashAlg::Sha512),
                Some(russh::keys::HashAlg::Sha256),
            ],
            true,
        )
        .await
    }

    pub(crate) async fn with_rsa_policy(
        key: russh::keys::PrivateKey,
        hashes: Vec<Option<russh::keys::HashAlg>>,
        advertise: bool,
    ) -> Result<Self, Box<dyn Error>> {
        Self::with_authentication(
            true,
            Duration::ZERO,
            None,
            Some(KeyAuthentication {
                key: Arc::new(key),
                hashes,
                advertise,
            }),
        )
        .await
    }

    async fn with_authentication(
        allow: bool,
        delay: Duration,
        command_env: Option<std::collections::BTreeMap<String, String>>,
        authentication: Option<KeyAuthentication>,
    ) -> Result<Self, Box<dyn Error>> {
        let mut rng =
            russh::keys::ssh_key::rand_core::UnwrapErr(russh::keys::ssh_key::getrandom::SysRng);
        let key = russh::keys::PrivateKey::random(&mut rng, russh::keys::Algorithm::Ed25519)?;
        let public_key = key.public_key().clone();
        let mut config = server::Config {
            keys: vec![key],
            auth_rejection_time: Duration::ZERO,
            ..Default::default()
        };
        let mut client_config = client::Config::default();
        if let Some(authentication) = &authentication {
            config
                .preferred
                .key
                .to_mut()
                .retain(|algorithm| !matches!(algorithm, russh::keys::Algorithm::Rsa { .. }));
            config.preferred.key.to_mut().extend(
                authentication
                    .hashes
                    .iter()
                    .map(|hash| russh::keys::Algorithm::Rsa { hash: *hash }),
            );
            if !authentication.advertise {
                client_config
                    .preferred
                    .kex
                    .to_mut()
                    .retain(|algorithm| *algorithm != russh::kex::EXTENSION_SUPPORT_AS_CLIENT);
            }
        }
        let config = Arc::new(config);
        let listener = TcpListener::bind((BIND_ADDRESS, 0)).await?;
        let address = listener.local_addr()?;
        let state = Arc::new(ServerState {
            auth_key: authentication
                .as_ref()
                .map(|auth| auth.key.public_key().clone()),
            auth_hashes: authentication
                .as_ref()
                .map(|auth| auth.hashes.clone())
                .unwrap_or_default(),
            command_env,
            home: RwLock::new("/home/test".to_owned()),
            ..ServerState::default()
        });
        let server_state = state.clone();
        let task = tokio::spawn(async move {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let handler = ForwardServer {
                state: server_state,
                allow,
                delay,
                channels: HashMap::new(),
            };
            if let Ok(session) = server::run_stream(config, stream, handler).await {
                let _ = session.await;
            }
        });
        let lifecycle = Arc::new(ConnectionLifecycle::default());
        let agent = Arc::new(AgentState::default());
        let reverse_forwards = Arc::new(Routes::default());
        let client = RusshHandler {
            host: BIND_ADDRESS.to_owned(),
            port: address.port(),
            agent: agent.clone(),
            lifecycle: lifecycle.clone(),
            reverse_forwards: reverse_forwards.clone(),
            fixture_key: Some(public_key),
        };
        let mut handle = client::connect(Arc::new(client_config), address, client).await?;
        let authentication = if let Some(authentication) = authentication {
            crate::ssh::authenticate_private_key(&mut handle, "test", authentication.key, None)
                .await
        } else {
            handle
                .authenticate_none("test")
                .await
                .map(|result| result.success())
                .map_err(crate::ssh::TransportError::from)
        };
        match authentication {
            Ok(true) => {}
            Ok(false) => {
                task.abort();
                return Err("Loopback SSH fixture credential was not authenticated".into());
            }
            Err(error) => {
                task.abort();
                return Err(Box::new(error));
            }
        }
        let ssh = Arc::new(SshSession {
            inner: Arc::new(Session {
                builtin_tailcat_ssh: false,
                handle: Arc::new(handle),
                agent,
                lifecycle,
                reverse_forwards,
                remote_home: tokio::sync::Mutex::new(None),
            }),
            resource_key: format!("reverse-forward-test-{}", address.port()),
        });
        Ok(Self { ssh, state, task })
    }

    pub(crate) fn deny_streamlocal(&self) {
        self.state.deny_streamlocal.store(true, Ordering::Relaxed);
    }

    pub(crate) fn local_port(&self, remote_port: u16) -> Option<u16> {
        self.ssh
            .inner
            .reverse_forwards
            .read()
            .get(&remote_port)
            .map(|route| route.target.port())
    }

    pub(crate) fn home_lookups(&self) -> usize {
        self.state.home_lookups.load(Ordering::Relaxed)
    }

    pub(crate) fn set_home(&self, home: &str) {
        *self.state.home.write() = home.to_owned();
    }

    pub(crate) fn fail_next_home(&self) {
        self.state.fail_home.store(true, Ordering::Relaxed);
    }

    pub(crate) fn pause_sftp(&self) -> Arc<Semaphore> {
        let gate = Arc::new(Semaphore::new(0));
        *self.state.sftp_gate.write() = Some(gate.clone());
        gate
    }

    pub(crate) async fn sftp_started(&self) {
        self.state.sftp_started.notified().await;
    }

    pub(crate) fn sftp_requests(&self) -> usize {
        self.state.sftp_requests.load(Ordering::Relaxed)
    }

    pub(crate) fn sftp_bytes_read(&self) -> usize {
        self.state.sftp_bytes_read.load(Ordering::Relaxed)
    }

    pub(crate) fn fail_next_sftp(&self) {
        self.state.fail_sftp.store(true, Ordering::Relaxed);
    }

    pub(crate) fn shared_ssh(&self) -> Arc<SshSession> {
        Arc::new(SshSession {
            inner: self.ssh.inner.clone(),
            resource_key: self.ssh.resource_key.clone(),
        })
    }
}

struct ForwardServer {
    state: Arc<ServerState>,
    allow: bool,
    delay: Duration,
    channels: HashMap<russh::ChannelId, russh::Channel<server::Msg>>,
}
impl Drop for ForwardServer {
    fn drop(&mut self) {
        for cancel in self
            .state
            .listeners
            .write()
            .drain()
            .map(|(_, cancel)| cancel)
        {
            cancel.send_replace(true);
        }
    }
}
impl server::Handler for ForwardServer {
    type Error = russh::Error;

    fn shell_request(
        &mut self,
        channel: russh::ChannelId,
        session: &mut server::Session,
    ) -> impl Future<Output = Result<(), Self::Error>> {
        // Plain shells exercise the same real window-credit stall as the
        // selected exec/socket channels, without blocking the server handler.
        *self.state.handle.write() = Some(session.handle());
        self.state.stalled_channels.write().insert(channel);
        if let Err(error) = session.channel_success(channel) {
            return ready(Err(error));
        }
        // Drain russh's channel mailbox without replenishing SSH window credit.
        // PTY/shell requests and data otherwise fill it just before EOF/Close,
        // blocking the server event loop instead of only the selected writer.
        let mut channel = self.channels.remove(&channel).unwrap();
        tokio::spawn(async move {
            while let Some(message) = channel.wait().await {
                if matches!(message, russh::ChannelMsg::Close) {
                    break;
                }
            }
        });
        ready(Ok(()))
    }

    fn adjust_window(&mut self, channel: russh::ChannelId, current: u32) -> u32 {
        if self.state.stalled_channels.read().contains(&channel) {
            // russh has already granted this adjustment and ignores a zero
            // next target. A target of one prevents subsequent auto-adjusts.
            // Other channels keep their initial window for the sibling probes;
            // control requests and channel close never consume window credit.
            1
        } else {
            current
        }
    }

    fn data(
        &mut self,
        channel: russh::ChannelId,
        bytes: &[u8],
        _session: &mut server::Session,
    ) -> impl Future<Output = Result<(), Self::Error>> {
        if self.state.stalled_channels.read().contains(&channel) {
            self.state
                .stalled_bytes
                .fetch_add(bytes.len(), Ordering::Relaxed);
        }
        ready(Ok(()))
    }

    async fn channel_open_session(
        &mut self,
        channel: russh::Channel<server::Msg>,
        reply: server::ChannelOpenHandle,
        _session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        self.state.session_attempts.fetch_add(1, Ordering::Relaxed);
        self.state.session_started.notify_one();
        let delay = self.state.next_session_delay_ms.swap(0, Ordering::Relaxed);
        if delay > 0 {
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
        if self
            .state
            .reject_sessions
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |count| {
                count.checked_sub(1)
            })
            .is_ok()
        {
            reply
                .reject(russh::ChannelOpenFailure::ResourceShortage)
                .await;
            return Ok(());
        }
        let limit = self.state.session_limit.load(Ordering::Relaxed);
        if limit > 0 && self.state.session_channels.read().len() >= limit {
            reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
            return Ok(());
        }
        self.state.session_channels.write().insert(channel.id());
        self.channels.insert(channel.id(), channel);
        reply.accept().await;
        Ok(())
    }

    fn subsystem_request(
        &mut self,
        channel_id: russh::ChannelId,
        name: &str,
        session: &mut server::Session,
    ) -> impl Future<Output = Result<(), Self::Error>> {
        assert_eq!(name, "sftp");
        let channel = self.channels.remove(&channel_id).unwrap();
        if let Err(error) = session.channel_success(channel_id) {
            return ready(Err(error));
        }
        let handler = SftpServer(self.state.clone());
        tokio::spawn(async move {
            russh_sftp::server::run(channel.into_stream(), handler).await;
        });
        ready(Ok(()))
    }

    async fn exec_request(
        &mut self,
        channel: russh::ChannelId,
        command: &[u8],
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        self.state.exec_requests.fetch_add(1, Ordering::Relaxed);
        self.state.exec_started.notify_one();
        if command == STALLED_STREAM_COMMAND.as_bytes() {
            *self.state.handle.write() = Some(session.handle());
            self.state.stalled_channels.write().insert(channel);
            session.channel_success(channel)?;
            return Ok(());
        }
        let fault = self.state.exec_faults.lock().pop_front();
        if let Some(fault) = fault {
            match fault {
                ExecFault::Reject => {
                    session.channel_failure(channel)?;
                }
                ExecFault::Hang => {
                    session.channel_success(channel)?;
                }
                ExecFault::Response {
                    stdout,
                    stderr,
                    status,
                } => {
                    session.channel_success(channel)?;
                    session.data(channel, stdout)?;
                    session.extended_data(channel, 1, stderr)?;
                    if let Some(status) = status {
                        session.exit_status_request(channel, status)?;
                    }
                    session.eof(channel)?;
                    self.state.session_channels.write().remove(&channel);
                    session.close(channel)?;
                }
            }
            return Ok(());
        }
        if let Some(environment) = self.state.command_env.clone() {
            let command = String::from_utf8_lossy(command).into_owned();
            if command.starts_with("exec sh -c ") {
                self.state.tail_channels.write().push(channel);
            }
            let stream = self
                .channels
                .remove(&channel)
                .ok_or(russh::Error::Inconsistent)?;
            session.channel_success(channel)?;
            let handle = session.handle();
            *self.state.handle.write() = Some(handle.clone());
            let (cancel, mut cancelled) = watch::channel(false);
            self.state
                .command_cancellations
                .write()
                .insert(channel, cancel);
            let state = self.state.clone();
            tokio::spawn(async move {
                let shell = environment
                    .get("WHIP_TEST_REMOTE_SHELL")
                    .map_or("sh", String::as_str);
                let Ok(mut child) = tokio::process::Command::new(shell)
                    .arg("-c")
                    .arg(command)
                    .envs(environment)
                    .kill_on_drop(true)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .spawn()
                else {
                    state.session_channels.write().remove(&channel);
                    let _ = handle.close(channel).await;
                    return;
                };
                let (mut source, writer) = tokio::io::split(stream.into_stream());
                let mut stdin = child.stdin.take().unwrap();
                let input = tokio::spawn(async move {
                    let _ = tokio::io::copy(&mut source, &mut stdin).await;
                });
                let handle_out = handle.clone();
                let mut stdout = child.stdout.take().unwrap();
                let output = tokio::spawn(async move {
                    let mut bytes = [0; 8192];
                    while let Ok(n) = stdout.read(&mut bytes).await {
                        if n == 0 {
                            break;
                        }
                        if handle_out.data(channel, bytes[..n].to_vec()).await.is_err() {
                            break;
                        }
                    }
                });
                let handle_err = handle.clone();
                let mut stderr = child.stderr.take().unwrap();
                let errors = tokio::spawn(async move {
                    let mut bytes = [0; 8192];
                    while let Ok(n) = stderr.read(&mut bytes).await {
                        if n == 0 {
                            break;
                        }
                        if handle_err
                            .extended_data(channel, 1, bytes[..n].to_vec())
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                });
                let status = tokio::select! {
                    status = child.wait() => status,
                    _ = cancelled.changed() => {
                        // Match sshd: close stdin before escalating to process
                        // termination, so EOF supervisors can reap their children.
                        input.abort();
                        match tokio::time::timeout(Duration::from_secs(2), child.wait()).await {
                            Ok(status) => status,
                            Err(_) => {
                                let _ = child.kill().await;
                                child.wait().await
                            }
                        }
                    }
                };
                let _ = output.await;
                let _ = errors.await;
                input.abort();
                let _ = handle
                    .exit_status_request(
                        channel,
                        status
                            .ok()
                            .and_then(|s| s.code())
                            .and_then(|n| u32::try_from(n).ok())
                            .unwrap_or(1),
                    )
                    .await;
                let _ = handle.eof(channel).await;
                state.session_channels.write().remove(&channel);
                let _ = handle.close(channel).await;
                drop(writer);
            });
            return Ok(());
        }
        assert_eq!(command, crate::ssh::REMOTE_HOME_COMMAND.as_bytes());
        self.channels.remove(&channel);
        self.state.home_lookups.fetch_add(1, Ordering::Relaxed);
        session.channel_success(channel)?;
        tokio::time::sleep(self.delay).await;
        let failed = self.state.fail_home.swap(false, Ordering::Relaxed);
        if !failed {
            session.data(channel, self.state.home.read().as_bytes().to_vec())?;
        }
        session.exit_status_request(channel, u32::from(failed))?;
        session.eof(channel)?;
        self.state.session_channels.write().remove(&channel);
        session.close(channel)?;
        Ok(())
    }

    fn channel_close(
        &mut self,
        channel: russh::ChannelId,
        _session: &mut server::Session,
    ) -> impl Future<Output = Result<(), Self::Error>> {
        self.channels.remove(&channel);
        self.state.stalled_channels.write().remove(&channel);
        self.state.session_channels.write().remove(&channel);
        self.state.tail_channels.write().retain(|id| *id != channel);
        self.state.closed_commands.fetch_add(1, Ordering::Relaxed);
        if let Some(cancel) = self.state.command_cancellations.write().remove(&channel) {
            cancel.send_replace(true);
        }
        ready(Ok(()))
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: russh::Channel<server::Msg>,
        host: &str,
        port: u32,
        _originator: &str,
        _originator_port: u32,
        reply: server::ChannelOpenHandle,
        _session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if !self.allow {
            return Ok(());
        }
        let Ok(port) = u16::try_from(port) else {
            return Ok(());
        };
        let Ok(mut target) = TcpStream::connect((host, port)).await else {
            return Ok(());
        };
        let confirmation = self.state.tcp_confirmation.lock().take();
        if let Some(confirmation) = confirmation {
            let _ = confirmation.await;
        }
        reply.accept().await;
        tokio::spawn(async move {
            let mut stream = channel.into_stream();
            let _ = tokio::io::copy_bidirectional(&mut stream, &mut target).await;
        });
        Ok(())
    }

    async fn channel_open_direct_streamlocal(
        &mut self,
        channel: russh::Channel<server::Msg>,
        socket_path: &str,
        reply: server::ChannelOpenHandle,
        session: &mut server::Session,
    ) -> Result<(), Self::Error> {
        if socket_path == STALLED_STREAM_SOCKET {
            *self.state.handle.write() = Some(session.handle());
            self.state.stalled_channels.write().insert(channel.id());
            self.channels.insert(channel.id(), channel);
            reply.accept().await;
            return Ok(());
        }
        if !self.allow || self.state.deny_streamlocal.load(Ordering::Relaxed) {
            return Ok(());
        }
        let Ok(mut target) = tokio::net::UnixStream::connect(socket_path).await else {
            return Ok(());
        };
        reply.accept().await;
        tokio::spawn(async move {
            let mut stream = channel.into_stream();
            let _ = tokio::io::copy_bidirectional(&mut stream, &mut target).await;
        });
        Ok(())
    }

    fn auth_none(
        &mut self,
        _user: &str,
    ) -> impl Future<Output = Result<server::Auth, Self::Error>> {
        ready(Ok(if self.state.auth_key.is_none() {
            server::Auth::Accept
        } else {
            server::Auth::reject()
        }))
    }

    fn auth_publickey(
        &mut self,
        _user: &str,
        key: server::VerifiedPublicKey<'_>,
    ) -> impl Future<Output = Result<server::Auth, Self::Error>> {
        let expected = self
            .state
            .auth_key
            .as_ref()
            .is_some_and(|expected| expected.key_data() == key.public_key.key_data());
        let allowed = match key.algorithm {
            russh::keys::Algorithm::Rsa { hash } => self.state.auth_hashes.contains(hash),
            _ => false,
        };
        ready(Ok(if expected && allowed {
            server::Auth::Accept
        } else {
            server::Auth::reject()
        }))
    }

    async fn tcpip_forward(
        &mut self,
        address: &str,
        port: &mut u32,
        session: &mut server::Session,
    ) -> Result<bool, Self::Error> {
        if !self.allow || address != BIND_ADDRESS {
            return Ok(false);
        }
        let Ok(requested) = u16::try_from(*port) else {
            return Ok(false);
        };
        let Ok(listener) = TcpListener::bind((BIND_ADDRESS, requested)).await else {
            return Ok(false);
        };
        let allocated = listener.local_addr()?.port();
        *port = u32::from(allocated);
        let (stop, mut stopped) = watch::channel(false);
        self.state.listeners.write().insert(allocated, stop);
        self.state.allocated.fetch_add(1, Ordering::Relaxed);
        let handle = session.handle();
        *self.state.handle.write() = Some(handle.clone());
        tokio::spawn(async move {
            loop {
                let connection = tokio::select! {
                    result = listener.accept() => result,
                    _ = stopped.changed() => break,
                };
                let Ok((mut source, peer)) = connection else {
                    break;
                };
                let handle = handle.clone();
                tokio::spawn(async move {
                    let Ok(channel) = handle
                        .channel_open_forwarded_tcpip(
                            BIND_ADDRESS,
                            u32::from(allocated),
                            peer.ip().to_string(),
                            u32::from(peer.port()),
                        )
                        .await
                    else {
                        return;
                    };
                    let mut target = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut source, &mut target).await;
                });
            }
            // Release the socket before dropping the cancellation receiver so
            // the server can acknowledge that the listener has actually closed.
            drop(listener);
        });
        tokio::time::sleep(self.delay).await;
        Ok(true)
    }

    async fn cancel_tcpip_forward(
        &mut self,
        address: &str,
        port: u32,
        _session: &mut server::Session,
    ) -> Result<bool, Self::Error> {
        if address != BIND_ADDRESS {
            return Ok(false);
        }
        let Some(cancel) = u16::try_from(port)
            .ok()
            .and_then(|port| self.state.listeners.write().remove(&port))
        else {
            return Ok(false);
        };
        cancel.send_replace(true);
        cancel.closed().await;
        self.state.cancelled.fetch_add(1, Ordering::Relaxed);
        Ok(true)
    }
}

struct SftpServer(Arc<ServerState>);

impl russh_sftp::server::Handler for SftpServer {
    type Error = russh_sftp::protocol::StatusCode;

    fn unimplemented(&self) -> Self::Error {
        russh_sftp::protocol::StatusCode::OpUnsupported
    }

    async fn init(
        &mut self,
        _version: u32,
        _extensions: HashMap<String, String>,
    ) -> Result<russh_sftp::protocol::Version, Self::Error> {
        self.0.sftp_requests.fetch_add(1, Ordering::Relaxed);
        self.0.sftp_started.notify_one();
        let gate = self.0.sftp_gate.read().clone();
        if let Some(gate) = gate {
            gate.acquire().await.unwrap().forget();
        }
        if self.0.fail_sftp.swap(false, Ordering::Relaxed) {
            return Err(russh_sftp::protocol::StatusCode::Failure);
        }
        Ok(russh_sftp::protocol::Version::new())
    }

    async fn stat(
        &mut self,
        id: u32,
        path: String,
    ) -> Result<russh_sftp::protocol::Attrs, Self::Error> {
        let metadata = tokio::fs::metadata(path)
            .await
            .map_err(|_| russh_sftp::protocol::StatusCode::NoSuchFile)?;
        Ok(russh_sftp::protocol::Attrs {
            id,
            attrs: (&metadata).into(),
        })
    }

    async fn open(
        &mut self,
        id: u32,
        filename: String,
        _pflags: russh_sftp::protocol::OpenFlags,
        _attrs: russh_sftp::protocol::FileAttributes,
    ) -> Result<russh_sftp::protocol::Handle, Self::Error> {
        tokio::fs::File::open(&filename)
            .await
            .map_err(|_| russh_sftp::protocol::StatusCode::NoSuchFile)?;
        Ok(russh_sftp::protocol::Handle {
            id,
            handle: filename,
        })
    }

    async fn fstat(
        &mut self,
        id: u32,
        handle: String,
    ) -> Result<russh_sftp::protocol::Attrs, Self::Error> {
        self.stat(id, handle).await
    }

    async fn read(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        len: u32,
    ) -> Result<russh_sftp::protocol::Data, Self::Error> {
        let mut file = tokio::fs::File::open(handle)
            .await
            .map_err(|_| russh_sftp::protocol::StatusCode::NoSuchFile)?;
        file.seek(std::io::SeekFrom::Start(offset))
            .await
            .map_err(|_| russh_sftp::protocol::StatusCode::Failure)?;
        let mut bytes = Vec::new();
        file.take(u64::from(len))
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| russh_sftp::protocol::StatusCode::Failure)?;
        if bytes.is_empty() {
            return Err(russh_sftp::protocol::StatusCode::Eof);
        }
        self.0
            .sftp_bytes_read
            .fetch_add(bytes.len(), Ordering::Relaxed);
        Ok(russh_sftp::protocol::Data { id, data: bytes })
    }

    fn close(
        &mut self,
        id: u32,
        _handle: String,
    ) -> impl Future<Output = Result<russh_sftp::protocol::Status, Self::Error>> {
        ready(Ok(russh_sftp::protocol::Status {
            id,
            status_code: russh_sftp::protocol::StatusCode::Ok,
            error_message: String::new(),
            language_tag: String::new(),
        }))
    }
}

async fn wait_until(check: impl Fn() -> bool) -> Result<(), Box<dyn Error>> {
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while !check() {
        if std::time::Instant::now() >= deadline {
            return Err("SSH cleanup timed out".into());
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    Ok(())
}

#[test]
fn cancelled_direct_tcp_open_closes_the_late_channel() -> Result<(), Box<dyn Error>> {
    crate::runtime()?.block_on(async {
        let fixture = Fixture::new(true, Duration::ZERO).await?;
        let target = TcpListener::bind((BIND_ADDRESS, 0)).await?;
        let (confirm, hold) = tokio::sync::oneshot::channel();
        *fixture.state.tcp_confirmation.lock() = Some(hold);
        // Accepting the target socket proves the open reached the server.
        // Leaving the select drops the caller before the server can confirm.
        let (mut socket, _) = tokio::select! {
            _ = fixture.ssh.open_direct_tcpip(BIND_ADDRESS, target.local_addr()?.port()) =>
                panic!("channel open completed before confirmation"),
            socket = tokio::time::timeout(Duration::from_secs(2), target.accept()) => socket??,
        };
        confirm
            .send(())
            .map_err(|()| "server dropped confirmation")?;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), socket.read(&mut [0])).await??,
            0
        );
        assert!(fixture.ssh.is_alive());
        Ok(())
    })
}

#[test]
fn reverse_forward_closes_accepted_channel_when_target_refuses() -> Result<(), Box<dyn Error>> {
    crate::runtime()?.block_on(async {
        let fixture = Fixture::new(true, Duration::ZERO).await?;
        // Reserve the port without listening so the forwarded connection is refused.
        let target = tokio::net::TcpSocket::new_v4()?;
        target.bind((Ipv4Addr::LOCALHOST, 0).into())?;
        let forward = fixture
            .ssh
            .open_remote_forward(target.local_addr()?.port())
            .await?;
        let handle = fixture
            .state
            .handle
            .read()
            .clone()
            .ok_or("missing server handle")?;
        let channel = tokio::time::timeout(
            Duration::from_secs(2),
            handle.channel_open_forwarded_tcpip(
                BIND_ADDRESS,
                u32::from(forward.port),
                BIND_ADDRESS,
                1234,
            ),
        )
        .await??;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), channel.into_stream().read(&mut [0]))
                .await??,
            0
        );
        assert!(fixture.ssh.is_alive());
        Ok(())
    })
}

#[test]
fn reverse_forward_moves_bytes_over_ssh_and_closes_active_streams_on_drop()
-> Result<(), Box<dyn Error>> {
    crate::runtime()?.block_on(async {
        let fixture = Fixture::new(true, Duration::ZERO).await?;
        let target = TcpListener::bind((BIND_ADDRESS, 0)).await?;
        let owned = fixture
            .ssh
            .open_remote_forward(target.local_addr()?.port())
            .await?;
        let remote_port = owned.port;
        let mut remote = TcpStream::connect((BIND_ADDRESS, remote_port)).await?;
        remote.write_all(b"hello").await?;
        let (mut local, _) =
            tokio::time::timeout(Duration::from_secs(2), target.accept()).await??;
        let mut message = [0; 5];
        local.read_exact(&mut message).await?;
        assert_eq!(&message, b"hello");
        local.write_all(b"world").await?;
        remote.read_exact(&mut message).await?;
        assert_eq!(&message, b"world");
        drop(owned);
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), remote.read(&mut message)).await??,
            0
        );
        wait_until(|| fixture.state.cancelled.load(Ordering::Relaxed) == 1).await?;
        assert!(fixture.state.listeners.read().is_empty());
        assert!(fixture.ssh.inner.reverse_forwards.read().is_empty());
        assert!(
            TcpStream::connect((BIND_ADDRESS, remote_port))
                .await
                .is_err()
        );
        Ok(())
    })
}

#[test]
fn unexpected_server_channels_cannot_reach_arbitrary_local_ports_or_other_hosts()
-> Result<(), Box<dyn Error>> {
    crate::runtime()?.block_on(async {
        let fixture = Fixture::new(true, Duration::ZERO).await?;
        let target = TcpListener::bind((BIND_ADDRESS, 0)).await?;
        let owned = fixture
            .ssh
            .open_remote_forward(target.local_addr()?.port())
            .await?;
        let handle = fixture
            .state
            .handle
            .read()
            .clone()
            .ok_or("missing server handle")?;
        for (address, port, origin) in [
            ("0.0.0.0", u32::from(owned.port), BIND_ADDRESS),
            (BIND_ADDRESS, u32::from(owned.port) + 1, BIND_ADDRESS),
            (BIND_ADDRESS, u32::from(owned.port), "203.0.113.9"),
        ] {
            assert!(
                tokio::time::timeout(
                    Duration::from_secs(2),
                    handle.channel_open_forwarded_tcpip(address, port, origin, 1234),
                )
                .await?
                .is_err()
            );
        }
        let other = Fixture::new(true, Duration::ZERO).await?;
        let other_owned = other
            .ssh
            .open_remote_forward(target.local_addr()?.port())
            .await?;
        let other_handle = other
            .state
            .handle
            .read()
            .clone()
            .ok_or("missing second server handle")?;
        assert_ne!(owned.port, other_owned.port);
        assert!(
            tokio::time::timeout(
                Duration::from_secs(2),
                other_handle.channel_open_forwarded_tcpip(
                    BIND_ADDRESS,
                    u32::from(owned.port),
                    BIND_ADDRESS,
                    1234
                ),
            )
            .await?
            .is_err()
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(30), target.accept())
                .await
                .is_err()
        );
        Ok(())
    })
}

#[test]
fn cancelled_forward_startup_releases_a_late_remote_allocation() -> Result<(), Box<dyn Error>> {
    crate::runtime()?.block_on(async {
        let fixture = Fixture::new(true, Duration::from_millis(150)).await?;
        let target = TcpListener::bind((BIND_ADDRESS, 0)).await?;
        assert!(
            tokio::time::timeout(
                Duration::from_millis(25),
                fixture.ssh.open_remote_forward(target.local_addr()?.port()),
            )
            .await
            .is_err()
        );
        wait_until(|| fixture.state.cancelled.load(Ordering::Relaxed) == 1).await?;
        assert_eq!(fixture.state.allocated.load(Ordering::Relaxed), 1);
        assert!(fixture.state.listeners.read().is_empty());
        assert!(fixture.ssh.inner.reverse_forwards.read().is_empty());
        Ok(())
    })
}

#[test]
fn host_disconnect_closes_forwarded_connections_and_rejects_new_routes()
-> Result<(), Box<dyn Error>> {
    crate::runtime()?.block_on(async {
        let fixture = Fixture::new(true, Duration::ZERO).await?;
        let target = TcpListener::bind((BIND_ADDRESS, 0)).await?;
        let owned = fixture
            .ssh
            .open_remote_forward(target.local_addr()?.port())
            .await?;
        let mut remote = TcpStream::connect((BIND_ADDRESS, owned.port)).await?;
        let (_local, _) = tokio::time::timeout(Duration::from_secs(2), target.accept()).await??;
        fixture.ssh.disconnect().await;
        let mut buffer = [0];
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), remote.read(&mut buffer)).await??,
            0
        );
        assert!(
            fixture
                .ssh
                .open_remote_forward(target.local_addr()?.port())
                .await
                .is_err()
        );
        assert!(fixture.ssh.inner.reverse_forwards.read().is_empty());
        Ok(())
    })
}
