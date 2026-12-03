//! Exercise established streams against a responsive SSH peer that never
//! replenishes window credit on the selected channel. No application sleeps or
//! blocked server callbacks are needed to manufacture transport backpressure.
use super::reverse_forward::tests::{STALLED_STREAM_COMMAND, STALLED_STREAM_SOCKET};
use super::*;
use crate::herdr_connection::{ConnectionExecStream, HerdrConnection, HerdrStream};

type TestResult = Result<(), Box<dyn std::error::Error>>;
const DEADLINE: Duration = Duration::from_secs(3);
const BLOCKED_WRITE_BYTES: usize = 8 * 1024 * 1024;
const TEST_PTY_TYPE: &str = "xterm-256color";

/// Share the actual worker/resource assertions with the HostRuntime close test.
pub(crate) async fn established_shell_shutdown(
    fixture: &ReverseForwardFixture,
    full: Option<bool>,
    mut close: impl FnMut(&str) -> TestResult,
) -> TestResult {
    const SHELL_ID: &str = "shutdown";
    let key = &fixture.ssh.resource_key;
    let (echo, mut echoes) = mpsc::unbounded_channel();
    fixture
        .ssh
        .open_exec(
            "unrelated",
            "cat",
            Arc::new(move |bytes| {
                let _ = echo.send(bytes);
            }),
            Arc::new(|_| {}),
        )
        .await?;
    let baseline = fixture.live_session_channels();
    for _ in 0..4 {
        let owner = Arc::new(());
        let weak_owner = Arc::downgrade(&owner);
        let data_owner = owner.clone();
        let (closed, mut closed_rx) = mpsc::unbounded_channel();
        fixture
            .ssh
            .open_shell(
                SHELL_ID,
                TEST_PTY_TYPE,
                80,
                24,
                Arc::new(move |_| {
                    let _ = &data_owner;
                }),
                Arc::new(move |reason| {
                    let _ = &owner;
                    let _ = closed.send(reason);
                }),
                None,
            )
            .await?;
        let sender = shells().read().get(key, SHELL_ID).unwrap().sender.clone();
        if let Some(full) = full {
            let received_before = fixture.stalled_bytes();
            fixture
                .ssh
                .shell_input(SHELL_ID, vec![0; BLOCKED_WRITE_BYTES])?;
            tokio::time::timeout(DEADLINE, async {
                while sender.capacity() != CONTROL_QUEUE_CAPACITY
                    || fixture.stalled_bytes() == received_before
                {
                    tokio::task::yield_now().await;
                }
            })
            .await?;
            // This consumed write exceeds all credit the responsive peer grants.
            // The worker therefore cannot drain any of the following commands.
            if full {
                for _ in 0..CONTROL_QUEUE_CAPACITY {
                    sender.try_send(ShellCommand::Write(vec![1])).unwrap();
                }
                assert!(matches!(
                    sender.try_send(ShellCommand::Write(vec![2])),
                    Err(mpsc::error::TrySendError::Full(_))
                ));
            }
            assert_eq!(
                tokio::time::timeout(DEADLINE, fixture.ssh.execute("printf responsive"))
                    .await??
                    .stdout,
                b"responsive"
            );
            assert_eq!(
                sender.capacity(),
                if full { 0 } else { CONTROL_QUEUE_CAPACITY }
            );
        }
        let close_result = close(SHELL_ID);
        let mut receiver_released = false;
        let mut closure_delivered = false;
        let reclaimed = tokio::time::timeout(DEADLINE, async {
            sender.closed().await;
            receiver_released = true;
            assert_eq!(
                closed_rx.recv().await,
                Some(SshShellClose::ChannelClosed(
                    "shell closed by application".into()
                ))
            );
            closure_delivered = true;
            while weak_owner.upgrade().is_some()
                || fixture.stalled_channels() != 0
                || fixture.live_session_channels() != baseline
            {
                tokio::task::yield_now().await;
            }
        })
        .await;
        let remaining_owners = weak_owner.strong_count();
        let remaining_peers = fixture.stalled_channels();
        if reclaimed.is_err() {
            fixture.ssh.disconnect().await;
        }
        assert!(
            reclaimed.is_ok(),
            "shell leaked: receiver_released={receiver_released}, closure_delivered={closure_delivered}, owners={remaining_owners}, peers={remaining_peers}; close={close_result:?}"
        );
        assert!(close_result.is_ok(), "close must bypass queue admission");
        assert!(!shells().read().contains(key, SHELL_ID));
        fixture.ssh.close_shell(SHELL_ID)?;
        assert!(closed_rx.try_recv().is_err(), "only one shell close event");
        assert_eq!(
            tokio::time::timeout(DEADLINE, fixture.ssh.execute("printf recovered"))
                .await??
                .stdout,
            b"recovered"
        );
        fixture
            .ssh
            .write_exec("unrelated", b"still usable\n".to_vec())?;
        let mut echoed = Vec::new();
        tokio::time::timeout(DEADLINE, async {
            while echoed.len() < b"still usable\n".len() {
                echoed.extend(echoes.recv().await.unwrap());
            }
        })
        .await?;
        assert_eq!(echoed, b"still usable\n");
    }
    fixture.ssh.close_exec("unrelated")?;
    tokio::time::timeout(DEADLINE, async {
        while fixture.live_session_channels() != 0
            || exec_channels().read().contains(key, "unrelated")
        {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    Ok(())
}

fn shell_shutdown(full: Option<bool>) -> TestResult {
    runtime()?.block_on(async {
        let fixture = ReverseForwardFixture::with_commands(
            true,
            Duration::ZERO,
            Some(std::collections::BTreeMap::new()),
        )
        .await?;
        established_shell_shutdown(&fixture, full, |id| {
            fixture.ssh.close_shell(id)?;
            fixture.ssh.close_shell(id)?;
            Ok(())
        })
        .await
    })
}

#[test]
fn shell_full_queue_shutdown() -> TestResult {
    shell_shutdown(Some(true))
}

#[test]
fn shell_blocked_writer_shutdown() -> TestResult {
    shell_shutdown(Some(false))
}

#[test]
fn shell_immediate_repeated_shutdown() -> TestResult {
    shell_shutdown(None)
}

#[test]
fn shell_old_worker_cleanup_preserves_replacement() -> TestResult {
    const SHELL_ID: &str = "replacement";
    runtime()?.block_on(async {
        let fixture = ReverseForwardFixture::with_commands(
            true,
            Duration::ZERO,
            Some(std::collections::BTreeMap::new()),
        )
        .await?;
        let key = &fixture.ssh.resource_key;
        let (closed, mut closed_rx) = mpsc::unbounded_channel();
        fixture
            .ssh
            .open_shell(
                SHELL_ID,
                TEST_PTY_TYPE,
                80,
                24,
                Arc::new(|_| {}),
                Arc::new(move |reason| {
                    let _ = closed.send(reason);
                }),
                None,
            )
            .await?;
        // Retain the old instance while installing a real replacement worker.
        // Signal the old handle only after the replacement is registered, making
        // cleanup's identity check deterministic rather than a scheduler race.
        let old = shells().write().remove(key, SHELL_ID).unwrap();
        let (new_closed, mut new_closed_rx) = mpsc::unbounded_channel();
        fixture
            .ssh
            .open_shell(
                SHELL_ID,
                TEST_PTY_TYPE,
                80,
                24,
                Arc::new(|_| {}),
                Arc::new(move |reason| {
                    let _ = new_closed.send(reason);
                }),
                None,
            )
            .await?;
        let replacement = shells().read().get(key, SHELL_ID).unwrap().clone();
        tokio::time::timeout(DEADLINE, async {
            while fixture.stalled_channels() != 2 {
                tokio::task::yield_now().await;
            }
        })
        .await?;
        assert_eq!(fixture.stalled_channels(), 2);
        old.close.send_replace(true);
        old.close.send_replace(true);
        tokio::time::timeout(DEADLINE, async {
            old.sender.closed().await;
            assert!(closed_rx.recv().await.is_some());
            assert_eq!(closed_rx.recv().await, None);
            while fixture.stalled_channels() != 1 || fixture.live_session_channels() != 1 {
                tokio::task::yield_now().await;
            }
        })
        .await?;
        assert!(
            shells()
                .read()
                .get(key, SHELL_ID)
                .unwrap()
                .sender
                .same_channel(&replacement.sender)
        );
        assert!(new_closed_rx.try_recv().is_err());
        let received_before = fixture.stalled_bytes();
        fixture
            .ssh
            .shell_input(SHELL_ID, b"replacement still usable".to_vec())?;
        tokio::time::timeout(DEADLINE, async {
            while fixture.stalled_bytes() == received_before {
                tokio::task::yield_now().await;
            }
        })
        .await?;
        fixture.ssh.close_shell(SHELL_ID)?;
        tokio::time::timeout(DEADLINE, async {
            replacement.sender.closed().await;
            assert!(new_closed_rx.recv().await.is_some());
            assert_eq!(new_closed_rx.recv().await, None);
            while fixture.live_session_channels() != 0 {
                tokio::task::yield_now().await;
            }
        })
        .await?;
        assert!(!shells().read().contains(key, SHELL_ID));
        assert_eq!(fixture.stalled_channels(), 0);
        assert_eq!(
            fixture.ssh.execute("printf recovered").await?.stdout,
            b"recovered"
        );
        Ok(())
    })
}

enum Stream {
    Socket(Arc<HerdrStream>),
    Exec(Arc<ConnectionExecStream>),
}

impl Stream {
    fn write(&self, bytes: Vec<u8>) {
        match self {
            Self::Socket(stream) => stream.write(bytes).unwrap(),
            Self::Exec(stream) => stream.write(bytes).unwrap(),
        }
    }

    fn close(&self) -> Result<(), crate::herdr_connection::HerdrConnectionError> {
        match self {
            Self::Socket(stream) => stream.close(),
            Self::Exec(stream) => stream.close(),
        }
    }
}

#[derive(Clone, Copy)]
enum Cleanup {
    CloseThenDrop,
    Drop,
    RepeatedClose,
}

async fn established_stream_shutdown(
    exec: bool,
    full: Option<bool>,
    cleanup: Cleanup,
) -> TestResult {
    let fixture = ReverseForwardFixture::with_commands(
        true,
        Duration::ZERO,
        Some(std::collections::BTreeMap::new()),
    )
    .await?;
    let connection = HerdrConnection::new("shutdown-test".into(), String::new(), None, None, true);
    connection.install(1, fixture.ssh.clone());
    let key = &fixture.ssh.resource_key;
    let (echo, mut echoes) = mpsc::unbounded_channel();
    fixture
        .ssh
        .open_exec(
            "unrelated",
            "cat",
            Arc::new(move |bytes| {
                let _ = echo.send(bytes);
            }),
            Arc::new(|_| {}),
        )
        .await?;
    for _ in 0..4 {
        let owner = Arc::new(());
        let weak_owner = Arc::downgrade(&owner);
        let data_owner = owner.clone();
        let data = Arc::new(move |_| {
            let _ = &data_owner;
        });
        let (closed, mut closed_rx) = mpsc::unbounded_channel();
        let on_close = Arc::new(move |_| {
            let _ = &owner;
            let _ = closed.send(());
        });
        let stream = if exec {
            Stream::Exec(
                connection
                    .open_exec_stream("shutdown", STALLED_STREAM_COMMAND, data, on_close)
                    .await?,
            )
        } else {
            Stream::Socket(
                connection
                    .open_raw_socket(STALLED_STREAM_SOCKET, data, on_close)
                    .await?,
            )
        };
        let (id, sender) = if exec {
            exec_channels()
                .read()
                .0
                .get(key)
                .unwrap()
                .iter()
                .find(|(id, _)| id.as_str() != "unrelated")
                .map(|(id, sender)| (id.clone(), sender.sender.clone()))
                .unwrap()
        } else {
            unix_socket_channels()
                .read()
                .0
                .get(key)
                .unwrap()
                .iter()
                .next()
                .map(|(id, handle)| (id.clone(), handle.stream.sender.clone()))
                .unwrap()
        };
        if let Some(full) = full {
            let received_before = fixture.stalled_bytes();
            stream.write(vec![0; BLOCKED_WRITE_BYTES]);
            // The writer has consumed the command and transmitted bytes, but cannot
            // finish this write without credit that this fixture never grants.
            tokio::time::timeout(DEADLINE, async {
                while sender.capacity() != CONTROL_QUEUE_CAPACITY
                    || fixture.stalled_bytes() == received_before
                {
                    tokio::task::yield_now().await;
                }
            })
            .await?;
            if full {
                for _ in 0..CONTROL_QUEUE_CAPACITY {
                    sender.try_send(StreamCommand::Write(vec![1])).unwrap();
                }
                assert_eq!(sender.capacity(), 0, "outbound queue must actually be full");
                assert!(matches!(
                    sender.try_send(StreamCommand::Write(vec![2])),
                    Err(mpsc::error::TrySendError::Full(_))
                ));
            } else {
                assert_eq!(sender.capacity(), CONTROL_QUEUE_CAPACITY);
            }
            assert_eq!(
                tokio::time::timeout(DEADLINE, fixture.ssh.execute("printf responsive"))
                    .await??
                    .stdout,
                b"responsive",
                "the peer must stay responsive while this channel has no credit",
            );
            assert_eq!(
                sender.capacity(),
                if full { 0 } else { CONTROL_QUEUE_CAPACITY }
            );
        }
        let close_result = match cleanup {
            Cleanup::Drop => Ok(()),
            Cleanup::CloseThenDrop => stream.close(),
            Cleanup::RepeatedClose => {
                let first = stream.close();
                assert!(stream.close().is_ok(), "repeat close must be idempotent");
                first
            }
        };
        drop(stream);
        // Receiver closure proves the writer is gone, not merely deregistered.
        // Captured-owner release also covers the reader/delivery workers.
        let mut receiver_released = false;
        let mut closure_delivered = false;
        let reclaimed = tokio::time::timeout(DEADLINE, async {
            sender.closed().await;
            receiver_released = true;
            assert_eq!(closed_rx.recv().await, Some(()));
            closure_delivered = true;
            while weak_owner.upgrade().is_some() || fixture.stalled_channels() != 0 {
                tokio::task::yield_now().await;
            }
        })
        .await;
        let remaining_owners = weak_owner.strong_count();
        let remaining_peers = fixture.stalled_channels();
        if reclaimed.is_err() {
            // Keep a failing regression from leaking its fixture workers.
            fixture.ssh.disconnect().await;
        }
        assert!(
            reclaimed.is_ok(),
            "stream leaked: receiver_released={receiver_released}, closure_delivered={closure_delivered}, owners={remaining_owners}, peers={remaining_peers}; close={close_result:?}"
        );
        assert!(
            close_result.is_ok(),
            "close must bypass outbound queue admission"
        );
        assert!(!exec_channels().read().contains(key, &id));
        assert!(!unix_socket_channels().read().contains(key, &id));
        assert!(
            closed_rx.try_recv().is_err(),
            "only one closure notification"
        );
        assert_eq!(
            fixture.ssh.execute("printf recovered").await?.stdout,
            b"recovered"
        );
        fixture
            .ssh
            .write_exec("unrelated", b"still usable\n".to_vec())?;
        let mut echoed = Vec::new();
        tokio::time::timeout(DEADLINE, async {
            while echoed.len() < b"still usable\n".len() {
                echoed.extend(echoes.recv().await.unwrap());
            }
        })
        .await?;
        assert_eq!(echoed, b"still usable\n");
    }
    fixture.ssh.close_exec("unrelated")?;
    Ok(())
}

macro_rules! shutdown_test {
    ($name:ident, $exec:expr, $full:expr, $cleanup:ident) => {
        #[test]
        fn $name() -> TestResult {
            runtime()?.block_on(established_stream_shutdown(
                $exec,
                Some($full),
                Cleanup::$cleanup,
            ))
        }
    };
}

shutdown_test!(socket_full_close_then_drop, false, true, CloseThenDrop);
shutdown_test!(socket_full_drop_only, false, true, Drop);
shutdown_test!(socket_full_repeated_close, false, true, RepeatedClose);
shutdown_test!(exec_full_close_then_drop, true, true, CloseThenDrop);
shutdown_test!(exec_full_drop_only, true, true, Drop);
shutdown_test!(exec_full_repeated_close, true, true, RepeatedClose);
shutdown_test!(
    socket_blocked_write_empty_queue,
    false,
    false,
    CloseThenDrop
);
shutdown_test!(exec_blocked_write_empty_queue, true, false, CloseThenDrop);

#[test]
fn socket_close_before_worker_waits() -> TestResult {
    // Tokio never polls a newly spawned task synchronously. On this runtime,
    // open returns and close signals before the worker's first poll.
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(established_stream_shutdown(
            false,
            None,
            Cleanup::CloseThenDrop,
        ))
}

#[test]
fn exec_close_before_worker_waits() -> TestResult {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(established_stream_shutdown(
            true,
            None,
            Cleanup::CloseThenDrop,
        ))
}

#[test]
fn old_worker_cleanup_preserves_replacement_instance() -> TestResult {
    tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(async {
        let fixture = ReverseForwardFixture::new(true, Duration::ZERO).await?;
        let key = &fixture.ssh.resource_key;
        for exec in [false, true] {
            let id = "replacement";
            let (notify, mut notification) = mpsc::unbounded_channel();
            let on_close = Arc::new(move |_| { let _ = notify.send(()); });
            if exec {
                fixture.ssh.open_exec(id, STALLED_STREAM_COMMAND, Arc::new(|_| {}), on_close).await?;
            } else {
                fixture.ssh.open_unix_socket(id, STALLED_STREAM_SOCKET, 1024, Arc::new(|_| {}), on_close).await?;
            }
            let (sender, mut receiver) = mpsc::channel(CONTROL_QUEUE_CAPACITY);
            let (close, closed) = watch::channel(false);
            let replacement = StreamHandle { sender, close };
            // No yield between signalling the old worker and replacing its
            // registry slot: cleanup must encounter the replacement instance.
            let old = if exec {
                let mut channels = exec_channels().write();
                let old = channels.get(key, id).unwrap().clone();
                old.command(StreamCommand::Close).unwrap();
                channels.insert(key.clone(), id.into(), replacement.clone());
                old
            } else {
                let mut channels = unix_socket_channels().write();
                let old = channels.get(key, id).unwrap().stream.clone();
                old.command(StreamCommand::Close).unwrap();
                channels.insert(key.clone(), id.into(), UnixSocketChannelHandle { stream: replacement.clone(), framing: None });
                old
            };
            tokio::time::timeout(DEADLINE, async {
                old.sender.closed().await;
                assert_eq!(notification.recv().await, Some(()));
                while fixture.stalled_channels() != 0 { tokio::task::yield_now().await; }
            }).await?;
            let current = if exec {
                exec_channels().write().remove(key, id).unwrap()
            } else {
                unix_socket_channels().write().remove(key, id).unwrap().stream
            };
            assert!(current.sender.same_channel(&replacement.sender));
            assert!(!*closed.borrow(), "stale cancellation must not close replacement");
            current.command(StreamCommand::Write(b"replacement usable".to_vec())).unwrap();
            assert!(matches!(receiver.recv().await, Some(StreamCommand::Write(bytes)) if bytes == b"replacement usable"));
        }
        Ok(())
    })
}

#[test]
fn admitted_output_drains_in_order_before_closed() -> TestResult {
    tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(async {
        tokio::time::pause();
        // Prevent automatic time advancement while a blocking-pool callback is
        // being scheduled. Advance only once each callback is actually running.
        let ticking = tokio::spawn(async { loop { tokio::task::yield_now().await; } });
        let (sender, receiver) = mpsc::channel(INBOUND_DELIVERY_QUEUE_CAPACITY);
        let budget = Arc::new(Semaphore::new(INBOUND_DELIVERY_BYTE_CAPACITY));
        for bytes in [b"first".to_vec(), b"second".to_vec(), b"third".to_vec()] {
            enqueue_stream_frame(&sender, &budget, bytes).await?;
        }
        assert_eq!(sender.capacity(), INBOUND_DELIVERY_QUEUE_CAPACITY - 3);
        drop(sender);
        let events = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let output = events.clone();
        let (started, mut start) = mpsc::unbounded_channel();
        let (release, gate) = std::sync::mpsc::channel();
        let gate = parking_lot::Mutex::new(gate);
        let task = spawn_stream_delivery(receiver, move |bytes| {
            started.send(()).unwrap();
            let _ = gate.lock().recv();
            output.lock().push(bytes);
        });
        let mut progress = task.progress.clone();
        let mut draining = tokio::spawn(drain_stream_delivery(task));
        for _ in 0..3 {
            tokio::select! {
                started = start.recv() => assert_eq!(started, Some(())),
                result = &mut draining => panic!("drain ended before admitted output: {result:?}"),
            }
            tokio::time::advance(STREAM_SHUTDOWN_TIMEOUT * 3 / 4).await;
            release.send(())?;
            progress.changed().await?;
            tokio::task::yield_now().await;
        }
        // Total drain time exceeds two deadlines, while each callback makes
        // progress before its own deadline. All admitted output must survive.
        assert_eq!(draining.await?, None);
        ticking.abort();
        events.lock().push(b"closed".to_vec());
        assert_eq!(
            *events.lock(),
            [
                b"first".to_vec(),
                b"second".to_vec(),
                b"third".to_vec(),
                b"closed".to_vec()
            ]
        );
        assert_eq!(budget.available_permits(), INBOUND_DELIVERY_BYTE_CAPACITY);
        Ok(())
    })
}

#[test]
fn blocked_foreign_callback_does_not_hold_delivery_shutdown() -> TestResult {
    runtime()?.block_on(async {
        let (sender, receiver) = mpsc::channel(INBOUND_DELIVERY_QUEUE_CAPACITY);
        let budget = Arc::new(Semaphore::new(INBOUND_DELIVERY_BYTE_CAPACITY));
        enqueue_stream_frame(&sender, &budget, vec![1]).await?;
        enqueue_stream_frame(&sender, &budget, vec![2]).await?;
        drop(sender);
        let (started, mut start) = mpsc::unbounded_channel();
        let (release, gate) = std::sync::mpsc::channel();
        let gate = parking_lot::Mutex::new(gate);
        let task = spawn_stream_delivery(receiver, move |_| {
            started.send(()).unwrap();
            let _ = gate.lock().recv();
        });
        tokio::time::timeout(DEADLINE, start.recv()).await?;
        let drained = tokio::time::timeout(DEADLINE, drain_stream_delivery(task)).await;
        // Always release the foreign call, including on a failed assertion.
        release.send(())?;
        assert!(
            drained?.is_some(),
            "blocked callbacks must have a bounded drain"
        );
        tokio::time::timeout(DEADLINE, async {
            while budget.available_permits() != INBOUND_DELIVERY_BYTE_CAPACITY {
                tokio::task::yield_now().await;
            }
        })
        .await?;
        assert!(
            start.try_recv().is_err(),
            "queued callback must be discarded after deadline"
        );
        Ok(())
    })
}

async fn blocked_callback_shutdown(exec: bool) -> TestResult {
    let fixture = ReverseForwardFixture::with_commands(
        true,
        Duration::ZERO,
        Some(std::collections::BTreeMap::new()),
    )
    .await?;
    let connection =
        HerdrConnection::new("callback-shutdown".into(), String::new(), None, None, true);
    connection.install(1, fixture.ssh.clone());
    let (started, mut start) = mpsc::unbounded_channel();
    let (release, gate) = std::sync::mpsc::channel();
    let gate = parking_lot::Mutex::new(gate);
    let data = Arc::new(move |_| {
        started.send(()).unwrap();
        let _ = gate.lock().recv();
    });
    let (closed, mut closed_rx) = mpsc::unbounded_channel();
    let on_close = Arc::new(move |_| {
        let _ = closed.send(());
    });
    let stream = if exec {
        Stream::Exec(
            connection
                .open_exec_stream("callback", STALLED_STREAM_COMMAND, data, on_close)
                .await?,
        )
    } else {
        Stream::Socket(
            connection
                .open_raw_socket(STALLED_STREAM_SOCKET, data, on_close)
                .await?,
        )
    };
    let key = &fixture.ssh.resource_key;
    let sender = if exec {
        exec_channels()
            .read()
            .0
            .get(key)
            .unwrap()
            .values()
            .next()
            .unwrap()
            .sender
            .clone()
    } else {
        unix_socket_channels()
            .read()
            .0
            .get(key)
            .unwrap()
            .values()
            .next()
            .unwrap()
            .stream
            .sender
            .clone()
    };
    fixture.send_stalled_output(b"inbound").await;
    tokio::time::timeout(DEADLINE, start.recv()).await?;
    stream.close()?;
    drop(stream);
    let reclaimed = tokio::time::timeout(DEADLINE, async {
        sender.closed().await;
        assert_eq!(closed_rx.recv().await, Some(()));
        while fixture.stalled_channels() != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await;
    release.send(())?;
    reclaimed?;
    assert!(!exec_channels().read().0.contains_key(key));
    assert!(!unix_socket_channels().read().0.contains_key(key));
    assert_eq!(
        fixture.ssh.execute("printf recovered").await?.stdout,
        b"recovered"
    );
    Ok(())
}

#[test]
fn socket_shutdown_with_blocked_foreign_callback() -> TestResult {
    runtime()?.block_on(blocked_callback_shutdown(false))
}

#[test]
fn exec_shutdown_with_blocked_foreign_callback() -> TestResult {
    runtime()?.block_on(blocked_callback_shutdown(true))
}

#[test]
fn stale_generation_drop_leaves_replacement_connection_usable() -> TestResult {
    runtime()?.block_on(async {
        let previous = ReverseForwardFixture::new(true, Duration::ZERO).await?;
        let replacement = ReverseForwardFixture::new(true, Duration::ZERO).await?;
        for exec in [false, true] {
            let connection = HerdrConnection::new(
                "generation-shutdown".into(),
                String::new(),
                None,
                None,
                true,
            );
            connection.install(1, previous.ssh.clone());
            let (stale_closed, mut stale_events) = mpsc::unbounded_channel();
            let closed = Arc::new(move |_| {
                let _ = stale_closed.send(());
            });
            let old = if exec {
                Stream::Exec(
                    connection
                        .open_exec_stream("old", STALLED_STREAM_COMMAND, Arc::new(|_| {}), closed)
                        .await?,
                )
            } else {
                Stream::Socket(
                    connection
                        .open_raw_socket(STALLED_STREAM_SOCKET, Arc::new(|_| {}), closed)
                        .await?,
                )
            };
            connection.install(2, replacement.ssh.clone());
            let new = if exec {
                Stream::Exec(
                    connection
                        .open_exec_stream(
                            "new",
                            STALLED_STREAM_COMMAND,
                            Arc::new(|_| {}),
                            Arc::new(|_| {}),
                        )
                        .await?,
                )
            } else {
                Stream::Socket(
                    connection
                        .open_raw_socket(STALLED_STREAM_SOCKET, Arc::new(|_| {}), Arc::new(|_| {}))
                        .await?,
                )
            };
            let error = match &old {
                Stream::Exec(stream) => stream.write(vec![0]),
                Stream::Socket(stream) => stream.write(vec![0]),
            };
            assert!(matches!(
                error,
                Err(crate::herdr_connection::HerdrConnectionError::Stale)
            ));
            old.close()?;
            drop(old);
            tokio::time::timeout(DEADLINE, async {
                while previous.stalled_channels() != 0 {
                    tokio::task::yield_now().await;
                }
            })
            .await?;
            let received_before = replacement.stalled_bytes();
            new.write(b"replacement".to_vec());
            tokio::time::timeout(DEADLINE, async {
                while replacement.stalled_bytes() == received_before {
                    tokio::task::yield_now().await;
                }
            })
            .await?;
            assert!(
                stale_events.try_recv().is_err(),
                "stale callbacks must stay fenced"
            );
            new.close()?;
            drop(new);
            tokio::time::timeout(DEADLINE, async {
                while replacement.stalled_channels() != 0 {
                    tokio::task::yield_now().await;
                }
            })
            .await?;
        }
        Ok(())
    })
}
