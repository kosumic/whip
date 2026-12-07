//! Host runtime lifecycle and behavior tests.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use super::*;
use crate::agent_sessions::{
    AgentChatBinding, AgentChatOpenResult, AgentChatStartResult, AgentChatUnavailableReason,
};
use crate::herdr_api::{
    HerdrAgentKind, HerdrAgentSessionInfo, HerdrAgentSessionKind, HerdrAgentStatus,
    HerdrControlError, HerdrControlRequest, HerdrControlResult, HerdrIntegrationInfo,
    HerdrIntegrationInstallResult, HerdrIntegrationState, HerdrPaneInfo, HerdrSessionSnapshot,
    HerdrTabInfo, HerdrTabLaunch, HerdrTabLaunchResult, HerdrTabLaunchStage, HerdrWorkspaceInfo,
};
use crate::herdr_codec::{MAX_PROTOCOL, MIN_PROTOCOL};
use crate::herdr_connection::HerdrRequestReplay;
use crate::herdr_events::HerdrEvent;
use crate::herdr_terminal::HerdrBridgeError;
use crate::host_runtime::connection::{
    HerdrReadinessPollError, HerdrReadinessProbeError, ReadyHerdrSnapshot, ReconnectPhase,
    RecoveryScope, complete_herdr_startup_sync, herdr_readiness_timeout, idempotent_replay,
    initial_connect, poll_herdr_readiness, readiness_probe_error, reconnect_attempt,
    record_reconnect_failure, recovery_scope_for_transport_state, safe_control_replay,
    validate_herdr_protocol, wait_for_reconnect, wait_for_reconnect_delay,
};
use crate::host_runtime::events::apply_herdr_event_batch;
use crate::host_runtime::monitoring::set_monitoring_state;
use crate::host_runtime::remote_files::{
    TransferDelivery, finish_transfer, transfer_setup_step, update_transfer_progress,
};
use crate::host_runtime::terminal::{
    SshShellCloseDisposition, apply_ssh_shell_close, claim_terminal_bridge,
    ssh_shell_open_is_current, wait_for_ssh_shell_open, wait_for_terminal_open,
};
use crate::host_state::ApplyResult;
use crate::remote_ops::{TransferResult, TransferState};

pub(super) static EVENT_SINK_TEST_LOCK: Mutex<()> = Mutex::new(());

#[test]
fn terminal_geometry_normalization_enforces_runtime_minimums() {
    assert_eq!(
        HostTerminalGeometry::normalized(12, 4, 8, 16),
        HostTerminalGeometry {
            columns: MIN_TERMINAL_COLUMNS,
            rows: MIN_TERMINAL_ROWS,
            cell_width_px: 8,
            cell_height_px: 16,
        }
    );
}

struct ReentrantRuntimeSink {
    inner: Arc<RuntimeInner>,
    called: AtomicBool,
    runtime_unlocked: AtomicBool,
    registry_unlocked: AtomicBool,
}

impl HostRuntimeEventSink for ReentrantRuntimeSink {
    fn event(&self, _event: HostRuntimeEvent) {
        self.called.store(true, Ordering::SeqCst);
        self.runtime_unlocked
            .store(self.inner.state.try_lock().is_some(), Ordering::SeqCst);
        self.registry_unlocked
            .store(event_sink().try_write().is_some(), Ordering::SeqCst);
    }
}

#[derive(Default)]
pub(super) struct RecordingRuntimeSink {
    pub(super) events: Mutex<Vec<HostRuntimeEvent>>,
}

impl HostRuntimeEventSink for RecordingRuntimeSink {
    fn event(&self, event: HostRuntimeEvent) {
        self.events.lock().push(event);
    }
}

struct PanickingRuntimeSink;

impl HostRuntimeEventSink for PanickingRuntimeSink {
    fn event(&self, _event: HostRuntimeEvent) {
        panic!("diagnostic listener failed");
    }
}

fn config() -> HostRuntimeConfig {
    HostRuntimeConfig {
        runtime_id: "test".to_owned(),
        ssh: HostSshConfig {
            tailcat_address: None,
            tailcat_private_key: None,
            tailcat_ssh_server: false,
            host: "host.test".to_owned(),
            port: 22,
            username: "user".to_owned(),
            credential: HostSshCredential::Password {
                password: "secret".to_owned(),
            },
            forward_agent: false,
        },
        jump_hosts: Vec::new(),
        herdr_enabled: true,
        herdr_backend: crate::HostHerdrBackend::Legacy,
        session_name: "main".to_owned(),
        herdr_command: "herdr".to_owned(),
        socket_path: None,
        cached_socket_path: None,
    }
}

#[test]
fn runtime_retains_unlocked_keys_for_reconnect_without_their_passphrases()
-> Result<(), Box<dyn std::error::Error>> {
    use russh::keys::{Algorithm, PrivateKey, ssh_key};

    let mut rng = ssh_key::rand_core::UnwrapErr(ssh_key::getrandom::SysRng);
    let key = PrivateKey::random(&mut rng, Algorithm::Ed25519)?;
    let encrypted = key.encrypt(&mut ssh_key::getrandom::SysRng, "test-passphrase")?;
    let mut value = config();
    value.runtime_id = uuid::Uuid::new_v4().to_string();
    value.ssh.credential = HostSshCredential::Key {
        private_key: encrypted.to_openssh(ssh_key::LineEnding::LF)?.to_string(),
        passphrase: Some("test-passphrase".into()),
    };
    let supplied = value.ssh.clone();
    value.jump_hosts.push(HostSshConfig {
        host: "jump.test".into(),
        ..supplied.clone()
    });

    let runtime = create_host_runtime(value)?;
    // Both target and jump hops must remain usable on every new SSH connection.
    for host in
        std::iter::once(&runtime.inner.config.ssh).chain(runtime.inner.config.jump_hosts.iter())
    {
        let HostSshCredential::Key {
            private_key,
            passphrase,
        } = &host.credential
        else {
            panic!("runtime lost its SSH key");
        };
        assert!(passphrase.is_none());
        let retained_key = russh::keys::decode_secret_key(private_key, None)?;
        assert_eq!(retained_key.public_key(), key.public_key());
    }
    // A trust retry or UI reattachment still recognizes the original encrypted key.
    assert!(runtime.matches_ssh_config(supplied.clone()));
    let mut wrong_passphrase = supplied;
    if let HostSshCredential::Key { passphrase, .. } = &mut wrong_passphrase.credential {
        *passphrase = Some("wrong-passphrase".into());
    }
    assert!(!runtime.matches_ssh_config(wrong_passphrase));
    unregister_runtime(&runtime.inner);
    Ok(())
}

#[test]
fn plain_ssh_connect_and_refresh_never_discover_or_open_herdr_sockets()
-> Result<(), Box<dyn std::error::Error>> {
    let _sink_lock = EVENT_SINK_TEST_LOCK.lock();
    crate::runtime()?.block_on(async {
        let fixture = crate::ssh::ReverseForwardFixture::new(true, Duration::ZERO).await?;
        let mut runtime_config = config();
        runtime_config.herdr_enabled = false;
        // Even a saved override must not bypass the host's disabled setting.
        runtime_config.socket_path = Some("/tmp/disabled-herdr.sock".into());
        let mut state = RuntimeState::new(&runtime_config);
        let epoch = state.begin_connect()?;
        let inner = runtime_inner_with_state("plain-ssh", runtime_config, state);
        connection::finish_connection(inner.clone(), epoch, fixture.ssh.clone(), Vec::new(), false)
            .await?;
        let runtime = HostRuntime {
            inner: inner.clone(),
        };
        assert!(runtime.app_session_state().2);
        let refreshed = refresh_host_state_inner(inner.clone()).await;
        assert!(refreshed.snapshot.is_none());
        assert!(refreshed.error.is_none());
        assert!(!refreshed.needs_resync);
        assert_eq!(refreshed.freshness, HostFreshness::Fresh);
        assert!(inner.state.lock().event.is_none());
        assert!(runtime.resolved_socket_path().is_none());
        assert_eq!(fixture.home_lookups(), 0);

        assert!(matches!(
            runtime.resolve_control_socket().await,
            Err(HostRuntimeError::ControlConnectionFailure(_))
        ));
        assert!(matches!(
            control_request_inner(inner.clone(), HerdrControlRequest::Ping).await,
            Err(HerdrControlError::InvalidField(_))
        ));
        assert!(matches!(
            runtime.start_herdr_server().await,
            Err(HostRuntimeError::HerdrUnavailable(_))
        ));
        assert!(matches!(
            runtime.herdr_setup().await,
            Err(HostRuntimeError::HerdrUnavailable(_))
        ));
        assert_eq!(fixture.home_lookups(), 0);
        // Ordinary SSH operations remain available on the same transport.
        assert_eq!(runtime.remote_home().await?, "/home/test");
        assert!(fixture.ssh.is_alive());
        Ok(())
    })
}

fn runtime_inner_with_state(
    id: &str,
    runtime_config: HostRuntimeConfig,
    state: RuntimeState,
) -> Arc<RuntimeInner> {
    let (cancellation, _) = watch::channel(0);
    let (status_tx, _) = watch::channel(state.status());
    let herdr = HerdrConnection::new(
        id.to_owned(),
        runtime_config.session_name.clone(),
        runtime_config.socket_path.clone(),
        runtime_config.cached_socket_path.clone(),
        runtime_config.herdr_enabled,
    );
    Arc::new(RuntimeInner {
        interaction_response: AsyncMutex::new(HashMap::new()),
        id: id.to_owned(),
        incarnation: 1,
        config: zeroize::Zeroizing::new(runtime_config),
        state: Mutex::new(state),
        agents: AgentSessionManager::new(id.to_owned(), 1, herdr.clone()),
        operations: RemoteOperationManager::default(),
        git_discovery: Mutex::new(git_discovery::GitDiscoveryCache::default()),
        git_discovery_operation: AsyncMutex::new(()),
        directory_cache: Mutex::new(directory_cache::DirectoryCache::default()),
        reverse_control: Arc::new(crate::reverse_control::ReverseControl::default()),
        agent_preferences: Mutex::new(agent_controls::AgentPreferences::default()),
        agent_control_operation: AsyncMutex::new(()),
        agent_view: Mutex::new(None),
        agent_view_start: AsyncMutex::new(()),
        agent_view_task: Mutex::new(None),
        agent_view_refresh: Arc::new(Notify::new()),
        latency_transport: AsyncMutex::new(None),
        herdr,
        jump_sessions: Mutex::new(Vec::new()),
        herdr_startup: AsyncMutex::new(()),
        herdr_installation: Mutex::new(None),
        herdr_recovery: AsyncMutex::new(()),
        host_state_refresh: AsyncMutex::new(()),
        shutdown: AsyncMutex::new(()),
        cancellation,
        status_tx,
        terminal_settled: Notify::new(),
        monitoring: Mutex::new(MonitoringState::default()),
        core_attention: Mutex::new(core_attention::State::default()),
        core_projection: Mutex::new(core_projection::State::default()),
        monitoring_changed: Arc::new(Notify::new()),
        reconnect_wakeup: Arc::new(Notify::new()),
    })
}

pub(super) fn connected_runtime_inner(id: &str) -> Arc<RuntimeInner> {
    let runtime_config = config();
    let mut state = RuntimeState::new(&runtime_config);
    state.connection = HostConnectionState::Connected;
    state.generation = 1;
    state.host_state.connection_installed(1);
    state.event = Some(EventSubscriptionRuntime {
        pane_ids: Vec::new(),
        operation_epoch: 1,
        retry_running: false,
    });
    runtime_inner_with_state(id, runtime_config, state)
}

#[test]
fn remote_stat_follows_relative_symlinks_and_preserves_link_paths()
-> Result<(), Box<dyn std::error::Error>> {
    crate::runtime()?.block_on(async {
        let directory = tempfile::tempdir()?;
        let root = directory.path();
        std::fs::create_dir(root.join("target-directory"))?;
        std::fs::write(root.join("target-file"), b"target contents")?;
        for (link, target) in [
            ("directory-link", "target-directory"),
            ("chained-link", "directory-link"),
            ("file-link", "target-file"),
            ("broken-link", "absent"),
        ] {
            std::os::unix::fs::symlink(target, root.join(link))?;
        }
        let fixture = crate::ssh::ReverseForwardFixture::new(true, Duration::ZERO).await?;
        let inner = connected_runtime_inner("symlink-stat");
        inner.herdr.install(1, fixture.ssh.clone());
        let runtime = HostRuntime { inner };
        for (link, expected) in [
            (
                "directory-link",
                crate::remote_ops::RemoteFileKind::Directory,
            ),
            ("chained-link", crate::remote_ops::RemoteFileKind::Directory),
            ("file-link", crate::remote_ops::RemoteFileKind::File),
        ] {
            let path = root.join(link).to_string_lossy().into_owned();
            let entry = runtime.stat_remote_path(path.clone()).await?;
            assert_eq!(entry.kind, expected);
            assert_eq!(entry.path, path);
            assert_eq!(entry.name, link);
        }
        assert!(
            runtime
                .stat_remote_path(root.join("broken-link").to_string_lossy().into_owned())
                .await
                .is_err()
        );
        assert_eq!(fixture.sftp_requests(), 1);
        Ok(())
    })
}

#[test]
fn directory_snapshots_are_normalized_and_isolated_by_host_and_connection() {
    let inner = connected_runtime_inner("directory-cache-host");
    let runtime = HostRuntime {
        inner: inner.clone(),
    };
    let other = HostRuntime {
        inner: connected_runtime_inner("directory-cache-other"),
    };
    let now = std::time::Instant::now();
    let listing = crate::remote_ops::RemoteDirectoryListing {
        path: "/home/projects".to_owned(),
        entries: Vec::new(),
    };
    let request = inner.directory_cache.lock().begin(1, now);
    inner.directory_cache.lock().insert(request, listing, now);
    assert_eq!(
        runtime
            .cached_directory(" /home//projects/./ ".into())
            .unwrap()
            .path,
        "/home/projects"
    );
    assert!(runtime.cached_directory("~".into()).is_none());
    assert!(other.cached_directory("/home/projects".into()).is_none());
    inner.state.lock().connection = HostConnectionState::Disconnected;
    assert!(runtime.cached_directory("/home/projects".into()).is_none());
    {
        let mut state = inner.state.lock();
        state.connection = HostConnectionState::Connected;
        state.generation += 1;
    }
    assert!(runtime.cached_directory("/home/projects".into()).is_none());
}

#[test]
fn absolute_remote_paths_skip_home_lookup_and_preserve_validation()
-> Result<(), Box<dyn std::error::Error>> {
    crate::runtime()?.block_on(async {
        let fixture = crate::ssh::ReverseForwardFixture::new(true, Duration::ZERO).await?;
        let inner = connected_runtime_inner("absolute-remote-paths");
        inner.herdr.install(1, fixture.ssh.clone());
        assert_eq!(
            resolved_remote_path(&inner, Some(" /a//b/../c ")).await?,
            "/a/c"
        );
        assert_eq!(resolved_remote_path(&inner, Some("/../../")).await?, "/");
        assert!(resolved_remote_path(&inner, Some("/a\0b")).await.is_err());
        assert!(resolved_remote_path(&inner, Some("/a\\b")).await.is_err());
        assert_eq!(fixture.home_lookups(), 0);
        Ok(())
    })
}

#[test]
fn relative_remote_paths_share_one_home_lookup() -> Result<(), Box<dyn std::error::Error>> {
    crate::runtime()?.block_on(async {
        let fixture = crate::ssh::ReverseForwardFixture::new(true, Duration::ZERO).await?;
        let inner = connected_runtime_inner("relative-remote-paths");
        inner.herdr.install(1, fixture.ssh.clone());
        for path in [None, Some(""), Some("  "), Some("~")] {
            assert_eq!(resolved_remote_path(&inner, path).await?, "/home/test");
        }
        for path in ["~/project/../a", "a", "./a"] {
            assert_eq!(
                resolved_remote_path(&inner, Some(path)).await?,
                "/home/test/a"
            );
        }
        assert_eq!(fixture.shared_ssh().remote_home().await?, "/home/test");
        assert_eq!(fixture.home_lookups(), 1);
        Ok(())
    })
}

#[test]
fn concurrent_remote_paths_initialize_home_once() -> Result<(), Box<dyn std::error::Error>> {
    crate::runtime()?.block_on(async {
        let fixture =
            crate::ssh::ReverseForwardFixture::new(true, Duration::from_millis(30)).await?;
        let inner = connected_runtime_inner("concurrent-remote-paths");
        inner.herdr.install(1, fixture.ssh.clone());
        let wrapper = fixture.shared_ssh();
        let (first, second, third) = tokio::join!(
            resolved_remote_path(&inner, Some("a")),
            resolved_remote_path(&inner, Some("~/b")),
            wrapper.remote_home(),
        );
        assert_eq!(first?, "/home/test/a");
        assert_eq!(second?, "/home/test/b");
        assert_eq!(third?, "/home/test");
        assert_eq!(fixture.home_lookups(), 1);
        Ok(())
    })
}

#[test]
fn reconnected_remote_paths_use_the_new_connections_home() -> Result<(), Box<dyn std::error::Error>>
{
    crate::runtime()?.block_on(async {
        let first = crate::ssh::ReverseForwardFixture::new(true, Duration::ZERO).await?;
        let inner = connected_runtime_inner("reconnected-remote-paths");
        inner.herdr.install(1, first.ssh.clone());
        assert_eq!(
            resolved_remote_path(&inner, Some("a")).await?,
            "/home/test/a"
        );
        first.ssh.disconnect().await;
        let second = crate::ssh::ReverseForwardFixture::new(true, Duration::ZERO).await?;
        second.set_home("/srv/new-user");
        inner.state.lock().generation = 2;
        inner.herdr.install(2, second.ssh.clone());
        assert_eq!(
            resolved_remote_path(&inner, Some("a")).await?,
            "/srv/new-user/a"
        );
        assert_eq!(first.home_lookups(), 1);
        assert_eq!(second.home_lookups(), 1);
        assert!(first.ssh.remote_home().await.is_err());
        Ok(())
    })
}

#[test]
fn transfer_setup_cancellation_preempts_ready_and_pending_work() {
    crate::runtime().unwrap().block_on(async {
        let (sender, mut cancel) = watch::channel(false);
        sender.send(true).unwrap();
        let mut polled = false;
        let ready = std::future::poll_fn(|_| {
            polled = true;
            std::task::Poll::Ready(Ok::<(), String>(()))
        });
        let error = transfer_setup_step(&mut cancel, ready).await.unwrap_err();
        assert_eq!(error, "transfer cancelled");
        assert!(!polled);

        let (sender, mut cancel) = watch::channel(false);
        let pending = std::future::poll_fn(|_| {
            sender.send(true).unwrap();
            std::task::Poll::<Result<(), String>>::Pending
        });
        let result = tokio::time::timeout(
            Duration::from_secs(1),
            transfer_setup_step(&mut cancel, pending),
        )
        .await
        .unwrap();
        assert_eq!(result.unwrap_err(), error);
    });
}

#[test]
fn transfer_completion_rejects_replaced_or_disconnected_connections() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    clear_host_runtime_event_sink();
    crate::runtime().unwrap().block_on(async {
        for (generation, connection) in [
            (2, HostConnectionState::Connected),
            (1, HostConnectionState::Disconnected),
        ] {
            let inner = connected_runtime_inner("stale-transfer-test");
            let (id, _, notify) = inner.operations.begin_transfer(1).unwrap();
            {
                let mut state = inner.state.lock();
                state.generation = generation;
                state.connection = connection;
            }
            finish_transfer(
                &inner,
                &id,
                1,
                Ok(TransferResult {
                    transfer_id: id.clone(),
                    local_path: None,
                    remote_path: None,
                }),
                TransferDelivery::Bridge,
            );
            tokio::time::timeout(Duration::from_secs(1), notify.notified())
                .await
                .unwrap();
            let runtime = HostRuntime { inner };
            assert_eq!(
                runtime.transfer_progress(id.clone()).unwrap().state,
                TransferState::Failed
            );
            assert!(matches!(
                runtime.await_transfer(id).await,
                Err(HostRuntimeError::TransferFailure(message))
                    if message == "host connection changed during transfer"
            ));
        }
    });
}

#[test]
fn transfer_cancellation_wins_over_late_progress_and_success_after_reconnect() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    clear_host_runtime_event_sink();
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("cancelled-transfer-test");
        let (id, cancel, _) = inner.operations.begin_transfer(1).unwrap();
        update_transfer_progress(&inner, &id, 3, Some(10), TransferDelivery::Bridge);
        let runtime = HostRuntime { inner };
        assert!(runtime.cancel_transfer(id.clone()));
        assert!(*cancel.borrow());
        runtime.inner.state.lock().generation = 2;
        update_transfer_progress(&runtime.inner, &id, 10, Some(10), TransferDelivery::Bridge);
        finish_transfer(
            &runtime.inner,
            &id,
            1,
            Ok(TransferResult {
                transfer_id: id.clone(),
                local_path: None,
                remote_path: None,
            }),
            TransferDelivery::Bridge,
        );
        let progress = runtime.transfer_progress(id.clone()).unwrap();
        assert_eq!(progress.state, TransferState::Cancelled);
        assert_eq!(progress.bytes_transferred, 3);
        assert!(matches!(
            runtime.await_transfer(id).await,
            Err(HostRuntimeError::TransferCancelled(message)) if message == "transfer cancelled"
        ));
    });
}

