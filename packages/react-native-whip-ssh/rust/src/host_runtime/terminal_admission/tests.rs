use super::*;

fn runtime(id: &str) -> HostRuntime {
    HostRuntime {
        inner: super::super::tests::connected_runtime_inner(id),
    }
}

#[test]
fn reconnect_does_not_reset_churn_and_only_input_or_manual_resume_resets_it() {
    let runtime = runtime("admission-churn");
    runtime.bind_terminal_renderer("t".into(), "r".into(), false);
    {
        let mut state = runtime.inner.state.lock();
        let a = state.terminal_admission.get_mut("t").unwrap();
        assert!(!a.displaced());
        // No reset on a successful bridge open.
        assert!(a.displaced());
        assert!(!a.recovery_allowed());
        drop(state);
    }
    let input = runtime
        .reserve_terminal_input("t".into(), "r".into(), true)
        .unwrap();
    assert!(input.reclaim);
    let view = runtime.terminal_admission("t".into()).unwrap();
    assert_eq!(view.input_generation, 1);
    assert_eq!(view.reconnect_generation, 1);
    assert_eq!(view.consecutive_displacements, 0);
    input.finish();
    let mut state = runtime.inner.state.lock();
    let a = state.terminal_admission.get_mut("t").unwrap();
    assert!(!a.displaced());
    assert!(a.displaced());
    drop(state);
    runtime.resume_terminal("t".into(), "r".into()).unwrap();
    let view = runtime.terminal_admission("t".into()).unwrap();
    assert_eq!(view.input_generation, 1);
    assert_eq!(view.consecutive_displacements, 0);
}

#[test]
fn pending_input_suppresses_yield_and_finish_is_idempotent() {
    let runtime = runtime("admission-pending");
    runtime.bind_terminal_renderer("t".into(), "r".into(), false);
    let first = runtime
        .reserve_terminal_input("t".into(), "r".into(), true)
        .unwrap();
    let second = runtime
        .reserve_terminal_input("t".into(), "r".into(), true)
        .unwrap();
    let mut state = runtime.inner.state.lock();
    let a = state.terminal_admission.get_mut("t").unwrap();
    for _ in 0..4 {
        assert!(!a.displaced());
    }
    assert_eq!(a.pending.front(), Some(&first.ticket));
    drop(state);
    first.finish();
    first.finish();
    assert_eq!(
        runtime.inner.state.lock().terminal_admission["t"]
            .pending
            .front(),
        Some(&second.ticket)
    );
    second.finish();
    assert!(
        runtime
            .inner
            .state
            .lock()
            .terminal_admission
            .get_mut("t")
            .unwrap()
            .displaced()
    );
}

#[test]
fn detach_replacement_close_and_disconnect_settle_queued_inputs() {
    crate::runtime().unwrap().block_on(async {
        for reason in ["detach", "replace", "close", "disconnect", "suspend"] {
            let runtime = runtime(&format!("admission-{reason}"));
            runtime.bind_terminal_renderer("t".into(), "r".into(), false);
            let first = runtime
                .reserve_terminal_input("t".into(), "r".into(), true)
                .unwrap();
            let second = runtime
                .reserve_terminal_input("t".into(), "r".into(), true)
                .unwrap();
            let waiting = {
                let second = second.clone();
                tokio::spawn(async move { second.prepare().await })
            };
            tokio::task::yield_now().await;
            match reason {
                "detach" => runtime.detach_terminal_renderer("t".into(), "r".into()),
                "replace" => runtime.bind_terminal_renderer("t".into(), "new".into(), false),
                "close" => runtime.close_terminal("t".into()),
                "suspend" => runtime.suspend_terminal("t".into()),
                _ => {
                    runtime.inner.state.lock().disconnect();
                    runtime.inner.terminal_settled.notify_waiters();
                }
            }
            assert!(
                tokio::time::timeout(std::time::Duration::from_secs(1), waiting)
                    .await
                    .unwrap()
                    .unwrap()
                    .is_err()
            );
            assert!(first.write("obsolete".into()).await.is_err());
            assert!(second.write("obsolete".into()).await.is_err());
            first.finish();
            second.finish();
        }
    });
}

#[test]
fn replacing_a_renderer_preserves_yield_and_rejects_old_intent() {
    let runtime = runtime("admission-replacement");
    runtime.bind_terminal_renderer("t".into(), "old".into(), false);
    let mut state = runtime.inner.state.lock();
    let a = state.terminal_admission.get_mut("t").unwrap();
    a.displaced();
    a.displaced();
    drop(state);
    runtime.detach_terminal_renderer("t".into(), "old".into());
    runtime.bind_terminal_renderer("t".into(), "new".into(), false);
    assert_eq!(
        runtime.terminal_admission("t".into()).unwrap().state,
        HostTerminalState::Yielded
    );
    assert!(
        runtime
            .reserve_terminal_input("t".into(), "old".into(), true)
            .is_err()
    );
    runtime.update_terminal_renderer(
        "t".into(),
        "old".into(),
        true,
        true,
        HostTerminalGeometry::normalized(1, 1, 0, 0),
    );
    assert!(!runtime.inner.state.lock().terminal_admission["t"].ready);
}
