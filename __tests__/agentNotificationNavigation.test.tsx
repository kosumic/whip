import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { useAppNavigation, type AppNavigationController } from '../src/hooks/useAppNavigation';
import { useAgentNotificationNavigation } from '../src/hooks/useAgentNotificationSideEffects';
import { verifyRemoteNotificationHost } from '../src/services/remoteNotifications';

jest.mock('react-native-css-interop/jsx-runtime', () => jest.requireActual('react/jsx-runtime'));
jest.mock('expo-notifications', () => ({ DEFAULT_ACTION_IDENTIFIER: 'default' }));
jest.mock('../src/services/remoteNotifications', () => ({ verifyRemoteNotificationHost: jest.fn(async () => {}) }));
jest.mock('../src/services/credentialTransactions', () => ({ credentialTransactions: { native: {} }, nativeHost: (host: unknown) => host }));
jest.mock('../src/services/alerts', () => ({}));
jest.mock('../src/services/devicePreferences', () => ({ defaultDevicePreferences: {} }));
jest.mock('../src/services/networkDiagnostics', () => ({ recordNetworkDiagnostic: jest.fn() }));
jest.mock('../src/services/performanceTrace', () => ({ beginAppPerformanceTrace: () => null, endAppPerformanceTrace: () => {} }));

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
function response(id: string, paneId = 'pane', remoteDeviceId?: string) {
  return { actionIdentifier: 'default', notification: { request: { identifier: id,
    content: { data: { hostId: 'host', paneId, remoteDeviceId } } } } };
}
let root: ReactTestRenderer;
let navigation: AppNavigationController;
function setup() {
  const panes = ['pane', 'second'].map(paneId => ({ pane_id: paneId, terminal_id: `terminal-${paneId}` }));
  const hostState = { freshness: 'fresh', syncStatus: 'synced', needsResync: false, connectionGeneration: 1,
    snapshot: { panes } };
  const session = { id: 'host', hostId: 'host', connectionStatus: 'ready', hostState, terminalRail: { terminals: [] } };
  const state = { revision: 1, sessions: [session] };
  const host = { id: 'host' };
  let connected = true;
  const native = { runtimeIncarnation: '1', hostState: () => hostState,
    status: () => ({ state: connected ? 'connected' : 'reconnecting', generation: 1n }),
    recover: jest.fn(async () => { connected = true; }) };
  const runtime = { profile: host, client: { native, activeNative: native,
    refreshHostState: jest.fn(async () => { hostState.freshness = 'fresh'; return hostState; }) },
    acceptHostState: jest.fn() };
  const runtimesRef = { current: new Map([['host', runtime]]) };
  const core = { prioritizeNotificationHost: jest.fn(), waitSessionInitialization: jest.fn(async () => {}),
    waitConnection: jest.fn(async () => {}), notificationRuntimeCurrent: jest.fn(() => true) };
  const connect = jest.fn(async () => { runtimesRef.current.set('host', runtime); return true; });
  const hosts = { getHosts: () => [host], closeEditor: jest.fn(), setError: jest.fn() };
  const handled = new Set<string>();
  const consume = jest.fn((id: string) => { handled.add(id); });
  const openPaneTerminal = jest.fn((id: string, _pane: unknown, _focus?: boolean) => { navigation.showTerminal(id); });
  const destinations: Array<string | null> = [];
  function Harness({ tap }: { tap: ReturnType<typeof response> | null }) {
    navigation = useAppNavigation({ appReady: true, preferencesLoaded: true, preferredTab: 'herd',
      recordLastTab: () => {}, dismissTopOverlay: () => false });
    destinations.push(navigation.notificationDestination?.paneId ?? null);
    useAgentNotificationNavigation({ notifications: { response: tap, wasHandled: (id: string) => handled.has(id), consume },
      navigationReady: true, navigation, appCore: { connectionCore: core }, getState: () => state,
      hosts, connect, openPaneTerminal, runtimesRef } as unknown as Parameters<typeof useAgentNotificationNavigation>[0]);
    return null;
  }
  act(() => { root = create(<Harness tap={null} />); });
  return { state, hostState, native, runtime, runtimesRef, core, connect, hosts, consume, openPaneTerminal, destinations,
    reconnect: () => { connected = false; },
    tap: async (id: string, paneId = 'pane', remoteDeviceId?: string) => {
      await act(async () => { root.update(<Harness tap={response(id, paneId, remoteDeviceId)} />); });
    } };
}
afterEach(() => { act(() => root?.unmount()); jest.clearAllMocks(); });