#[test]
fn recoverable_download_survives_reconnect_but_explicit_disconnect_still_cancels_it() {
    let inner = connected_runtime_inner("download-recovery");
    let (download, cancel, _) = inner.operations.begin_resumable_download(1).unwrap();
    let (upload, upload_cancel, _) = inner.operations.begin_transfer(1).unwrap();
    inner
        .operations
        .interrupt_generation(1, "connection lost", true);
    assert!(!*cancel.borrow());
    assert!(*upload_cancel.borrow());
    assert!(
        inner
            .operations
            .transfers
            .lock()
            .get(&download)
            .unwrap()
            .result
            .is_none()
    );
    assert!(
        inner
            .operations
            .transfers
            .lock()
            .get(&upload)
            .unwrap()
            .result
            .as_ref()
            .unwrap()
            .is_err()
    );
    // Disconnect must also stop a download still waiting on an older generation.
    inner.operations.cancel_generation(2, "explicit disconnect");
    assert!(*cancel.borrow());
    assert!(
        inner
            .operations
            .transfers
            .lock()
            .get(&download)
            .unwrap()
            .result
            .as_ref()
            .unwrap()
            .is_err()
    );
}

#[test]
fn verified_download_can_complete_after_reconnect_and_progress_can_restart_for_a_changed_source() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    clear_host_runtime_event_sink();
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("verified-download");
        let (id, _cancel, _) = inner.operations.begin_resumable_download(1).unwrap();
        update_transfer_progress(&inner, &id, 100, Some(500), TransferDelivery::Bridge);
        update_transfer_progress(&inner, &id, 0, Some(600), TransferDelivery::Bridge);
        assert_eq!(
            inner
                .operations
                .transfers
                .lock()
                .get(&id)
                .unwrap()
                .progress
                .bytes_transferred,
            0
        );
        inner.state.lock().generation = 2;
        finish_transfer(
            &inner,
            &id,
            1,
            Ok(TransferResult {
                transfer_id: id.clone(),
                local_path: Some("/verified".into()),
                remote_path: None,
            }),
            TransferDelivery::Bridge,
        );
        let runtime = HostRuntime { inner };
        assert_eq!(
            runtime
                .await_transfer(id)
                .await
                .unwrap()
                .local_path
                .as_deref(),
            Some("/verified")
        );
    });
}

#[test]
fn file_manager_download_recovers_across_an_actual_ssh_generation_change()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    clear_host_runtime_event_sink();
    crate::runtime()?.block_on(async {
        let directory = tempfile::tempdir()?;
        let source = directory.path().join("source");
        let destination = directory.path().join("destination");
        std::fs::create_dir(&destination)?;
        let payload = vec![37; 8 * 1024 * 1024];
        std::fs::write(&source, &payload)?;
        let first = crate::ssh::ReverseForwardFixture::new(true, Duration::ZERO).await?;
        let second = crate::ssh::ReverseForwardFixture::new(true, Duration::ZERO).await?;
        let inner = connected_runtime_inner("download-generation-change");
        inner.herdr.install(1, first.ssh.clone());
        publish_lifecycle_status(&inner);
        let runtime = HostRuntime {
            inner: inner.clone(),
        };
        let admitted = Arc::new(Mutex::new(None));
        let admission = admitted.clone();
        let id = runtime.start_native_download(
            source.to_str().unwrap().into(),
            destination.to_str().unwrap().into(),
            Box::new(move |transfer| {
                *admission.lock() = Some(transfer.to_owned());
            }),
        )?;
        assert_eq!(admitted.lock().as_deref(), Some(id.as_str()));
        drop(admitted);
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let progress = runtime.transfer_progress(id.clone()).unwrap();
                if progress.bytes_transferred > 0 {
                    assert!(progress.bytes_transferred < payload.len() as u64);
                    break;
                }
                assert_ne!(progress.state, TransferState::Failed);
                tokio::task::yield_now().await;
            }
        })
        .await?;
        inner.state.lock().connection = HostConnectionState::Reconnecting;
        invalidate_remote_operations(&inner, 1, "test network interruption");
        inner.herdr.clear(1);
        publish_lifecycle_status(&inner);
        first.ssh.disconnect().await;
        inner.herdr.install(2, second.ssh.clone());
        {
            let mut state = inner.state.lock();
            state.generation = 2;
            state.connection = HostConnectionState::Connected;
        }
        publish_lifecycle_status(&inner);
        let result =
            tokio::time::timeout(Duration::from_secs(20), runtime.await_transfer(id)).await??;
        assert_eq!(std::fs::read(result.local_path.unwrap())?, payload);
        assert_eq!(std::fs::read_dir(&destination)?.count(), 1);
        Ok(())
    })
}

fn desired_ssh_shell(
    state: HostTerminalState,
    geometry: HostTerminalGeometry,
    operation_epoch: u64,
) -> SshShellRuntime {
    SshShellRuntime {
        directory: shell_directory::ShellDirectory::default(),
        desired_open: true,
        state,
        geometry,
        dispatched_geometry: (state == HostTerminalState::Attached).then_some(geometry),
        operation_epoch,
        reconnect_attempt: 0,
        retry_running: false,
    }
}

#[test]
fn close_ssh_shell_reclaims_backpressured_worker() -> Result<(), Box<dyn std::error::Error>> {
    crate::runtime()?.block_on(async {
        let fixture = crate::ssh::ReverseForwardFixture::with_commands(
            true,
            Duration::ZERO,
            Some(std::collections::BTreeMap::new()),
        )
        .await?;
        let inner = connected_runtime_inner("shell-shutdown");
        inner.herdr.install(1, fixture.ssh.clone());
        let runtime = HostRuntime { inner };
        for full in [true, false] {
            crate::ssh::stream_shutdown_tests::established_shell_shutdown(
                &fixture,
                Some(full),
                |id| {
                    runtime.bind_terminal_renderer(id.into(), "shutdown-renderer".into(), true);
                    runtime.inner.state.lock().ssh_shells.insert(
                        id.into(),
                        desired_ssh_shell(
                            HostTerminalState::Attached,
                            HostTerminalGeometry::normalized(80, 24, 8, 16),
                            1,
                        ),
                    );
                    assert!(runtime.has_ssh_shell(id.into()));
                    runtime.close_ssh_shell(id.into());
                    runtime.close_ssh_shell(id.into());
                    assert!(!runtime.has_ssh_shell(id.into()));
                    assert!(!runtime.inner.state.lock().ssh_shells.contains_key(id));
                    assert!(
                        !runtime
                            .inner
                            .state
                            .lock()
                            .terminal_admission
                            .contains_key(id)
                    );
                    Ok(())
                },
            )
            .await?;
        }
        Ok(())
    })
}

fn empty_ready_snapshot() -> ReadyHerdrSnapshot {
    let mut snapshot = batch_test_snapshot();
    snapshot.protocol = MAX_PROTOCOL;
    snapshot.focused_workspace_id = None;
    snapshot.focused_tab_id = None;
    snapshot.focused_pane_id = None;
    snapshot.agents.clear();
    snapshot.workspaces.clear();
    snapshot.tabs.clear();
    snapshot.panes.clear();
    snapshot.layouts.clear();
    ReadyHerdrSnapshot { snapshot }
}

#[test]
fn managed_agent_names_are_native_owned_and_stable() {
    assert_eq!(
        managed_agent_name("  42 Review / Fix  ", HerdrAgentKind::Codex, 2.0),
        "review-fix"
    );
    assert_eq!(
        managed_agent_name("---", HerdrAgentKind::OpenCode, 3.0),
        "opencode-3"
    );
    assert_eq!(
        managed_agent_name(
            "A very long tab label whose agent name must be bounded",
            HerdrAgentKind::Claude,
            1.0,
        ),
        "a-very-long-tab-label-whose-agen"
    );
}

fn integration_info(target: HerdrAgentKind, state: HerdrIntegrationState) -> HerdrIntegrationInfo {
    HerdrIntegrationInfo {
        target: target.as_str().to_owned(),
        label: target.as_str().to_owned(),
        command: target.as_str().to_owned(),
        available: true,
        state,
    }
}

#[test]
fn integration_status_uses_socket_list_states_for_all_agents() {
    crate::runtime().unwrap().block_on(async {
        for (state, expected) in [
            (
                HerdrIntegrationState::Current,
                AgentIntegrationStatus::Current,
            ),
            (
                HerdrIntegrationState::NotInstalled,
                AgentIntegrationStatus::NotInstalled,
            ),
            (
                HerdrIntegrationState::Outdated,
                AgentIntegrationStatus::Outdated,
            ),
            (
                HerdrIntegrationState::NeedsRepair,
                AgentIntegrationStatus::NeedsRepair,
            ),
        ] {
            for kind in [
                HerdrAgentKind::Claude,
                HerdrAgentKind::Codex,
                HerdrAgentKind::OpenCode,
            ] {
                let status = integration_status_with_request(kind, |request| async move {
                    assert_eq!(request, HerdrControlRequest::IntegrationList);
                    Ok(HerdrControlResult::IntegrationList {
                        integrations: vec![integration_info(kind, state)],
                    })
                })
                .await
                .unwrap();
                assert_eq!(status, expected);
            }
        }

        let missing =
            integration_status_with_request(HerdrAgentKind::Codex, |request| async move {
                assert_eq!(request, HerdrControlRequest::IntegrationList);
                Ok(HerdrControlResult::IntegrationList {
                    integrations: vec![integration_info(
                        HerdrAgentKind::OpenCode,
                        HerdrIntegrationState::Current,
                    )],
                })
            })
            .await
            .unwrap();
        assert_eq!(missing, AgentIntegrationStatus::Unknown);

        let error = integration_status_with_request(HerdrAgentKind::Codex, |_| async {
            Ok(HerdrControlResult::Ok)
        })
        .await
        .unwrap_err();
        assert!(matches!(error, HerdrControlError::UnsupportedResponse(_)));
    });
}

#[test]
fn integration_status_and_install_share_the_control_request_path() {
    crate::runtime().unwrap().block_on(async {
        let server_state = Arc::new(Mutex::new(HerdrIntegrationState::Outdated));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let control_request = |request: HerdrControlRequest| {
            let server_state = server_state.clone();
            let requests = requests.clone();
            async move {
                requests.lock().push(request.clone());
                match request {
                    HerdrControlRequest::IntegrationList => {
                        Ok(HerdrControlResult::IntegrationList {
                            integrations: vec![integration_info(
                                HerdrAgentKind::Codex,
                                *server_state.lock(),
                            )],
                        })
                    }
                    HerdrControlRequest::IntegrationInstall { kind } => {
                        *server_state.lock() = HerdrIntegrationState::Current;
                        Ok(HerdrControlResult::IntegrationInstalled {
                            install: HerdrIntegrationInstallResult {
                                kind,
                                messages: vec!["installed".to_owned()],
                            },
                        })
                    }
                    _ => panic!("integration flow requested a non-control operation"),
                }
            }
        };

        assert_eq!(
            integration_status_with_request(HerdrAgentKind::Codex, control_request)
                .await
                .unwrap(),
            AgentIntegrationStatus::Outdated
        );
        install_integration_with_request(HerdrAgentKind::Codex, control_request)
            .await
            .unwrap();
        assert_eq!(
            integration_status_with_request(HerdrAgentKind::Codex, control_request)
                .await
                .unwrap(),
            AgentIntegrationStatus::Current
        );
        assert_eq!(
            *requests.lock(),
            [
                HerdrControlRequest::IntegrationList,
                HerdrControlRequest::IntegrationInstall {
                    kind: HerdrAgentKind::Codex,
                },
                HerdrControlRequest::IntegrationList,
            ]
        );
    });
}

#[test]
fn disconnected_integration_methods_return_control_transport_errors() {
    crate::runtime().unwrap().block_on(async {
        let runtime_config = config();
        let inner = runtime_inner_with_state(
            "integration-disconnected",
            runtime_config.clone(),
            RuntimeState::new(&runtime_config),
        );
        let runtime = HostRuntime { inner };
        assert!(matches!(
            runtime
                .agent_integration_status(HerdrAgentKind::Codex)
                .await,
            Err(HerdrControlError::TransportDisconnected(_))
        ));
        assert!(matches!(
            runtime
                .install_agent_integration(HerdrAgentKind::Codex)
                .await,
            Err(HerdrControlError::TransportDisconnected(_))
        ));
    });
}

#[test]
fn readiness_retries_transient_socket_failures_until_snapshot_is_ready() {
    crate::runtime().unwrap().block_on(async {
        let attempts = Arc::new(AtomicU64::new(0));
        let attempts_for_probe = attempts.clone();
        let mut ready = Some(empty_ready_snapshot());
        let result = poll_herdr_readiness(
            Instant::now() + Duration::from_millis(100),
            Duration::from_millis(1),
            Duration::from_millis(2),
            move || {
                let attempt = attempts_for_probe.fetch_add(1, Ordering::SeqCst) + 1;
                std::future::ready(if attempt < 3 {
                    Err(HerdrReadinessProbeError::Retryable(
                        "socket not ready yet".to_owned(),
                    ))
                } else {
                    Ok(ready.take().expect("ready result is returned once"))
                })
            },
        )
        .await;

        assert!(result.is_ok());
        assert_eq!(attempts.load(Ordering::SeqCst), 3);
    });
}

#[test]
fn readiness_deadline_preserves_a_typed_timeout_reason() {
    crate::runtime().unwrap().block_on(async {
        let result = poll_herdr_readiness(
            Instant::now() + Duration::from_millis(10),
            Duration::from_millis(2),
            Duration::from_millis(4),
            || {
                std::future::ready(Err(HerdrReadinessProbeError::Retryable(
                    "socket not ready yet".to_owned(),
                )))
            },
        )
        .await;

        assert!(matches!(
            result,
            Err(HerdrReadinessPollError::Timeout(message))
                if message == "socket not ready yet"
        ));
        assert!(matches!(
            herdr_readiness_timeout("socket not ready yet"),
            HostRuntimeError::HerdrReadinessTimeout {
                timeout_ms: 12_000,
                last_error,
            } if last_error == "socket not ready yet"
        ));
    });
}

#[test]
fn unsupported_herdr_protocol_is_permanent_instead_of_timing_out() {
    assert!(matches!(
        validate_herdr_protocol(MIN_PROTOCOL - 1),
        Err(HostRuntimeError::HerdrProtocolMismatch { expected, received })
            if expected == herdr_protocol_label() && received == MIN_PROTOCOL - 1
    ));
    assert!(validate_herdr_protocol(MIN_PROTOCOL).is_ok());
    assert!(validate_herdr_protocol(MAX_PROTOCOL).is_ok());
}

#[test]
fn ssh_disconnect_during_readiness_is_not_retried_as_socket_startup() {
    let inner = connected_runtime_inner("readiness-disconnect-test");
    let error = readiness_probe_error(
        &inner,
        1,
        HerdrControlError::TransportDisconnected("channel closed".to_owned()),
    );
    assert!(matches!(
        error,
        HerdrReadinessProbeError::Permanent(HostRuntimeError::RuntimeDisconnected(_))
    ));
}

#[test]
fn stale_startup_snapshot_cannot_install_into_a_replacement_generation() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    clear_host_runtime_event_sink();
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("stale-startup-test");
        let (_, token) = begin_host_state_sync(&inner);
        {
            let mut state = inner.state.lock();
            state.generation = 2;
            state.host_state.connection_installed(2);
        }

        let result =
            complete_herdr_startup_sync(inner.clone(), 1, token, empty_ready_snapshot()).await;

        assert!(matches!(result, Err(HostRuntimeError::StaleOperation(_))));
        assert!(
            inner
                .state
                .lock()
                .host_state
                .projection()
                .snapshot
                .is_none()
        );
    });
}

#[test]
fn offline_cache_export_reads_native_revision_without_projecting_host_state() {
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("offline-cache-export");
        let runtime = HostRuntime {
            inner: inner.clone(),
        };
        assert!(runtime.export_offline_cache(None).await.unwrap().is_none());
        {
            let mut state = inner.state.lock();
            let token = state.host_state.begin_sync(1);
            assert_eq!(
                state
                    .host_state
                    .complete_sync(token, batch_test_snapshot(), 10),
                ApplyResult::Applied,
            );
        }
        let cache = runtime.export_offline_cache(None).await.unwrap().unwrap();
        let expected = inner.state.lock().host_state.projection();
        assert_eq!(cache.revision, expected.revision);
        assert_eq!(
            crate::app_core::offline::decode(&cache.blob)
                .unwrap()
                .snapshot,
            expected.snapshot,
        );
        assert!(
            runtime
                .export_offline_cache(Some(cache.revision))
                .await
                .unwrap()
                .is_none()
        );
    });
}

#[test]
fn startup_success_installs_authoritative_host_state_and_emits_it() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("startup-state-test");
        let sink = Arc::new(RecordingRuntimeSink::default());
        set_host_runtime_event_sink(sink.clone());
        let (_, token) = begin_host_state_sync(&inner);

        complete_herdr_startup_sync(inner.clone(), 1, token, empty_ready_snapshot())
            .await
            .unwrap();

        clear_host_runtime_event_sink();
        let state = inner.state.lock().host_state.projection();
        assert!(state.snapshot.is_some());
        assert_eq!(inner.state.lock().protocol, Some(MAX_PROTOCOL));
        assert!(sink.events.lock().iter().any(|event| matches!(
            event,
            HostRuntimeEvent::HostStateChanged { state, .. } if state.snapshot.is_some()
        )));
    });
}

async fn simulated_serialized_start(
    inner: Arc<RuntimeInner>,
    ready: Arc<AtomicBool>,
    launches: Arc<AtomicU64>,
) {
    let _startup = inner.herdr_startup.lock().await;
    if ready.load(Ordering::SeqCst) {
        return;
    }
    launches.fetch_add(1, Ordering::SeqCst);
    tokio::task::yield_now().await;
    ready.store(true, Ordering::SeqCst);
}

#[test]
fn already_ready_and_duplicate_start_requests_do_not_duplicate_launches() {
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("duplicate-start-test");
        let ready = Arc::new(AtomicBool::new(false));
        let launches = Arc::new(AtomicU64::new(0));
        tokio::join!(
            simulated_serialized_start(inner.clone(), ready.clone(), launches.clone()),
            simulated_serialized_start(inner.clone(), ready.clone(), launches.clone()),
        );
        assert_eq!(launches.load(Ordering::SeqCst), 1);

        simulated_serialized_start(inner, ready, launches.clone()).await;
        assert_eq!(launches.load(Ordering::SeqCst), 1);
    });
}

#[test]
fn typed_launch_intent_selects_exactly_one_native_second_step() {
    let snapshot = batch_test_snapshot();
    let tab = &snapshot.tabs[0];
    let root_pane = &snapshot.panes[0];

    assert!(launch_request(tab, root_pane, HerdrTabLaunch::Shell).is_none());
    assert!(matches!(
        launch_request(
            tab,
            root_pane,
            HerdrTabLaunch::Agent {
                kind: HerdrAgentKind::Codex,
                args: Vec::new(),
            },
        ),
        Some((
            HerdrTabLaunchStage::AgentStart,
            HerdrControlRequest::AgentStart {
                kind: HerdrAgentKind::Codex,
                ..
            }
        ))
    ));
    assert!(matches!(
        launch_request(
            tab,
            root_pane,
            HerdrTabLaunch::Agent {
                kind: HerdrAgentKind::OpenCode,
                args: Vec::new(),
            },
        ),
        Some((
            HerdrTabLaunchStage::AgentStart,
            HerdrControlRequest::AgentStart {
                kind: HerdrAgentKind::OpenCode,
                ..
            }
        ))
    ));
    assert_eq!(
        launch_request(
            tab,
            root_pane,
            HerdrTabLaunch::Command {
                command: "echo codex is installed".to_owned(),
            },
        ),
        Some((
            HerdrTabLaunchStage::CommandInput,
            HerdrControlRequest::PaneSendInput {
                pane_id: "pane-1".to_owned(),
                text: "echo codex is installed".to_owned(),
                keys: vec!["enter".to_owned()],
            }
        ))
    );
}

#[test]
fn new_tab_agent_launch_retries_busy_shell_without_recreating_tab() {
    crate::runtime().unwrap().block_on(async {
        let snapshot = lifecycle_snapshot();
        let tab = snapshot.tabs[0].clone();
        let root_pane = snapshot.panes[0].clone();
        let launch = HerdrTabLaunch::Agent {
            kind: HerdrAgentKind::Codex,
            args: vec!["--profile".to_owned(), "work".to_owned()],
        };
        let (_, expected_start) = launch_request(&tab, &root_pane, launch.clone()).unwrap();
        let created = HerdrControlResult::TabCreated {
            tab: tab.clone(),
            root_pane: root_pane.clone(),
        };
        let mut responses = std::collections::VecDeque::from([
            Ok(created),
            Err(HerdrControlError::ProtocolError(
                "agent_pane_busy".to_owned(),
                "shell is initializing".to_owned(),
            )),
            Ok(HerdrControlResult::AgentStarted {
                agent: snapshot.agents[0].clone(),
                argv: vec![
                    "codex".to_owned(),
                    "--profile".to_owned(),
                    "work".to_owned(),
                ],
            }),
        ]);
        let mut requests = Vec::new();

        let result = create_tab_with_launch_using(
            tab.workspace_id.clone(),
            tab.label.clone(),
            launch,
            |request| {
                requests.push(request);
                std::future::ready(responses.pop_front().unwrap())
            },
        )
        .await
        .unwrap();

        assert_eq!(requests.len(), 3);
        assert!(matches!(requests[0], HerdrControlRequest::TabCreate { .. }));
        assert_eq!(requests[1], expected_start);
        assert_eq!(requests[2], expected_start);
        assert_eq!(result, HerdrTabLaunchResult::Created { tab, root_pane });
    });
}

