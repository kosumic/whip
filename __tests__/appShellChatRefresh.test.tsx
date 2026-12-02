import { chatCapability } from '../test-support/chatCapabilities';
import type { ComponentProps } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Platform } from 'react-native';

import { AppShell } from '../src/components/AppShell';
import { LiveSessionView } from '../src/components/LiveSessionView';
import { useAppNavigation, type AppNavigationController } from '../src/hooks/useAppNavigation';
import type { useAgentChatOpen } from '../src/hooks/useAgentChatOpen';
import { agentTranscriptService } from '../src/services/NativeTranscriptService';
import { alertAgent } from '../src/services/alerts';
import type { TerminalRenderTarget } from '../src/lib/terminalRenderer';

jest.mock('react-native-css-interop/jsx-runtime', () =>
  jest.requireActual('react/jsx-runtime'),
);
jest.mock('../src/components/ui/text', () => ({ Text: 'Text' }));
jest.mock('react-native', () => ({
  View: 'View',
  ActivityIndicator: 'ActivityIndicator',
  Pressable: 'Pressable',
  NativeModules: {},
  Platform: { OS: 'android' },
  StyleSheet: { create: (styles: unknown) => styles },
  BackHandler: { addEventListener: jest.fn(() => ({ remove: jest.fn() })) },
}));
jest.mock('react-native-whip-ssh', () =>
  require('./mockWhipSsh').createMockWhipSshModule(),
);
jest.mock('expo-blur', () => ({ BlurTargetView: 'BlurTargetView' }));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: 'SafeAreaView',
}));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
jest.mock('../src/theme', () => ({
  useTheme: () => ({ colors: {}, isDark: false }),
}));
jest.mock('../src/billing/effectiveSettings', () => ({
  effectiveDevicePreferences: (value: unknown) => value,
}));
jest.mock('../src/services/alerts', () => ({
  dismissAgentAlertsForTab: jest.fn(),
  alertAgent: jest.fn(),
  transitionAgentAlert: jest.fn(),
}));
jest.mock('../src/services/backgroundMonitoring', () => ({
  startBackgroundMonitoring: jest.fn(),
}));
jest.mock('../src/services/backgroundOperations', () => ({
  reportBackgroundFailure: jest.fn(),
  ignoreExpectedCancellation: jest.fn(),
}));
jest.mock('../src/services/NativeTranscriptService', () => ({
  agentTranscriptService: { activate: jest.fn() },
}));
jest.mock('../src/components/app-ui', () => ({
  AgentStatusAnimationProvider: 'AnimationProvider',
}));
jest.mock('../src/components/ui/text', () => ({ Text: 'Text' }));
jest.mock('../src/components/AppBackground', () => ({
  AppBackground: 'AppBackground',
}));
jest.mock('../src/components/AppOverlays', () => ({
  AppOverlays: 'AppOverlays',
}));
jest.mock('../src/components/BottomNavigation', () => ({
  BottomNavigation: 'BottomNavigation',
}));
jest.mock('../src/components/ConnectRequiredScreen', () => ({
  ConnectRequiredScreen: 'ConnectRequiredScreen',
}));
jest.mock('../src/components/ui/text', () => ({ Text: 'Text' }));
jest.mock('../src/components/GlassSurface', () => ({
  GlassProvider: 'GlassProvider',
}));
jest.mock('../src/components/HerdScreen', () => ({ HerdScreen: 'HerdScreen' }));
jest.mock('../src/components/HostsScreen', () => ({
  HostsScreen: 'HostsScreen',
}));
jest.mock('../src/components/MoreScreen', () => ({ MoreScreen: 'MoreScreen' }));
jest.mock('../src/components/GlobalVoiceCall', () => ({ GlobalVoiceCall: 'GlobalVoiceCall' }));
jest.mock('../src/components/AppPlatformBindings', () => ({
  StableStatusBar: 'StatusBar',
  TerminalKeepAwake: 'KeepAwake',
  TerminalVolumeKeyBinding: 'VolumeKeys',
}));
jest.mock('../src/browser/BrowserSurface', () => ({
  BrowserSurface: 'BrowserSurface',
}));
jest.mock('../src/browser/registry', () => ({
  connectedBrowserRuntimes: () => [],
}));
jest.mock('../src/components/LiveSessionView', () => ({
  LiveSessionView: (props: ComponentProps<typeof LiveSessionView>) => {
    const { useAgentChatOpen } = require('../src/hooks/useAgentChatOpen');
    mockChatOpen = useAgentChatOpen({
      hostSessionId: props.session.id,
      terminalId: props.terminalState.activeTerminalId,
      pane: props.session.snapshot.panes[0],
      visible: props.visible,
      client: props.client,
      onBound: jest.fn(),
      onRefresh: jest.fn(),
    });
    return null;
  },
}));