test.each([undefined, 'remote-device'])('a fresh %s tap selects only its terminal without connection or snapshot work', async device => {
  const f = setup();
  await f.tap('alert', 'pane', device);
  expect(f.connect).not.toHaveBeenCalled();
  expect(f.runtime.client.refreshHostState).not.toHaveBeenCalled();
  expect(f.native.recover).not.toHaveBeenCalled();
  expect(f.openPaneTerminal).toHaveBeenCalledWith('host', expect.objectContaining({ pane_id: 'pane' }), true);
  expect(navigation.state.tab).toBe('terminal');
  expect(navigation.notificationDestination).toBeNull();
  if (device) expect(verifyRemoteNotificationHost).toHaveBeenCalledWith('host', device, f.native);
});

test('stale state refreshes once and recovery uses the existing native runtime', async () => {
  const f = setup();
  f.hostState.freshness = 'stale';
  f.reconnect();
  await f.tap('alert');
  expect(f.connect).not.toHaveBeenCalled();
  expect(f.native.recover).toHaveBeenCalledTimes(1);
  expect(f.runtime.client.refreshHostState).toHaveBeenCalledTimes(1);
  expect(f.openPaneTerminal).toHaveBeenCalledTimes(1);
});

test('cold launch joins the target attempt and never waits for unrelated restoration', async () => {
  const f = setup();
  const initialized = gate(), target = gate();
  f.core.waitSessionInitialization.mockReturnValue(initialized.promise);
  f.core.waitConnection.mockReturnValue(target.promise);
  await f.tap('alert');
  expect(navigation.state.tab).toBe('terminal');
  expect(navigation.notificationDestination?.paneId).toBe('pane');
  expect(f.openPaneTerminal).not.toHaveBeenCalled();
  await act(async () => { initialized.release(); });
  expect(f.core.waitConnection).toHaveBeenCalledWith('host');
  await act(async () => { target.release(); });
  expect(f.connect).not.toHaveBeenCalled();
  expect(f.openPaneTerminal).toHaveBeenCalledTimes(1);
});

test('a disconnected host authenticates without activating ordinary host selection', async () => {
  const f = setup();
  f.runtimesRef.current.clear();
  await f.tap('alert');
  expect(f.connect).toHaveBeenCalledWith({ id: 'host' }, expect.objectContaining({
    loadSavedCredential: true, activateSession: false, navigate: false, reuseRuntime: false,
  }));
  expect(f.openPaneTerminal).toHaveBeenCalledTimes(1);
});

test('repeated taps coalesce, and an older pending tap cannot replace a newer target', async () => {
  const f = setup(), first = gate();
  f.core.waitSessionInitialization.mockReturnValueOnce(first.promise);
  await f.tap('first');
  await f.tap('first');
  expect(f.core.prioritizeNotificationHost).toHaveBeenCalledTimes(1);
  await f.tap('second', 'second');
  expect(f.openPaneTerminal).toHaveBeenCalledTimes(1);
  expect(f.openPaneTerminal.mock.calls[0][1]).toMatchObject({ pane_id: 'second' });
  await act(async () => { first.release(); });
  expect(f.openPaneTerminal).toHaveBeenCalledTimes(1);
  expect(f.consume).toHaveBeenCalledWith('second');
  expect(f.consume).not.toHaveBeenCalledWith('first');
});

test.each(['navigate', 'cancel'] as const)('%s cancels the pending destination before asynchronous completion', async action => {
  const f = setup(), initialized = gate();
  f.core.waitSessionInitialization.mockReturnValue(initialized.promise);
  await f.tap('alert');
  act(() => {
    if (action === 'navigate') navigation.selectTab('more');
    else navigation.showTerminal();
  });
  await act(async () => { initialized.release(); });
  expect(navigation.state.tab).toBe(action === 'navigate' ? 'more' : 'terminal');
  expect(navigation.notificationDestination).toBeNull();
  expect(f.openPaneTerminal).not.toHaveBeenCalled();
});

test('remote verification failure stays on the target error view', async () => {
  const f = setup();
  jest.mocked(verifyRemoteNotificationHost).mockRejectedValueOnce(new Error('registration revoked'));
  await f.tap('alert', 'pane', 'remote-device');
  expect(navigation.state.tab).toBe('terminal');
  expect(navigation.notificationDestination?.error).toContain('registration revoked');
  expect(f.openPaneTerminal).not.toHaveBeenCalled();
});

test('a replaced runtime during remote verification cannot open cached panes', async () => {
  const f = setup(), verified = gate();
  jest.mocked(verifyRemoteNotificationHost).mockReturnValueOnce(verified.promise);
  await f.tap('alert', 'pane', 'remote-device');
  f.runtimesRef.current.clear();
  await act(async () => { verified.release(); });
  expect(f.openPaneTerminal).not.toHaveBeenCalled();
  expect(navigation.notificationDestination?.error).toContain('connection changed');
});