#[test]
fn cancelled_reverse_control_launch_preserves_existing_session_across_reconnect()
-> Result<(), Box<dyn std::error::Error>> {
    use crate::reverse_control::tests::{
        bridge_port, config_token, port_closes, recovery_owner, recovery_pane, wire,
    };
    use crate::reverse_control::{agent_launch, new_session};
    use serde_json::json;

    crate::runtime()?.block_on(async {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("host.json");
        let mut inner = connected_runtime_inner("reverse-control-launch-race");
        Arc::get_mut(&mut inner)
            .ok_or("runtime already shared")?
            .reverse_control = recovery_owner(&path);
        let owner = &inner.reverse_control;
        let fixture = crate::ssh::ReverseForwardFixture::new(true, Duration::ZERO).await?;
        let pane_a = recovery_pane();
        let info_a = new_session(&inner.id, &pane_a)?;
        let launch = HerdrTabLaunch::Agent {
            kind: HerdrAgentKind::Codex,
            args: Vec::new(),
        };
        let configured = owner
            .prepare(
                fixture.ssh.clone(),
                info_a.clone(),
                agent_launch(launch.clone())?,
            )
            .await?;
        let token_a = config_token(&configured)?;
        let port = bridge_port(owner)?;
        let initialize = json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18"}
        });
        assert_eq!(
            crate::reverse_control::tests::metadata(
                owner,
                port,
                &info_a.session_id,
                &token_a,
                &initialize
            )
            .await?
            .status,
            200
        );
        owner.reconcile(std::slice::from_ref(&pane_a));
        let saved_a = std::fs::read(&path)?;
        assert!(owner.connected_terminal(&pane_a.terminal_id));

        let generation = inner.state.lock().generation;
        let tab = lifecycle_snapshot().tabs[0].clone();
        let mut pane_b = pane_a.clone();
        pane_b.pane_id = "pane-b".to_owned();
        pane_b.terminal_id = "terminal-pane-b".to_owned();
        let info_b = new_session(&inner.id, &pane_b)?;
        let session_b = info_b.session_id.clone();
        let prepare = async {
            let configured = owner
                .prepare(
                    fixture.ssh.clone(),
                    info_b,
                    agent_launch(launch).map_err(HerdrControlError::InvalidField)?,
                )
                .await
                .map_err(HerdrControlError::TransportDisconnected)?;
            assert_eq!(owner.list().len(), 2);
            // Force the reconnect after registration, before the launch's
            // generation check. Installing the replacement increments it.
            assert!(
                inner
                    .state
                    .lock()
                    .begin_reconnect(Some(generation), "launch race")
                    .is_some()
            );
            owner.suspend();
            fixture.ssh.disconnect().await;
            let mut state = inner.state.lock();
            let epoch = state.epoch;
            assert!(state.install_connection(epoch));
            drop(state);
            Ok(configured)
        };
        let result = launch_reverse_control_in_created_tab(
            &inner,
            generation,
            tab.clone(),
            pane_b.clone(),
            session_b,
            prepare,
        )
        .await;
        assert_eq!(
            result,
            HerdrTabLaunchResult::LaunchFailed {
                tab,
                root_pane: pane_b,
                stage: HerdrTabLaunchStage::AgentStart,
                failure: HerdrControlError::RequestCancelled(
                    "SSH changed during browser launch".to_owned(),
                )
                .into(),
            }
        );
        let sessions = owner.list();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].session_id, info_a.session_id);
        assert!(owner.needs_resume());
        assert_eq!(std::fs::read(&path)?, saved_a);

        port_closes(port).await?;
        let replacement = crate::ssh::ReverseForwardFixture::new(true, Duration::ZERO).await?;
        owner.resume(replacement.ssh.clone()).await?;
        assert!(owner.connected_terminal(&pane_a.terminal_id));
        let ping = json!({"jsonrpc": "2.0", "id": 2, "method": "ping"});
        assert_eq!(
            wire(port, &info_a.session_id, &token_a, "POST", &ping, "")
                .await?
                .status,
            200
        );
        owner.shutdown();
        Ok(())
    })
}

#[test]
fn new_tab_launch_does_not_replay_other_errors_or_command_input() {
    crate::runtime().unwrap().block_on(async {
        let snapshot = batch_test_snapshot();
        let tab = snapshot.tabs[0].clone();
        let root_pane = snapshot.panes[0].clone();
        let agent = HerdrTabLaunch::Agent {
            kind: HerdrAgentKind::Codex,
            args: Vec::new(),
        };
        let cases = [
            (
                agent.clone(),
                HerdrControlError::RequestTimeout("timeout".to_owned()),
            ),
            (
                agent.clone(),
                HerdrControlError::TransportDisconnected("disconnected".to_owned()),
            ),
            (
                agent.clone(),
                HerdrControlError::RequestCancelled("connection changed".to_owned()),
            ),
            (
                agent,
                HerdrControlError::ProtocolError(
                    "agent_name_taken".to_owned(),
                    "duplicate name".to_owned(),
                ),
            ),
            (
                HerdrTabLaunch::Command {
                    command: "npm test".to_owned(),
                },
                HerdrControlError::ProtocolError("agent_pane_busy".to_owned(), "busy".to_owned()),
            ),
        ];
        for (launch, error) in cases {
            let (stage, _) = launch_request(&tab, &root_pane, launch.clone()).unwrap();
            let mut requests = Vec::new();
            let result = create_tab_with_launch_using(
                tab.workspace_id.clone(),
                tab.label.clone(),
                launch,
                |request| {
                    requests.push(request);
                    std::future::ready(if requests.len() == 1 {
                        Ok(HerdrControlResult::TabCreated {
                            tab: tab.clone(),
                            root_pane: root_pane.clone(),
                        })
                    } else {
                        Err(error.clone())
                    })
                },
            )
            .await
            .unwrap();

            assert_eq!(requests.len(), 2);
            assert_eq!(
                result,
                HerdrTabLaunchResult::LaunchFailed {
                    tab: tab.clone(),
                    root_pane: root_pane.clone(),
                    stage,
                    failure: error.into(),
                }
            );
        }
    });
}

#[test]
fn new_tab_agent_launch_stops_retrying_busy_shell_and_preserves_created_tab() {
    crate::runtime().unwrap().block_on(async {
        let snapshot = batch_test_snapshot();
        let tab = snapshot.tabs[0].clone();
        let root_pane = snapshot.panes[0].clone();
        let error = HerdrControlError::ProtocolError("agent_pane_busy".to_owned(), "still busy".to_owned());
        let mut requests = Vec::new();
        let started = Instant::now();
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            create_tab_with_launch_using(
                tab.workspace_id.clone(),
                tab.label.clone(),
                HerdrTabLaunch::Command { command: "codex".to_owned() },
                |request| {
                    let response = if matches!(request, HerdrControlRequest::TabCreate { .. }) {
                        Ok(HerdrControlResult::TabCreated { tab: tab.clone(), root_pane: root_pane.clone() })
                    } else {
                        Err(error.clone())
                    };
                    requests.push(request);
                    std::future::ready(response)
                },
            ),
        ).await.unwrap().unwrap();

        assert!(started.elapsed() >= Duration::from_secs(2));
        assert!(requests.len() > 2);
        assert!(requests[1..].iter().all(|request| matches!(request, HerdrControlRequest::AgentStart { pane_id, .. } if pane_id == &root_pane.pane_id)));
        assert_eq!(result, HerdrTabLaunchResult::LaunchFailed {
            tab, root_pane, stage: HerdrTabLaunchStage::AgentStart, failure: error.into(),
        });
    });
}

#[test]
fn rust_interprets_direct_agent_commands_without_consuming_shell_syntax() {
    assert_eq!(
        normalize_tab_launch(HerdrTabLaunch::Command {
            command: " opencode --model \"current model\" ".to_owned(),
        }),
        Ok(HerdrTabLaunch::Agent {
            kind: HerdrAgentKind::OpenCode,
            args: vec!["--model".to_owned(), "current model".to_owned()],
        })
    );
    assert_eq!(
        normalize_tab_launch(HerdrTabLaunch::Command {
            command: "codex --profile work".to_owned(),
        }),
        Ok(HerdrTabLaunch::Agent {
            kind: HerdrAgentKind::Codex,
            args: vec!["--profile".to_owned(), "work".to_owned()],
        })
    );
    for command in [
        "opencode --model \"$MODEL\"",
        "opencode && echo done",
        "echo codex is installed",
        "opencode --model \"unterminated",
        "/usr/bin/codex foo",
        "env FOO=bar codex foo",
        "command codex foo",
        "FOO=x codex foo",
    ] {
        assert_eq!(
            normalize_tab_launch(HerdrTabLaunch::Command {
                command: command.to_owned(),
            }),
            Ok(HerdrTabLaunch::Command {
                command: command.to_owned(),
            })
        );
    }
}

#[test]
fn pane_submission_sequence_is_one_semantic_native_operation() {
    let requests = pane_submission_requests(
        "pane-1".to_owned(),
        vec![
            "review".to_owned(),
            String::new(),
            "/tmp/image.png".to_owned(),
        ],
    );
    assert_eq!(requests.len(), 3);
    assert!(matches!(
        &requests[0],
        (
            HerdrControlRequest::PaneSendInput { text, keys, .. },
            true
        ) if text == "review" && keys.is_empty()
    ));
    assert!(matches!(
        &requests[1],
        (HerdrControlRequest::PaneSendText { text, .. }, false) if text == " "
    ));
    assert!(matches!(
        &requests[2],
        (
            HerdrControlRequest::PaneSendInput { text, keys, .. },
            true
        ) if text == "/tmp/image.png" && keys == &["enter"]
    ));

    assert!(matches!(
        pane_submission_requests("pane-1".to_owned(), Vec::new()).as_slice(),
        [(HerdrControlRequest::PaneSendKeys { keys, .. }, false)] if keys == &["enter"]
    ));
}

pub(super) fn batch_test_snapshot() -> HerdrSessionSnapshot {
    let pane = |id: &str| HerdrPaneInfo {
        pane_id: id.to_owned(),
        terminal_id: format!("terminal-{id}"),
        workspace_id: "workspace".to_owned(),
        tab_id: "tab".to_owned(),
        focused: id == "pane-1",
        cwd: None,
        foreground_cwd: None,
        label: None,
        agent: None,
        title: None,
        terminal_title: None,
        terminal_title_stripped: None,
        display_agent: None,
        agent_status: HerdrAgentStatus::Idle,
        state_labels: None,
        tokens: None,
        agent_session: None,
        scroll: None,
        revision: 0.0,
    };
    HerdrSessionSnapshot {
        version: "test".to_owned(),
        protocol: 22,
        focused_workspace_id: Some("workspace".to_owned()),
        focused_tab_id: Some("tab".to_owned()),
        focused_pane_id: Some("pane-1".to_owned()),
        agents: Vec::new(),
        workspaces: vec![HerdrWorkspaceInfo {
            workspace_id: "workspace".to_owned(),
            number: 1.0,
            label: "workspace".to_owned(),
            focused: true,
            pane_count: 2.0,
            tab_count: 1.0,
            active_tab_id: "tab".to_owned(),
            agent_status: HerdrAgentStatus::Idle,
            tokens: None,
            worktree: None,
        }],
        tabs: vec![HerdrTabInfo {
            tab_id: "tab".to_owned(),
            workspace_id: "workspace".to_owned(),
            number: 1.0,
            label: "tab".to_owned(),
            label_is_custom: None,
            focused: true,
            pane_count: 2.0,
            agent_status: HerdrAgentStatus::Idle,
        }],
        panes: vec![pane("pane-1"), pane("pane-2")],
        layouts: Vec::new(),
    }
}

#[test]
fn workspace_open_selects_known_panes_without_a_transport() {
    let inner = connected_runtime_inner("workspace-open-offline");
    {
        let mut state = inner.state.lock();
        let token = state.host_state.begin_sync(1);
        state
            .host_state
            .complete_sync(token, batch_test_snapshot(), 1);
        state.connection = HostConnectionState::Reconnecting;
    }
    let runtime = HostRuntime { inner };
    let pane = crate::runtime()
        .unwrap()
        .block_on(runtime.open_workspace("workspace".to_owned()))
        .unwrap()
        .unwrap();
    assert_eq!(pane.pane_id, "pane-1");
}

#[test]
fn workspace_pane_preference_uses_active_tab_then_focused_tab_then_first_tab() {
    use crate::herdr_selection::preferred_workspace_pane;

    let mut snapshot = batch_test_snapshot();
    let mut active_tab = snapshot.tabs[0].clone();
    active_tab.tab_id = "active-tab".to_owned();
    active_tab.focused = false;
    snapshot.tabs.push(active_tab);
    let mut active_pane = snapshot.panes[0].clone();
    active_pane.tab_id = "active-tab".to_owned();
    active_pane.pane_id = "active-pane".to_owned();
    snapshot.panes.push(active_pane);
    snapshot.workspaces[0].active_tab_id = "active-tab".to_owned();
    assert_eq!(
        preferred_workspace_pane(&snapshot, "workspace")
            .unwrap()
            .pane_id,
        "active-pane"
    );

    snapshot.workspaces[0].active_tab_id = "missing-tab".to_owned();
    snapshot.panes[0].focused = false;
    snapshot.panes[1].focused = true;
    assert_eq!(
        preferred_workspace_pane(&snapshot, "workspace")
            .unwrap()
            .pane_id,
        "pane-2"
    );

    snapshot.tabs[0].focused = false;
    snapshot.panes[1].focused = false;
    assert_eq!(
        preferred_workspace_pane(&snapshot, "workspace")
            .unwrap()
            .pane_id,
        "pane-1"
    );
    assert!(preferred_workspace_pane(&snapshot, "missing-workspace").is_none());
    snapshot.panes.retain(|pane| pane.tab_id == "active-tab");
    assert!(preferred_workspace_pane(&snapshot, "workspace").is_none());
}

#[test]
fn workspace_open_waits_for_focus_and_selects_the_refreshed_pane() {
    let focus_completed = std::cell::Cell::new(false);
    let inner = connected_runtime_inner("workspace-open-refresh");
    let refreshed = {
        let mut state = inner.state.lock();
        let token = state.host_state.begin_sync(1);
        state
            .host_state
            .complete_sync(token, batch_test_snapshot(), 1);
        state.host_state.projection()
    };
    let pane = crate::runtime()
        .unwrap()
        .block_on(actions::focus_and_refresh_workspace(
            "workspace".to_owned(),
            |request| {
                assert_eq!(
                    request,
                    HerdrControlRequest::WorkspaceFocus {
                        workspace_id: "workspace".to_owned()
                    }
                );
                async {
                    tokio::task::yield_now().await;
                    focus_completed.set(true);
                    Ok(HerdrControlResult::Ok)
                }
            },
            || async {
                assert!(focus_completed.get());
                refreshed
            },
        ))
        .unwrap()
        .unwrap();
    assert_eq!(pane.pane_id, "pane-1");
}

#[test]
fn workspace_open_does_not_refresh_after_focus_rejection() {
    let error =
        HerdrControlError::ProtocolError("not_found".to_owned(), "workspace missing".to_owned());
    let result = crate::runtime()
        .unwrap()
        .block_on(actions::focus_and_refresh_workspace(
            "missing-workspace".to_owned(),
            |_| async { Err(error.clone()) },
            || async { panic!("a rejected focus must not refresh") },
        ));
    assert_eq!(result, Err(error));
}

#[test]
fn workspace_open_reports_no_pane_for_empty_or_failed_refreshes() {
    let inner = connected_runtime_inner("workspace-open-empty");
    let mut refreshed = {
        let mut state = inner.state.lock();
        let token = state.host_state.begin_sync(1);
        state
            .host_state
            .complete_sync(token, batch_test_snapshot(), 1);
        state.host_state.projection()
    };
    // A failed refresh can retain an earlier snapshot. Do not open its pane.
    refreshed.sync_status = HostSyncStatus::Error;
    let mut empty = inner.state.lock().host_state.projection();
    empty.snapshot.as_mut().unwrap().panes.clear();
    for projection in [refreshed, empty] {
        let pane = crate::runtime()
            .unwrap()
            .block_on(actions::focus_and_refresh_workspace(
                "workspace".to_owned(),
                |_| async { Ok(HerdrControlResult::Ok) },
                || async { projection },
            ))
            .unwrap();
        assert!(pane.is_none());
    }
}

pub(super) fn agent_chat_snapshot(
    agent: Option<(&str, &str)>,
    display_agent: Option<&str>,
) -> HerdrSessionSnapshot {
    let mut snapshot = batch_test_snapshot();
    let pane = &mut snapshot.panes[0];
    pane.agent = display_agent.map(str::to_owned);
    pane.display_agent = display_agent.map(str::to_owned);
    pane.agent_session = agent.map(|(agent, value)| HerdrAgentSessionInfo {
        source: format!("herdr:{agent}"),
        agent: agent.to_owned(),
        kind: HerdrAgentSessionKind::Id,
        value: value.to_owned(),
    });
    snapshot
}

pub(super) fn install_agent_chat_snapshot(
    inner: &Arc<RuntimeInner>,
    snapshot: HerdrSessionSnapshot,
) {
    {
        let mut state = inner.state.lock();
        let generation = state.generation;
        let token = state.host_state.begin_sync(generation);
        assert_eq!(
            state.host_state.complete_sync(token, snapshot, 1),
            ApplyResult::Applied
        );
    }
    emit_host_state(inner);
}

#[test]
fn host_status_updates_do_not_open_transcripts_before_cache_admission() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    for status in [
        HerdrAgentStatus::Working,
        HerdrAgentStatus::Blocked,
        HerdrAgentStatus::Done,
        HerdrAgentStatus::Idle,
        HerdrAgentStatus::Unknown,
    ] {
        let inner = connected_runtime_inner("transcript-preload");
        let runtime = HostRuntime {
            inner: inner.clone(),
        };
        let original = "11111111-1111-4111-8111-111111111111";
        let replacement_id = "22222222-2222-4222-8222-222222222222";
        let mut snapshot = agent_chat_snapshot(Some(("codex", original)), Some("codex"));
        // Only the bounded cache may admit an unfocused transcript.
        snapshot.panes[0].focused = false;
        snapshot.panes[0].agent_status = status;
        snapshot.panes[1].agent_status = status;
        snapshot.panes[1].display_agent = Some("codex".to_owned());
        install_agent_chat_snapshot(&inner, snapshot.clone());
        assert!(
            runtime
                .current_agent_chat("terminal-pane-1".to_owned())
                .is_none()
        );
        assert!(
            runtime
                .current_agent_chat("terminal-pane-2".to_owned())
                .is_none()
        );
        let binding = bound(
            runtime
                .open_agent_chat("terminal-pane-1".to_owned())
                .unwrap(),
        );
        install_agent_chat_snapshot(&inner, snapshot.clone());
        assert_eq!(
            runtime
                .current_agent_chat("terminal-pane-1".to_owned())
                .unwrap()
                .binding_token,
            binding.binding_token
        );
        snapshot.panes[0].agent_session.as_mut().unwrap().value = replacement_id.to_owned();
        install_agent_chat_snapshot(&inner, snapshot);
        let replacement = runtime
            .current_agent_chat("terminal-pane-1".to_owned())
            .unwrap();
        assert_eq!(replacement.session_id, replacement_id);
        assert_ne!(replacement.binding_token, binding.binding_token);
    }
}

#[test]
fn typed_agent_controls_restore_through_app_core_and_herd_without_a_host_revision_change()
-> Result<(), Box<dyn std::error::Error>> {
    use crate::reverse_control::ReverseControlState;

    let _guard = EVENT_SINK_TEST_LOCK.lock();
    for kind in [HerdrAgentKind::Codex, HerdrAgentKind::Claude] {
        let name = kind.as_str();
        let inner = connected_runtime_inner("typed-agent-controls");
        let runtime = Arc::new(HostRuntime {
            inner: inner.clone(),
        });
        let mut initial = agent_chat_snapshot(Some((name, "original")), Some(name));
        initial.agents = lifecycle_snapshot().agents;
        for agent in &mut initial.agents {
            agent.agent = Some(name.to_owned());
        }
        install_agent_chat_snapshot(&inner, initial);
        let core = crate::AppCore::new();
        core.open_session(inner.id.clone(), "host".to_owned(), true);
        let before = core.attach_runtime(inner.id.clone(), runtime.clone());
        let control = &before.sessions[0].agent_controls[0];
        assert_eq!(control.kind, kind);
        assert_eq!(control.session_id.as_deref(), Some("original"));
        assert_eq!(control.reverse_control_state, ReverseControlState::Off);
        assert_eq!(core.view().revision, before.revision);

        // AppCore has already inferred a default before asynchronous storage restore.
        runtime.restore_agent_preferences(
            serde_json::json!({"agents": [{
                "terminalId": control.terminal_id,
                "kind": name, "sessionId": "original", "reverseControl": true,
                "args": ["--model", "test"]
            }]})
            .to_string(),
        )?;
        let restored = core.view();
        assert!(restored.revision > before.revision);
        assert_eq!(
            restored.sessions[0].host_state,
            before.sessions[0].host_state
        );
        let control = &restored.sessions[0].agent_controls[0];
        assert!(control.reverse_control);
        assert!(!control.connected);
        assert_eq!(
            control.reverse_control_state,
            ReverseControlState::RestartRequired
        );
        let herd = core.herd_view(Vec::new(), None, None);
        assert_eq!(herd.agents[0].control.as_ref(), Some(control));
        assert_eq!(core.view().revision, restored.revision);

        install_agent_chat_snapshot(
            &inner,
            agent_chat_snapshot(Some((name, "replacement")), Some(name)),
        );
        let replacement = core.view();
        let control = &replacement.sessions[0].agent_controls[0];
        assert_eq!(control.session_id.as_deref(), Some("replacement"));
        assert!(!control.reverse_control);
        assert_eq!(control.reverse_control_state, ReverseControlState::Off);

        let detached = core.detach_runtime(inner.id.clone());
        assert!(detached.sessions[0].agent_controls.is_empty());
        assert!(core.herd_view(Vec::new(), None, None).agents.is_empty());
    }
    Ok(())
}