let mockChatOpen: ReturnType<typeof useAgentChatOpen>;
type Props = ComponentProps<typeof AppShell>;

function setup() {
  const pane = {
    pane_id: 'pane-1',
    terminal_id: 'terminal-1',
    agent: 'codex',
    chat: chatCapability('codex-label'),
  };
  const snapshot = { panes: [pane], agents: [], workspaces: [], tabs: [], layouts: [], server: { running: true } };
  const native = {
    agentIntegrationStatus: jest.fn(async () => 'current'),
    installAgentIntegration: jest.fn(),
  };
  let finishRefresh!: (value: typeof snapshot) => void;
  const client = {
    native,
    activeNative: native,
    snapshot: jest.fn(
      () =>
        new Promise<typeof snapshot>(resolve => {
          finishRefresh = resolve;
        }),
    ),
  };
  const session = { id: 'host-1', connectionStatus: 'ready', snapshot };
  const props = {
    preferences: { value: { terminal: {} } },
    entitlements: {},
    hosts: {
      hosts: [],
      editorProfile: null,
      newHostOpen: false,
      unlockedGlobalKeys: null,
      knownHostsOpen: false,
    },
    sessions: {
      state: { revision: 1, sessions: [session] },
      connectingHostIds: new Set<string>(),
      herdView: () => ({ agents: [] }),
      getClient: () => client,
      activeSession: session,
      activeClient: client,
      presentationSessions: [session],
    },
    navigation: {
      state: { tab: 'terminal' },
      mountedTabs: new Set(['terminal']),
      licensesOpen: false,
    },
    remoteFiles: {},
    security: {},
    terminals: {
      get: () => ({ activeTerminalId: pane.terminal_id, sessions: [] }),
    },
    telemetry: { get: () => ({ latencyWarning: { active: false } }) },
    history: {},
  } as unknown as Props;
  return {
    props,
    client,
    native,
    snapshot,
    finishRefresh: () => finishRefresh(snapshot),
  };
}

test.each([undefined, 'Host unavailable'])('notification transition keeps the current terminal usable (error: %s)', error => {
  const { props } = setup();
  const showTerminal = jest.fn();
  let renderer!: ReactTestRenderer;
  try {
    act(() => { renderer = create(<AppShell {...props} />); });
    const terminal = renderer.root.findByType(LiveSessionView);
    const session = terminal.props.session;
    act(() => {
      renderer.update(<AppShell {...props} navigation={{ ...props.navigation, showTerminal,
        notificationDestination: { notificationId: 'alert', hostId: 'other-host', paneId: 'other-pane', error },
      }} />);
    });
    expect(renderer.root.findByType(LiveSessionView)).toBe(terminal);
    expect(terminal.props.session).toBe(session);
    expect(terminal.props.visible).toBe(true);
    expect(terminal.props.attentionVisible).toBe(true);
    expect(renderer.root.findAllByType('ActivityIndicator' as never)).toHaveLength(error ? 0 : 1);
    const banner = renderer.root.findByProps({ accessibilityLiveRegion: 'polite' });
    expect(banner.findAll(node => node.props.children === (error ?? 'terminal.opening')).length).toBeGreaterThan(0);
    act(() => { renderer.root.findByProps({ accessibilityRole: 'button' }).props.onPress(); });
    expect(showTerminal).toHaveBeenCalledTimes(1);
    act(() => { renderer.update(<AppShell {...props} />); });
    expect(renderer.root.findAllByProps({ accessibilityLiveRegion: 'polite' })).toHaveLength(0);
    expect(renderer.root.findByType(LiveSessionView)).toBe(terminal);
  } finally { act(() => renderer?.unmount()); }
});