#[test]
fn typed_agent_controls_retain_preferences_while_stale_and_prune_closed_terminals()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    let inner = connected_runtime_inner("typed-agent-retention");
    let runtime = HostRuntime {
        inner: inner.clone(),
    };
    install_agent_chat_snapshot(
        &inner,
        agent_chat_snapshot(Some(("codex", "original")), Some("codex")),
    );
    assert_eq!(runtime.agent_control_views().len(), 1);
    runtime.restore_agent_preferences(
        serde_json::json!({"agents": [{
            "terminalId": "temporarily-absent", "kind": "opencode", "reverseControl": true
        }]})
        .to_string(),
    )?;
    inner
        .state
        .lock()
        .host_state
        .mark_reconnecting("network lost".to_owned());
    assert_eq!(runtime.agent_control_views().len(), 2);
    install_agent_chat_snapshot(
        &inner,
        agent_chat_snapshot(Some(("codex", "original")), Some("codex")),
    );
    let controls = runtime.agent_control_views();
    assert_eq!(controls.len(), 1);
    assert_eq!(controls[0].terminal_id, "terminal-pane-1");
    Ok(())
}

fn bound(result: AgentChatOpenResult) -> AgentChatBinding {
    match result {
        AgentChatOpenResult::Bound { binding } => binding,
        AgentChatOpenResult::NoChat { reason, .. } => {
            panic!("expected an agent Chat binding, got {reason:?}")
        }
    }
}

#[test]
fn workspace_creation_preserves_app_readiness_during_reconciliation() {
    use crate::app_core::{AppConnectionStatus, AppCore};

    let _guard = EVENT_SINK_TEST_LOCK.lock();
    let inner = connected_runtime_inner("workspace-readiness");
    let snapshot = batch_test_snapshot();
    install_agent_chat_snapshot(&inner, snapshot.clone());
    let core = AppCore::new();
    core.open_session("session".to_owned(), "host".to_owned(), true);
    core.attach_runtime(
        "session".to_owned(),
        Arc::new(HostRuntime {
            inner: inner.clone(),
        }),
    );
    core.open_pane_terminal("session".to_owned(), snapshot.panes[0].pane_id.clone());
    let active_terminal = snapshot.panes[0].terminal_id.clone();
    let assert_ready = || {
        let view = core.view();
        let session = &view.sessions[0];
        assert_eq!(session.connection_status, AppConnectionStatus::Ready);
        assert_eq!(
            session.terminal_rail.active_terminal_id.as_deref(),
            Some(active_terminal.as_str())
        );
        session.host_state.clone().unwrap()
    };

    let mut workspace = snapshot.workspaces[0].clone();
    workspace.workspace_id = "created-workspace".to_owned();
    workspace.active_tab_id = "created-tab".to_owned();
    let mut tab = snapshot.tabs[0].clone();
    tab.workspace_id.clone_from(&workspace.workspace_id);
    tab.tab_id.clone_from(&workspace.active_tab_id);
    let mut root_pane = snapshot.panes[0].clone();
    root_pane.workspace_id.clone_from(&workspace.workspace_id);
    root_pane.tab_id.clone_from(&tab.tab_id);
    root_pane.pane_id = "created-pane".to_owned();
    root_pane.terminal_id = "created-terminal".to_owned();
    assert!(matches!(
        inner.state.lock().host_state.apply_control_result(
            1,
            &HerdrControlRequest::WorkspaceCreate {
                label: None,
                cwd: None,
            },
            &HerdrControlResult::WorkspaceCreated {
                workspace: workspace.clone(),
                tab,
                root_pane,
            },
        ),
        ApplyResult::NeedsResync(_)
    ));
    core.select_workspace_view("session".to_owned(), workspace.workspace_id.clone());
    let state = assert_ready();
    assert_eq!(state.freshness, HostFreshness::Stale);
    assert!(state.needs_resync);
    let authoritative = state.snapshot.unwrap();
    assert_eq!(
        authoritative.workspaces.len(),
        snapshot.workspaces.len() + 1
    );
    assert_eq!(
        core.view().sessions[0].selection.workspace_id.as_deref(),
        Some(workspace.workspace_id.as_str())
    );

    let (_, token) = begin_host_state_sync(&inner);
    assert_eq!(assert_ready().sync_status, HostSyncStatus::Syncing);
    assert_eq!(
        inner
            .state
            .lock()
            .host_state
            .complete_sync(token, authoritative, 20),
        ApplyResult::Applied
    );
    assert_eq!(assert_ready().freshness, HostFreshness::Fresh);

    let (_, token) = begin_host_state_sync(&inner);
    inner
        .state
        .lock()
        .host_state
        .fail_sync(token, "snapshot request failed".to_owned());
    let state = assert_ready();
    assert_eq!(state.sync_status, HostSyncStatus::Error);
    assert!(state.needs_resync);
}

#[test]
fn app_readiness_waits_for_each_connection_initial_sync() {
    use crate::app_core::{AppConnectionStatus, AppCore};

    let _guard = EVENT_SINK_TEST_LOCK.lock();
    let inner = connected_runtime_inner("connection-readiness");
    let core = AppCore::new();
    core.open_session("session".to_owned(), "host".to_owned(), true);
    core.attach_runtime(
        "session".to_owned(),
        Arc::new(HostRuntime {
            inner: inner.clone(),
        }),
    );
    let assert_status = |expected| {
        assert_eq!(core.view().sessions[0].connection_status, expected);
    };
    assert_status(AppConnectionStatus::Connected);
    install_agent_chat_snapshot(&inner, batch_test_snapshot());
    assert_status(AppConnectionStatus::Ready);

    let (epoch, _) = inner
        .state
        .lock()
        .begin_reconnect(Some(1), "connection lost")
        .unwrap();
    assert_status(AppConnectionStatus::Reconnecting);
    assert!(inner.state.lock().install_connection(epoch));
    assert_status(AppConnectionStatus::Connected);
    {
        let mut state = inner.state.lock();
        let token = state.host_state.begin_sync(2);
        state
            .host_state
            .fail_sync(token, "initial snapshot failed".to_owned());
    }
    assert_status(AppConnectionStatus::Connected);
    install_agent_chat_snapshot(&inner, batch_test_snapshot());
    assert_status(AppConnectionStatus::Ready);
    inner.state.lock().disconnect();
    assert_status(AppConnectionStatus::Disconnected);
}

#[test]
fn connected_host_without_herdr_remains_available_for_server_startup() {
    use crate::app_core::{AppConnectionStatus, AppCore};

    let inner = connected_runtime_inner("unavailable-herdr-readiness");
    {
        let mut state = inner.state.lock();
        let token = state.host_state.begin_sync(1);
        state
            .host_state
            .fail_sync(token, "Herdr is not running".to_owned());
    }
    let core = AppCore::new();
    core.open_session("session".to_owned(), "host".to_owned(), true);
    let view = core.attach_runtime("session".to_owned(), Arc::new(HostRuntime { inner }));
    assert_eq!(
        view.sessions[0].connection_status,
        AppConnectionStatus::Ready
    );
    assert!(
        view.sessions[0]
            .host_state
            .as_ref()
            .unwrap()
            .snapshot
            .is_none()
    );
}

#[test]
fn terminal_scroll_read_is_scoped_and_never_disables_host_readiness() {
    use crate::app_core::{AppConnectionStatus, AppCore};
    use crate::herdr_api::HerdrPaneScrollInfo;

    let _guard = EVENT_SINK_TEST_LOCK.lock();
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("terminal-scroll-read");
        let snapshot = batch_test_snapshot();
        let terminal_id = snapshot.panes[0].terminal_id.clone();
        let pane_id = snapshot.panes[0].pane_id.clone();
        install_agent_chat_snapshot(&inner, snapshot.clone());
        inner.state.lock().terminals.insert(
            terminal_id.clone(),
            TerminalRuntime {
                state: HostTerminalState::Attached,
                takeover: true,
                columns: 80,
                rows: 24,
                cell_width_px: 8,
                cell_height_px: 16,
                operation_epoch: 1,
                reconnect_attempt: 0,
                retry_running: false,
                bridge_id: None,
            },
        );
        let core = AppCore::new();
        core.open_session("session".to_owned(), "host".to_owned(), true);
        core.attach_runtime(
            "session".to_owned(),
            Arc::new(HostRuntime {
                inner: inner.clone(),
            }),
        );
        let assert_ready = || {
            assert_eq!(
                core.view().sessions[0].connection_status,
                AppConnectionStatus::Ready
            );
        };
        let mut response = snapshot.panes[0].clone();
        response.scroll = Some(HerdrPaneScrollInfo {
            offset_from_bottom: 3.0,
            max_offset_from_bottom: 100.0,
            viewport_rows: 30.0,
        });
        terminal::refresh_terminal_scroll_using(inner.clone(), terminal_id.clone(), 1, |request| {
            assert_eq!(request, HerdrControlRequest::PaneGet { pane_id });
            assert_ready();
            std::future::ready(Ok(HerdrControlResult::PaneInfo {
                pane: response.clone(),
            }))
        })
        .await
        .unwrap();
        assert_ready();
        assert_eq!(
            inner
                .state
                .lock()
                .host_state
                .projection()
                .snapshot
                .unwrap()
                .panes[0]
                .scroll,
            response.scroll
        );

        let before = inner.state.lock().host_state.projection();
        assert!(
            terminal::refresh_terminal_scroll_using(
                inner.clone(),
                terminal_id.clone(),
                1,
                |_| async {
                    Err(HerdrControlError::TransportDisconnected(
                        "metadata read failed".to_owned(),
                    ))
                }
            )
            .await
            .is_err()
        );
        assert_eq!(inner.state.lock().host_state.projection(), before);
        assert_ready();

        response.scroll.as_mut().unwrap().offset_from_bottom = 8.0;
        terminal::refresh_terminal_scroll_using(inner.clone(), terminal_id.clone(), 1, |_| async {
            inner
                .state
                .lock()
                .terminals
                .get_mut(&terminal_id)
                .unwrap()
                .operation_epoch = 2;
            Ok(HerdrControlResult::PaneInfo { pane: response })
        })
        .await
        .unwrap();
        assert_eq!(inner.state.lock().host_state.projection(), before);
        assert_ready();
    });
}

#[test]
fn inline_interaction_requires_a_fresh_blocked_pane_and_the_current_binding() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    let inner = connected_runtime_inner("inline-interaction-identity");
    let runtime = HostRuntime {
        inner: inner.clone(),
    };
    let session = "11111111-1111-4111-8111-111111111111";
    let mut snapshot = agent_chat_snapshot(Some(("codex", session)), None);
    snapshot.panes[0].agent_status = HerdrAgentStatus::Blocked;
    install_agent_chat_snapshot(&inner, snapshot.clone());
    let binding = bound(runtime.open_agent_chat("terminal-pane-1".into()).unwrap());
    let target =
        || interaction::interaction_target(&inner, "terminal-pane-1", &binding.binding_token);
    assert_eq!(target().unwrap().0, "pane-1");
    assert!(
        interaction::interaction_target(&inner, "terminal-pane-2", &binding.binding_token).is_err()
    );
    assert!(
        interaction::interaction_target(&inner, "terminal-pane-1", "obsolete-binding").is_err()
    );

    snapshot.panes[0].agent_status = HerdrAgentStatus::Working;
    install_agent_chat_snapshot(&inner, snapshot.clone());
    assert!(target().is_err());
    snapshot.panes[0].agent_status = HerdrAgentStatus::Blocked;
    install_agent_chat_snapshot(&inner, snapshot.clone());
    assert!(target().is_ok());
    inner.state.lock().host_state.begin_sync(1);
    assert!(target().is_err());
    install_agent_chat_snapshot(&inner, snapshot.clone());
    assert!(target().is_ok());
    snapshot.panes[0].agent_session.as_mut().unwrap().value =
        "22222222-2222-4222-8222-222222222222".into();
    install_agent_chat_snapshot(&inner, snapshot);
    assert!(target().is_err());
}

#[test]
fn agent_chat_resolution_uses_authoritative_agent_sessions() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    let codex = "11111111-1111-4111-8111-111111111111";
    let inner = connected_runtime_inner("agent-chat-resolution");
    let runtime = HostRuntime {
        inner: inner.clone(),
    };
    install_agent_chat_snapshot(&inner, agent_chat_snapshot(Some(("codex", codex)), None));

    let binding = bound(
        runtime
            .open_agent_chat("terminal-pane-1".to_owned())
            .unwrap(),
    );
    assert_eq!(binding.pane_id, "pane-1");
    assert_eq!(binding.agent, AgentTranscriptKind::Codex);
    assert_eq!(binding.session_id, codex);
    assert_eq!(
        binding.transcript_key,
        format!("agent-chat-resolution\ncodex\n{codex}")
    );

    install_agent_chat_snapshot(
        &inner,
        agent_chat_snapshot(Some(("opencode", "ses_abc123")), None),
    );
    let replacement = runtime
        .current_agent_chat("terminal-pane-1".to_owned())
        .expect("HostState reconciliation should replace the binding");
    assert_eq!(replacement.agent, AgentTranscriptKind::OpenCode);
    assert_eq!(replacement.session_id, "ses_abc123");
    assert_ne!(replacement.binding_token, binding.binding_token);
    install_agent_chat_snapshot(&inner, agent_chat_snapshot(Some(("claude", codex)), None));
    let claude = runtime
        .current_agent_chat("terminal-pane-1".to_owned())
        .unwrap();
    assert_eq!(claude.agent, AgentTranscriptKind::Claude);
    assert_eq!(claude.session_id, codex);
    assert_eq!(claude.state.agent, AgentTranscriptKind::Claude);
    assert_eq!(
        claude.transcript_key,
        format!("agent-chat-resolution\nclaude\n{codex}")
    );
    assert_ne!(claude.binding_token, replacement.binding_token);
    let mut pi_snapshot = agent_chat_snapshot(Some(("pi", "/custom/pi-session.jsonl")), None);
    pi_snapshot.panes[0].agent_session.as_mut().unwrap().kind = HerdrAgentSessionKind::Path;
    install_agent_chat_snapshot(&inner, pi_snapshot);
    let pi = runtime
        .current_agent_chat("terminal-pane-1".into())
        .unwrap();
    assert_eq!(pi.agent, AgentTranscriptKind::Pi);
    assert_eq!(pi.session_id, "/custom/pi-session.jsonl");
    assert_eq!(pi.state.agent, AgentTranscriptKind::Pi);
    assert_ne!(pi.binding_token, claude.binding_token);
    install_agent_chat_snapshot(
        &inner,
        agent_chat_snapshot(Some(("pi", "pi-session")), None),
    );
    let by_id = runtime
        .current_agent_chat("terminal-pane-1".into())
        .unwrap();
    assert_eq!(by_id.session_id, "pi-session");
    assert_ne!(by_id.binding_token, pi.binding_token);
    install_agent_chat_snapshot(&inner, agent_chat_snapshot(Some(("agy", codex)), None));
    let agy = runtime
        .current_agent_chat("terminal-pane-1".into())
        .unwrap();
    assert_eq!(agy.agent, AgentTranscriptKind::Agy);
    assert_eq!(
        agy.transcript_key,
        format!("agent-chat-resolution\nagy\n{codex}")
    );
    assert!(matches!(
        crate::runtime()
            .unwrap()
            .block_on(runtime.start_agent_chat(binding.binding_token))
            .unwrap(),
        AgentChatStartResult::StaleBinding
    ));
}

#[test]
fn normal_or_cosmetically_stale_pane_cannot_create_agent_chat() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    let inner = connected_runtime_inner("normal-pane-agent-chat");
    let runtime = HostRuntime {
        inner: inner.clone(),
    };
    install_agent_chat_snapshot(&inner, agent_chat_snapshot(None, Some("Codex")));

    assert!(matches!(
        runtime
            .open_agent_chat("terminal-pane-1".to_owned())
            .unwrap(),
        AgentChatOpenResult::NoChat {
            reason: AgentChatUnavailableReason::UnsupportedPane,
            ..
        }
    ));
    assert!(!inner.agents.has_terminal_binding("terminal-pane-1"));
}

#[test]
fn releasing_terminal_renderer_bridge_does_not_detach_agent_chat() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    let session_id = "11111111-1111-4111-8111-111111111111";
    let inner = connected_runtime_inner("agent-chat-renderer-release");
    let runtime = HostRuntime {
        inner: inner.clone(),
    };
    install_agent_chat_snapshot(
        &inner,
        agent_chat_snapshot(Some(("codex", session_id)), None),
    );
    let binding = bound(
        runtime
            .open_agent_chat("terminal-pane-1".to_owned())
            .unwrap(),
    );

    runtime.close_terminal("terminal-pane-1".to_owned());

    let retained = runtime
        .current_agent_chat("terminal-pane-1".to_owned())
        .expect("renderer transport release must retain the Chat binding");
    assert_eq!(retained.binding_token, binding.binding_token);
    assert_eq!(retained.session_id, session_id);

    install_agent_chat_snapshot(&inner, agent_chat_snapshot(None, None));
    assert!(
        runtime
            .current_agent_chat("terminal-pane-1".to_owned())
            .is_none(),
        "authoritative pane identity removal must still detach Chat"
    );
}

#[test]
fn authoritative_snapshot_rebinds_session_and_detaches_on_normal_shell() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    let first = "11111111-1111-4111-8111-111111111111";
    let second = "22222222-2222-4222-8222-222222222222";
    let inner = connected_runtime_inner("agent-chat-reconcile");
    let runtime = HostRuntime {
        inner: inner.clone(),
    };
    install_agent_chat_snapshot(&inner, agent_chat_snapshot(Some(("codex", first)), None));
    let original = bound(
        runtime
            .open_agent_chat("terminal-pane-1".to_owned())
            .unwrap(),
    );

    install_agent_chat_snapshot(&inner, agent_chat_snapshot(Some(("codex", second)), None));
    let rebound = runtime
        .current_agent_chat("terminal-pane-1".to_owned())
        .expect("HostState reconciliation should replace the binding");
    assert_eq!(rebound.session_id, second);
    assert_ne!(rebound.binding_token, original.binding_token);
    assert!(
        inner
            .agents
            .state(&original.transcript_key.as_str().into())
            .is_none()
    );

    install_agent_chat_snapshot(&inner, agent_chat_snapshot(None, None));
    assert!(!inner.agents.has_terminal_binding("terminal-pane-1"));
    assert!(
        runtime
            .current_agent_chat("terminal-pane-1".to_owned())
            .is_none()
    );
    assert!(
        inner
            .agents
            .state(&rebound.transcript_key.as_str().into())
            .is_none()
    );
    assert!(matches!(
        runtime
            .open_agent_chat("terminal-pane-1".to_owned())
            .unwrap(),
        AgentChatOpenResult::NoChat { .. }
    ));
}

#[test]
fn agent_identity_read_detects_resume_without_events_or_submitted_input() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    crate::runtime().unwrap().block_on(async {
        let first = "11111111-1111-4111-8111-111111111111";
        let second = "22222222-2222-4222-8222-222222222222";
        let inner = connected_runtime_inner("agent-identity-resume");
        let runtime = HostRuntime {
            inner: inner.clone(),
        };
        let snapshot = agent_chat_snapshot(Some(("codex", first)), None);
        let before_pane = snapshot.panes[0].clone();
        let terminal_id = before_pane.terminal_id.clone();
        install_agent_chat_snapshot(&inner, snapshot);
        let original = bound(runtime.open_agent_chat(terminal_id.clone()).unwrap());
        let mut response = before_pane.clone();
        response.agent_session.as_mut().unwrap().value = second.into();
        // The rest of a metadata response is deliberately not authoritative.
        response.agent_status = HerdrAgentStatus::Blocked;
        response.cwd = Some("/stale-cwd".into());
        response.focused = !before_pane.focused;
        let pane_id = before_pane.pane_id.clone();
        let result = agent_identity::read_pane_identity_using(inner.clone(), &pane_id, |request| {
            assert_eq!(
                request,
                HerdrControlRequest::PaneGet {
                    pane_id: response.pane_id.clone()
                }
            );
            std::future::ready(Ok(HerdrControlResult::PaneInfo {
                pane: response.clone(),
            }))
        })
        .await
        .unwrap();
        assert_eq!(
            result,
            HerdrControlResult::PaneInfo {
                pane: response.clone()
            }
        );

        let rebound = runtime.current_agent_chat(terminal_id.clone()).unwrap();
        assert_eq!(rebound.session_id, second);
        assert_ne!(rebound.binding_token, original.binding_token);
        assert!(
            inner
                .agents
                .state(&original.transcript_key.as_str().into())
                .is_none()
        );
        let before = inner.state.lock().host_state.projection();
        let refreshed = &before.snapshot.as_ref().unwrap().panes[0];
        assert_eq!(refreshed.agent_status, before_pane.agent_status);
        assert_eq!(refreshed.cwd, before_pane.cwd);
        assert_eq!(refreshed.scroll, before_pane.scroll);
        assert_eq!(refreshed.focused, before_pane.focused);

        agent_identity::read_pane_identity_using(inner.clone(), &pane_id, |_| async {
            Ok(HerdrControlResult::PaneInfo { pane: response })
        })
        .await
        .unwrap();
        assert_eq!(inner.state.lock().host_state.projection(), before);
        assert_eq!(
            runtime
                .current_agent_chat(terminal_id.clone())
                .unwrap()
                .binding_token,
            rebound.binding_token
        );

        let failed = agent_identity::read_pane_identity_using(inner.clone(), &pane_id, |_| async {
            Err(HerdrControlError::TransportDisconnected(
                "metadata read failed".into(),
            ))
        })
        .await;
        assert!(failed.is_err());
        assert_eq!(inner.state.lock().host_state.projection(), before);
        assert_eq!(
            inner.state.lock().connection,
            HostConnectionState::Connected
        );
    });
}

#[test]
fn agent_identity_read_discovers_and_removes_sessions_without_opening_transcripts() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    crate::runtime().unwrap().block_on(async {
        let first = "11111111-1111-4111-8111-111111111111";
        let second = "22222222-2222-4222-8222-222222222222";
        let inner = connected_runtime_inner("agent-identity-unbound");
        let runtime = HostRuntime {
            inner: inner.clone(),
        };
        let snapshot = agent_chat_snapshot(None, None);
        let before_pane = snapshot.panes[0].clone();
        let terminal_id = before_pane.terminal_id.clone();
        let pane_id = before_pane.pane_id.clone();
        install_agent_chat_snapshot(&inner, snapshot);

        for session in [Some(first), None, Some(second)] {
            let mut response =
                agent_chat_snapshot(session.map(|id| ("codex", id)), None).panes[0].clone();
            let mut expected = before_pane.clone();
            expected.agent_session.clone_from(&response.agent_session);
            response.cwd = Some("/stale-cwd".into());
            response.focused = !before_pane.focused;
            response.agent_status = HerdrAgentStatus::Blocked;
            agent_identity::read_pane_identity_using(inner.clone(), &pane_id, |_| async {
                Ok(HerdrControlResult::PaneInfo { pane: response })
            })
            .await
            .unwrap();

            assert_eq!(
                inner
                    .state
                    .lock()
                    .host_state
                    .projection()
                    .snapshot
                    .unwrap()
                    .panes[0],
                expected
            );
            assert!(runtime.current_agent_chat(terminal_id.clone()).is_none());
            assert!(!inner.agents.has_terminal_binding(&terminal_id));
        }

        let opened = bound(runtime.open_agent_chat(terminal_id.clone()).unwrap());
        assert_eq!(opened.session_id, second);
        agent_identity::read_pane_identity_using(inner.clone(), &pane_id, |_| async {
            Ok(HerdrControlResult::PaneInfo { pane: before_pane })
        })
        .await
        .unwrap();
        assert!(runtime.current_agent_chat(terminal_id.clone()).is_none());
        assert!(
            inner
                .agents
                .state(&opened.transcript_key.as_str().into())
                .is_none()
        );
        assert!(matches!(
            runtime.open_agent_chat(terminal_id).unwrap(),
            AgentChatOpenResult::NoChat { .. }
        ));
    });
}

#[test]
fn agent_identity_read_survives_transcript_detachment_without_reopening_chat() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    crate::runtime().unwrap().block_on(async {
        let first = "11111111-1111-4111-8111-111111111111";
        let second = "22222222-2222-4222-8222-222222222222";
        let inner = connected_runtime_inner("agent-identity-detached");
        let runtime = HostRuntime {
            inner: inner.clone(),
        };
        let snapshot = agent_chat_snapshot(Some(("codex", first)), None);
        let mut response = snapshot.panes[0].clone();
        let terminal_id = response.terminal_id.clone();
        let pane_id = response.pane_id.clone();
        response.agent_session.as_mut().unwrap().value = second.into();
        install_agent_chat_snapshot(&inner, snapshot);
        let original = bound(runtime.open_agent_chat(terminal_id.clone()).unwrap());

        agent_identity::read_pane_identity_using(inner.clone(), &pane_id, |_| async {
            inner.agents.close_terminal(&terminal_id.as_str().into());
            Ok(HerdrControlResult::PaneInfo {
                pane: response.clone(),
            })
        })
        .await
        .unwrap();

        assert_eq!(
            inner
                .state
                .lock()
                .host_state
                .projection()
                .snapshot
                .unwrap()
                .panes[0],
            response
        );
        assert!(runtime.current_agent_chat(terminal_id.clone()).is_none());
        assert!(
            inner
                .agents
                .state(&original.transcript_key.as_str().into())
                .is_none()
        );
        let reopened = bound(runtime.open_agent_chat(terminal_id).unwrap());
        assert_eq!(reopened.session_id, second);
        assert_ne!(reopened.binding_token, original.binding_token);
    });
}

#[test]
fn late_agent_identity_read_cannot_restore_a_replaced_or_removed_session() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    crate::runtime().unwrap().block_on(async {
        let first = "11111111-1111-4111-8111-111111111111";
        let second = "22222222-2222-4222-8222-222222222222";
        let inner = connected_runtime_inner("agent-identity-stale");
        let runtime = HostRuntime {
            inner: inner.clone(),
        };
        let snapshot = agent_chat_snapshot(Some(("codex", first)), None);
        let obsolete_response = snapshot.panes[0].clone();
        let terminal_id = obsolete_response.terminal_id.clone();
        let pane_id = obsolete_response.pane_id.clone();
        install_agent_chat_snapshot(&inner, snapshot);
        runtime.open_agent_chat(terminal_id.clone()).unwrap();
        let replacement = agent_chat_snapshot(Some(("codex", second)), None);
        agent_identity::read_pane_identity_using(inner.clone(), &pane_id, |_| async {
            install_agent_chat_snapshot(&inner, replacement.clone());
            Ok(HerdrControlResult::PaneInfo {
                pane: obsolete_response.clone(),
            })
        })
        .await
        .unwrap();
        assert_eq!(
            runtime
                .current_agent_chat(terminal_id.clone())
                .unwrap()
                .session_id,
            second
        );

        agent_identity::read_pane_identity_using(inner.clone(), &pane_id, |_| async {
            install_agent_chat_snapshot(&inner, agent_chat_snapshot(None, None));
            Ok(HerdrControlResult::PaneInfo {
                pane: obsolete_response,
            })
        })
        .await
        .unwrap();
        assert!(
            inner
                .state
                .lock()
                .host_state
                .projection()
                .snapshot
                .unwrap()
                .panes[0]
                .agent_session
                .is_none()
        );
        assert!(runtime.current_agent_chat(terminal_id).is_none());
    });
}

#[test]
fn failed_sync_preserves_transcripts_until_fresh_removal_is_confirmed() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    let inner = connected_runtime_inner("agent-chat-failed-sync");
    let runtime = HostRuntime {
        inner: inner.clone(),
    };
    install_agent_chat_snapshot(
        &inner,
        agent_chat_snapshot(
            Some(("codex", "11111111-1111-4111-8111-111111111111")),
            None,
        ),
    );
    let binding = bound(runtime.open_agent_chat("terminal-pane-1".into()).unwrap());
    {
        let mut state = inner.state.lock();
        let token = state.host_state.begin_sync(1);
        state.host_state.fail_sync(token, "offline".into());
    }
    emit_host_state(&inner);
    assert!(
        inner
            .agents
            .state(&binding.transcript_key.as_str().into())
            .is_some()
    );
    assert!(
        runtime
            .current_agent_chat("terminal-pane-1".into())
            .is_some()
    );
    install_agent_chat_snapshot(&inner, agent_chat_snapshot(None, None));
    assert!(
        inner
            .agents
            .state(&binding.transcript_key.as_str().into())
            .is_none()
    );
}

#[test]
fn authoritative_pane_close_event_removes_transcript_without_waiting_for_sync() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    let inner = connected_runtime_inner("agent-chat-pane-close");
    let runtime = HostRuntime {
        inner: inner.clone(),
    };
    install_agent_chat_snapshot(
        &inner,
        agent_chat_snapshot(
            Some(("codex", "11111111-1111-4111-8111-111111111111")),
            None,
        ),
    );
    let binding = bound(runtime.open_agent_chat("terminal-pane-1".into()).unwrap());
    inner.state.lock().host_state.apply_event(
        1,
        HerdrEvent::PaneClosed {
            workspace_id: "workspace".into(),
            pane_id: "pane-1".into(),
        },
        2,
    );
    emit_host_state(&inner);
    assert!(
        inner
            .agents
            .state(&binding.transcript_key.as_str().into())
            .is_none()
    );
    assert!(
        runtime
            .current_agent_chat("terminal-pane-1".into())
            .is_none()
    );
}

fn agent_status_event(pane_id: &str, status: HerdrAgentStatus) -> HerdrEvent {
    HerdrEvent::PaneAgentStatusChanged {
        workspace_id: "workspace".to_owned(),
        pane_id: pane_id.to_owned(),
        agent_status: status,
        agent: Some("codex".to_owned()),
        title: None,
        display_agent: None,
        state_labels: None,
    }
}

fn lifecycle_snapshot() -> HerdrSessionSnapshot {
    let mut snapshot = batch_test_snapshot();
    snapshot.panes.truncate(1);
    let pane = &snapshot.panes[0];
    snapshot.agents.push(crate::herdr_api::HerdrAgentInfo {
        pane_id: pane.pane_id.clone(),
        terminal_id: pane.terminal_id.clone(),
        workspace_id: pane.workspace_id.clone(),
        tab_id: pane.tab_id.clone(),
        focused: pane.focused,
        agent_status: pane.agent_status,
        revision: pane.revision,
        agent: Some("codex".into()),
        cwd: None,
        foreground_cwd: None,
        name: None,
        title: None,
        terminal_title: None,
        terminal_title_stripped: None,
        display_agent: None,
        interactive_ready: None,
        launch_pending: None,
        screen_detection_skipped: None,
        state_change_seq: None,
        state_labels: None,
        tokens: None,
        agent_session: None,
    });
    snapshot
}

#[test]
fn herd_follows_server_agent_filter_without_removing_host_state() {
    let (inner, core) = agent_view_test_core();
    inner.state.lock().agent_order = Some(vec!["pane-3".into(), "pane-2".into()]);
    let herd = core.herd_view(Vec::new(), None, None);
    assert_eq!(herd.agents.len(), 2);
    assert_eq!(herd.hosts[0].agents.len(), 2);
    assert_eq!(herd.hosts[0].agent_status, HerdrAgentStatus::Working);
    assert_eq!(
        core.view().sessions[0]
            .host_state
            .as_ref()
            .unwrap()
            .snapshot
            .as_ref()
            .unwrap()
            .agents
            .len(),
        3
    );
    assert!(
        !core
            .open_pane_terminal("session".into(), "pane-1".into())
            .sessions[0]
            .terminal_rail
            .terminals
            .is_empty()
    );
}

#[test]
fn herd_follows_server_agent_order_instead_of_attention_priority() {
    let (inner, core) = agent_view_test_core();
    inner.state.lock().agent_order = Some(vec!["pane-3".into(), "pane-2".into(), "pane-1".into()]);
    let herd = core.herd_view(Vec::new(), None, None);
    assert_eq!(
        herd.agents
            .iter()
            .map(|item| item.agent.pane_id.as_str())
            .collect::<Vec<_>>(),
        ["pane-3", "pane-2", "pane-1"]
    );
}

#[test]
fn herd_follows_empty_server_view_without_falling_back_to_all_agents() {
    let (inner, core) = agent_view_test_core();
    inner.state.lock().agent_order = Some(Vec::new());
    let herd = core.herd_view(Vec::new(), None, None);
    assert!(herd.agents.is_empty());
    assert!(herd.hosts[0].agents.is_empty());
    assert_eq!(herd.hosts[0].agent_status, HerdrAgentStatus::Idle);
    inner.state.lock().agent_order = None;
    assert_eq!(core.herd_view(Vec::new(), None, None).agents.len(), 3);
}

#[test]
fn mixed_protocol_herd_groups_hosts_by_existing_rank_and_keeps_each_local_order() {
    let core = mixed_herd_core(&[
        ("modern-a", Some(&["pane-3", "pane-2"])),
        ("legacy", None),
        ("modern-b", Some(&["pane-3", "pane-1", "pane-2"])),
    ]);
    let herd = core.herd_view(Vec::new(), None, None);
    assert_eq!(
        herd.hosts
            .iter()
            .map(|host| host.id.as_str())
            .collect::<Vec<_>>(),
        ["legacy", "modern-b", "modern-a"]
    );
    assert_eq!(
        herd_agent_keys(&herd),
        [
            ("legacy", "pane-1"),
            ("legacy", "pane-2"),
            ("legacy", "pane-3"),
            ("modern-b", "pane-3"),
            ("modern-b", "pane-1"),
            ("modern-b", "pane-2"),
            ("modern-a", "pane-3"),
            ("modern-a", "pane-2"),
        ]
    );
    for session in core.view().sessions {
        let snapshot = session.host_state.unwrap().snapshot.unwrap();
        assert_eq!(snapshot.agents.len(), 3);
        assert_eq!(snapshot.panes.len(), 3);
    }
}

#[test]
fn mixed_protocol_herd_sorts_a_selected_legacy_host_by_attention() {
    let core = mixed_herd_core(&[
        ("legacy", None),
        ("modern", Some(&["pane-3", "pane-1", "pane-2"])),
    ]);
    let herd = core.herd_view(Vec::new(), Some("legacy".into()), None);
    assert_eq!(
        herd_agent_keys(&herd),
        [
            ("legacy", "pane-1"),
            ("legacy", "pane-2"),
            ("legacy", "pane-3"),
        ]
    );
}

#[test]
fn mixed_protocol_herd_keeps_host_groups_when_a_modern_view_is_empty() {
    let core = mixed_herd_core(&[
        ("legacy-a", None),
        ("empty-modern", Some(&[])),
        ("legacy-b", None),
    ]);
    let herd = core.herd_view(Vec::new(), None, None);
    assert!(
        herd.hosts
            .iter()
            .find(|host| host.id == "empty-modern")
            .unwrap()
            .agents
            .is_empty()
    );
    assert_eq!(
        herd_agent_keys(&herd),
        [
            ("legacy-a", "pane-1"),
            ("legacy-a", "pane-2"),
            ("legacy-a", "pane-3"),
            ("legacy-b", "pane-1"),
            ("legacy-b", "pane-2"),
            ("legacy-b", "pane-3"),
        ]
    );
}

#[test]
fn legacy_only_herd_retains_global_attention_sorting_across_hosts() {
    let core = mixed_herd_core(&[("legacy-a", None), ("legacy-b", None)]);
    let herd = core.herd_view(Vec::new(), None, None);
    assert_eq!(
        herd_agent_keys(&herd),
        [
            ("legacy-a", "pane-1"),
            ("legacy-b", "pane-1"),
            ("legacy-a", "pane-2"),
            ("legacy-b", "pane-2"),
            ("legacy-a", "pane-3"),
            ("legacy-b", "pane-3"),
        ]
    );
}

fn mixed_herd_core(orders: &[(&str, Option<&[&str]>)]) -> Arc<crate::AppCore> {
    let core = crate::AppCore::new();
    for &(id, order) in orders {
        let (inner, _) = agent_view_test_core();
        let mut snapshot = inner.state.lock().host_state.projection().snapshot.unwrap();
        // Deliberately disagree with attention sorting; all hosts reuse pane IDs.
        snapshot.agents.reverse();
        install_agent_chat_snapshot(&inner, snapshot);
        {
            let mut state = inner.state.lock();
            state.protocol = Some(if order.is_some() { 22 } else { 21 });
            state.agent_order =
                order.map(|panes| panes.iter().map(|pane| (*pane).into()).collect());
        }
        core.open_session(id.into(), id.into(), true);
        core.attach_runtime(id.into(), Arc::new(HostRuntime { inner }));
    }
    core
}

fn herd_agent_keys(herd: &crate::HerdView) -> Vec<(&str, &str)> {
    herd.agents
        .iter()
        .map(|row| (row.host_id.as_str(), row.agent.pane_id.as_str()))
        .collect()
}

pub(super) fn agent_view_test_core() -> (Arc<RuntimeInner>, Arc<crate::AppCore>) {
    let inner = connected_runtime_inner(&format!(
        "agent-view-{}",
        NEXT_RUNTIME_ID.fetch_add(1, Ordering::Relaxed)
    ));
    let mut snapshot = lifecycle_snapshot();
    let template_pane = snapshot.panes[0].clone();
    let template_agent = snapshot.agents[0].clone();
    snapshot.panes.clear();
    snapshot.agents.clear();
    for (index, status) in [
        HerdrAgentStatus::Blocked,
        HerdrAgentStatus::Working,
        HerdrAgentStatus::Idle,
    ]
    .into_iter()
    .enumerate()
    {
        let mut pane = template_pane.clone();
        pane.pane_id = format!("pane-{}", index + 1);
        pane.terminal_id = format!("terminal-pane-{}", index + 1);
        pane.agent_status = status;
        let mut agent = template_agent.clone();
        agent.pane_id.clone_from(&pane.pane_id);
        agent.terminal_id.clone_from(&pane.terminal_id);
        agent.agent_status = status;
        snapshot.panes.push(pane);
        snapshot.agents.push(agent);
    }
    install_agent_chat_snapshot(&inner, snapshot);
    let core = crate::AppCore::new();
    core.open_session("session".into(), "host".into(), true);
    core.attach_runtime(
        "session".into(),
        Arc::new(HostRuntime {
            inner: inner.clone(),
        }),
    );
    (inner, core)
}

#[test]
fn latest_herdr_status_reaches_herd_and_notification_transitions() {
    use crate::app_core::AppCore;

    for pane_update in [false, true] {
        for final_status in [
            HerdrAgentStatus::Working,
            HerdrAgentStatus::Done,
            HerdrAgentStatus::Idle,
        ] {
            let inner = connected_runtime_inner("lifecycle");
            {
                let mut state = inner.state.lock();
                let token = state.host_state.begin_sync(1);
                assert_eq!(
                    state
                        .host_state
                        .complete_sync(token, lifecycle_snapshot(), 1),
                    ApplyResult::Applied
                );
            }
            let core = AppCore::new();
            core.open_session("session".into(), "host".into(), true);
            core.attach_runtime(
                "session".into(),
                Arc::new(HostRuntime {
                    inner: inner.clone(),
                }),
            );
            core.open_pane_terminal("session".into(), "pane-1".into());
            for (index, status) in [
                HerdrAgentStatus::Working,
                HerdrAgentStatus::Blocked,
                final_status,
            ]
            .into_iter()
            .enumerate()
            {
                let before = core.view().revision;
                let transitions = {
                    let mut state = inner.state.lock();
                    let event = if pane_update && index == 2 {
                        let mut pane = state
                            .host_state
                            .projection()
                            .snapshot
                            .unwrap()
                            .panes
                            .remove(0);
                        // Status changes need not change the pane's output revision.
                        pane.agent_status = status;
                        HerdrEvent::PaneUpdated { pane }
                    } else {
                        agent_status_event("pane-1", status)
                    };
                    assert!(apply_herdr_event_batch(&mut state, [event]).changed);
                    state.host_state.take_agent_status_transitions()
                };
                let view = core.view();
                let snapshot = view.sessions[0]
                    .host_state
                    .as_ref()
                    .unwrap()
                    .snapshot
                    .as_ref()
                    .unwrap();
                assert_eq!(snapshot.panes[0].agent_status, status);
                assert_eq!(snapshot.agents[0].agent_status, status);
                assert_eq!(snapshot.tabs[0].agent_status, status);
                assert_eq!(snapshot.workspaces[0].agent_status, status);
                assert_eq!(transitions.last().unwrap().current, Some(status));
                let herd = core.herd_view(Vec::new(), None, None);
                assert_eq!(herd.agents[0].agent.agent_status, status);
                assert_eq!(herd.hosts[0].agent_status, status);
                assert!(
                    view.revision > before,
                    "status-only updates must invalidate projections"
                );
                assert_eq!(herd.revision, view.revision);
                assert_eq!(core.view().revision, view.revision);
            }
        }
    }
}