test('app lock hides agent/terminal presentation without replacing the mounted session', () => {
  const { props } = setup();
  let renderer!: ReactTestRenderer;
  try {
    act(() => { renderer = create(<AppShell {...props} />); });
    const terminal = renderer.root.findByType(LiveSessionView);
    const session = terminal.props.session;
    const client = terminal.props.client;
    expect(terminal.props.visible).toBe(true);
    act(() => { renderer.update(<AppShell {...props} security={{ ...props.security, locked: true }} />); });
    expect(renderer.root.findByType(LiveSessionView)).toBe(terminal);
    expect(terminal.props.visible).toBe(false);
    expect(terminal.props.attentionVisible).toBe(false);
    expect(terminal.props.session).toBe(session);
    expect(terminal.props.client).toBe(client);
    act(() => { renderer.update(<AppShell {...props} security={{ ...props.security, locked: false }} />); });
    expect(renderer.root.findByType(LiveSessionView)).toBe(terminal);
    expect(terminal.props.visible).toBe(true);
    expect(terminal.props.session).toBe(session);
  } finally { act(() => renderer?.unmount()); }
});

test.each([false, true])('prepares the first three agents before opening Terminal (host selected=%s)', selected => {
  const host = setup();
  const panes = Array.from({ length: 5 }, (_, index) => ({
    ...host.snapshot.panes[0], terminal_id: `terminal-${index}`, pane_id: `pane-${index}`,
    workspace_id: 'workspace', tab_id: 'tab', focused: false, agent_status: 'idle' as const, revision: 1,
    agent_session: { agent: 'codex', source: 'herdr:codex', kind: 'id' as const, value: `session-${index}` },
    chat: chatCapability('codex-id'),
  }));
  const herdView = jest.fn(() => ({ agents: [3, 1, 4, 0, 2].map(index => ({ hostId: 'host-1', agent: panes[index] })) }));
  const native = { ...host.native, runtimeIncarnation: 1, hostState: jest.fn(() => { throw new Error('Use the committed presentation snapshot'); }) };
  const client = { ...host.client, native, activeNative: native };
  const session = { ...host.props.sessions.activeSession!, snapshot: {
    ...host.snapshot, panes, server: { running: true },
    focused_workspace_id: null, focused_tab_id: null, focused_pane_id: null,
    agents: [], workspaces: [], tabs: [], layouts: [],
  } };
  const props = {
    ...host.props,
    navigation: { ...host.props.navigation, state: { ...host.props.navigation.state, tab: 'hosts' }, mountedTabs: new Set(['hosts']) },
    sessions: { ...host.props.sessions, activeSession: selected ? session : null, presentationSessions: [session], herdView, getClient: () => client },
  } as unknown as Props;
  let renderer!: ReactTestRenderer;
  try {
    act(() => { renderer = create(<AppShell {...props} />); });
    const view = renderer.root.findByType(LiveSessionView);
    expect(herdView).toHaveBeenCalledWith([]);
    expect(view.props.visible).toBe(false);
    expect(view.props.priorityChatTargets?.map((target: TerminalRenderTarget) => target.session.terminalId)).toEqual(['terminal-3', 'terminal-1', 'terminal-4']);
    const preparedTargets = view.props.priorityChatTargets;
    const terminalState = view.props.terminalState;
    act(() => { renderer.update(<AppShell {...props} sessions={{ ...props.sessions }} />); });
    expect(renderer.root.findByType(LiveSessionView).props.priorityChatTargets).toBe(preparedTargets);
    expect(renderer.root.findByType(LiveSessionView).props.terminalState).toBe(terminalState);
    expect(herdView).toHaveBeenCalledTimes(1);
    act(() => { renderer.update(<AppShell {...props} sessions={{ ...props.sessions,
      state: { ...props.sessions.state, revision: props.sessions.state.revision + 1 },
      presentationSessions: [{ ...session, selection: { paneId: 'another-pane' } }],
    }} />); });
    expect(renderer.root.findByType(LiveSessionView).props.priorityChatTargets).toBe(preparedTargets);
    expect(herdView).toHaveBeenCalledTimes(1);
    act(() => { renderer.update(<AppShell {...props} sessions={{ ...props.sessions,
      presentationSessions: [{ ...session, snapshot: { ...session.snapshot,
        panes: session.snapshot.panes.map(pane => ({ ...pane, agent_status: 'blocked' as const })),
      } }],
    }} />); });
    expect(herdView).toHaveBeenCalledTimes(2);
    const event = { hostSessionId: 'host-1', terminalId: 'terminal-2', paneId: 'pane-2', runtimeIncarnation: 1, sequence: 42 };
    act(() => { renderer.update(<AppShell {...props} sessions={{ ...props.sessions, recentChatAttention: [
      { ...event, terminalId: 'terminal-0', paneId: 'pane-0', runtimeIncarnation: 0 }, event,
    ] }} />); });
    expect(view.props.attentionChatTargets?.map((target: TerminalRenderTarget) => target.session.terminalId)).toEqual(['terminal-2']);
  } finally {
    act(() => renderer?.unmount());
  }
});