#[test]
fn pending_codex_async_question_does_not_override_later_herdr_working() {
    use crate::agent_transcript::{AgentTranscriptPart, AgentTurnStatus, CodexSessionCore};
    use crate::app_core::AppCore;

    let mut transcript = CodexSessionCore::new("thread");
    let binding = transcript.bind_source("/rollout".into(), "1:2".into(), 0);
    transcript.ingest(binding.source_generation, br#"{"type":"session_meta","payload":{"id":"thread","history_mode":"paginated"}}
{"type":"event_msg","payload":{"type":"turn_started","turn_id":"turn"}}
{"type":"event_msg","payload":{"type":"request_user_input_async","call_id":"question","turn_id":"turn","questions":[{"id":"choice","question":"Which approach?"}]}}
"#).unwrap();
    let pending = transcript.state();
    assert_eq!(pending.turns[0].status, AgentTurnStatus::Working);
    assert!(pending.messages.iter().flat_map(|message| &message.parts).any(|part|
        matches!(part, AgentTranscriptPart::Notice { text, .. } if text.contains("may continue working"))
    ));

    let inner = connected_runtime_inner("async-question");
    {
        let mut state = inner.state.lock();
        let token = state.host_state.begin_sync(1);
        state
            .host_state
            .complete_sync(token, lifecycle_snapshot(), 1);
        state.host_state.apply_event(
            1,
            agent_status_event("pane-1", HerdrAgentStatus::Blocked),
            2,
        );
    }
    let core = AppCore::new();
    core.open_session("session".into(), "host".into(), true);
    core.attach_runtime(
        "session".into(),
        Arc::new(HostRuntime {
            inner: inner.clone(),
        }),
    );
    assert_eq!(
        core.herd_view(Vec::new(), None, None).agents[0]
            .agent
            .agent_status,
        HerdrAgentStatus::Blocked
    );
    inner.state.lock().host_state.apply_event(
        1,
        agent_status_event("pane-1", HerdrAgentStatus::Working),
        3,
    );
    // No response or transcript completion has arrived; lifecycle still follows Herdr.
    assert_eq!(transcript.state(), pending);
    let herd = core.herd_view(Vec::new(), None, None);
    assert_eq!(herd.agents[0].agent.agent_status, HerdrAgentStatus::Working);
    assert_eq!(herd.hosts[0].agent_status, HerdrAgentStatus::Working);
}

#[test]
fn ssh_failures_map_to_typed_runtime_errors() {
    let authentication =
        HostRuntimeError::from(SshFailure::Authentication("bad credentials".to_owned()));
    assert!(matches!(
        authentication,
        HostRuntimeError::AuthenticationFailure(message) if message == "bad credentials"
    ));

    let host_key = HostRuntimeError::from(SshFailure::HostKeyChanged(Box::new(
        crate::ssh::HostKeyChallenge {
            host: "example.com".to_owned(),
            port: 2222,
            key_type: "ssh-ed25519".to_owned(),
            fingerprint: "SHA256:new".to_owned(),
            public_key: "ssh-ed25519 AAAA".to_owned(),
        },
    )));
    assert!(matches!(
        host_key,
        HostRuntimeError::HostKeyChanged(challenge)
            if challenge.host == "example.com" && challenge.port == 2222
    ));

    assert_eq!(
        HostRuntimeError::from(SshFailure::UnsupportedHostCertificate),
        HostRuntimeError::UnsupportedHostCertificate,
    );

    let transport = HostRuntimeError::from(SshFailure::Transport {
        code: SshErrorCode::ConnectionTimeout,
        message: "timed out".to_owned(),
    });
    assert!(matches!(
        transport,
        HostRuntimeError::SshConnectionFailure {
            code: SshErrorCode::ConnectionTimeout,
            message,
        } if message == "timed out"
    ));
}

#[test]
fn runtime_callbacks_are_reentrant_and_diagnostics_are_isolated() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    let runtime_config = config();
    let inner = runtime_inner_with_state(
        "reentrant-test",
        runtime_config.clone(),
        RuntimeState::new(&runtime_config),
    );
    let sink = Arc::new(ReentrantRuntimeSink {
        inner: inner.clone(),
        called: AtomicBool::new(false),
        runtime_unlocked: AtomicBool::new(false),
        registry_unlocked: AtomicBool::new(false),
    });
    set_host_runtime_event_sink(sink.clone());

    emit_host_state(&inner);
    clear_host_runtime_event_sink();

    assert!(sink.called.load(Ordering::SeqCst));
    assert!(sink.runtime_unlocked.load(Ordering::SeqCst));
    assert!(sink.registry_unlocked.load(Ordering::SeqCst));

    let diagnostics = Arc::new(RecordingRuntimeSink::default());
    set_host_runtime_event_sink(diagnostics.clone());
    emit_diagnostic(
        &inner,
        RuntimeDiagnosticOperation::TerminalAttach,
        Instant::now(),
        None,
        Some("terminal-1".to_owned()),
        None,
    );
    emit_diagnostic(
        &inner,
        RuntimeDiagnosticOperation::TerminalRecovery,
        Instant::now(),
        None,
        Some("terminal-1".to_owned()),
        Some("closed".to_owned()),
    );
    clear_host_runtime_event_sink();
    let events = diagnostics.events.lock();
    assert!(matches!(
        &events[0],
        HostRuntimeEvent::Diagnostic { diagnostic, .. }
            if diagnostic.outcome == RuntimeDiagnosticOutcome::Succeeded
    ));
    assert!(matches!(
        &events[1],
        HostRuntimeEvent::Diagnostic { diagnostic, .. }
            if diagnostic.outcome == RuntimeDiagnosticOutcome::Failed
                && diagnostic.error.as_deref() == Some("closed")
    ));
    drop(events);

    set_host_runtime_event_sink(Arc::new(PanickingRuntimeSink));
    emit_diagnostic(
        &inner,
        RuntimeDiagnosticOperation::SshConnect,
        Instant::now(),
        None,
        None,
        None,
    );
    clear_host_runtime_event_sink();
}

#[test]
fn herdr_event_burst_is_fully_applied_before_one_projection() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    let runtime_config = config();
    let mut state = RuntimeState::new(&runtime_config);
    state.connection = HostConnectionState::Connected;
    state.generation = 1;
    state.event = Some(EventSubscriptionRuntime {
        pane_ids: vec!["pane-1".to_owned(), "pane-2".to_owned()],
        operation_epoch: 1,
        retry_running: false,
    });
    state.host_state.connection_installed(1);
    let token = state.host_state.begin_sync(1);
    state
        .host_state
        .complete_sync(token, batch_test_snapshot(), 1);
    let inner = runtime_inner_with_state("batch-delivery-test", runtime_config, state);
    runtimes().write().insert(inner.id.clone(), inner.clone());
    let sink = Arc::new(RecordingRuntimeSink::default());
    set_host_runtime_event_sink(sink.clone());

    let revision_before_output = inner.state.lock().host_state.projection().revision;
    // The sink is process-wide: earlier runtimes can still finish background
    // work. This contract counts projections of this host's event burst.
    let is_projection = |event: &HostRuntimeEvent| matches!(event, HostRuntimeEvent::HostStateChanged { runtime_id, .. } if runtime_id == &inner.id);
    let output_forwarded = deliver_herdr_events(
        &inner.id,
        vec![HerdrEvent::PaneOutputChanged {
            workspace_id: "workspace-1".to_owned(),
            pane_id: "pane-1".to_owned(),
            revision: 2.0,
        }],
    );
    assert!(output_forwarded.is_none());
    assert!(!sink.events.lock().iter().any(is_projection));
    assert_eq!(
        inner.state.lock().host_state.projection().revision,
        revision_before_output
    );

    let forwarded = deliver_herdr_events(
        &inner.id,
        vec![
            agent_status_event("pane-1", HerdrAgentStatus::Blocked),
            agent_status_event("pane-2", HerdrAgentStatus::Working),
            agent_status_event("pane-1", HerdrAgentStatus::Idle),
        ],
    );
    clear_host_runtime_event_sink();
    runtimes().write().remove(&inner.id);

    assert!(forwarded.is_none());
    let events = sink.events.lock();
    let projections: Vec<_> = events.iter().filter(|event| is_projection(event)).collect();
    assert_eq!(projections.len(), 1);
    let HostRuntimeEvent::HostStateChanged {
        state,
        agent_status_transitions,
        ..
    } = projections[0]
    else {
        panic!("event burst emitted an unexpected runtime event");
    };
    assert_eq!(agent_status_transitions.len(), 1);
    assert_eq!(agent_status_transitions[0].pane_id, "pane-2");
    assert_eq!(
        agent_status_transitions[0].previous,
        Some(HerdrAgentStatus::Idle)
    );
    assert_eq!(
        agent_status_transitions[0].current,
        Some(HerdrAgentStatus::Working)
    );
    let snapshot = state.snapshot.as_ref().unwrap();
    assert_eq!(snapshot.panes[0].agent_status, HerdrAgentStatus::Idle);
    assert_eq!(snapshot.panes[1].agent_status, HerdrAgentStatus::Working);
    drop(events);
}

#[test]
fn herdr_event_batch_preserves_resync_requests() {
    let mut state = RuntimeState::new(&config());
    state.connection = HostConnectionState::Connected;
    state.generation = 1;
    state.host_state.connection_installed(1);
    let token = state.host_state.begin_sync(1);
    state
        .host_state
        .complete_sync(token, batch_test_snapshot(), 1);

    let result = apply_herdr_event_batch(
        &mut state,
        [agent_status_event(
            "missing-pane",
            HerdrAgentStatus::Working,
        )],
    );
    assert!(result.changed);
    assert!(result.resync_reason.is_some());
    assert!(state.host_state.projection().needs_resync);
}

#[test]
fn confirmed_pane_close_cancels_terminal_retry_without_restarting_events() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    let inner = connected_runtime_inner("pane-close-local-test");
    {
        let mut state = inner.state.lock();
        let token = state.host_state.begin_sync(1);
        assert_eq!(
            state
                .host_state
                .complete_sync(token, batch_test_snapshot(), 1),
            ApplyResult::Applied
        );
        state.event = Some(EventSubscriptionRuntime {
            pane_ids: vec!["pane-1".to_owned(), "pane-2".to_owned()],
            operation_epoch: 1,
            retry_running: false,
        });
        for terminal_id in ["terminal-pane-1", "terminal-pane-2"] {
            state.terminals.insert(
                terminal_id.to_owned(),
                TerminalRuntime {
                    state: HostTerminalState::Attached,
                    takeover: true,
                    columns: 80,
                    rows: 24,
                    cell_width_px: 0,
                    cell_height_px: 0,
                    operation_epoch: 1,
                    reconnect_attempt: 0,
                    retry_running: false,
                    bridge_id: Some(1),
                },
            );
        }
    }
    let sink = Arc::new(RecordingRuntimeSink::default());
    set_host_runtime_event_sink(sink.clone());

    reconcile_control_result(
        &inner,
        &HerdrControlRequest::PaneClose {
            pane_id: "pane-1".to_owned(),
        },
        &HerdrControlResult::Ok,
        Some("terminal-pane-1"),
    );

    clear_host_runtime_event_sink();
    let state = inner.state.lock();
    assert!(!state.terminals.contains_key("terminal-pane-1"));
    assert!(state.terminals.contains_key("terminal-pane-2"));
    assert_eq!(state.event.as_ref().unwrap().pane_ids, ["pane-1", "pane-2"]);
    assert!(!state.host_state.projection().needs_resync);
    assert!(!state.host_state.resync_running());
    assert!(
        state
            .host_state
            .projection()
            .snapshot
            .unwrap()
            .panes
            .iter()
            .all(|pane| pane.pane_id != "pane-1")
    );
    drop(state);

    let events = sink.events.lock();
    assert!(events.iter().any(|event| matches!(
        event,
        HostRuntimeEvent::TerminalStateChanged {
            terminal_id,
            state: HostTerminalState::Closed,
            retrying: false,
            ..
        } if terminal_id == "terminal-pane-1"
    )));
    drop(events);
}

#[test]
fn event_subscription_closure_schedules_snapshot_resync() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    let inner = connected_runtime_inner("event-subscription-resync-test");
    runtimes().write().insert(inner.id.clone(), inner.clone());

    assert!(event_subscription_closed(
        &inner.id,
        "unexpected EOF".to_owned(),
    ));

    {
        let mut state = inner.state.lock();
        assert!(state.host_state.projection().needs_resync);
        assert!(state.host_state.resync_running());
        assert!(state.event.as_ref().unwrap().retry_running);
        state.explicit_disconnect = true;
    }
    runtimes().write().remove(&inner.id);
}

#[test]
fn legacy_recovery_refreshes_deleted_panes_before_restoring_composer_readiness() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    crate::runtime().unwrap().block_on(async {
        let directory = tempfile::tempdir().unwrap();
        let socket = directory.path().join("herdr.sock");
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        let before = batch_test_snapshot();
        let mut recovered = before.clone();
        recovered.panes.retain(|pane| pane.pane_id == "pane-1");
        let tasks = Arc::new(Mutex::new(Vec::new()));
        let server_tasks = tasks.clone();
        let server = tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let snapshot = recovered.clone();
                server_tasks.lock().push(tokio::spawn(async move {
                    let mut stream = BufReader::new(stream);
                    let mut line = String::new();
                    stream.read_line(&mut line).await.unwrap();
                    let request: serde_json::Value = serde_json::from_str(&line).unwrap();
                    let method = request["method"].as_str().unwrap();
                    let stale_pane = method == "events.subscribe"
                        && request["params"]["subscriptions"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|subscription| subscription["pane_id"] == "pane-2");
                    let response = if stale_pane {
                        serde_json::json!({"id":request["id"], "error":{
                            "code":"not_found", "message":"pane pane-2 not found"
                        }})
                    } else {
                        let result = match method {
                            "events.subscribe" => {
                                serde_json::json!({"type":"subscription_started"})
                            }
                            "session.snapshot" => {
                                serde_json::json!({"type":"session_snapshot", "snapshot":snapshot})
                            }
                            _ => panic!("unexpected request {method}"),
                        };
                        serde_json::json!({"id":request["id"], "result":result})
                    };
                    stream
                        .get_mut()
                        .write_all(format!("{response}\n").as_bytes())
                        .await
                        .unwrap();
                    if method == "events.subscribe" && !stale_pane {
                        line.clear();
                        let _ = stream.read_line(&mut line).await;
                    }
                }));
            }
        });
        let ssh = crate::ssh::ReverseForwardFixture::new(true, Duration::ZERO)
            .await
            .unwrap();
        let mut configuration = config();
        configuration.socket_path = Some(socket.to_str().unwrap().into());
        let mut state = RuntimeState::new(&configuration);
        state.connection = HostConnectionState::Connected;
        state.generation = 1;
        state.protocol = Some(MAX_PROTOCOL);
        state.host_state.connection_installed(1);
        let token = state.host_state.begin_sync(1);
        state.host_state.complete_sync(token, before, 1);
        state
            .host_state
            .mark_needs_resync("event delivery gap".into());
        let inner = runtime_inner_with_state("deleted-pane-recovery-test", configuration, state);
        inner
            .herdr
            .configure_backend(crate::HostHerdrBackend::Legacy, String::new());
        inner.herdr.install(1, ssh.ssh.clone());

        let projected = tokio::time::timeout(
            Duration::from_secs(5),
            events::refresh_host_state_inner(inner.clone()),
        )
        .await
        .unwrap();
        assert_eq!(projected.freshness, crate::host_state::HostFreshness::Fresh);
        assert!(!projected.needs_resync);
        assert!(projected.error.is_none());
        {
            let state = inner.state.lock();
            assert!(
                state
                    .host_state
                    .begin_agent_session_read("terminal-pane-1")
                    .is_some()
            );
            assert!(
                state
                    .host_state
                    .begin_agent_session_read("terminal-pane-2")
                    .is_none()
            );
            let event = state.event.as_ref().unwrap();
            assert_eq!(event.pane_ids, ["pane-1"]);
            assert!(!event.retry_running);
            drop(state);
        }
        inner.state.lock().explicit_disconnect = true;
        inner.state.lock().event = None;
        crate::herdr_events::close_herdr_event_subscription(inner.id.clone());
        agent_view::stop(&inner);
        server.abort();
        for task in tasks.lock().drain(..) {
            task.abort();
        }
    });
}

#[test]
fn legacy_tab_recovery_shares_overlapping_refreshes_and_recovers_gap_status() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    crate::runtime().unwrap().block_on(async {
        let directory = tempfile::tempdir().unwrap();
        let socket = directory.path().join("herdr.sock");
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        let before = batch_test_snapshot();
        let mut tab = before.tabs[0].clone();
        tab.tab_id = "new-tab".into();
        let mut root = before.panes[0].clone();
        root.tab_id = tab.tab_id.clone();
        root.pane_id = "new-pane".into();
        root.terminal_id = "new-terminal".into();
        let mut recovered = before.clone();
        recovered.tabs.push(tab.clone());
        let mut gap_root = root.clone();
        gap_root.agent_status = HerdrAgentStatus::Working;
        recovered.panes.push(gap_root);
        let ledger = Arc::new(Mutex::new(Vec::<String>::new()));
        let tasks = Arc::new(Mutex::new(Vec::new()));
        let snapshot_started = Arc::new(Notify::new());
        let snapshot_release = Arc::new(Notify::new());
        let server_snapshot_started = snapshot_started.clone();
        let server_snapshot_release = snapshot_release.clone();
        let server_ledger = ledger.clone();
        let server_tasks = tasks.clone();
        let server = tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let ledger = server_ledger.clone();
                let snapshot = recovered.clone();
                let snapshot_started = server_snapshot_started.clone();
                let snapshot_release = server_snapshot_release.clone();
                server_tasks.lock().push(tokio::spawn(async move {
                    let mut stream = BufReader::new(stream);
                    let mut line = String::new();
                    stream.read_line(&mut line).await.unwrap();
                    let request: serde_json::Value = serde_json::from_str(&line).unwrap();
                    let method = request["method"].as_str().unwrap();
                    ledger.lock().push(method.to_owned());
                    let result = match method {
                        "events.subscribe" => {
                            serde_json::json!({"type":"subscription_started"})
                        }
                        "session.snapshot" => {
                            snapshot_started.notify_one();
                            snapshot_release.notified().await;
                            serde_json::json!({"type":"session_snapshot", "snapshot":snapshot})
                        }
                        _ => panic!("unexpected request {method}"),
                    };
                    let response = serde_json::json!({"id":request["id"], "result":result});
                    stream
                        .get_mut()
                        .write_all(format!("{response}\n").as_bytes())
                        .await
                        .unwrap();
                    if method == "events.subscribe" {
                        // Retain the stream until the production replacement or
                        // shutdown closes it, so no artificial EOF triggers resync.
                        line.clear();
                        let _ = stream.read_line(&mut line).await;
                    }
                }));
            }
        });
        let ssh = crate::ssh::ReverseForwardFixture::new(true, Duration::ZERO)
            .await
            .unwrap();
        let mut configuration = config();
        configuration.socket_path = Some(socket.to_str().unwrap().into());
        let mut state = RuntimeState::new(&configuration);
        state.connection = HostConnectionState::Connected;
        state.generation = 1;
        state.protocol = Some(MAX_PROTOCOL);
        state.host_state.connection_installed(1);
        let token = state.host_state.begin_sync(1);
        state.host_state.complete_sync(token, before, 1);
        let inner = runtime_inner_with_state("tab-create-gap-test", configuration, state);
        inner
            .herdr
            .configure_backend(crate::HostHerdrBackend::Legacy, String::new());
        inner.herdr.install(1, ssh.ssh.clone());
        runtimes().write().insert(inner.id.clone(), inner.clone());
        events::start_or_update_state_events(inner.clone())
            .await
            .unwrap();
        ledger.lock().clear();
        // Apply the acknowledged identity without scheduling a timer: drive
        // recovery directly, exercising the production SSH/subscription path.
        let request = HerdrControlRequest::TabCreate {
            workspace_id: tab.workspace_id.clone(),
            label: None,
        };
        assert!(matches!(
            inner.state.lock().host_state.apply_control_result(
                1,
                &request,
                &HerdrControlResult::TabCreated {
                    tab,
                    root_pane: root
                }
            ),
            ApplyResult::NeedsResync(_)
        ));
        let refresh = tokio::spawn(events::refresh_host_state_inner(inner.clone()));
        snapshot_started.notified().await;
        let overlapping = events::refresh_host_state_inner(inner.clone());
        tokio::pin!(overlapping);
        assert!(futures::poll!(&mut overlapping).is_pending());
        snapshot_release.notify_one();
        let projected = refresh.await.unwrap();
        let shared = overlapping.await;
        assert_eq!(projected.sync_generation, shared.sync_generation);
        assert_eq!(*ledger.lock(), ["events.subscribe", "session.snapshot"]);
        assert_eq!(projected.freshness, crate::host_state::HostFreshness::Fresh);
        assert_eq!(
            projected
                .snapshot
                .unwrap()
                .panes
                .iter()
                .find(|pane| pane.pane_id == "new-pane")
                .unwrap()
                .agent_status,
            HerdrAgentStatus::Working
        );
        assert!(
            inner
                .state
                .lock()
                .event
                .as_ref()
                .unwrap()
                .pane_ids
                .contains(&"new-pane".to_owned())
        );
        inner.state.lock().explicit_disconnect = true;
        inner.state.lock().event = None;
        crate::herdr_events::close_herdr_event_subscription(inner.id.clone());
        agent_view::stop(&inner);
        runtimes().write().remove(&inner.id);
        server.abort();
        for task in tasks.lock().drain(..) {
            task.abort();
        }
    });
}

#[test]
fn lifecycle_connect_install_disconnect_is_explicit() {
    let mut state = RuntimeState::new(&config());
    let epoch = state.begin_connect().unwrap();
    assert_eq!(state.connection, HostConnectionState::Connecting);
    assert!(state.install_connection(epoch));
    assert_eq!(state.connection, HostConnectionState::Connected);
    assert_eq!(state.generation, 1);
    state.disconnect();
    assert_eq!(state.connection, HostConnectionState::Disconnecting);
    assert!(state.explicit_disconnect);
}