test('tab switches reuse Herd presentation until native session data changes', () => {
  const { props: initial } = setup();
  const session = {
    ...initial.sessions.activeSession!, host: { name: 'Host', host: 'host', username: 'user' },
    snapshot: { ...initial.sessions.activeSession!.snapshot, workspaces: [], tabs: [] },
  };
  const herdView = jest.fn(() => ({ hosts: [], agents: [] }));
  let props = {
    ...initial,
    sessions: { ...initial.sessions, activeSession: session, presentationSessions: [session], herdView },
    navigation: { ...initial.navigation, state: { ...initial.navigation.state, tab: 'herd' }, mountedTabs: new Set(['herd']),
      herdHostFilterId: null, herdWorkspaceFilterIds: {} },
  } as unknown as Props;
  let renderer!: ReactTestRenderer;
  const herd = () => renderer.root.findByType('HerdScreen' as never).props;
  try {
    act(() => { renderer = create(<AppShell {...props} />); });
    const first = herd();
    const calls = herdView.mock.calls.length;
    props = { ...props, navigation: { ...props.navigation, state: { ...props.navigation.state, tab: 'more' } } };
    act(() => { renderer.update(<AppShell {...props} />); });
    expect(herd().agents).toBe(first.agents);
    expect(herd().queues).toBe(first.queues);
    expect(herdView).toHaveBeenCalledTimes(calls);
    props = { ...props, sessions: { ...props.sessions, state: { ...props.sessions.state, revision: props.sessions.state.revision + 1 } } };
    act(() => { renderer.update(<AppShell {...props} />); });
    expect(herd().agents).toBe(first.agents);
    props = { ...props, navigation: { ...props.navigation, state: { ...props.navigation.state, tab: 'herd' } } };
    act(() => { renderer.update(<AppShell {...props} />); });
    expect(herd().agents).not.toBe(first.agents);
    expect(herdView.mock.calls.length).toBeGreaterThan(calls);
  } finally { act(() => { renderer.unmount(); }); }
});