#[test]
fn lifecycle_epoch_is_retained_for_late_probe_subscribers() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    crate::runtime().unwrap().block_on(async {
        // A closed loopback port exercises initial_connect without requiring
        // SSH or Herdr. No cancellation receiver exists during this transition.
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let mut runtime_config = config();
        runtime_config.ssh.host = "127.0.0.1".into();
        runtime_config.ssh.port = listener.local_addr().unwrap().port();
        drop(listener);
        let state = RuntimeState::new(&runtime_config);
        let inner = runtime_inner_with_state("late-probe-subscriber", runtime_config, state);
        assert_eq!(inner.cancellation.receiver_count(), 0);
        assert!(initial_connect(inner.clone()).await.is_err());
        assert_eq!(
            *inner.cancellation.subscribe().borrow(),
            inner.state.lock().epoch
        );
        let runtime = HostRuntime {
            inner: inner.clone(),
        };
        runtime.disconnect().await.unwrap();
        assert_eq!(
            *inner.cancellation.subscribe().borrow(),
            inner.state.lock().epoch
        );
    });
}

#[test]
fn stale_runtime_cleanup_preserves_replacement_registration() {
    let old = runtime_inner_with_state("reused-runtime-id", config(), RuntimeState::new(&config()));
    let replacement =
        runtime_inner_with_state("reused-runtime-id", config(), RuntimeState::new(&config()));
    runtimes()
        .write()
        .insert(replacement.id.clone(), replacement.clone());

    unregister_runtime(&old);

    let registered = runtimes()
        .read()
        .get(&replacement.id)
        .cloned()
        .expect("replacement runtime should remain registered");
    assert!(Arc::ptr_eq(&registered, &replacement));
    unregister_runtime(&replacement);
}

#[test]
fn reconnect_waiter_cannot_miss_fast_connected_transition() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("fast-reconnect-wait-test");
        let epoch = inner
            .state
            .lock()
            .begin_reconnect(None, "transport closed")
            .expect("connected runtime starts reconnect")
            .0;
        publish_lifecycle_status(&inner);
        let status_rx = inner.status_tx.subscribe();

        assert!(inner.state.lock().install_connection(epoch));
        publish_lifecycle_status(&inner);

        assert_eq!(wait_for_reconnect(status_rx).await, Ok(()));
    });
}

#[test]
fn reconnect_receiver_created_while_connected_returns_immediately() {
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("already-connected-wait-test");
        assert_eq!(
            wait_for_reconnect(inner.status_tx.subscribe()).await,
            Ok(())
        );
    });
}

#[test]
fn failed_status_preserves_latest_error_for_waiters() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("reconnect-exhaustion-wait-test");
        inner
            .state
            .lock()
            .begin_reconnect(None, "transport closed")
            .expect("connected runtime starts reconnect");
        publish_lifecycle_status(&inner);
        let status_rx = inner.status_tx.subscribe();
        {
            let mut state = inner.state.lock();
            state.connection = HostConnectionState::Failed;
            state.reconnect_running = false;
            state.last_error = Some("authentication was rejected".to_owned());
        }
        publish_lifecycle_status(&inner);

        assert_eq!(
            wait_for_reconnect(status_rx).await,
            Err(HostRuntimeError::ReconnectExhausted(
                "authentication was rejected".to_owned()
            ))
        );
    });
}

#[test]
fn explicit_disconnect_wakes_reconnect_waiter() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("disconnect-reconnect-wait-test");
        inner
            .state
            .lock()
            .begin_reconnect(None, "transport closed")
            .expect("connected runtime starts reconnect");
        publish_lifecycle_status(&inner);
        let status_rx = inner.status_tx.subscribe();
        let waiter = tokio::spawn(wait_for_reconnect(status_rx));

        inner.state.lock().disconnect();
        publish_lifecycle_status(&inner);

        assert!(matches!(
            waiter.await,
            Ok(Err(HostRuntimeError::RuntimeDisconnected(_)))
        ));
    });
}

#[test]
fn simultaneous_recovery_waiters_observe_one_reconnect_lifecycle() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("simultaneous-recovery-wait-test");
        let epoch = inner
            .state
            .lock()
            .begin_reconnect(None, "transport closed")
            .expect("connected runtime starts reconnect")
            .0;
        publish_lifecycle_status(&inner);
        let waiter_one = tokio::spawn(wait_for_reconnect(inner.status_tx.subscribe()));
        let waiter_two = tokio::spawn(wait_for_reconnect(inner.status_tx.subscribe()));
        let waiter_three = tokio::spawn(wait_for_reconnect(inner.status_tx.subscribe()));

        assert!(inner.state.lock().install_connection(epoch));
        publish_lifecycle_status(&inner);

        let (one, two, three) = tokio::join!(waiter_one, waiter_two, waiter_three);
        assert!(matches!(one, Ok(Ok(()))));
        assert!(matches!(two, Ok(Ok(()))));
        assert!(matches!(three, Ok(Ok(()))));
    });
}

#[test]
fn closed_lifecycle_sender_fails_reconnect_waiter() {
    crate::runtime().unwrap().block_on(async {
        let (status_tx, status_rx) = watch::channel(HostRuntimeStatus {
            state: HostConnectionState::Reconnecting,
            generation: 1,
            reconnect_attempt: 1,
            error: Some("transport closed".to_owned()),
        });
        drop(status_tx);

        assert!(matches!(
            wait_for_reconnect(status_rx).await,
            Err(HostRuntimeError::RuntimeDisconnected(_))
        ));
    });
}

#[test]
fn terminal_notify_still_wakes_existing_open_waiter() {
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("terminal-open-wait-test");
        inner.state.lock().terminals.insert(
            "terminal-1".to_owned(),
            TerminalRuntime {
                state: HostTerminalState::Opening,
                takeover: true,
                columns: 80,
                rows: 24,
                cell_width_px: 8,
                cell_height_px: 16,
                operation_epoch: 1,
                reconnect_attempt: 0,
                retry_running: true,
                bridge_id: None,
            },
        );
        let waiter_inner = inner.clone();
        let waiter =
            tokio::spawn(
                async move { wait_for_terminal_open(&waiter_inner, "terminal-1", 1).await },
            );
        tokio::task::yield_now().await;

        {
            let mut state = inner.state.lock();
            let terminal = state
                .terminals
                .get_mut("terminal-1")
                .expect("terminal remains registered");
            terminal.state = HostTerminalState::Attached;
            terminal.retry_running = false;
            terminal.bridge_id = Some(1);
            drop(state);
        }
        inner.terminal_settled.notify_waiters();

        assert!(matches!(waiter.await, Ok(Ok(()))));
    });
}

#[test]
fn ssh_shell_notify_wakes_concurrent_open_waiter() {
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("ssh-shell-open-wait-test");
        inner.state.lock().ssh_shells.insert(
            "ssh-shell-1".to_owned(),
            SshShellRuntime {
                directory: shell_directory::ShellDirectory::default(),
                desired_open: true,
                state: HostTerminalState::Opening,
                geometry: HostTerminalGeometry::normalized(100, 30, 8, 16),
                dispatched_geometry: None,
                operation_epoch: 1,
                reconnect_attempt: 0,
                retry_running: true,
            },
        );
        let waiter_inner = inner.clone();
        let waiter =
            tokio::spawn(
                async move { wait_for_ssh_shell_open(&waiter_inner, "ssh-shell-1", 1).await },
            );
        tokio::task::yield_now().await;

        {
            let mut state = inner.state.lock();
            let shell = state
                .ssh_shells
                .get_mut("ssh-shell-1")
                .expect("SSH shell remains registered");
            shell.state = HostTerminalState::Attached;
            shell.dispatched_geometry = Some(shell.geometry);
            drop(state);
        }
        inner.terminal_settled.notify_waiters();

        assert!(matches!(waiter.await, Ok(Ok(()))));
    });
}

#[test]
fn bridge_close_during_open_invalidates_owned_attempt_without_second_worker() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    clear_host_runtime_event_sink();
    let inner = connected_runtime_inner("terminal-close-during-open-test");
    inner.state.lock().terminals.insert(
        "terminal-1".to_owned(),
        TerminalRuntime {
            state: HostTerminalState::Opening,
            takeover: true,
            columns: 80,
            rows: 24,
            cell_width_px: 8,
            cell_height_px: 16,
            operation_epoch: 7,
            reconnect_attempt: 2,
            retry_running: true,
            bridge_id: Some(41),
        },
    );

    schedule_terminal_retry(
        inner.clone(),
        "terminal-1".to_owned(),
        Some(41),
        "bridge closed before attach committed".to_owned(),
    );

    let state = inner.state.lock();
    let terminal = &state.terminals["terminal-1"];
    assert_eq!(terminal.state, HostTerminalState::Failed);
    assert_eq!(terminal.bridge_id, None);
    assert!(terminal.retry_running);
    assert_eq!(terminal.operation_epoch, 7);
    assert_eq!(terminal.reconnect_attempt, 2);
    drop(state);
}

#[test]
fn stale_bridge_close_cannot_invalidate_replacement() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    clear_host_runtime_event_sink();
    let inner = connected_runtime_inner("stale-terminal-close-test");
    inner.state.lock().terminals.insert(
        "terminal-1".to_owned(),
        TerminalRuntime {
            state: HostTerminalState::Attached,
            takeover: true,
            columns: 80,
            rows: 24,
            cell_width_px: 8,
            cell_height_px: 16,
            operation_epoch: 8,
            reconnect_attempt: 0,
            retry_running: false,
            bridge_id: Some(42),
        },
    );

    schedule_terminal_retry(
        inner.clone(),
        "terminal-1".to_owned(),
        Some(41),
        "old bridge closed late".to_owned(),
    );

    let state = inner.state.lock();
    let terminal = &state.terminals["terminal-1"];
    assert_eq!(terminal.state, HostTerminalState::Attached);
    assert_eq!(terminal.bridge_id, Some(42));
    assert!(!terminal.retry_running);
    drop(state);
}

#[test]
fn bridge_claim_is_scoped_to_the_current_open_operation() {
    let inner = connected_runtime_inner("terminal-bridge-claim-test");
    inner.state.lock().terminals.insert(
        "terminal-1".to_owned(),
        TerminalRuntime {
            state: HostTerminalState::Restoring,
            takeover: true,
            columns: 80,
            rows: 24,
            cell_width_px: 8,
            cell_height_px: 16,
            operation_epoch: 9,
            reconnect_attempt: 1,
            retry_running: true,
            bridge_id: None,
        },
    );

    assert_eq!(claim_terminal_bridge(&inner, "terminal-1", 9, 51), Ok(()));
    assert_eq!(
        inner.state.lock().terminals["terminal-1"].bridge_id,
        Some(51)
    );
    assert!(matches!(
        claim_terminal_bridge(&inner, "terminal-1", 8, 50),
        Err(HerdrBridgeError::BridgeUnavailable(_))
    ));
    assert_eq!(
        inner.state.lock().terminals["terminal-1"].bridge_id,
        Some(51)
    );
}

#[test]
fn unexpected_transport_death_starts_host_reconnect() {
    let mut state = RuntimeState::new(&config());
    let epoch = state.begin_connect().unwrap();
    assert!(state.install_connection(epoch));

    assert!(
        state
            .begin_reconnect(Some(1), "SSH transport disconnected")
            .is_some()
    );
    assert_eq!(state.connection, HostConnectionState::Reconnecting);
    assert!(state.reconnect_running);
}

#[test]
fn explicit_disconnect_rejects_transport_reconnect() {
    let mut state = RuntimeState::new(&config());
    let epoch = state.begin_connect().unwrap();
    assert!(state.install_connection(epoch));
    state.disconnect();

    assert!(
        state
            .begin_reconnect(Some(1), "russh callback after user disconnect")
            .is_none()
    );
}

#[test]
fn simultaneous_transport_failures_start_one_reconnect() {
    let mut state = RuntimeState::new(&config());
    let epoch = state.begin_connect().unwrap();
    assert!(state.install_connection(epoch));

    assert!(state.begin_reconnect(Some(1), "channel failed").is_some());
    assert!(
        state
            .begin_reconnect(Some(1), "russh disconnected")
            .is_none()
    );
    assert_eq!(state.epoch, epoch.wrapping_add(1));
}

#[test]
fn herdr_timeout_with_healthy_ssh_selects_only_herdr_recovery() {
    let mut state = RuntimeState::new(&config());
    let epoch = state.begin_connect().unwrap();
    assert!(state.install_connection(epoch));
    state.terminals.insert(
        "terminal-1".to_owned(),
        TerminalRuntime {
            state: HostTerminalState::Attached,
            takeover: true,
            columns: 80,
            rows: 24,
            cell_width_px: 8,
            cell_height_px: 16,
            operation_epoch: 1,
            reconnect_attempt: 0,
            retry_running: false,
            bridge_id: Some(7),
        },
    );

    assert_eq!(
        recovery_scope_for_transport_state(
            &HerdrControlError::RequestTimeout("Herdr request timed out".to_owned()),
            true,
        ),
        RecoveryScope::Herdr
    );
    assert_eq!(state.connection, HostConnectionState::Connected);
    assert_eq!(state.generation, 1);
    assert_eq!(
        state.terminals["terminal-1"].state,
        HostTerminalState::Attached
    );
    assert!(!state.reconnect_running);
}

#[test]
fn herdr_timeout_with_dead_ssh_starts_exactly_one_host_reconnect() {
    let mut state = RuntimeState::new(&config());
    let epoch = state.begin_connect().unwrap();
    assert!(state.install_connection(epoch));
    assert_eq!(
        recovery_scope_for_transport_state(
            &HerdrControlError::RequestTimeout("Herdr request timed out".to_owned()),
            false,
        ),
        RecoveryScope::Ssh
    );

    let reconnect_epoch = state
        .begin_reconnect(Some(1), "confirmed SSH transport failure")
        .expect("dead SSH starts reconnect")
        .0;
    assert!(
        state
            .begin_reconnect(Some(1), "duplicate timeout")
            .is_none()
    );
    assert_eq!(state.connection, HostConnectionState::Reconnecting);
    assert!(state.reconnect_running);
    assert_ne!(reconnect_epoch, epoch);
}

#[test]
fn explicit_ssh_disconnect_bypasses_herdr_recovery() {
    assert_eq!(
        recovery_scope_for_transport_state(
            &HerdrControlError::TransportDisconnected("SSH transport disconnected".to_owned(),),
            false,
        ),
        RecoveryScope::Ssh
    );
}

#[test]
fn reconnect_policy_enters_persistent_phase_after_fast_attempts() {
    assert_eq!(reconnect_attempt(1, true, 1.0).delay_ms, 0);
    assert_eq!(reconnect_attempt(5, true, 1.0).phase, ReconnectPhase::Fast);
    let first_persistent = reconnect_attempt(6, true, 1.0);
    assert_eq!(first_persistent.phase, ReconnectPhase::Persistent);
    assert_eq!(first_persistent.phase_attempt, 1);
    assert_eq!(first_persistent.delay_ms, 15_000);
    assert_eq!(reconnect_attempt(7, true, 1.0).delay_ms, 30_000);
    assert_eq!(reconnect_attempt(8, true, 1.0).delay_ms, 60_000);
    assert_eq!(reconnect_attempt(30, true, 1.0).delay_ms, 60_000);
}

#[test]
fn persistent_failures_keep_runtime_reconnecting_and_worker_owned() {
    let inner = connected_runtime_inner("persistent-reconnect-test");
    let epoch = inner
        .state
        .lock()
        .begin_reconnect(None, "transport lost")
        .expect("connected runtime starts reconnect")
        .0;
    for attempt in 1..=8 {
        assert!(record_reconnect_failure(
            &inner,
            epoch,
            attempt,
            "network unavailable"
        ));
    }
    let state = inner.state.lock();
    assert_eq!(state.connection, HostConnectionState::Reconnecting);
    assert_eq!(state.reconnect_attempt, 8);
    assert!(state.reconnect_running);
    assert_eq!(state.last_error.as_deref(), Some("network unavailable"));
}

#[test]
fn persistent_reconnect_success_installs_one_new_generation_and_stops_worker() {
    let inner = connected_runtime_inner("persistent-success-test");
    let epoch = inner
        .state
        .lock()
        .begin_reconnect(None, "transport lost")
        .expect("connected runtime starts reconnect")
        .0;
    for attempt in 1..=7 {
        assert!(record_reconnect_failure(
            &inner,
            epoch,
            attempt,
            "network unavailable"
        ));
    }
    assert!(inner.state.lock().install_connection(epoch));
    let state = inner.state.lock();
    assert_eq!(state.connection, HostConnectionState::Connected);
    assert_eq!(state.generation, 2);
    assert!(!state.reconnect_running);
    assert_eq!(state.reconnect_attempt, 0);
}

#[test]
fn explicit_disconnect_cancels_persistent_failure_updates() {
    let inner = connected_runtime_inner("persistent-disconnect-test");
    let epoch = inner
        .state
        .lock()
        .begin_reconnect(None, "transport lost")
        .expect("connected runtime starts reconnect")
        .0;
    assert!(record_reconnect_failure(
        &inner,
        epoch,
        6,
        "network unavailable"
    ));
    inner.state.lock().disconnect();
    assert!(!record_reconnect_failure(
        &inner,
        epoch,
        7,
        "late reconnect failure"
    ));
    let state = inner.state.lock();
    assert_eq!(state.connection, HostConnectionState::Disconnecting);
    assert!(state.explicit_disconnect);
    assert!(!state.reconnect_running);
    drop(state);
}

#[test]
fn foreground_activation_interrupts_a_persistent_reconnect_delay() {
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("persistent-foreground-wake-test");
        let waiter_inner = inner.clone();
        let mut cancellation = inner.cancellation.subscribe();
        let waiter = tokio::spawn(async move {
            wait_for_reconnect_delay(&waiter_inner, 60_000, &mut cancellation).await
        });
        tokio::task::yield_now().await;

        set_monitoring_state(&inner, true, false, false);

        assert!(matches!(
            tokio::time::timeout(Duration::from_millis(100), waiter).await,
            Ok(Ok(true))
        ));
        set_monitoring_state(&inner, false, false, false);
    });
}

#[test]
fn lifecycle_epoch_change_cancels_a_persistent_reconnect_delay() {
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("persistent-epoch-cancel-test");
        let waiter_inner = inner.clone();
        let mut cancellation = inner.cancellation.subscribe();
        let waiter = tokio::spawn(async move {
            wait_for_reconnect_delay(&waiter_inner, 60_000, &mut cancellation).await
        });
        tokio::task::yield_now().await;

        let _ = inner.cancellation.send(17);

        assert!(matches!(
            tokio::time::timeout(Duration::from_millis(100), waiter).await,
            Ok(Ok(false))
        ));
    });
}

#[test]
fn ssh_transport_loss_retains_direct_shell_intent_and_geometry() {
    let mut state = RuntimeState::new(&config());
    let epoch = state.begin_connect().unwrap();
    assert!(state.install_connection(epoch));
    let geometry = HostTerminalGeometry::normalized(132, 47, 9, 18);
    state.ssh_shells.insert(
        "ssh-shell-1".to_owned(),
        desired_ssh_shell(HostTerminalState::Attached, geometry, 4),
    );

    assert_eq!(
        apply_ssh_shell_close(&mut state, "ssh-shell-1", 4, true),
        SshShellCloseDisposition::Restore
    );
    let shell = &state.ssh_shells["ssh-shell-1"];
    assert!(shell.desired_open);
    assert_eq!(shell.state, HostTerminalState::Restoring);
    assert_eq!(shell.geometry, geometry);
    assert_eq!(shell.dispatched_geometry, None);
}

#[test]
fn explicit_shell_close_during_reconnect_cannot_be_restored() {
    let mut state = RuntimeState::new(&config());
    let epoch = state.begin_connect().unwrap();
    assert!(state.install_connection(epoch));
    let geometry = HostTerminalGeometry::normalized(100, 31, 8, 16);
    state.ssh_shells.insert(
        "ssh-shell-1".to_owned(),
        desired_ssh_shell(HostTerminalState::Attached, geometry, 2),
    );
    state
        .begin_reconnect(Some(1), "SSH transport disconnected")
        .expect("transport loss starts reconnect");
    state.ssh_shells.remove("ssh-shell-1");

    assert!(!state.ssh_shells.contains_key("ssh-shell-1"));
}

#[test]
fn stale_ssh_shell_open_cannot_resurrect_a_newer_lifecycle() {
    let mut state = RuntimeState::new(&config());
    let epoch = state.begin_connect().unwrap();
    assert!(state.install_connection(epoch));
    let geometry = HostTerminalGeometry::normalized(80, 24, 8, 16);
    state.ssh_shells.insert(
        "ssh-shell-1".to_owned(),
        desired_ssh_shell(HostTerminalState::Opening, geometry, 9),
    );
    assert!(ssh_shell_open_is_current(
        &state,
        "ssh-shell-1",
        epoch,
        1,
        9
    ));
    state
        .ssh_shells
        .get_mut("ssh-shell-1")
        .unwrap()
        .operation_epoch = 10;
    assert!(!ssh_shell_open_is_current(
        &state,
        "ssh-shell-1",
        epoch,
        1,
        9
    ));
}

#[test]
fn multiple_desired_ssh_shells_restore_independently() {
    let mut state = RuntimeState::new(&config());
    let epoch = state.begin_connect().unwrap();
    assert!(state.install_connection(epoch));
    let first_geometry = HostTerminalGeometry::normalized(80, 24, 8, 16);
    let second_geometry = HostTerminalGeometry::normalized(120, 40, 9, 18);
    state.ssh_shells.insert(
        "ssh-shell-1".to_owned(),
        desired_ssh_shell(HostTerminalState::Attached, first_geometry, 3),
    );
    state.ssh_shells.insert(
        "ssh-shell-2".to_owned(),
        desired_ssh_shell(HostTerminalState::Attached, second_geometry, 7),
    );
    state
        .begin_reconnect(Some(1), "SSH transport disconnected")
        .expect("transport loss starts reconnect");
    state.ssh_shells.get_mut("ssh-shell-1").unwrap().state = HostTerminalState::Failed;

    assert!(state.ssh_shells["ssh-shell-1"].desired_open);
    assert!(state.ssh_shells["ssh-shell-2"].desired_open);
    assert_eq!(
        state.ssh_shells["ssh-shell-2"].state,
        HostTerminalState::Restoring
    );
    assert_eq!(state.ssh_shells["ssh-shell-2"].geometry, second_geometry);
}