test('an iOS test notification uses the selected regular alert level', () => {
  const platform = Platform.OS;
  Platform.OS = 'ios';
  jest.mocked(alertAgent).mockResolvedValueOnce(undefined);
  const { props: initial } = setup();
  const props: Props = {
    ...initial,
    hosts: {
      ...initial.hosts,
      globalSshKeys: [],
      knownHosts: [],
      knownHostsState: { status: 'loaded', hosts: [] },
    },
    preferences: {
      ...initial.preferences,
      value: {
        ...initial.preferences.value,
        agentAlertLevel: 'regular',
        persistentAlertDurationSeconds: 45,
      },
    },
    navigation: {
      ...initial.navigation,
      state: { ...initial.navigation.state, tab: 'more' },
      mountedTabs: new Set(['more']),
    },
  };
  let renderer!: ReactTestRenderer;
  try {
    act(() => { renderer = create(<AppShell {...props} />); });
    const settings = renderer.root.findByType('MoreScreen' as never);
    act(() => { settings.props.onTestAgentNotification(); });
    expect(alertAgent).toHaveBeenCalledWith(
      expect.objectContaining({ agent_status: 'done' }),
      false,
      expect.objectContaining({ paneId: 'whip-alert-test' }),
      'settings.testAgentNotificationTab',
      'regular',
      45_000,
    );
  } finally {
    act(() => renderer?.unmount());
    Platform.OS = platform;
  }
});