#[test]
fn stale_session_generation_cannot_reconnect_replacement() {
    let mut state = RuntimeState::new(&config());
    let first = state.begin_connect().unwrap();
    assert!(state.install_connection(first));
    state.connection = HostConnectionState::Failed;
    let second = state.begin_connect().unwrap();
    assert!(state.install_connection(second));
    assert_eq!(state.generation, 2);

    assert!(
        state
            .begin_reconnect(Some(1), "old session disconnected")
            .is_none()
    );
    assert_eq!(state.connection, HostConnectionState::Connected);
    assert!(!state.reconnect_running);
}

#[test]
fn repeated_connect_does_not_create_a_second_epoch() {
    let mut state = RuntimeState::new(&config());
    let epoch = state.begin_connect().unwrap();
    assert!(state.install_connection(epoch));
    assert_eq!(state.begin_connect().unwrap(), epoch);
}

#[test]
fn concurrent_connect_is_rejected() {
    let mut state = RuntimeState::new(&config());
    state.begin_connect().unwrap();
    assert!(matches!(
        state.begin_connect(),
        Err(HostRuntimeError::StaleOperation(_))
    ));
}

#[test]
fn stale_connection_cannot_overwrite_newer_epoch() {
    let mut state = RuntimeState::new(&config());
    let old = state.begin_connect().unwrap();
    state.disconnect();
    assert!(!state.install_connection(old));
    assert_eq!(state.generation, 0);
}

#[test]
fn disconnect_closes_terminal_intent_and_event_subscription() {
    let mut state = RuntimeState::new(&config());
    state.event = Some(EventSubscriptionRuntime {
        pane_ids: vec!["p1".to_owned()],
        operation_epoch: 1,
        retry_running: true,
    });
    state.terminals.insert(
        "t1".to_owned(),
        TerminalRuntime {
            state: HostTerminalState::Restoring,
            takeover: true,
            columns: 91,
            rows: 33,
            cell_width_px: 8,
            cell_height_px: 16,
            operation_epoch: 2,
            reconnect_attempt: 3,
            retry_running: true,
            bridge_id: None,
        },
    );
    let geometry = HostTerminalGeometry::normalized(91, 33, 8, 16);
    state
        .terminal_dispatched_geometries
        .insert("t1".to_owned(), geometry);
    state
        .terminal_kitty_keyboard_report_all
        .insert("t1".to_owned(), true);
    state.ssh_shells.insert(
        "ssh-shell-1".to_owned(),
        SshShellRuntime {
            directory: shell_directory::ShellDirectory::default(),
            desired_open: true,
            state: HostTerminalState::Attached,
            geometry,
            dispatched_geometry: Some(geometry),
            operation_epoch: 4,
            reconnect_attempt: 0,
            retry_running: false,
        },
    );
    state.disconnect();
    assert!(state.event.is_none());
    assert!(state.terminal_dispatched_geometries.is_empty());
    assert!(state.terminal_kitty_keyboard_report_all.is_empty());
    let terminal = &state.terminals["t1"];
    assert_eq!(terminal.state, HostTerminalState::Closed);
    assert!(!terminal.retry_running);
    assert_eq!(terminal.reconnect_attempt, 0);
    assert_eq!(terminal.operation_epoch, 3);
    let shell = &state.ssh_shells["ssh-shell-1"];
    assert!(!shell.desired_open);
    assert_eq!(shell.state, HostTerminalState::Closed);
    assert_eq!(shell.geometry, geometry);
    assert_eq!(shell.dispatched_geometry, None);
    assert_eq!(shell.operation_epoch, 5);
    assert_eq!(shell.reconnect_attempt, 0);
    assert!(!shell.retry_running);
}

#[test]
fn backoff_matches_the_typescript_policy_boundaries() {
    assert_eq!(reconnect_delay(1, 1.0), 750);
    assert_eq!(reconnect_delay(2, 1.0), 1_500);
    assert_eq!(reconnect_delay(5, 1.0), 8_000);
    assert_eq!(reconnect_delay(1, 0.0), 375);
    assert_eq!(reconnect_delay(5, 0.0), 4_000);
}

#[test]
fn only_focus_operations_are_replayed() {
    assert!(idempotent_replay(&HerdrControlRequest::WorkspaceFocus {
        workspace_id: "w".to_owned()
    }));
    assert!(idempotent_replay(&HerdrControlRequest::AgentFocus {
        target: "a".to_owned()
    }));
    assert!(!idempotent_replay(&HerdrControlRequest::WorkspaceClose {
        workspace_id: "w".to_owned()
    }));
}

#[test]
fn terminal_geometry_survives_restoring_state() {
    let terminal = TerminalRuntime {
        state: HostTerminalState::Restoring,
        takeover: true,
        columns: 132,
        rows: 47,
        cell_width_px: 9,
        cell_height_px: 18,
        operation_epoch: 7,
        reconnect_attempt: 2,
        retry_running: false,
        bridge_id: None,
    };
    assert_eq!(
        (
            terminal.columns,
            terminal.rows,
            terminal.cell_width_px,
            terminal.cell_height_px
        ),
        (132, 47, 9, 18)
    );
    assert!(terminal.takeover);
    assert_eq!(terminal.reconnect_attempt, 2);
}

#[test]
fn malformed_config_is_rejected_without_panicking() {
    let mut invalid = config();
    invalid.ssh.port = 0;
    assert!(matches!(
        validate_config(&invalid),
        Err(HostRuntimeError::InvalidConfiguration(_))
    ));
    invalid.ssh.port = 22;
    invalid.socket_path = Some("relative.sock".to_owned());
    assert!(matches!(
        validate_config(&invalid),
        Err(HostRuntimeError::InvalidConfiguration(_))
    ));
}

#[test]
fn generation_advances_only_after_a_connection_wins() {
    let mut state = RuntimeState::new(&config());
    let first = state.begin_connect().unwrap();
    assert_eq!(state.generation, 0);
    assert!(state.install_connection(first));
    assert_eq!(state.generation, 1);
    state.connection = HostConnectionState::Failed;
    let second = state.begin_connect().unwrap();
    assert_eq!(state.generation, 1);
    assert!(state.install_connection(second));
    assert_eq!(state.generation, 2);
}

#[test]
fn disconnect_while_connecting_invalidates_the_connect_epoch() {
    let mut state = RuntimeState::new(&config());
    let connecting = state.begin_connect().unwrap();
    let disconnecting = state.disconnect();
    assert_ne!(connecting, disconnecting);
    assert!(!state.install_connection(connecting));
}

#[test]
fn disconnect_while_reconnecting_prevents_replacement_install() {
    let mut state = RuntimeState::new(&config());
    state.connection = HostConnectionState::Reconnecting;
    state.reconnect_running = true;
    state.epoch = 8;
    let replacement = state.epoch;
    state.disconnect();
    assert!(!state.install_connection(replacement));
    assert!(!state.reconnect_running);
}

#[test]
fn stale_event_subscription_epoch_is_detectable_after_restart() {
    let mut state = RuntimeState::new(&config());
    state.event = Some(EventSubscriptionRuntime {
        pane_ids: vec!["old".to_owned()],
        operation_epoch: 4,
        retry_running: true,
    });
    let stale = state.event.as_ref().unwrap().operation_epoch;
    state.event = Some(EventSubscriptionRuntime {
        pane_ids: vec!["new".to_owned()],
        operation_epoch: stale + 1,
        retry_running: false,
    });
    assert_ne!(state.event.as_ref().unwrap().operation_epoch, stale);
    assert_eq!(state.event.as_ref().unwrap().pane_ids, ["new"]);
}

#[test]
fn old_subscription_cannot_survive_explicit_disconnect() {
    let mut state = RuntimeState::new(&config());
    state.event = Some(EventSubscriptionRuntime {
        pane_ids: vec![],
        operation_epoch: 9,
        retry_running: false,
    });
    state.disconnect();
    assert!(state.event.is_none());
    assert!(state.explicit_disconnect);
}

#[test]
fn closing_terminal_during_restore_invalidates_operation() {
    let mut terminal = TerminalRuntime {
        state: HostTerminalState::Restoring,
        takeover: true,
        columns: 80,
        rows: 24,
        cell_width_px: 0,
        cell_height_px: 0,
        operation_epoch: 5,
        reconnect_attempt: 1,
        retry_running: true,
        bridge_id: None,
    };
    let restoring = terminal.operation_epoch;
    terminal.operation_epoch = terminal.operation_epoch.wrapping_add(1);
    terminal.state = HostTerminalState::Closed;
    terminal.retry_running = false;
    assert_ne!(terminal.operation_epoch, restoring);
    assert_eq!(terminal.state, HostTerminalState::Closed);
}

#[test]
fn terminal_failure_does_not_change_host_connection_state() {
    let mut state = RuntimeState::new(&config());
    state.connection = HostConnectionState::Connected;
    state.terminals.insert(
        "failed".to_owned(),
        TerminalRuntime {
            state: HostTerminalState::Failed,
            takeover: true,
            columns: 80,
            rows: 24,
            cell_width_px: 0,
            cell_height_px: 0,
            operation_epoch: 1,
            reconnect_attempt: 5,
            retry_running: false,
            bridge_id: None,
        },
    );
    assert_eq!(state.connection, HostConnectionState::Connected);
    assert_eq!(state.terminals["failed"].state, HostTerminalState::Failed);
}

#[test]
fn one_failed_terminal_does_not_close_other_terminal_intent() {
    let mut failed = TerminalRuntime {
        state: HostTerminalState::Restoring,
        takeover: true,
        columns: 80,
        rows: 24,
        cell_width_px: 0,
        cell_height_px: 0,
        operation_epoch: 1,
        reconnect_attempt: 1,
        retry_running: false,
        bridge_id: None,
    };
    let attached = failed.clone();
    failed.state = HostTerminalState::Failed;
    assert_eq!(attached.state, HostTerminalState::Restoring);
    assert_eq!(failed.state, HostTerminalState::Failed);
}

#[test]
fn reconnect_delay_clamps_untrusted_random_source() {
    assert_eq!(reconnect_delay(1, -10.0), 375);
    assert_eq!(reconnect_delay(1, 10.0), 750);
    assert_eq!(reconnect_delay(u32::MAX, 1.0), 8_000);
}

#[test]
fn status_is_one_coherent_runtime_record() {
    let mut state = RuntimeState::new(&config());
    state.connection = HostConnectionState::Reconnecting;
    state.generation = 7;
    state.reconnect_attempt = 3;
    state.last_error = Some("broken pipe".to_owned());
    let status = state.status();
    assert_eq!(status.state, HostConnectionState::Reconnecting);
    assert_eq!(status.generation, 7);
    assert_eq!(status.reconnect_attempt, 3);
    assert_eq!(status.error.as_deref(), Some("broken pipe"));
}

#[test]
fn valid_jump_chain_configuration_is_accepted() {
    let mut value = config();
    value.jump_hosts.push(HostSshConfig {
        tailcat_address: None,
        tailcat_private_key: None,
        tailcat_ssh_server: false,
        host: "jump.test".to_owned(),
        port: 2222,
        username: "jump".to_owned(),
        credential: HostSshCredential::Key {
            private_key: "private".to_owned(),
            passphrase: None,
        },
        forward_agent: true,
    });
    assert!(validate_config(&value).is_ok());
}

#[test]
fn tailcat_requires_an_address_and_must_be_the_first_hop() {
    let mut value = config();
    value.ssh.tailcat_address = Some(String::new());
    assert!(validate_config(&value).is_err());
    value.ssh.tailcat_address = Some("tc-address".into());
    assert!(validate_config(&value).is_err());
    value.ssh.tailcat_private_key = Some("privkey:test".into());
    assert!(validate_config(&value).is_ok());
    let mut jump = value.ssh.clone();
    jump.tailcat_address = None;
    value.jump_hosts.push(jump);
    assert!(validate_config(&value).is_err());
    value.jump_hosts[0].tailcat_address = value.ssh.tailcat_address.take();
    assert!(validate_config(&value).is_ok());
}

#[test]
fn builtin_tailcat_ssh_requires_the_tunnel_and_ssh_key_authentication() {
    let mut value = config();
    value.ssh.tailcat_ssh_server = true;
    assert!(validate_config(&value).is_err());
    value.ssh.tailcat_address = Some("tc-address".into());
    value.ssh.tailcat_private_key = Some("privkey:test".into());
    assert!(validate_config(&value).is_err());
    value.ssh.credential = HostSshCredential::Key {
        private_key: "ssh-key".into(),
        passphrase: None,
    };
    assert!(validate_config(&value).is_ok());
}

#[test]
fn malformed_jump_host_is_rejected_before_transport_creation() {
    let mut value = config();
    value.jump_hosts.push(HostSshConfig {
        tailcat_address: None,
        tailcat_private_key: None,
        tailcat_ssh_server: false,
        host: String::new(),
        port: 22,
        username: "jump".to_owned(),
        credential: HostSshCredential::Password {
            password: "secret".to_owned(),
        },
        forward_agent: false,
    });
    assert!(matches!(
        validate_config(&value),
        Err(HostRuntimeError::InvalidConfiguration(_))
    ));
}

#[test]
fn all_focus_requests_are_replayable_but_mutations_are_not() {
    assert!(idempotent_replay(&HerdrControlRequest::TabFocus {
        tab_id: "t".to_owned()
    }));
    assert!(idempotent_replay(&HerdrControlRequest::PaneFocus {
        pane_id: "p".to_owned()
    }));
    assert!(!idempotent_replay(&HerdrControlRequest::PaneSendText {
        pane_id: "p".to_owned(),
        text: "hello".to_owned()
    }));
    assert!(safe_control_replay(&HerdrControlRequest::SessionSnapshot));
    assert!(safe_control_replay(&HerdrControlRequest::IntegrationList));
    assert!(!safe_control_replay(
        &HerdrControlRequest::IntegrationInstall {
            kind: HerdrAgentKind::Codex,
        }
    ));
    assert!(safe_control_replay(&HerdrControlRequest::PaneRead {
        pane_id: "p".to_owned(),
        lines: 10
    }));
    assert!(safe_control_replay(&HerdrControlRequest::PaneReadVisible {
        pane_id: "p".into()
    }));
    assert!(!safe_control_replay(&HerdrControlRequest::PaneSendText {
        pane_id: "p".to_owned(),
        text: "hello".to_owned()
    }));
    assert_eq!(
        request_replay(&HerdrControlRequest::SessionSnapshot),
        HerdrRequestReplay::AfterSocketRediscovery
    );
    assert_eq!(
        request_replay(&HerdrControlRequest::PaneSendText {
            pane_id: "p".to_owned(),
            text: "do not replay".to_owned(),
        },),
        HerdrRequestReplay::Never
    );
}

#[test]
fn process_registry_survives_wrapper_drop_and_adopts_same_generation() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    clear_host_runtime_event_sink();
    let mut config = config();
    config.runtime_id = "process-owner-test".to_owned();
    let runtime = create_host_runtime(config.clone()).unwrap();
    {
        let mut state = runtime.inner.state.lock();
        let epoch = state.begin_connect().unwrap();
        assert!(state.install_connection(epoch));
        drop(state);
    }
    publish_lifecycle_status(&runtime.inner);
    let weak = Arc::downgrade(&runtime.inner);
    let incarnation = runtime.runtime_incarnation();
    drop(runtime);
    assert!(weak.upgrade().is_some());

    let adopted = get_host_runtime(config.runtime_id.clone()).unwrap();
    let duplicate = create_host_runtime(config.clone()).unwrap();
    assert!(Arc::ptr_eq(&adopted.inner, &duplicate.inner));
    assert_eq!(adopted.runtime_incarnation(), incarnation);
    assert_eq!(adopted.status().generation, 1);
    assert_eq!(adopted.status().state, HostConnectionState::Connected);
    drop(duplicate);
    assert!(!adopted.inner.state.lock().explicit_disconnect);

    crate::runtime().unwrap().block_on(async {
        adopted.disconnect().await.unwrap();
        adopted.disconnect().await.unwrap();
        assert!(matches!(
            adopted.connect().await,
            Err(HostRuntimeError::RuntimeDisconnected(_))
        ));
        assert!(get_host_runtime(config.runtime_id.clone()).is_none());
        assert!(!runtimes().read().contains_key(&config.runtime_id));
        assert_eq!(adopted.status().state, HostConnectionState::Disconnected);
        assert!(!adopted.inner.state.lock().reconnect_running);
        drop(adopted);
        tokio::time::timeout(Duration::from_secs(1), async {
            while weak.upgrade().is_some() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    });
}

#[test]
fn concurrent_creation_has_one_incarnation_and_disconnect_is_serialized() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    clear_host_runtime_event_sink();
    let mut config = config();
    config.runtime_id = "concurrent-owner-test".to_owned();
    let mut workers = Vec::new();
    for _ in 0..8 {
        let config = config.clone();
        workers.push(std::thread::spawn(move || {
            create_host_runtime(config).unwrap()
        }));
    }
    let wrappers: Vec<_> = workers
        .into_iter()
        .map(|worker| worker.join().unwrap())
        .collect();
    for wrapper in &wrappers {
        assert!(Arc::ptr_eq(&wrapper.inner, &wrappers[0].inner));
    }
    crate::runtime().unwrap().block_on(async {
        let results =
            futures::future::join_all(wrappers.iter().map(|wrapper| wrapper.disconnect())).await;
        assert!(results.into_iter().all(|result| result.is_ok()));
    });
    assert_eq!(wrappers[0].inner.state.lock().epoch, 1);
    assert!(get_host_runtime(config.runtime_id).is_none());
}

#[test]
fn adopting_an_inflight_connection_waits_without_starting_a_second_connect() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    clear_host_runtime_event_sink();
    crate::runtime().unwrap().block_on(async {
        let inner = connected_runtime_inner("adopt-connecting-test");
        let epoch = inner
            .state
            .lock()
            .begin_reconnect(None, "network transition")
            .unwrap()
            .0;
        publish_lifecycle_status(&inner);
        let waiter_inner = inner.clone();
        let waiter = tokio::spawn(initial_connect(waiter_inner));
        tokio::task::yield_now().await;
        assert!(!waiter.is_finished());
        assert!(inner.state.lock().install_connection(epoch));
        publish_lifecycle_status(&inner);
        tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(inner.state.lock().epoch, epoch);
        assert_eq!(inner.state.lock().generation, 2);
    });
}

#[test]
fn foreground_service_policy_changes_never_disconnect_registered_runtime() {
    let _guard = EVENT_SINK_TEST_LOCK.lock();
    clear_host_runtime_event_sink();
    let mut config = config();
    config.runtime_id = "service-policy-owner-test".to_owned();
    let runtime = create_host_runtime(config).unwrap();
    let inner = &runtime.inner;
    {
        let mut state = inner.state.lock();
        let epoch = state.begin_connect().unwrap();
        assert!(state.install_connection(epoch));
        drop(state);
    }
    publish_lifecycle_status(inner);
    set_monitoring_state(inner, false, true, false);
    monitoring::whip_set_background_monitoring_active(true);
    assert!(inner.monitoring.lock().health_enabled());
    whip_detach_runtime_ui();
    assert!(inner.monitoring.lock().health_enabled());
    assert!(!inner.monitoring.lock().app_active);
    monitoring::whip_set_background_monitoring_active(false);
    assert!(!inner.monitoring.lock().health_enabled());
    assert!(!inner.state.lock().explicit_disconnect);
    let adopted = get_host_runtime(runtime.runtime_id()).unwrap();
    assert!(Arc::ptr_eq(inner, &adopted.inner));
    assert_eq!(adopted.status().state, HostConnectionState::Connected);
    assert_eq!(adopted.status().generation, 1);
    crate::runtime()
        .unwrap()
        .block_on(runtime.disconnect())
        .unwrap();
}

#[test]
fn standalone_shell_directory_is_scoped_and_cleared_across_reconnects() {
    let runtime = HostRuntime {
        inner: connected_runtime_inner("shell-directory"),
    };
    let mut shell = desired_ssh_shell(
        HostTerminalState::Attached,
        HostTerminalGeometry::normalized(80, 24, 8, 16),
        1,
    );
    shell.directory.observe(b"\x1b]7;file://host/repo\x07");
    runtime
        .inner
        .state
        .lock()
        .ssh_shells
        .insert("shell-1".into(), shell);
    assert_eq!(
        runtime.ssh_shell_directory("shell-1".into()).as_deref(),
        Some("/repo")
    );
    assert_eq!(runtime.ssh_shell_directory("shell-2".into()), None);
    {
        let mut state = runtime.inner.state.lock();
        state.begin_reconnect(Some(1), "test reconnect");
    }
    assert_eq!(runtime.ssh_shell_directory("shell-1".into()), None);
    {
        let mut state = runtime.inner.state.lock();
        state.connection = HostConnectionState::Connected;
        state.generation = 2;
        state.ssh_shells.get_mut("shell-1").unwrap().state = HostTerminalState::Attached;
    }
    assert_eq!(runtime.ssh_shell_directory("shell-1".into()), None);
}