test('returning to the same Herd workspace reuses presentation and joins each host rail once', async () => {
  const { props: initial } = setup();
  const session = {
    ...initial.sessions.activeSession!,
    host: { name: 'Host', host: 'host', username: 'user' },
    snapshot: { ...initial.sessions.activeSession!.snapshot, workspaces: [], tabs: [] },
  };
  const agents = ['terminal-1', 'terminal-2'].map(terminalId => ({
    hostId: session.id,
    agent: { terminal_id: terminalId, agent_status: 'idle' },
  }));
  const herdView = jest.fn(() => ({ hosts: [], agents }));
  const get = jest.fn((_hostId: string, view?: Props['sessions']['state']) => {
    if (!view) throw new Error('Rendering must use the committed terminal state');
    return { activeTerminalId: 'terminal-1', sessions: [
      { terminalId: 'terminal-1', status: 'connected' },
      { terminalId: 'terminal-2', status: 'error' },
    ] };
  });
  let props = { ...initial,
    sessions: { ...initial.sessions, activeSession: session, presentationSessions: [session], herdView },
    terminals: { ...initial.terminals, get },
  } as unknown as Props;
  let navigation!: AppNavigationController;
  function Harness() {
    navigation = useAppNavigation({ appReady: true, preferencesLoaded: true, preferredTab: 'herd',
      recordLastTab: jest.fn(), dismissTopOverlay: () => false });
    return <AppShell {...props} navigation={navigation} />;
  }
  let renderer!: ReactTestRenderer;
  const herd = () => renderer.root.findByType('HerdScreen' as never).props;
  try {
    act(() => { renderer = create(<Harness />); });
    act(() => navigation.showHerd(session.id, 'workspace-1'));
    expect(herd().agents.map((item: { terminalStatus: string }) => item.terminalStatus))
      .toEqual(['connected', 'error']);
    act(() => navigation.showTerminal(session.id));
    const preparedAgents = herd().agents;
    herdView.mockClear();
    get.mockClear();
    act(() => navigation.showHerd(session.id, 'workspace-1'));
    expect(herd().agents).toBe(preparedAgents);
    expect(herdView).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();

    act(() => navigation.showHerd(session.id, 'workspace-2'));
    expect(herdView).toHaveBeenCalledTimes(1);
    expect(herdView).toHaveBeenLastCalledWith(expect.any(Array), session.id, 'workspace-2');
    expect(get).toHaveBeenCalledTimes(1);
    expect(herd().sessions[0].terminalCount).toBe(2);

    act(() => navigation.showTerminal(session.id));
    props = { ...props, sessions: { ...props.sessions,
      state: { ...props.sessions.state, revision: props.sessions.state.revision + 1 },
    } };
    act(() => { renderer.update(<Harness />); });
    herdView.mockClear();
    act(() => navigation.showHerd(session.id, 'workspace-2'));
    expect(herdView).not.toHaveBeenCalled();
    await act(async () => {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    expect(herdView).toHaveBeenCalledTimes(1);
    expect(herd().agents).not.toBe(preparedAgents);
  } finally { act(() => renderer?.unmount()); }
});

test.each([
  ['android', true, ['left', 'right']],
  ['android', false, ['top', 'left', 'right']],
  ['ios', true, ['left', 'right']],
  ['ios', false, ['top', 'left', 'right']],
] as const)('%s respects full screen %s across app and terminal screens', (platform, fullscreen, edges) => {
  const { props } = setup();
  Platform.OS = platform;
  props.navigation.state.tab = 'hosts';
  props.preferences.value.fullscreenApp = fullscreen;
  props.preferences.value.terminal.fullscreen = fullscreen;
  let renderer!: ReactTestRenderer;
  try {
    act(() => { renderer = create(<AppShell {...props} />); });
    for (const tab of ['hosts', 'more', 'terminal'] as const) {
      props.navigation.state.tab = tab;
      act(() => { renderer.update(<AppShell {...props} />); });
      const safeArea = renderer.root.find(node => (node.type as unknown) === 'SafeAreaView');
      const statusBar = renderer.root.find(node => (node.type as unknown) === 'StatusBar');
      expect(safeArea.props.edges).toEqual(edges);
      expect(statusBar.props.hidden).toBe(fullscreen);
    }
  } finally {
    act(() => renderer?.unmount());
    Platform.OS = 'android';
  }
});

test.each(['current', 'not-installed'] as const)(
  'a Chat refresh preserves the connected SSH client and shows %s remediation without installing',
  async status => {
    const host = setup();
    host.native.agentIntegrationStatus.mockResolvedValue(status);
    jest.spyOn(console, 'info').mockImplementation(() => {});
    const activate = jest
      .spyOn(agentTranscriptService, 'activate')
      .mockClear()
      .mockReturnValue({
        type: 'no-chat',
        terminalId: 'terminal-1',
        reason: 'unsupported-pane',
      });
    let renderer!: ReactTestRenderer;
    try {
      act(() => {
        renderer = create(<AppShell {...host.props} />);
      });
      let opening!: Promise<void>;
      act(() => {
        opening = mockChatOpen.open();
      });
      expect(mockChatOpen.pendingTerminalId).toBe('terminal-1');
      // Rust projects an in-flight refresh as connected, then returns to ready.
      const renderStatus = (connectionStatus: 'connected' | 'ready' | 'reconnecting' | 'disconnected') => {
        const sessions = {
          ...host.props.sessions,
          activeSession: {
            ...host.props.sessions.activeSession!,
            connectionStatus,
          },
        };
        act(() => {
          renderer.update(<AppShell {...host.props} sessions={sessions} />);
        });
      };
      renderStatus('connected');
      expect(mockChatOpen.pendingTerminalId).toBe('terminal-1');
      renderStatus('reconnecting');
      expect(mockChatOpen.pendingTerminalId).toBe('terminal-1');
      expect(renderer.root.findByType(LiveSessionView).props.client).toBe(host.client);
      renderStatus('disconnected');
      expect(mockChatOpen.pendingTerminalId).toBe('terminal-1');
      expect(renderer.root.findByType(LiveSessionView).props.client).toBe(host.client);
      renderStatus('ready');
      await act(async () => {
        host.finishRefresh();
        await opening;
      });
      expect(activate).toHaveBeenCalledTimes(2);
      expect(host.native.agentIntegrationStatus).toHaveBeenCalledWith('codex');
      expect(mockChatOpen.pendingTerminalId).toBeNull();
      expect(mockChatOpen.notice).toMatchObject(
        status === 'not-installed'
          ? { type: 'integration', integration: { agent: 'codex', status } }
          : { type: 'identity', agent: 'codex' },
      );
      expect(host.native.installAgentIntegration).not.toHaveBeenCalled();
    } finally {
      act(() => renderer?.unmount());
      jest.restoreAllMocks();
    }
  },
);
