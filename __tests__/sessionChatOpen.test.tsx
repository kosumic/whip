import { chatCapability } from '../test-support/chatCapabilities';
import { createRef, Profiler, type ComponentProps } from 'react';
import { Linking, Modal, Platform, type View } from 'react-native';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { SessionScreen } from '../src/components/SessionScreen';
import { SessionExitGesture } from '../src/components/SessionExitGesture';
import { EdgeBackGesture } from '../src/components/EdgeBackGesture';
import { TerminalTabRail } from '../src/components/TerminalTabRail';
import { moveKeyboard, publishKeyboard, resetKeyboardController } from '../test-support/keyboardAnimation';
import { TerminalComposerStore } from '../src/lib/terminalComposerStore';
import { readSavedAgentTranscript } from 'react-native-whip-ssh';
import { agentTranscriptService } from '../src/services/NativeTranscriptService';
import { readChatResponse } from '../src/services/chatSpeech';
import type { ChatAgent } from '../src/lib/agentChatSession';
import { AgentChatPresentationPhase } from '../src/lib/agentChatPresentation';
import { TerminalResidencyEndReason } from '../src/lib/terminalResidency';
import { terminalControlBarInset } from '../src/lib/floatingChrome';
import { browserRegistry, connectedBrowserRuntimes } from '../src/browser/registry';
import { supportsBrowserControl } from '../src/browser/native';
import type { HerdrSnapshot, PaneInfo } from '../src/types';
import type {
  NativeAgentChatBinding,
  NativeAgentChatOpenResult,
  NativeAgentChatStartResult,
  NativeAgentTranscriptUpdate,
  RuntimeAgentIntegrationStatus,
} from 'react-native-whip-ssh';

jest.mock('react-native', () => ({
  View: 'View',
  Modal: 'Modal',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  ActivityIndicator: 'Spinner',
  AppState: {
    currentState: 'active',
    addEventListener: jest.fn((_event, listener) => {
      mockAppStateListeners.add(listener);
      return { remove: () => mockAppStateListeners.delete(listener) };
    }),
  },
  NativeModules: {},
  Platform: { OS: 'android', select: (options: Record<string, unknown>) => options.android },
  Linking: { openURL: jest.fn() },
}));
jest.mock('expo-modules-core', () => ({
  requireNativeViewManager: () => 'WhipTerminalInput',
}));
jest.mock('expo', () => ({
  requireNativeView: () => 'WhipTerminalInput',
}));
jest.mock('react-native-css-interop/jsx-runtime', () =>
  jest.requireActual('react/jsx-runtime'),
);
jest.mock('react-native-reanimated', () => require('../test-support/keyboardAnimation').reanimatedKeyboardMock);
jest.mock('react-native-whip-ssh', () => ({
  ...require('./mockWhipSsh').createMockWhipSshModule(),
  canReadChatResponse: jest.fn(() => true),
}));
jest.mock('../src/services/chatSpeech', () => ({
  readChatResponse: jest.fn((_target, _messages, onStopped) => jest.fn(onStopped)),
}));
jest.mock('lucide-react-native/icons/chevron-left', () => ('ChevronLeft'));
jest.mock('lucide-react-native/icons/earth', () => ('Globe2'));
jest.mock('lucide-react-native/icons/pencil', () => ('Pencil'));
jest.mock('lucide-react-native/icons/plus', () => ('Plus'));
jest.mock('lucide-react-native/icons/square-terminal', () => ('SquareTerminal'));
jest.mock('lucide-react-native/icons/unplug', () => ('Unplug'));
jest.mock('lucide-react-native/icons/x', () => ('X'));
jest.mock('react-native-webview', () => 'WebView');
jest.mock('../src/browser/BrowserTunnelingSetting', () => ({
  BrowserTunnelingSetting: 'BrowserTunnelingSetting',
}));
jest.mock('../src/browser/native', () => ({
  supportsBrowserControl: jest.fn(() => false),
  supportsBrowserProxy: () => true,
  configureBrowserProxy: jest.fn(async () => undefined),
}));
const mockTunneledHosts = new Set<string>();
jest.mock('../src/browser/library', () => ({
  browserLibrary: {
    load: jest.fn(async () => undefined),
    tunneling: (hostId: string) => mockTunneledHosts.has(hostId),
  },
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
jest.mock('../src/components/app-ui', () => ({
  AnimatedAgentStatusGlyph: 'AgentGlyph',
  hapticPress: (fn: unknown) => fn,
}));
jest.mock('../src/components/GlassSurface', () => ({
  GlassSurface: 'GlassSurface',
  useAppGlassEnabled: () => false,
}));
jest.mock('../src/services/terminalAssets', () => ({ IOS_TERMINAL_ASSETS: null }));
jest.mock('../src/components/TerminalScreen', () => {
  const { createElement: element, useLayoutEffect } = require('react');
  const { useSharedValue } = require('react-native-reanimated');
  const { TerminalRendererHost } = require('../src/components/TerminalRendererHost');
  const noop = () => {};
  return {
    TerminalScreen: (props: ComponentProps<typeof import('../src/components/TerminalScreen').TerminalScreen>) => {
      const animatedBottomInset = useSharedValue(0);
      useLayoutEffect(() => {
        mockChatFrames.push({ visible: props.visible, chat: props.chatViewEnabled });
      });
      return element('TerminalScreen', props,
        element(TerminalRendererHost, {
          activeTarget: props.activeTarget, targets: props.targets,
          preferences: props.preferences, visible: props.visible,
          onResidencyEnd: props.onResidencyEnd,
          onInput: noop, onScroll: noop, onOfflineScroll: noop, onOfflineSnapshot: noop,
          onSearchResult: noop, onLinksScanned: noop, onOpenLink: noop, onPaste: noop,
          onBufferModeChange: noop, onVisualScrollState: noop, onProtocolStateChange: noop,
          onTitleChange: noop, onFontSizeChange: noop, onStatus: noop, onError: noop,
        }),
        props.renderViewportOverlay?.({ top: 0, bottom: 0 }, 0, { open: false, onClose: noop }, animatedBottomInset),
      );
    },
    TerminalBackground: 'TerminalBackground',
  };
});
jest.mock('../src/components/AgentChatView', () => ({
  AgentChatView: 'AgentChatView',
}));
jest.mock('../src/components/GithubDiscoveryPopup', () => ({
  GithubDiscoveryPopup: 'GithubDiscoveryPopup',
}));
const mockGithubDiscovery: ReturnType<typeof import('../src/hooks/useGithubRepository').useGithubRepository> = {
  status: 'inactive', repository: null, attempts: [], error: null,
  generation: undefined, retrying: false, retry: () => {},
};
jest.mock('../src/hooks/useGithubRepository', () => ({
  useGithubRepository: () => mockGithubDiscovery,
}));
jest.mock('../src/components/AgentIntegrationInstallSheet', () => ({
  AgentIntegrationInstallSheet: 'IntegrationSheet',
}));
jest.mock('../src/components/AgentIdentityWarningSheet', () => ({
  AgentIdentityWarningSheet: 'IdentitySheet',
}));
jest.mock('../src/components/AppAlertPopup', () => ({
  AppAlertPopup: 'Alert',
}));
jest.mock('../src/components/AppBackground', () => ({
  FrostedAppBackground: 'FrostedAppBackground',
  AppBackground: 'AppBackground',
}));
jest.mock('../src/components/AttachmentPasteSheet', () => ({
  AttachmentPasteSheet: 'AttachmentSheet',
}));
jest.mock('../src/components/ResourceEditorSheet', () => ({
  ResourceEditorSheet: 'EditorSheet',
  ResourceEditorField: 'EditorField',
}));
jest.mock('../src/components/ui/button', () => ({ Button: 'Button' }));
jest.mock('../src/components/ui/input', () => ({ Input: 'Input' }));
jest.mock('../src/components/ui/switch', () => ({ Switch: 'Switch' }));
jest.mock('../src/components/ui/text', () => ({ Text: 'Text' }));
jest.mock('../src/services/volumeKeys', () => ({
  addTerminalVolumeKeyListener: (listener: (key: 'up' | 'down') => void) => {
    mockVolumeKeyListeners.add(listener);
    return { remove: () => mockVolumeKeyListeners.delete(listener) };
  },
}));
jest.mock('../src/theme', () => ({
  useTheme: () => ({ colors: {} }),
  sessionTabGlassStyle: () => ({}),
  sessionTabStatusColor: () => '',
  statusColor: () => '',
}));

type Props = ComponentProps<typeof SessionScreen> & {
  client: NonNullable<ComponentProps<typeof SessionScreen>['client']>;
};
const mockChatFrames: Array<{ visible: boolean; chat: boolean }> = [];
const mockVolumeKeyListeners = new Set<(key: 'up' | 'down') => void>();
const mockAppStateListeners = new Set<(state: string) => void>();
function setup(agent: ChatAgent) {
  const bindings = new Map<string, NativeAgentChatBinding>();
  const failedPreloads = new Set<string>();
  const availableBindings = new Map<string, NativeAgentChatBinding>();
  const handlers = new Map<string, (event: NativeAgentTranscriptUpdate) => void>();
  const pane: PaneInfo = {
    chat: chatCapability(`${agent}-id`),
    pane_id: 'pane-1',
    terminal_id: 'terminal-1',
    tab_id: 'tab-1',
    workspace_id: 'workspace-1',
    focused: true,
    revision: 1,
    agent,
    display_agent: agent,
    agent_status: 'idle',
    agent_session: {
      agent,
      source: `herdr:${agent}`,
      kind: 'id',
      value:
        agent === 'codex'
          ? '11111111-1111-4111-8111-111111111111'
          : 'ses_abc123',
    },
  };
  let snapshot = {
    server: { running: true },
    agents: [],
    panes: [pane],
    layouts: [],
    workspaces: [
      { workspace_id: 'workspace-1', active_tab_id: 'tab-1', focused: true },
    ],
    tabs: [{ workspace_id: 'workspace-1', tab_id: 'tab-1', focused: true }],
  } as unknown as HerdrSnapshot;
  const native = {
    runtimeId: 'runtime-1',
    runtimeIncarnation: 1,
    setViewedAgent: jest.fn(),
    sshShellDirectory: jest.fn(() => undefined),
    subscribeSshShellDirectory: jest.fn(() => () => {}),
    requestHerdrApi: jest.fn(async () => ({})),
    reverseControlSessions: () => [],
    reverseControlReply: jest.fn(),
    startBrowserProxy: jest.fn(async () => 9001),
    stopBrowserProxy: jest.fn(async () => undefined),
    startWebPreview: jest.fn(),
    stopPreview: jest.fn(),
    hostState: jest.fn(() => ({
      syncStatus: 'synced',
      freshness: 'fresh',
      chatCapabilities: { version: 1, authoritative: true, panes: snapshot.panes.map(item => item.chat!) },
      snapshot,
    })),
    openAgentChat: jest.fn(
      (terminalId: string, handler?: (event: NativeAgentTranscriptUpdate) => void): NativeAgentChatOpenResult => {
        const binding = availableBindings.get(terminalId);
        if (!binding) return { type: 'no-chat', terminalId, reason: 'unsupported-pane' };
        failedPreloads.delete(binding.bindingToken);
        bindings.set(terminalId, binding);
        if (handler) handlers.set(terminalId, handler);
        return { type: 'bound', binding };
      },
    ),
    preloadAgentChat: jest.fn((terminalId: string, handler?: (event: NativeAgentTranscriptUpdate) => void): NativeAgentChatBinding | undefined => {
      const available = availableBindings.get(terminalId);
      if (available && failedPreloads.has(available.bindingToken)) return undefined;
      const result = native.openAgentChat(terminalId, handler);
      if (result.type !== 'bound') return undefined;
      void Promise.resolve(native.startAgentChat(result.binding.bindingToken)).then(started => {
        if (started.type === 'started') handler?.({ key: result.binding.transcriptKey, runtimeIncarnation: result.binding.runtimeIncarnation,
          revision: started.state.revision, deltas: [{ type: 'reset', state: started.state }] });
        else {
          failedPreloads.add(result.binding.bindingToken);
          if (bindings.get(terminalId)?.bindingToken === result.binding.bindingToken) bindings.delete(terminalId);
          agentTranscriptService.applyResidency({ revision: ++mockResidencyRevision, bindings: [...bindings.values()].map(binding => ({
            hostSessionId: 'host-1', terminalId: binding.terminalId, bindingToken: binding.bindingToken, runtimeIncarnation: binding.runtimeIncarnation,
          })) }, []);
        }
      });
      return result.binding;
    }),
    agentChatBindingIsCurrent: jest.fn(() => false),
    hasAgentChatRoute: (terminalId: string, token: string) =>
      handlers.has(terminalId) && bindings.get(terminalId)?.bindingToken === token,
    currentAgentChat: jest.fn(
      (terminalId: string, handler?: (event: NativeAgentTranscriptUpdate) => void): NativeAgentChatBinding | undefined => {
        if (handler) handlers.set(terminalId, handler);
        return bindings.get(terminalId);
      },
    ),
    startAgentChat: jest.fn(
      (_bindingToken: string): NativeAgentChatStartResult | Promise<NativeAgentChatStartResult> => ({ type: 'stale-binding' }),
    ),
    detachAgentChat: jest.fn((terminalId: string) => {
      bindings.delete(terminalId);
      return undefined as { namespace: string; key: string; blob: ArrayBuffer } | undefined;
    }),
    agentIntegrationStatus: jest.fn(
      async (): Promise<RuntimeAgentIntegrationStatus> => 'current',
    ),
    installAgentIntegration: jest.fn(async () => ({
      kind: agent,
      messages: [],
    })),
  };
  const client = {
    native,
    activeNative: native,
    terminal: {
      registerInputRenderer: jest.fn(),
      updateInputRenderer: jest.fn(),
      detachInputRenderer: jest.fn(),
      releaseTerminalRenderer: jest.fn(),
      admission: jest.fn(),
      closeTerminalBridge: jest.fn(),
      detachTerminal: jest.fn(),
      isTerminalBridgeRetained: jest.fn(() => false),
    },
    snapshot: jest.fn(async () => snapshot),
  } as unknown as Props['client'];
  const terminal = {
    terminalId: pane.terminal_id,
    paneId: pane.pane_id,
    title: 'Agent',
    status: 'connected' as const,
    reconnectAttempt: 0,
  };
  const props: Props = {
    hostId: 'saved-host',
    hostSessionId: 'host-1',
    visible: true,
    ttsEnabled: false,
    snapshot,
    client,
    terminalState: {
      sessions: [terminal],
      activeTerminalId: terminal.terminalId,
    },
    terminalTargets: [
      { key: 'target', hostSessionId: 'host-1', client, session: terminal },
    ],
    terminalPreferences: { fullscreen: true, xtermCacheCapacity: 3 } as Props['terminalPreferences'],
    terminalControlUsage: {},
    terminalHistory: [],
    latencyMs: null,
    latencyWarningActive: false,
    appBackgroundImageUri: null,
    appBackgroundDimming: 60,
    onRefresh: jest.fn(async () => {}),
    onOpenPane: jest.fn(),
    onActivateTerminal: jest.fn(),
    onOpenSshShell: jest.fn(),
    onSelectSshShell: jest.fn(),
    onRenameSshShell: jest.fn(),
    onCloseTerminal: jest.fn(),
    onTerminalStatus: jest.fn(),
    onTerminalFontSizeChange: jest.fn(),
    onTerminalChatSelect: jest.fn(),
    onOpenFiles: jest.fn(),
    composerStore: new TerminalComposerStore(),
    onTerminalControlUse: jest.fn(),
    onTerminalHistoryEntry: jest.fn(),
    onInteraction: jest.fn(),
    onExit: jest.fn(),
  };
  return {
    bindings,
    availableBindings,
    handlers,
    injected: [] as string[],
    props,
    native,
    client,
    pane,
    setSnapshot: (next: HerdrSnapshot) => {
      snapshot = next;
    },
  };
}

let renderer: ReactTestRenderer;
let mockResidencyRevision = 0n;
const ui = (name: string) =>
  renderer.root.find(node => String(node.type) === name);
function chatLayer(viewport: ReactTestInstance) {
  let layer = viewport.parent;
  while (layer && layer.props.testID !== 'agent-chat-layer') layer = layer.parent;
  if (!layer) throw new Error('Chat viewport has no presentation layer');
  return layer;
}
const control = () => ui('TerminalScreen').props.chatControl;
const navigationPhases = [
  AgentChatPresentationPhase.Visible,
  AgentChatPresentationPhase.PreparingViewport,
];

beforeEach(() => {
  mockResidencyRevision = 0n;
  Platform.OS = 'android';
  mockGithubDiscovery.status = 'inactive';
  mockGithubDiscovery.repository = null;
  resetKeyboardController();
  mockChatFrames.length = 0;
  mockVolumeKeyListeners.clear();
  mockTunneledHosts.clear();
  jest.mocked(supportsBrowserControl).mockReturnValue(false);
  jest.mocked(readChatResponse).mockClear();
  jest.mocked(Linking.openURL).mockReset().mockResolvedValue(undefined);
  jest.spyOn(console, 'info').mockImplementation(() => {});
  jest.mocked(readSavedAgentTranscript).mockReset().mockResolvedValue(undefined);
});

test.each(['android', 'ios'] as const)('GitHub button opens the active repository through the OS on %s', async platform => {
  Platform.OS = platform;
  const host = setup('codex');
  const repository = { directory: '/repo', nameWithOwner: 'owner/repo', url: 'https://github.com/owner/repo' };
  mockGithubDiscovery.status = 'found';
  mockGithubDiscovery.repository = repository;
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  await act(async () => { ui('TerminalScreen').props.onRequestGithub(); });
  expect(Linking.openURL).toHaveBeenCalledTimes(1);
  expect(Linking.openURL).toHaveBeenCalledWith(repository.url);
  expect(ui('Alert').props.visible).toBe(false);
});

test('GitHub button reports failures to open the repository', async () => {
  const host = setup('codex');
  mockGithubDiscovery.status = 'found';
  mockGithubDiscovery.repository = { directory: '/repo', nameWithOwner: 'owner/repo', url: 'https://github.com/owner/repo' };
  jest.mocked(Linking.openURL).mockRejectedValueOnce(new Error('No link handler available'));
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  await act(async () => { ui('TerminalScreen').props.onRequestGithub(); });
  expect(ui('Alert').props.visible).toBe(true);
  expect(ui('Alert').props.title).toBe('terminal.linkOpenFailed');
  expect(ui('Alert').props.message).toContain('No link handler available');
});

test('attachment picker keeps the opening composer blur source and clears it for normal attachments', async () => {
  const host = setup('codex');
  const composerTarget = createRef<View>();
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  act(() => { ui('TerminalScreen').props.onRequestAttachment(composerTarget); });
  expect(ui('AttachmentSheet').props.visible).toBe(true);
  expect(ui('AttachmentSheet').props.blurTarget).toBe(composerTarget);

  act(() => { ui('AttachmentSheet').props.onClose(); });
  act(() => { ui('TerminalScreen').props.onRequestAttachment(); });
  expect(ui('AttachmentSheet').props.visible).toBe(true);
  expect(ui('AttachmentSheet').props.blurTarget).toBeUndefined();
});

test('a background upload joins the original draft after switching terminals', async () => {
  const host = setup('codex');
  const store = host.props.composerStore;
  const [first] = host.props.terminalTargets;
  const other = { ...first, key: 'other', session: { ...first.session, terminalId: 'other' } };
  const props = { ...host.props, terminalTargets: [first, other] };
  store.setToggles(first.key, true);
  await act(async () => { renderer = create(<SessionScreen {...props} />); });
  act(() => { ui('TerminalScreen').props.onRequestAttachment(); });
  const { finish } = ui('AttachmentSheet').props.onUploadStart('file', jest.fn());
  act(() => { ui('AttachmentSheet').props.onClose(); });
  store.setText(first.key, 'Typed during upload');
  expect(store.submitDraft(first.key)).toBeNull();
  act(() => renderer.update(<SessionScreen {...props} terminalState={{
    sessions: [first.session, other.session], activeTerminalId: other.session.terminalId,
  }} />));
  const attachment = { remotePath: '/uploads/file', previewUri: null, dispose: jest.fn() };
  act(() => { finish(attachment); });
  expect(store.snapshot(first.key).text).toBe('Typed during upload');
  expect(store.snapshot(first.key).attachments).toEqual([expect.objectContaining(attachment)]);
  expect(store.snapshot(other.key).attachments).toHaveLength(0);
});

test('a raw terminal receives every uploaded path with separators when the user returns to it', async () => {
  const host = setup('codex');
  const [first] = host.props.terminalTargets;
  const other = { ...first, key: 'other', session: { ...first.session, terminalId: 'other' } };
  const screen = (activeTerminalId: string) => <SessionScreen {...host.props}
    terminalTargets={[first, other]} terminalState={{ sessions: [first.session, other.session], activeTerminalId }} />;
  await act(async () => { renderer = create(screen(first.session.terminalId)); });
  act(() => { ui('TerminalScreen').props.onRequestAttachment(); });
  const { finish } = ui('AttachmentSheet').props.onUploadStart('file', jest.fn());
  const { finish: finishSecond } = ui('AttachmentSheet').props.onUploadStart('second', jest.fn());
  act(() => { ui('AttachmentSheet').props.onClose(); });
  act(() => renderer.update(screen(other.session.terminalId)));
  const dispose = jest.fn();
  act(() => {
    finish({ remotePath: '/uploads/file', previewUri: null, dispose });
    finishSecond({ remotePath: '/uploads/second', previewUri: null, dispose });
  });
  expect(dispose).toHaveBeenCalledTimes(2);
  expect(ui('TerminalScreen').props.pasteRequest).toBeUndefined();
  act(() => renderer.update(screen(first.session.terminalId)));
  const request = ui('TerminalScreen').props.pasteRequest;
  expect(request.text).toBe('/uploads/file ');
  act(() => { ui('TerminalScreen').props.onPasteConsumed(request.id); });
  const secondRequest = ui('TerminalScreen').props.pasteRequest;
  expect(secondRequest.text).toBe('/uploads/second ');
  act(() => { ui('TerminalScreen').props.onPasteConsumed(secondRequest.id); });
  expect(ui('TerminalScreen').props.pasteRequest).toBeUndefined();
});

test('edge exit reuses rail navigation and retains the terminal across visibility, keyboard, and connection changes', async () => {
  const host = setup('codex');
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  const surface = ui('TerminalScreen');
  const gesture = () => renderer.root.findByType(SessionExitGesture);
  expect(gesture().props.enabled).toBe(true);
  expect(gesture().props.onExit).toBe(host.props.onExit);
  const back = renderer.root.findByProps({ accessibilityLabel: 'session.backToHerd' });
  act(() => { back.props.onPress(); });
  expect(host.props.onExit).toHaveBeenCalledTimes(1);

  host.props.visible = false;
  act(() => { renderer.update(<SessionScreen {...host.props} />); });
  expect(gesture().props.enabled).toBe(false);
  expect(ui('TerminalScreen')).toBe(surface);
  host.props.visible = true;
  host.props.client = null as unknown as Props['client'];
  act(() => { renderer.update(<SessionScreen {...host.props} />); });
  act(() => { publishKeyboard(true); });
  expect(gesture().props.enabled).toBe(true);
  act(() => { gesture().props.onExit(); });
  expect(host.props.onExit).toHaveBeenCalledTimes(2);
  expect(host.props.onCloseTerminal).not.toHaveBeenCalled();
  expect(host.client?.terminal.closeTerminalBridge).not.toHaveBeenCalled();
  expect(ui('TerminalScreen')).toBe(surface);
});

test('edge exit is suspended behind app overlays, session sheets, and while inactive', async () => {
  const host = setup('codex');
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  const enabled = () => renderer.root.findByType(SessionExitGesture).props.enabled;
  host.props.attentionVisible = false;
  act(() => { renderer.update(<SessionScreen {...host.props} />); });
  expect(enabled()).toBe(false);
  host.props.attentionVisible = true;
  act(() => { renderer.update(<SessionScreen {...host.props} />); });
  expect(enabled()).toBe(true);
  act(() => { ui('TerminalScreen').props.onRequestAttachment(); });
  expect(enabled()).toBe(false);
  act(() => { ui('AttachmentSheet').props.onClose(); });
  expect(enabled()).toBe(true);
  act(() => { renderer.root.findByType(TerminalTabRail).props.onNew(); });
  expect(enabled()).toBe(false);
  act(() => { ui('EditorSheet').props.onClose(); });
  expect(enabled()).toBe(true);
  act(() => { for (const listener of mockAppStateListeners) listener('inactive'); });
  expect(enabled()).toBe(false);
  act(() => { for (const listener of mockAppStateListeners) listener('active'); });
  expect(enabled()).toBe(true);
  expect(host.props.onExit).not.toHaveBeenCalled();
});

test('interacting with a completed agent acknowledges it through Herdr once per pending request', async () => {
  const host = setup('codex');
  host.pane.agent_status = 'done';
  let finishFocus!: (value: object) => void;
  host.native.requestHerdrApi.mockImplementationOnce(() => new Promise(resolve => {
    finishFocus = resolve;
  }));
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  expect(host.native.requestHerdrApi).not.toHaveBeenCalled();

  const terminal = ui('TerminalScreen');
  let touchSurface = terminal.parent;
  while (touchSurface && !touchSurface.props.onTouchStart) touchSurface = touchSurface.parent;
  expect(touchSurface).not.toBeNull();
  act(() => {
    touchSurface!.props.onTouchStart();
    terminal.props.onInteraction(host.props.terminalTargets[0]);
    terminal.props.onInteraction(host.props.terminalTargets[0]);
  });
  expect(host.native.requestHerdrApi).toHaveBeenCalledTimes(1);
  expect(host.native.requestHerdrApi).toHaveBeenCalledWith({
    method: 'pane.focus', params: { pane_id: host.pane.pane_id },
  });
  // The UI waits for authoritative state; touching does not rewrite a cached status.
  expect(host.pane.agent_status).toBe('done');
  await act(async () => { finishFocus({}); });

  host.pane.agent_status = 'idle';
  act(() => { terminal.props.onInteraction(host.props.terminalTargets[0]); });
  expect(host.native.requestHerdrApi).toHaveBeenCalledTimes(1);
  host.pane.agent_status = 'done';
  await act(async () => { terminal.props.onInteraction(host.props.terminalTargets[0]); });
  expect(host.native.requestHerdrApi).toHaveBeenCalledTimes(2);
});

test.each(['working', 'blocked', 'idle'] as const)('interaction preserves an agent’s %s status', async status => {
  const host = setup('codex');
  host.pane.agent_status = status;
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  act(() => { ui('TerminalScreen').props.onInteraction(host.props.terminalTargets[0]); });
  expect(host.native.requestHerdrApi).not.toHaveBeenCalled();
  expect(host.pane.agent_status).toBe(status);
});

test.each(['hidden', 'background', 'offline', 'stale', 'different-terminal'] as const)(
  'does not acknowledge completion from an ineligible %s interaction',
  async reason => {
    const host = setup('codex');
    host.pane.agent_status = 'done';
    if (reason === 'hidden') host.props.visible = false;
    if (reason === 'offline') Object.assign(host.client, { activeNative: null });
    if (reason === 'stale') host.native.hostState.mockReturnValue({
      syncStatus: 'synced', freshness: 'stale', snapshot: host.props.snapshot,
      chatCapabilities: { version: 1, authoritative: false, panes: [] },
    });
    const target = host.props.terminalTargets[0];
    if (reason === 'different-terminal') target.session = {
      ...target.session, terminalId: 'replaced-terminal',
    };
    await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
    if (reason === 'background') {
      act(() => { for (const listener of mockAppStateListeners) listener('background'); });
    }
    act(() => { ui('TerminalScreen').props.onInteraction(target); });
    expect(host.native.requestHerdrApi).not.toHaveBeenCalled();
  },
);

test('session rail follows native keyboard frames before the JS hide event without a React commit', async () => {
  const host = setup('codex');
  const commits = jest.fn();
  await act(async () => { renderer = create(<Profiler id="rail" onRender={commits}><SessionScreen {...host.props} /></Profiler>); });
  const back = renderer.root.findByProps({ accessibilityLabel: 'session.backToHerd' });
  const rail = back.parent!;
  const railContainer = rail.parent!.parent!;
  const measuredBottom = terminalControlBarInset(34) + 8;

  expect(railContainer.props.style.bottom).toBe(terminalControlBarInset(0));
  act(() => { ui('TerminalScreen').props.onControlBarHeightChange(measuredBottom); });
  act(() => publishKeyboard(true));
  commits.mockClear();
  for (const height of [300, 120, 1, 0, 100, 0]) {
    act(() => moveKeyboard(height));
    const visible = height === 0;
    expect(railContainer.props.style.bottom).toBe(measuredBottom);
    expect(rail.props.animatedProps.pointerEvents).toBe(visible ? 'auto' : 'none');
    expect(rail.props.style.opacity).toBe(visible ? 1 : 0);
    expect(rail.props.animatedProps.accessibilityElementsHidden).toBe(!visible);
    expect(renderer.root.findByProps({ accessibilityLabel: 'session.backToHerd' }).parent).toBe(rail);
  }
  expect(commits).not.toHaveBeenCalled();
});

test.each([false, true])('offline terminal shows cached chat (restored selection=%s)', async chatSelected => {
  const host = setup('codex');
  host.props.snapshot.tabs[0].label_is_custom = false;
  jest.mocked(readSavedAgentTranscript).mockResolvedValue({
    sessionId: host.pane.agent_session!.value,
    info: { id: host.pane.agent_session!.value, title: 'Explicitly loaded saved conversation' },
    agent: 'codex',
    revision: 1,
    status: 'stale',
    messages: [],
    turns: [],
  });
  await act(async () => {
    renderer = create(<SessionScreen
      {...host.props}
      client={null}
      terminalTargets={[]}
      terminalState={{
        activeTerminalId: host.pane.terminal_id,
        sessions: [{
          ...host.props.terminalState.sessions[0],
          status: 'disconnected',
          chatSelected,
        }],
      }}
    />);
  });
  if (!chatSelected) await act(async () => { await control().onPress(); });
  expect(readSavedAgentTranscript).toHaveBeenCalledWith('host-1', 'codex', host.pane.agent_session!.value);
  expect(ui('TerminalScreen').props.chatViewEnabled).toBe(true);
  expect(ui('AgentChatView').props.state.transcript.sessionId)
    .toBe(host.pane.agent_session!.value);
  expect(host.native.openAgentChat).not.toHaveBeenCalled();
  expect(tabLabels()).toContain('Explicitly loaded saved conversation');
  expect(readSavedAgentTranscript).toHaveBeenCalledTimes(1);
  await act(async () => {
    ui('AgentChatView').props.onOpenWebLink('https://example.com/docs');
  });
  expect(renderer.root.find(node => String(node.type) === 'WebView' && node.props.source?.uri === 'https://example.com/docs')).toBeDefined();
  expect(Linking.openURL).not.toHaveBeenCalled();
});

test('volume key tab navigation uses the current action after settings change', async () => {
  const host = setup('codex');
  const nextPane = {
    ...host.pane,
    pane_id: 'pane-2',
    terminal_id: 'terminal-2',
    tab_id: 'tab-2',
    focused: false,
  };
  const snapshot = {
    ...host.props.snapshot,
    panes: [host.pane, nextPane],
    tabs: [
      ...host.props.snapshot.tabs,
      { workspace_id: 'workspace-1', tab_id: 'tab-2', focused: false },
    ],
  } as HerdrSnapshot;
  host.props.snapshot = snapshot;
  host.setSnapshot(snapshot);
  Object.assign(host.native, { requestHerdrApi: jest.fn(async () => ({})) });

  act(() => { renderer = create(<SessionScreen {...host.props} />); });
  act(() => renderer.update(<SessionScreen {...host.props} terminalPreferences={{
    ...host.props.terminalPreferences,
    volumeDownAction: 'terminal-tab',
  }} />));
  await act(async () => { for (const listener of mockVolumeKeyListeners) listener('down'); });

  expect(host.props.onActivateTerminal).toHaveBeenCalledWith(nextPane);
});

test('rapid terminal selections keep editing available while both server focus requests run', async () => {
  const host = setup('codex');
  const panes = Array.from({ length: 3 }, (_, index) => ({ ...host.pane,
    pane_id: `pane-${index + 1}`, terminal_id: `terminal-${index + 1}`, tab_id: `tab-${index + 1}`,
  }));
  const snapshot = { ...host.props.snapshot, panes, tabs: panes.map(pane => ({
    ...host.props.snapshot.tabs[0], tab_id: pane.tab_id,
  })) };
  host.props.snapshot = snapshot;
  host.setSnapshot(snapshot);
  const finish: Array<() => void> = [];
  const request = jest.fn(() => new Promise<void>(resolve => finish.push(resolve)));
  Object.assign(host.native, { requestHerdrApi: request });
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  const rail = () => renderer.root.findByType(TerminalTabRail);
  act(() => { rail().props.onSelect(rail().props.tabs[1]); });
  expect(rail().props.busy).toBe(false);
  act(() => { rail().props.onSelect(rail().props.tabs[2]); });
  expect(request).toHaveBeenCalledWith({ method: 'tab.focus', params: { tab_id: 'tab-2' } });
  expect(request).toHaveBeenCalledWith({ method: 'tab.focus', params: { tab_id: 'tab-3' } });
  expect(host.props.onActivateTerminal).toHaveBeenLastCalledWith(panes[2]);
  await act(async () => { finish.forEach(resolve => resolve()); });
});

test('an active SSH tab remains selected when a focused Herdr workspace appears', () => {
  const host = setup('codex');
  const shell = {
    terminalId: '__whip_ssh_shell__:1', paneId: '__whip_ssh_shell__:1',
    title: 'Build', kind: 'ssh' as const, status: 'connected' as const, reconnectAttempt: 0,
  };
  host.props.terminalState = { sessions: [shell], activeTerminalId: shell.terminalId };
  host.props.terminalTargets = [{
    key: shell.terminalId, hostSessionId: host.props.hostSessionId, client: host.client, session: shell,
  }];
  act(() => { renderer = create(<SessionScreen {...host.props} />); });
  expect(host.props.onActivateTerminal).not.toHaveBeenCalled();
  expect(renderer.root.findAll(node => String(node.type) === 'Button' &&
    node.props.accessibilityLabel === 'session.openTab')).toHaveLength(1);
  expect(ui('TerminalScreen').props.activeTarget.session.terminalId).toBe(shell.terminalId);
});
afterEach(async () => {
  await act(async () => {
    renderer?.unmount();
    await browserRegistry.closeHost('runtime-1');
  });
  browserRegistry.registerRuntimes([]);
  agentTranscriptService.reset();
  jest.restoreAllMocks();
});

function bindChat(host: ReturnType<typeof setup>, agent: ChatAgent, overrides: Partial<NativeAgentChatBinding> = {}) {
  const result: NativeAgentChatOpenResult = {
    type: 'bound',
    binding: {
      bindingToken: 'binding-1',
      bindingGeneration: 1,
      runtimeIncarnation: 1,
      terminalId: 'terminal-1',
      paneId: 'pane-1',
      agent,
      sessionId: 'opaque-native-id',
      transcriptKey: 'transcript-1',
      state: {
        agent,
        sessionId: 'opaque-native-id',
        status: 'loading',
        revision: 0,
        messages: [],
        turns: [],
      },
      ...overrides,
    },
  };
  host.availableBindings.set(result.binding.terminalId, result.binding);
  return result.binding;
}

async function openReadyChat(host: ReturnType<typeof setup>, agent: ChatAgent) {
  const binding = bindChat(host, agent);
  host.native.startAgentChat.mockImplementation(() => {
    binding.state = { ...binding.state, status: 'live', revision: 1 };
    return { type: 'started', state: binding.state };
  });
  act(() => {
    renderer = create(<SessionScreen {...host.props} />, {
      createNodeMock: element => element.type === 'WebView' ? {
        injectJavaScript: (script: string) => host.injected.push(script),
      } : null,
    });
  });
  await act(async () => {
    await control().onPress();
    await ui('WebView').props.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready' }) } });
  });
  return binding;
}

function revealChat() {
  const viewport = ui('AgentChatView');
  act(() => { viewport.props.onInitialViewportReady(); });
  expect(ui('TerminalScreen').props.chatViewEnabled).toBe(true);
}

test('attention transitions share the visited chat LRU and prewarm without changing selection', async () => {
  const host = setup('codex');
  const targets = Array.from({ length: 5 }, (_, index) => {
    const terminalId = `terminal-${index + 1}`;
    const paneId = `pane-${index + 1}`;
    const sessionId = `session-${index + 1}`;
    const pane = { ...host.pane, terminal_id: terminalId, pane_id: paneId,
      focused: false, agent_session: { ...host.pane.agent_session!, value: sessionId } };
    if (index === 0) host.props.snapshot.panes[0] = pane;
    else host.props.snapshot.panes.push(pane);
    bindChat(host, 'codex', {
      terminalId, paneId, sessionId, bindingToken: `binding-${index + 1}`, transcriptKey: `transcript-${index + 1}`,
      state: { sessionId, agent: 'codex', status: 'live', revision: 1, messages: [], turns: [] },
    });
    return { ...host.props.terminalTargets[0], key: `target-${index + 1}`,
      session: { ...host.props.terminalState.sessions[0], terminalId, paneId } };
  });
  // The priority agents have never been opened as terminal panes.
  host.props.terminalTargets = targets.slice(3);
  host.props.terminalState = { sessions: targets.slice(3).map(target => target.session), activeTerminalId: targets[3].session.terminalId };
  host.props.priorityChatTargets = targets.slice(0, 3);
  host.native.startAgentChat.mockImplementation(token => ({
    type: 'started', state: [...host.availableBindings.values()].find(binding => binding.bindingToken === token)!.state,
  }));
  const viewports = () => renderer.root.findAll(node => String(node.type) === 'AgentChatView');
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  expect(viewports()).toHaveLength(0);
  expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
  expect(host.props.onTerminalChatSelect).not.toHaveBeenCalled();

  for (const target of targets.slice(3)) {
    host.props.terminalState = { ...host.props.terminalState, activeTerminalId: target.session.terminalId };
    await act(async () => { renderer.update(<SessionScreen {...host.props} />); });
    await act(async () => { await control().onPress(); });
    const selected = viewports().find(view => view.props.active)!;
    act(() => { selected.props.onInitialViewportReady(); });
  }
  expect(viewports()).toHaveLength(2);
  act(() => {
    agentTranscriptService.applyResidency({ revision: 1n, bindings: [...host.availableBindings.values()].map(binding => ({
      hostSessionId: 'host-1', terminalId: binding.terminalId, bindingToken: binding.bindingToken, runtimeIncarnation: binding.runtimeIncarnation,
    })) }, []);
  });
  expect(viewports()).toHaveLength(2);
  for (const binding of host.availableBindings.values()) {
    expect(agentTranscriptService.getState(binding.bindingToken)).not.toBeNull();
  }

  host.props.priorityChatTargets = targets.slice(1, 4);
  await act(async () => { renderer.update(<SessionScreen {...host.props} />); });
  expect(viewports().map(view => view.props.state.sessionId).sort()).toEqual(['session-4', 'session-5']);
  expect(host.native.detachAgentChat).not.toHaveBeenCalled();

  jest.mocked(host.props.onTerminalChatSelect).mockClear();
  const attend = async (indexes: number[], firstSequence: number) => {
    host.props.attentionChatTargets = indexes.map((index, offset) => ({
      ...targets[index], sequence: firstSequence + offset,
    }));
    await act(async () => { renderer.update(<SessionScreen {...host.props} />); });
  };
  const sessions = () => viewports().map(view => view.props.state.sessionId).sort();
  await attend([0, 1, 2], 1);
  expect(sessions()).toEqual(['session-2', 'session-3', 'session-5']);
  expect(viewports().filter(view => view.props.prewarm && !view.props.active)).toHaveLength(2);
  // A later transition for a chat outside the priority list and terminal rail.
  await attend([1, 2, 0], 2);
  expect(sessions()).toEqual(['session-1', 'session-3', 'session-5']);
  const prepared = viewports().find(view => view.props.state.sessionId === 'session-1')!;
  act(() => { prepared.props.onInitialViewportReady(); });
  expect(chatLayer(prepared).props.style.opacity).toBe(0);
  expect(viewports().find(view => view.props.active)!.props.state.sessionId).toBe('session-5');
  expect(host.props.onTerminalChatSelect).not.toHaveBeenCalled();

  host.props.terminalState = { ...host.props.terminalState, activeTerminalId: targets[3].session.terminalId };
  await act(async () => { renderer.update(<SessionScreen {...host.props} />); });
  expect(sessions()).toEqual(['session-1', 'session-3', 'session-4']);
  await attend([1, 2, 0], 2);
  expect(sessions()).toEqual(['session-1', 'session-3', 'session-4']);

  const selected = targets[0];
  host.props.terminalTargets = [...host.props.terminalTargets, selected];
  host.props.terminalState = { sessions: host.props.terminalTargets.map(target => target.session),
    activeTerminalId: selected.session.terminalId };
  await act(async () => { renderer.update(<SessionScreen {...host.props} />); });
  await act(async () => { await control().onPress(); });
  expect(viewports().find(view => view.props.active)).toBe(prepared);
});

test('hidden priority transcripts keep syncing without mounting chat views', async () => {
  const host = setup('codex');
  const binding = bindTitledChat(host, 'codex', 'Prepared chat');
  host.native.agentChatBindingIsCurrent.mockReturnValue(true);
  host.props.visible = false;
  host.props.priorityChatTargets = host.props.terminalTargets;
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  const residency = agentTranscriptService.residencyVersion();

  host.props.terminalTargets = host.props.terminalTargets.map(target => ({ ...target, session: { ...target.session } }));
  host.props.priorityChatTargets = [...host.props.terminalTargets];
  host.props.terminalState = { ...host.props.terminalState, sessions: [...host.props.terminalState.sessions] };
  await act(async () => { renderer.update(<SessionScreen {...host.props} latencyMs={25} />); });
  expect(agentTranscriptService.residencyVersion()).toBe(residency);
  expect(renderer.root.findAll(node => String(node.type) === 'AgentChatView')).toHaveLength(0);

  await act(async () => {
    binding.state = { ...binding.state, revision: binding.state.revision + 1 };
    host.handlers.get(binding.terminalId)!({
      runtimeIncarnation: binding.runtimeIncarnation, key: binding.transcriptKey,
      revision: binding.state.revision, deltas: [{ type: 'reset', state: binding.state }],
    });
  });
  expect(agentTranscriptService.getState(binding.bindingToken)?.revision).toBe(binding.state.revision);
  expect(host.props.onTerminalChatSelect).not.toHaveBeenCalled();
});

test('a rejected priority preload does not retry itself or select Chat', async () => {
  const host = setup('codex');
  bindChat(host, 'codex');
  host.props.priorityChatTargets = host.props.terminalTargets;
  host.props.visible = false;
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
  await act(async () => { renderer.update(<SessionScreen {...host.props} />); });
  expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
  expect(host.props.onTerminalChatSelect).not.toHaveBeenCalled();
});

test('priority retention does not start loads from a retained stale host snapshot', async () => {
  const host = setup('codex');
  bindChat(host, 'codex');
  host.props.priorityChatTargets = host.props.terminalTargets;
  host.props.visible = false;
  host.native.hostState.mockReturnValue({ ...host.native.hostState(), syncStatus: 'syncing', freshness: 'stale', chatCapabilities: { version: 1, authoritative: false, panes: [] } });
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  expect(host.native.openAgentChat).not.toHaveBeenCalled();
  expect(host.native.startAgentChat).not.toHaveBeenCalled();
  expect(host.props.onTerminalChatSelect).not.toHaveBeenCalled();
});

test('priority preparation preserves restored Chat selection and reuses its viewport after closing', async () => {
  const host = setup('codex');
  bindTitledChat(host, 'codex', 'Ready priority chat');
  host.props.terminalState.sessions[0].chatSelected = true;
  host.props.priorityChatTargets = host.props.terminalTargets;
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  const viewport = ui('AgentChatView');
  expect(viewport.props.active).toBe(true);
  revealChat();
  await act(async () => { await control().onPress(); });
  expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
  expect(ui('AgentChatView')).toBe(viewport);
  await act(async () => { await control().onPress(); });
  expect(ui('AgentChatView')).toBe(viewport);
  revealChat();
});

function bindTitledChat(host: ReturnType<typeof setup>, agent: ChatAgent, title: string) {
  const sessionId = host.pane.agent_session!.value;
  const binding = bindChat(host, agent, { sessionId });
  binding.state = { ...binding.state, sessionId, status: 'live', revision: 1, info: { id: sessionId, title } };
  host.native.startAgentChat.mockImplementation(() => ({ type: 'started', state: binding.state }));
  host.props.snapshot.tabs[0] = {
    ...host.props.snapshot.tabs[0], label: 'Herdr label', label_is_custom: false,
  };
  return binding;
}

function tabLabels() {
  return renderer.root.findAll(node => String(node.type) === 'Text' && node.props.numberOfLines === 1)
    .map(node => node.props.children);
}

function emitTitle(host: ReturnType<typeof setup>, binding: NativeAgentChatBinding, title?: string) {
  binding.state = { ...binding.state, revision: binding.state.revision + 1, info: { id: binding.sessionId, title } };
  host.handlers.get(binding.terminalId)!({
    key: binding.transcriptKey, runtimeIncarnation: binding.runtimeIncarnation,
    revision: binding.state.revision,
    deltas: [{ type: 'info-changed', info: binding.state.info }],
  });
}

test.each(['claude', 'codex', 'opencode', 'pi'] as const)('%s titles follow loaded metadata without opening inactive transcripts', async agent => {
  const host = setup(agent);
  const binding = bindTitledChat(host, agent, 'Loaded conversation');
  host.props.snapshot.tabs.push({ ...host.props.snapshot.tabs[0], tab_id: 'inactive', label: 'Inactive' });
  host.props.snapshot.panes.push({ ...host.pane, tab_id: 'inactive', pane_id: 'inactive-pane', terminal_id: 'inactive-terminal' });
  const renders = jest.fn();
  await act(async () => { renderer = create(<Profiler id="tabs" onRender={renders}><SessionScreen {...host.props} /></Profiler>); });
  expect(tabLabels()).toEqual(expect.arrayContaining(['Loaded conversation', 'Inactive']));
  const openCount = host.native.openAgentChat.mock.calls.length;
  const startCount = host.native.startAgentChat.mock.calls.length;
  const renderCount = renders.mock.calls.length;
  act(() => { emitTitle(host, binding, 'Loaded conversation'); });
  expect(renders).toHaveBeenCalledTimes(renderCount);
  act(() => { emitTitle(host, binding, 'Updated conversation'); });
  expect(tabLabels()).toContain('Updated conversation');
  expect(host.native.openAgentChat).toHaveBeenCalledTimes(openCount);
  expect(host.native.openAgentChat.mock.calls.every(([terminalId]) => terminalId === binding.terminalId)).toBe(true);
  expect(host.native.startAgentChat).toHaveBeenCalledTimes(startCount);
  expect(host.native.requestHerdrApi).not.toHaveBeenCalled();
  expect(readSavedAgentTranscript).not.toHaveBeenCalled();
});

test.each([true, undefined])('manual or unknown rename origin (%s) preserves the tab label as metadata changes', async origin => {
  const host = setup('claude');
  const binding = bindTitledChat(host, 'claude', 'Automatic');
  host.props.snapshot.tabs[0].label_is_custom = origin;
  const renders = jest.fn();
  await act(async () => { renderer = create(<Profiler id="tabs" onRender={renders}><SessionScreen {...host.props} /></Profiler>); });
  const renderCount = renders.mock.calls.length;
  act(() => { emitTitle(host, binding, 'Changed automatic'); });
  expect(renders).toHaveBeenCalledTimes(renderCount);
  expect(tabLabels()).toContain('Herdr label');
  expect(tabLabels()).not.toContain('Changed automatic');
});

test('a title survives eviction without reloading and is fresh when a switched session is revealed', async () => {
  const host = setup('codex');
  bindTitledChat(host, 'codex', 'Retained conversation');
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  const openCount = host.native.openAgentChat.mock.calls.length;
  const startCount = host.native.startAgentChat.mock.calls.length;
  await act(async () => { renderer.update(<SessionScreen {...host.props} visible={false} />); });
  act(nativeCacheOutcome(host, true));
  expect(tabLabels()).toContain('Retained conversation');
  const snapshot = { ...host.props.snapshot, panes: [{
    ...host.pane, agent_session: { ...host.pane.agent_session!, value: 'resumed-session' },
  }] };
  host.setSnapshot(snapshot);
  await act(async () => { renderer.update(<SessionScreen {...host.props} snapshot={snapshot} visible={false} />); });
  expect(agentTranscriptService.titles.label('host-1', snapshot.tabs[0], snapshot.panes, host.pane.terminal_id)).toBe('Herdr label');
  expect(host.native.openAgentChat).toHaveBeenCalledTimes(openCount);
  expect(host.native.startAgentChat).toHaveBeenCalledTimes(startCount);
  expect(readSavedAgentTranscript).not.toHaveBeenCalled();
  host.bindings.clear();
  host.availableBindings.clear();
  await act(async () => { renderer.update(<SessionScreen {...host.props} snapshot={snapshot} visible />); });
  expect(tabLabels()).toContain('Herdr label');
  expect(tabLabels()).not.toContain('Retained conversation');
});

test('metadata changes and transcript resets update the label while Chat is open', async () => {
  const host = setup('opencode');
  const binding = bindTitledChat(host, 'opencode', 'Initial conversation');
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  await act(async () => { await control().onPress(); });
  act(() => { emitTitle(host, binding, 'Renamed conversation'); });
  expect(tabLabels()).toContain('Renamed conversation');
  act(() => {
    binding.state = { ...binding.state, revision: binding.state.revision + 1, info: undefined, messages: [], turns: [] };
    host.handlers.get(binding.terminalId)!({
      key: binding.transcriptKey, runtimeIncarnation: binding.runtimeIncarnation,
      revision: binding.state.revision, deltas: [{ type: 'reset', state: binding.state }],
    });
  });
  expect(tabLabels()).toContain('Herdr label');
  expect(tabLabels()).not.toContain('Renamed conversation');
});

test('loaded background tabs receive title changes without activating their transcripts', async () => {
  const host = setup('codex');
  const first = bindTitledChat(host, 'codex', 'Codex conversation');
  const second = bindChat(host, 'opencode', {
    bindingToken: 'binding-2', bindingGeneration: 2, transcriptKey: 'transcript-2',
    terminalId: 'terminal-2', paneId: 'pane-2', sessionId: 'session-2',
  });
  second.state = { ...second.state, sessionId: second.sessionId, status: 'live', revision: 1,
    info: { id: second.sessionId, title: 'OpenCode conversation' } };
  const pane = { ...host.pane, pane_id: second.paneId, terminal_id: second.terminalId, tab_id: 'tab-2',
    agent_session: { ...host.pane.agent_session!, agent: second.agent, value: second.sessionId } };
  host.props.snapshot.panes.push(pane);
  host.props.snapshot.tabs.push({ ...host.props.snapshot.tabs[0], tab_id: pane.tab_id, label: 'Second tab' });
  const terminal = { ...host.props.terminalState.sessions[0], terminalId: pane.terminal_id, paneId: pane.pane_id };
  host.props.terminalState.sessions.push(terminal);
  host.props.terminalTargets = [...host.props.terminalTargets,
    { ...host.props.terminalTargets[0], key: 'target-2', session: terminal }];
  host.native.startAgentChat.mockImplementation(token => ({
    type: 'started', state: token === first.bindingToken ? first.state : second.state,
  }));
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
  expect(tabLabels()).toContain('Second tab');
  const select = async (terminalId: string) => {
    host.props.terminalState = { ...host.props.terminalState, activeTerminalId: terminalId };
    await act(async () => { renderer.update(<SessionScreen {...host.props} />); });
  };
  await select(second.terminalId);
  await select(first.terminalId);
  expect(tabLabels()).toEqual(expect.arrayContaining(['Codex conversation', 'OpenCode conversation']));
  const calls = host.native.openAgentChat.mock.calls.length;
  act(() => { emitTitle(host, second, 'Updated background conversation'); });
  expect(tabLabels()).toEqual(expect.arrayContaining(['Codex conversation', 'Updated background conversation']));
  expect(host.native.openAgentChat).toHaveBeenCalledTimes(calls);
});

test('resume rebinds title identity and ignores late updates from the previous conversation', async () => {
  const host = setup('codex');
  const first = bindTitledChat(host, 'codex', 'Original conversation');
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  const oldHandler = host.handlers.get(first.terminalId)!;
  const resumed = bindChat(host, 'codex', {
    bindingToken: 'binding-2', bindingGeneration: 2, sessionId: 'resumed-session', transcriptKey: 'resumed-transcript',
  });
  resumed.state = { ...resumed.state, sessionId: resumed.sessionId, revision: 1, status: 'live',
    info: { id: resumed.sessionId, title: 'Resumed conversation' } };
  host.bindings.set(resumed.terminalId, resumed);
  host.native.startAgentChat.mockImplementation(() => ({ type: 'started', state: resumed.state }));
  const snapshot = { ...host.props.snapshot, panes: [{ ...host.pane,
    agent_session: { ...host.pane.agent_session!, value: resumed.sessionId },
  }] };
  host.setSnapshot(snapshot);
  await act(async () => { renderer.update(<SessionScreen {...host.props} snapshot={snapshot} />); });
  expect(tabLabels()).toContain('Resumed conversation');
  act(() => { oldHandler({
    key: first.transcriptKey, runtimeIncarnation: first.runtimeIncarnation, revision: 10,
    deltas: [{ type: 'info-changed', info: { id: first.sessionId, title: 'Late old title' } }],
  }); });
  expect(tabLabels()).toContain('Resumed conversation');
  expect(tabLabels()).not.toContain('Late old title');
});

test('Codex identity reads follow visible chat entry and activity without repeating on transcript updates', async () => {
  const host = setup('codex');
  const binding = await openReadyChat(host, 'codex');
  const identityRequest = {
    method: 'pane.get', params: { pane_id: host.pane.pane_id },
  };
  expect(host.native.requestHerdrApi).toHaveBeenCalledTimes(1);
  expect(host.native.requestHerdrApi).toHaveBeenLastCalledWith(identityRequest);
  revealChat();
  act(() => {
    binding.state = { ...binding.state, revision: 2 };
    host.handlers.get(binding.terminalId)?.({
      key: binding.transcriptKey, runtimeIncarnation: binding.runtimeIncarnation,
      revision: 2, deltas: [{ type: 'reset', state: binding.state }],
    });
    renderer.update(<SessionScreen {...host.props} />);
  });
  expect(host.native.requestHerdrApi).toHaveBeenCalledTimes(1);

  await act(async () => {
    host.pane.agent_status = 'working';
    renderer.update(<SessionScreen {...host.props} snapshot={{ ...host.props.snapshot }} />);
  });
  expect(host.native.requestHerdrApi).toHaveBeenCalledTimes(2);
  expect(host.native.requestHerdrApi).toHaveBeenLastCalledWith(identityRequest);

  // A warm Chat is retained after closing, but does not read identity while hidden.
  act(() => { control().onPress(); });
  await act(async () => {
    host.pane.agent_status = 'idle';
    renderer.update(<SessionScreen {...host.props} />);
  });
  expect(host.native.requestHerdrApi).toHaveBeenCalledTimes(2);
  await act(async () => { control().onPress(); });
  expect(host.native.requestHerdrApi).toHaveBeenCalledTimes(3);
  expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
});

test.each(['hidden', 'background'] as const)('Codex identity refreshes once when %s Chat returns', async reason => {
  const host = setup('codex');
  await openReadyChat(host, 'codex');
  revealChat();
  host.native.requestHerdrApi.mockClear();
  act(() => {
    if (reason === 'hidden') renderer.update(<SessionScreen {...host.props} visible={false} />);
    else for (const listener of mockAppStateListeners) listener('background');
  });
  await act(async () => {
    host.pane.agent_status = 'working';
    renderer.update(<SessionScreen {...host.props} visible={reason !== 'hidden'} />);
  });
  expect(host.native.requestHerdrApi).not.toHaveBeenCalled();
  await act(async () => {
    if (reason === 'hidden') renderer.update(<SessionScreen {...host.props} />);
    else for (const listener of mockAppStateListeners) listener('active');
  });
  expect(host.native.requestHerdrApi).toHaveBeenCalledTimes(1);
  expect(host.native.requestHerdrApi).toHaveBeenCalledWith({
    method: 'pane.get', params: { pane_id: host.pane.pane_id },
  });
  expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
});

test('other chat agents do not make Codex identity reads', async () => {
  const host = setup('opencode');
  await openReadyChat(host, 'opencode');
  revealChat();
  await act(async () => {
    host.pane.agent_status = 'working';
    renderer.update(<SessionScreen {...host.props} />);
  });
  expect(host.native.requestHerdrApi).not.toHaveBeenCalled();
});

test('Codex identity refresh skips a detached host runtime', async () => {
  const host = setup('codex');
  await openReadyChat(host, 'codex');
  revealChat();
  host.native.requestHerdrApi.mockClear();
  Object.assign(host.client, { activeNative: null });
  await act(async () => {
    host.pane.agent_status = 'working';
    renderer.update(<SessionScreen {...host.props} />);
  });
  expect(host.native.requestHerdrApi).not.toHaveBeenCalled();
});

test('chat web links open in app without a global browser preference', async () => {
  const host = setup('codex');
  await openReadyChat(host, 'codex');
  revealChat();
  const url = 'https://example.com/docs';
  await act(async () => { ui('AgentChatView').props.onOpenWebLink(url); });
  const browsers = renderer.root.findAll(node => String(node.type) === 'WebView' && node.props.source?.uri === url);
  expect(browsers).toHaveLength(1);
  const modal = renderer.root.findAllByType(Modal).find(node => node.findAll(child => child === browsers[0]).length > 0);
  expect(modal?.props.visible).toBe(true);
  expect(browsers[0].props.allowsBackForwardNavigationGestures).toBe(true);
  const browserEdge = modal!.findAllByType(EdgeBackGesture).find(node => node.props.preferWebHistory)!;
  act(() => { browserEdge.props.onBack(); });
  expect(host.props.onExit).not.toHaveBeenCalled();
  expect(renderer.root.findAll(node => String(node.type) === 'WebView' && node.props.source?.uri === url)).toHaveLength(0);
  expect(Linking.openURL).not.toHaveBeenCalled();
});

test.each([true, false])('chat links use the host browser with tunneling=%s', async tunneling => {
  const host = setup('codex');
  const url = 'http://localhost:5173/docs';
  if (tunneling) mockTunneledHosts.add('saved-host');
  browserRegistry.registerRuntimes(connectedBrowserRuntimes([
    { id: 'host-1', hostId: 'saved-host', connectionStatus: 'ready' },
  ], () => host.native));
  const identity = { runtimeId: host.native.runtimeId, sessionId: 'manual-host-1-' + host.pane.terminal_id, paneId: host.pane.pane_id, terminalId: host.pane.terminal_id };
  const entry = browserRegistry.ensure(identity, host.native, false);
  const navigate = jest.spyOn(entry.controller, 'action').mockResolvedValue({});
  jest.mocked(supportsBrowserControl).mockReturnValue(true);
  await openReadyChat(host, 'codex');
  revealChat();
  await act(async () => { ui('AgentChatView').props.onOpenWebLink(url); });
  expect(navigate).toHaveBeenCalledWith('new_tab', { url });
  expect(browserRegistry.visibleId).toBe(identity.sessionId);
  expect(ui('BrowserTunnelingSetting').props.runtimeId).toBe(host.native.runtimeId);
  expect(mockTunneledHosts.has('saved-host')).toBe(tunneling);
  expect(host.native.startWebPreview).not.toHaveBeenCalled();
  expect(Linking.openURL).not.toHaveBeenCalled();
});

test.each(['terminal', 'terminal links'])('%s opens a new tab or focuses the matching tab', async source => {
  const host = setup('codex');
  const url = 'https://example.com/docs?view=terminal#setup';
  const identity = { runtimeId: host.native.runtimeId, sessionId: 'manual-host-1-' + host.pane.terminal_id, paneId: host.pane.pane_id, terminalId: host.pane.terminal_id };
  const entry = browserRegistry.ensure(identity, host.native, false);
  const original = entry.controller.tab();
  entry.controller.navigation(original.id, { url: 'https://example.com/current', title: 'Current page', canGoBack: true, canGoForward: false });
  const action = jest.spyOn(entry.controller, 'action').mockResolvedValue({});
  jest.mocked(supportsBrowserControl).mockReturnValue(true);
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });

  const openLink = async () => {
    if (source === 'terminal') {
      await act(async () => { ui('TerminalScreen').props.onOpenLink(url); });
      return;
    }
    act(() => { ui('TerminalScreen').props.onRequestLinks(); });
    act(() => { ui('TerminalScreen').props.onLinksScanned([url]); });
    const link = renderer.root.find(node => String(node.type) === 'Button' && node.findAll(child => String(child.type) === 'Text' && child.props.children === url).length > 0);
    await act(async () => { link.props.onPress(); });
  };

  await openLink();
  expect(action).toHaveBeenCalledTimes(1);
  expect(action).toHaveBeenCalledWith('new_tab', { url });

  act(() => {
    const tab = entry.controller.newTab();
    entry.controller.navigation(tab.id, { url, title: 'Docs', canGoBack: true, canGoForward: false });
    entry.controller.select(original.id);
    browserRegistry.hide();
  });
  await openLink();

  expect(entry.controller.selectedTabId).toBe(entry.controller.tabs[1].id);
  expect(browserRegistry.visibleId).toBe(identity.sessionId);
  expect(entry.controller.tabs).toHaveLength(2);
  expect(original).toMatchObject({ url: 'https://example.com/current', title: 'Current page', canGoBack: true });
  expect(action).toHaveBeenCalledTimes(1);
});

test('legacy browser opens localhost directly when host tunneling is disabled', async () => {
  const host = setup('codex');
  const url = 'http://localhost:5173/docs';
  await openReadyChat(host, 'codex');
  revealChat();
  await act(async () => { ui('AgentChatView').props.onOpenWebLink(url); });
  expect(renderer.root.find(node => String(node.type) === 'WebView' && node.props.source?.uri === url)).toBeDefined();
  expect(host.native.startWebPreview).not.toHaveBeenCalled();
  expect(Linking.openURL).not.toHaveBeenCalled();
});

test('legacy browser cannot silently bypass an enabled host tunnel', async () => {
  const host = setup('codex');
  mockTunneledHosts.add('saved-host');
  browserRegistry.registerRuntimes(connectedBrowserRuntimes([
    { id: 'host-1', hostId: 'saved-host', connectionStatus: 'ready' },
  ], () => host.native));
  await openReadyChat(host, 'codex');
  revealChat();
  const url = 'https://example.com/docs';
  await act(async () => {
    ui('AgentChatView').props.onOpenWebLink(url);
  });
  expect(renderer.root.findAll(node => String(node.type) === 'WebView' && node.props.source?.uri === url)).toHaveLength(0);
  expect(Linking.openURL).not.toHaveBeenCalled();
  expect(host.native.startWebPreview).not.toHaveBeenCalled();
});

function addCachePressure(host: ReturnType<typeof setup>) {
  const first = host.props.terminalState.sessions[0];
  const terminals = [2, 3, 4].map(index => ({
    ...first, terminalId: `terminal-${index}`, paneId: `pane-${index}`,
  }));
  host.props.terminalState = {
    ...host.props.terminalState,
    sessions: [first, ...terminals],
  };
  host.props.terminalTargets = [
    ...host.props.terminalTargets,
    ...terminals.map(session => ({
      key: session.terminalId, hostSessionId: host.props.hostSessionId, client: host.client, session,
    })),
  ];
  return terminals.map(terminal => () => renderer.update(
    <SessionScreen {...host.props} terminalState={{
      ...host.props.terminalState, activeTerminalId: terminal.terminalId,
    }} />,
  ));
}

function nativeCacheOutcome(host: ReturnType<typeof setup>, retained = false) {
  return () => {
    if (!retained) host.bindings.clear();
    agentTranscriptService.applyResidency({ revision: ++mockResidencyRevision, bindings: [...host.bindings.values()].map(binding => ({
      hostSessionId: 'host-1', terminalId: binding.terminalId, bindingToken: binding.bindingToken, runtimeIncarnation: binding.runtimeIncarnation,
    })) }, []);
  };
}

test.each(['claude', 'codex', 'opencode', 'pi'] as const)('a brand new %s agent offers voice chat before it has a session ID', async agent => {
  const host = setup(agent);
  host.pane.agent_session = undefined;
  host.pane.chat = chatCapability(`${agent}-label`);
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  expect(ui('TerminalScreen').props.voiceChatTarget).toEqual({
    agent, hostId: 'host-1', paneId: host.pane.pane_id,
    tabId: host.pane.tab_id,
    label: expect.any(String), bindingToken: undefined,
    localSource: {
      runtimeId: host.native.runtimeId,
      incarnation: BigInt(host.native.runtimeIncarnation),
      terminalId: host.pane.terminal_id,
      paneId: host.pane.pane_id,
      agent,
      queue: host.props.composerStore.voiceSubmissions,
      targetKey: host.props.terminalTargets[0].key,
    },
  });
  expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);

  const binding = bindChat(host, agent);
  host.native.startAgentChat.mockImplementation(() => ({ type: 'started', state: binding.state }));
  const pane = { ...host.pane, agent_session: { agent, source: `herdr:${agent}`, kind: 'id', value: binding.sessionId } };
  const snapshot = { ...host.props.snapshot, panes: [pane] } as HerdrSnapshot;
  host.setSnapshot(snapshot);
  await act(async () => { renderer.update(<SessionScreen {...host.props} snapshot={snapshot} />); });
  expect(ui('TerminalScreen').props.voiceChatTarget.bindingToken).toBe(binding.bindingToken);
});

describe.each(['codex', 'opencode', 'pi'] as const)('%s SessionScreen', agent => {
  test('edge exit remains available in Chat and retains its viewport when shown again', async () => {
    const host = setup(agent);
    await openReadyChat(host, agent);
    revealChat();
    const chat = ui('AgentChatView');
    const gesture = () => renderer.root.findByType(SessionExitGesture);
    expect(gesture().props.enabled).toBe(true);
    act(() => { gesture().props.onExit(); });
    expect(host.props.onExit).toHaveBeenCalledTimes(1);
    act(() => { renderer.update(<SessionScreen {...host.props} visible={false} />); });
    expect(gesture().props.enabled).toBe(false);
    act(() => { renderer.update(<SessionScreen {...host.props} />); });
    expect(gesture().props.enabled).toBe(true);
    expect(ui('AgentChatView')).toBe(chat);
    expect(host.props.onCloseTerminal).not.toHaveBeenCalled();
  });

  test.each([false, true])('restores Chat after remount (late storage=%s) and saves Terminal selection', async lateStorage => {
    const host = setup(agent);
    await openReadyChat(host, agent);
    revealChat();
    expect(host.props.onTerminalChatSelect).toHaveBeenLastCalledWith('host-1', 'terminal-1', true);
    const selected = { ...host.props.terminalState.sessions[0], chatSelected: true };
    act(() => renderer.unmount());

    if (!lateStorage) {
      host.props.terminalState = { activeTerminalId: selected.terminalId, sessions: [selected] };
      host.props.terminalTargets = [{ ...host.props.terminalTargets[0], session: selected }];
    }
    await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
    if (lateStorage) {
      expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
      host.props.terminalState = { activeTerminalId: selected.terminalId, sessions: [selected] };
      host.props.terminalTargets = [{ ...host.props.terminalTargets[0], session: selected }];
      await act(async () => { renderer.update(<SessionScreen {...host.props} />); });
    }
    expect(control().loading).toBe(true);
    revealChat();
    act(() => { control().onPress(); });
    expect(host.props.onTerminalChatSelect).toHaveBeenLastCalledWith('host-1', 'terminal-1', false);
    const terminal = { ...selected, chatSelected: false };
    host.props.terminalState = { activeTerminalId: terminal.terminalId, sessions: [terminal] };
    host.props.terminalTargets = [{ ...host.props.terminalTargets[0], session: terminal }];
    act(() => renderer.unmount());
    await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
    expect(control().active).toBe(false);
  });

  test.each(['hidden', 'background', 'ssh', 'shell', 'unsupported', 'no-target'] as const)('does not preload an ineligible %s terminal', async reason => {
    const host = setup(agent);
    bindChat(host, agent);
    if (reason === 'hidden') host.props.visible = false;
    if (reason === 'ssh') host.props.terminalTargets[0].session.kind = 'ssh';
    if (reason === 'shell') Object.assign(host.pane, { agent: 'shell', display_agent: 'shell', agent_session: undefined, chat: chatCapability('shell') });
    if (reason === 'unsupported') { host.pane.agent_session!.agent = 'gemini'; host.pane.chat = chatCapability('unknown-session-overrides-label'); }
    if (reason === 'no-target') host.props.terminalTargets = [];
    // Mount hidden first so the AppState listener can receive a background event.
    if (reason === 'background') host.props.visible = false;
    act(() => { renderer = create(<SessionScreen {...host.props} />); });
    if (reason === 'background') {
      act(() => {
        for (const listener of mockAppStateListeners) listener('background');
        renderer.update(<SessionScreen {...host.props} visible />);
      });
    }
    await act(async () => {});
    expect(host.native.openAgentChat).not.toHaveBeenCalled();
    expect(host.native.startAgentChat).not.toHaveBeenCalled();
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
    if (reason === 'shell' || reason === 'unsupported') expect(control()).toBeUndefined();
    if (reason === 'hidden' || reason === 'background') {
      await act(async () => {
        for (const listener of mockAppStateListeners) listener('active');
        renderer.update(<SessionScreen {...host.props} visible />);
      });
      expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
    }
  });

  test('a native eviction after backgrounding removes the projected conversation', async () => {
    const host = setup(agent);
    const binding = bindChat(host, agent);
    host.native.startAgentChat.mockImplementation(() => ({ type: 'started', state: binding.state }));
    await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
    expect(agentTranscriptService.getState(binding.bindingToken)).not.toBeNull();
    act(() => { for (const listener of mockAppStateListeners) listener('background'); });
    act(nativeCacheOutcome(host));
    expect(agentTranscriptService.getState(binding.bindingToken)).toBeNull();
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
  });

  test('Chat can request a preloaded binding while remote synchronization is still loading', async () => {
    const host = setup(agent);
    const binding = bindChat(host, agent);
    host.native.startAgentChat.mockImplementation(() => ({ type: 'started', state: binding.state }));
    await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
    expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
    expect(control().loading).toBe(false);
    act(() => { control().onPress(); });
    expect(control().loading).toBe(true);
    expect(ui('TerminalScreen').props.renderViewportOverlay).toBeUndefined();
    expect(ui('TerminalScreen').props.voiceChatTarget.bindingToken).toBe(binding.bindingToken);
    act(() => {
      binding.state = { ...binding.state, status: 'live', revision: 1 };
      host.handlers.get(binding.terminalId)?.({
        key: binding.transcriptKey, runtimeIncarnation: binding.runtimeIncarnation,
        revision: 1, deltas: [{ type: 'reset', state: binding.state }],
      });
    });
    expect(control().loading).toBe(true);
    expect(ui('TerminalScreen').props.voiceChatTarget.bindingToken).toBe(binding.bindingToken);
    revealChat();
    expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
    expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
  });

  test('returning to a loading chat reveals history reconciled while hidden without another transcript event', async () => {
    const host = setup(agent);
    const binding = bindChat(host, agent);
    host.native.startAgentChat.mockImplementation(() => ({ type: 'started', state: binding.state }));
    await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
    act(() => { control().onPress(); });
    expect(control().loading).toBe(true);

    act(() => { renderer.update(<SessionScreen {...host.props} visible={false} />); });
    binding.state = {
      ...binding.state, status: 'live', revision: 1,
      messages: [{ id: 'reply', role: 'assistant', diffs: [],
        parts: [{ id: 'text', type: 'text', text: 'Completed while hidden' }] }],
    };
    const snapshot = { ...host.props.snapshot, panes: [...host.props.snapshot.panes] };
    host.setSnapshot(snapshot);
    act(() => { renderer.update(<SessionScreen {...host.props} visible={false} snapshot={snapshot} />); });
    act(() => { renderer.update(<SessionScreen {...host.props} snapshot={snapshot} />); });

    revealChat();
    expect(control().loading).toBe(false);
    expect(ui('AgentChatView').props.state.transcript.messages[0].parts[0].text).toBe('Completed while hidden');
  });

  test('a failed background transcript is silent and explicit Chat retries its native lifecycle', async () => {
    const host = setup(agent);
    const binding = bindChat(host, agent);
    host.native.startAgentChat.mockImplementation(() => {
      binding.state = { ...binding.state, status: 'error', revision: 1, error: 'source unavailable' };
      return { type: 'started', state: binding.state };
    });
    await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
    expect(ui('Alert').props.visible).toBe(false);
    expect(control().loading).toBe(false);
    host.native.startAgentChat.mockImplementation(() => {
      binding.state = { ...binding.state, status: 'live', revision: 2, error: undefined };
      return { type: 'started', state: binding.state };
    });
    await act(async () => { await control().onPress(); });
    revealChat();
    expect(host.native.openAgentChat).toHaveBeenCalledTimes(2);
    expect(host.native.startAgentChat).toHaveBeenCalledTimes(2);
  });

  test.each([true, false])('preloads silently and reuses its binding when cache finishes before Chat: %s', async readyBeforePress => {
    const host = setup(agent);
    const binding = bindChat(host, agent);
    let restore!: () => void;
    host.native.startAgentChat.mockImplementation(() => new Promise(resolve => { restore = () => {
      binding.state = { ...binding.state, status: 'stale', revision: 1 };
      resolve({ type: 'started', state: binding.state });
    }; }));
    act(() => { renderer = create(<SessionScreen {...host.props} />); });
    const terminal = ui('WebView');
    expect(mockChatFrames[0]).toEqual({ visible: true, chat: false });
    expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
    expect(host.native.startAgentChat).toHaveBeenCalledWith(binding.bindingToken);
    expect(control()).toMatchObject({ active: false, loading: false, disabled: false });
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
    expect(ui('TerminalScreen').props.renderViewportOverlay).toBeUndefined();
    expect(ui('Alert').props.visible).toBe(false);
    expect(ui('IntegrationSheet').props.integration).toBeNull();
    expect(ui('IdentitySheet').props.warning).toBeNull();
    expect(host.client.snapshot).not.toHaveBeenCalled();
    expect(host.props.onRefresh).not.toHaveBeenCalled();
    expect(host.native.agentIntegrationStatus).not.toHaveBeenCalled();

    if (readyBeforePress) {
      await act(async () => { restore(); });
      expect(control().loading).toBe(false);
      expect(ui('TerminalScreen').props.renderViewportOverlay).toBeUndefined();
    }
    act(() => { control().onPress(); });
    expect(control().loading).toBe(true);
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
    if (!readyBeforePress) {
      expect(ui('TerminalScreen').props.renderViewportOverlay).toBeUndefined();
      await act(async () => { restore(); });
    }
    expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
    expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
    expect(host.native.startAgentChat).toHaveBeenCalledWith(binding.bindingToken);
    expect(chatLayer(ui('AgentChatView')).props).toMatchObject({
      pointerEvents: 'none', accessibilityElementsHidden: true, style: { opacity: 0 },
    });
    revealChat();
    expect(ui('WebView')).toBe(terminal);
    expect(host.client.terminal.closeTerminalBridge).not.toHaveBeenCalled();
  });

  test('cycles through three prepared chats immediately and waits for evicted rows on a cold return', async () => {
    const host = setup(agent);
    const first = await openReadyChat(host, agent);
    revealChat();
    const firstViewport = ui('AgentChatView');
    const saved = { offset: 240, followEnd: false, expandedBlocks: new Set(['tool-1']) };
    act(() => { ui('AgentChatView').props.onSaveViewport(saved); });
    const visits = addCachePressure(host);
    const others = [2, 3, 4].map(index => bindChat(host, agent, {
      bindingToken: `binding-${index}`,
      terminalId: `terminal-${index}`,
      paneId: `pane-${index}`,
      transcriptKey: `transcript-${index}`,
    }));
    const bindings = [first, ...others];
    const snapshot = {
      ...host.props.snapshot,
      panes: bindings.map(binding => ({ ...host.pane, terminal_id: binding.terminalId, pane_id: binding.paneId })),
    };
    host.props.snapshot = snapshot;
    host.setSnapshot(snapshot);
    host.native.startAgentChat.mockImplementation(token => {
      const binding = bindings.find(item => item.bindingToken === token)!;
      binding.state = { ...binding.state, status: 'live', revision: 1 };
      return { type: 'started', state: binding.state };
    });
    const viewports = () => renderer.root.findAll(node => String(node.type) === 'AgentChatView');
    const open = async (visit: () => void) => {
      await act(async () => { visit(); });
      await act(async () => { await control().onPress(); });
      const viewport = viewports().find(view => view.props.active)!;
      act(() => { viewport.props.onInitialViewportReady(); });
      return viewport;
    };
    const prepared = [firstViewport, await open(visits[0]), await open(visits[1])];
    const selectFirst = () => renderer.update(<SessionScreen {...host.props} />);
    for (const [index, visit] of [selectFirst, visits[0], visits[1]].entries()) {
      await act(async () => { visit(); });
      const visible = viewports().filter(view => chatLayer(view).props.style.opacity === 1);
      expect(visible).toHaveLength(1);
      expect(visible[0]).toBe(prepared[index]);
      expect(ui('TerminalScreen').props.chatViewEnabled).toBe(true);
    }
    await open(visits[2]);
    expect(viewports()).toHaveLength(3);
    expect(viewports().includes(firstViewport)).toBe(false);
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    expect(agentTranscriptService.getState(first.bindingToken)).not.toBeNull();

    act(() => {
      first.state = { ...first.state, revision: 2 };
      host.handlers.get(first.terminalId)?.({
        key: first.transcriptKey, runtimeIncarnation: first.runtimeIncarnation,
        revision: 2, deltas: [{ type: 'reset', state: first.state }],
      });
      renderer.update(<SessionScreen {...host.props} />);
    });
    const restored = viewports().find(view => view.props.active)!;
    expect(viewports()).toHaveLength(3);
    expect(restored.props.savedViewport).toBe(saved);
    expect(restored.props.state.revision).toBe(2);
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
    act(() => { restored.props.onInitialViewportReady(); });
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(true);
    expect(host.native.openAgentChat).toHaveBeenCalledTimes(4);
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
  });

  test.each(['hidden', 'background', 'herd'] as const)('%s chat catches up only when foregrounded', async reason => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    const viewport = ui('AgentChatView');
    act(() => {
      if (reason !== 'background') renderer.update(<SessionScreen {...host.props} visible={false} retainCanvas={reason === 'herd'} />);
      else for (const listener of mockAppStateListeners) listener('background');
    });
    expect(viewport.props.active).toBe(false);
    const hiddenProps = viewport.props;
    act(() => {
      binding.state = { ...binding.state, revision: 2 };
      host.handlers.get(binding.terminalId)?.({
        key: binding.transcriptKey, runtimeIncarnation: binding.runtimeIncarnation,
        revision: 2, deltas: [{ type: 'reset', state: binding.state }],
      });
    });
    expect(viewport.props).toBe(hiddenProps);
    expect(agentTranscriptService.getState(binding.bindingToken)?.revision).toBe(2);
    act(() => {
      if (reason !== 'background') renderer.update(<SessionScreen {...host.props} />);
      else for (const listener of mockAppStateListeners) listener('active');
    });
    if (reason === 'herd') {
      expect(chatLayer(viewport).props).toMatchObject({ pointerEvents: 'auto', style: { opacity: 1 } });
      expect(viewport.props.retainContent).toBe(true);
      expect(viewport.props.state.revision).toBe(1);
      await act(async () => {
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      expect(ui('AgentChatView')).toBe(viewport);
    }
    expect(viewport.props.active).toBe(true);
    expect(viewport.props.state.revision).toBe(2);
  });

  test('switching chats while backgrounded hides the old layer before resuming', async () => {
    const host = setup(agent);
    const first = await openReadyChat(host, agent);
    revealChat();
    const firstViewport = ui('AgentChatView');
    const second = bindChat(host, agent, {
      bindingToken: 'binding-2', terminalId: 'terminal-2', paneId: 'pane-2',
      sessionId: 'session-2', transcriptKey: 'transcript-2',
    });
    const pane = { ...host.pane, terminal_id: second.terminalId, pane_id: second.paneId,
      agent_session: { ...host.pane.agent_session!, value: second.sessionId } };
    host.props.snapshot.panes.push(pane);
    const terminal = { ...host.props.terminalState.sessions[0], terminalId: second.terminalId, paneId: second.paneId };
    host.props.terminalState.sessions.push(terminal);
    host.props.terminalTargets = [...host.props.terminalTargets,
      { ...host.props.terminalTargets[0], key: 'target-2', session: terminal }];
    host.native.startAgentChat.mockImplementation(token => {
      const binding = token === first.bindingToken ? first : second;
      binding.state = { ...binding.state, sessionId: binding.sessionId, status: 'live', revision: 1 };
      return { type: 'started', state: binding.state };
    });
    const select = async (terminalId: string) => {
      host.props.terminalState = { ...host.props.terminalState, activeTerminalId: terminalId };
      await act(async () => { renderer.update(<SessionScreen {...host.props} />); });
    };
    const viewports = () => renderer.root.findAll(node => String(node.type) === 'AgentChatView');
    const shownChats = () => renderer.root.findAll(node =>
      node.props.testID === 'agent-chat-layer' && node.props.style.opacity === 1)
      .map(layer => layer.find(node => String(node.type) === 'AgentChatView').props.state.sessionId as string);
    await select(second.terminalId);
    await act(async () => { await control().onPress(); });
    const secondViewport = viewports().find(view => view.props.active)!;
    act(() => { secondViewport.props.onInitialViewportReady(); });
    expect(shownChats()).toEqual([second.sessionId]);

    act(() => { for (const listener of mockAppStateListeners) listener('background'); });
    const pausedProps = secondViewport.props;
    await select(first.terminalId);
    // The second chat is already inactive, so its deferred content does not render.
    // Its native layer must still hide as soon as selection changes.
    expect(shownChats()).toEqual([first.sessionId]);
    expect(secondViewport.props).toBe(pausedProps);
    await act(async () => { for (const listener of mockAppStateListeners) listener('active'); });
    act(() => { firstViewport.props.onInitialViewportReady(); });
    expect(viewports()).toEqual(expect.arrayContaining([firstViewport, secondViewport]));
    expect(shownChats()).toEqual([first.sessionId]);

    act(() => { for (const listener of mockAppStateListeners) listener('background'); });
    await act(async () => { renderer.update(<SessionScreen {...host.props} visible={false} />); });
    expect(shownChats()).toEqual([]);
  });

  test('returning to Terminal pauses viewport updates while transcript syncing continues', async () => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    const viewport = ui('AgentChatView');
    const terminal = ui('WebView');
    act(() => { control().onPress(); });
    expect(ui('AgentChatView')).toBe(viewport);
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
    expect(ui('TerminalScreen').props.voiceChatTarget.bindingToken).toBe(binding.bindingToken);
    expect(control()).toMatchObject({ active: false, loading: false, disabled: false });
    expect(chatLayer(viewport).props).toMatchObject({
      collapsable: false,
      pointerEvents: 'none', accessibilityElementsHidden: true,
      importantForAccessibility: 'no-hide-descendants', style: { opacity: 0 },
    });
    expect(viewport.props.active).toBe(false);
    act(() => {
      binding.state = { ...binding.state, revision: 2 };
      host.handlers.get(binding.terminalId)?.({
        key: binding.transcriptKey, runtimeIncarnation: binding.runtimeIncarnation,
        revision: 2, deltas: [{ type: 'reset', state: binding.state }],
      });
    });
    expect(viewport.props.state.revision).toBe(1);
    expect(agentTranscriptService.getState(binding.bindingToken)?.revision).toBe(2);
    act(() => { control().onPress(); });
    expect(ui('AgentChatView')).toBe(viewport);
    expect(ui('WebView')).toBe(terminal);
    expect(viewport.props.active).toBe(true);
    expect(viewport.props.state.revision).toBe(2);
    expect(chatLayer(viewport).props.style.opacity).toBe(0);
    expect(control().loading).toBe(true);
    revealChat();
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(true);
    expect(chatLayer(viewport).props).toMatchObject({
      collapsable: false, pointerEvents: 'auto', style: { opacity: 1 },
    });
    expect(control().loading).toBe(false);
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
    expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
  });

  test.each(['dormant', 'warm'] as const)('%s preload keeps receiving updates after renderer eviction', async phase => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    act(() => { control().onPress(); });
    if (phase === 'dormant') {
      // A native loading reset drops the hidden warm viewport back to dormancy.
      act(() => host.handlers.get(binding.terminalId)?.({
        key: binding.transcriptKey, runtimeIncarnation: binding.runtimeIncarnation,
        revision: 2, deltas: [{ type: 'status-changed', status: 'loading' }],
      }));
    }
    const visits = addCachePressure(host);
    host.injected.length = 0;
    for (const visit of visits) act(visit);
    expect(host.injected.join('\n')).toContain('window.herdrRemove("target")');
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    act(() => {
      binding.state = { ...binding.state, status: 'live', revision: 3 };
      host.handlers.get(binding.terminalId)?.({
        key: binding.transcriptKey, runtimeIncarnation: binding.runtimeIncarnation,
        revision: 3, deltas: [{ type: 'reset', state: binding.state }],
      });
    });
    expect(agentTranscriptService.getState(binding.bindingToken)?.revision).toBe(3);
    act(() => renderer.update(<SessionScreen {...host.props} />));
    expect(control().active).toBe(false);
    act(() => { control().onPress(); });
    expect(ui('AgentChatView').props.state.revision).toBe(3);
    revealChat();
    expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
    expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
  });

  test('A → B → A keeps pending preloads tied to their terminal and starts each only once', async () => {
    const host = setup(agent);
    const visits = addCachePressure(host);
    const paneB = { ...host.pane, terminal_id: 'terminal-2', pane_id: 'pane-2', focused: false };
    host.props.snapshot.panes.push(paneB);
    const a = bindChat(host, agent);
    const b = bindChat(host, agent, {
      terminalId: paneB.terminal_id, paneId: paneB.pane_id,
      bindingToken: 'binding-2', transcriptKey: 'transcript-2', sessionId: 'session-2',
    });
    const restores = new Map<string, () => void>();
    host.native.startAgentChat.mockImplementation(token => new Promise(resolve => {
      restores.set(token, () => {
        const binding = token === a.bindingToken ? a : b;
        binding.state = { ...binding.state, status: 'live', revision: 1, sessionId: binding.sessionId };
        resolve({ type: 'started', state: binding.state });
      });
    }));
    act(() => { renderer = create(<SessionScreen {...host.props} />); });
    act(visits[0]);
    await act(async () => { restores.get(a.bindingToken)?.(); });
    expect(control()).toMatchObject({ active: false, loading: false });
    expect(ui('TerminalScreen').props.renderViewportOverlay).toBeUndefined();
    act(() => renderer.update(<SessionScreen {...host.props} />));
    await act(async () => { restores.get(b.bindingToken)?.(); });
    act(() => { control().onPress(); });
    expect(ui('AgentChatView').props.state.sessionId).toBe(a.sessionId);
    revealChat();
    act(visits[0]);
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
    expect(agentTranscriptService.getState(b.bindingToken)?.sessionId).toBe(b.sessionId);
    expect(host.native.openAgentChat.mock.calls.map(call => call[0])).toEqual([a.terminalId, b.terminalId]);
    expect(host.native.startAgentChat.mock.calls.map(call => call[0])).toEqual([a.bindingToken, b.bindingToken]);
  });

  test('authoritative identity replacement cancels the old cache completion and keeps the new preload dormant', async () => {
    const host = setup(agent);
    const old = bindChat(host, agent);
    let restoreOld!: () => void;
    host.native.startAgentChat.mockImplementationOnce(() => new Promise(resolve => {
      restoreOld = () => resolve({type: 'stale-binding'});
    }));
    act(() => { renderer = create(<SessionScreen {...host.props} />); });
    const replacement = bindChat(host, agent, { bindingToken: 'binding-2', transcriptKey: 'transcript-2', sessionId: 'session-2' });
    // Rust's authoritative reconciliation may already have rebound the terminal.
    host.bindings.set(replacement.terminalId, replacement);
    host.native.startAgentChat.mockImplementation(() => {
      replacement.state = { ...replacement.state, status: 'live', revision: 1 };
      return { type: 'started', state: replacement.state };
    });
    const snapshot = { ...host.props.snapshot, panes: [{
      ...host.pane, revision: 2,
      agent_session: { ...host.pane.agent_session!, value: replacement.sessionId },
    }] };
    await host.native.startAgentChat(replacement.bindingToken);
    host.setSnapshot(snapshot);
    await act(async () => renderer.update(<SessionScreen {...host.props} snapshot={snapshot} />));
    await act(async () => { restoreOld(); });
    expect(agentTranscriptService.getState(old.bindingToken)).toBeNull();
    expect(host.native.startAgentChat).toHaveBeenCalledTimes(2);
    expect(host.native.startAgentChat).toHaveBeenCalledWith(replacement.bindingToken);
    expect(control().loading).toBe(false);
    expect(ui('TerminalScreen').props.renderViewportOverlay).toBeUndefined();
    act(() => { control().onPress(); });
    revealChat();
    expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
  });

  test.each(['no-chat', 'throw', 'stale-start'] as const)('background %s is silent and later explicit Chat still offers remediation', async failure => {
    const host = setup(agent);
    if (failure === 'throw') host.native.openAgentChat.mockImplementationOnce(() => { throw new Error('host replaced'); });
    if (failure === 'stale-start') bindChat(host, agent);
    await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
    expect(ui('Alert').props.visible).toBe(false);
    expect(ui('IdentitySheet').props.warning).toBeNull();
    expect(ui('IntegrationSheet').props.integration).toBeNull();
    expect(control()).toMatchObject({ loading: false, disabled: false });
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
    expect(host.client.snapshot).not.toHaveBeenCalled();
    host.bindings.clear();
    host.availableBindings.clear();
    host.native.agentIntegrationStatus.mockResolvedValue('not-installed');
    await act(async () => { await control().onPress(); });
    expect(ui('IntegrationSheet').props.integration.agent).toBe(agent);
    expect(host.client.snapshot).toHaveBeenCalledTimes(1);
  });

  test('a stale Rust restoration completion is discarded after screen unmount', async () => {
    const host = setup(agent);
    const binding = bindChat(host, agent);
    let restore!: () => void;
    host.native.startAgentChat.mockImplementationOnce(() => new Promise(resolve => {
      restore = () => resolve({type: 'stale-binding'});
    }));
    act(() => { renderer = create(<SessionScreen {...host.props} />); });
    act(() => renderer.unmount());
    await act(async () => { restore(); });
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    expect(host.native.startAgentChat).toHaveBeenCalledWith(binding.bindingToken);
    expect(agentTranscriptService.getState(binding.bindingToken)).toBeNull();
  });

  test('manual reading stays available independently of automatic speech', async () => {
    const host = setup(agent);
    host.props.ttsEnabled = true;
    const binding = await openReadyChat(host, agent);
    revealChat();
    act(() => {
      binding.state = {
        ...binding.state,
        revision: 2,
        messages: [{
          id: 'reply', role: 'assistant', completedAt: 1,
          diffs: [],
          parts: [{ id: 'prose', type: 'text', text: 'Latest response' }],
        }],
      };
      host.handlers.get(binding.terminalId)?.({
        key: binding.transcriptKey, runtimeIncarnation: binding.runtimeIncarnation,
        revision: 2, deltas: [{ type: 'reset', state: binding.state }],
      });
    });
    const turn = { id: 'selected-response', status: 'idle' as const, assistants: binding.state.messages, diffs: [] };
    expect(ui('AgentChatView').props.readAloud.canRead(turn)).toBe(true);
    expect(ui('TerminalScreen').props.chatReadAloud).toBeUndefined();
    act(() => { ui('AgentChatView').props.readAloud.toggle(turn); });
    expect(ui('AgentChatView').props.readAloud.readingTurnId).toBe(turn.id);
    expect(readChatResponse).toHaveBeenCalledWith(
      expect.objectContaining({ agent, bindingToken: binding.bindingToken }),
      binding.state.messages, expect.any(Function), expect.any(Function),
    );
    act(() => { jest.mocked(readChatResponse).mock.calls[0][2](); });
    expect(ui('AgentChatView').props.readAloud.readingTurnId).toBeNull();
  });

  test.each(['unavailable', 'replaced'] as const)('restores an evicted chat after its host was %s on return', async reason => {
    const host = setup(agent);
    await openReadyChat(host, agent);
    revealChat();
    act(() => renderer.update(<SessionScreen {...host.props} visible={false} />));
    act(nativeCacheOutcome(host));
    host.native.openAgentChat.mockImplementationOnce(() => {
      if (reason === 'replaced') throw new Error('runtime replaced during reconnect');
      return { type: 'no-chat', terminalId: 'terminal-1', reason: 'host-state-unavailable' };
    });
    await act(async () => renderer.update(<SessionScreen {...host.props} />));
    expect(ui('TerminalScreen').props.renderViewportOverlay).toBeUndefined();
    const snapshot = { ...host.props.snapshot, panes: [...host.props.snapshot.panes] };
    await act(async () => renderer.update(<SessionScreen {...host.props} snapshot={snapshot} />));
    revealChat();
    expect(control().active).toBe(true);
  });

  test('background bridge release and reattachment keep Chat visible and bound', async () => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    const state = agentTranscriptService.getState(binding.bindingToken);
    const viewport = ui('AgentChatView');
    const bindingKey = viewport.props.searchKey;
    const transitions = [
      { appState: 'inactive', status: 'connected' },
      { appState: 'background', status: 'disconnected' },
      { appState: 'active', status: 'connecting' },
      { appState: 'active', status: 'connected' },
    ] as const;
    for (const { appState, status } of transitions) {
      await act(async () => {
        for (const listener of mockAppStateListeners) listener(appState);
        renderer.update(<SessionScreen
          {...host.props}
          terminalState={{
            ...host.props.terminalState,
            sessions: host.props.terminalState.sessions.map(terminal => ({ ...terminal, status })),
          }}
        />);
      });
      expect(ui('TerminalScreen').props.chatViewEnabled).toBe(true);
      expect(ui('TerminalScreen').props.renderViewportOverlay).toBeDefined();
      expect(control().active).toBe(true);
      expect(control().loading).toBe(false);
      expect(ui('AgentChatView')).toBe(viewport);
      expect(viewport.props.searchKey).toBe(bindingKey);
      expect(viewport.props.active).toBe(appState === 'active');
      expect(viewport.props.visible).toBe(true);
      expect(viewport.props.readAloud).toBeDefined();
      expect(chatLayer(viewport).props.style.opacity).toBe(1);
      expect(agentTranscriptService.getState(binding.bindingToken)).toBe(state);
      expect(host.native.detachAgentChat).not.toHaveBeenCalled();
      expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
      expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
    }
  });

  test('cached conversation survives failed synchronization without replacing its viewport', async () => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    const viewport = ui('AgentChatView');
    for (const status of ['loading', 'error', 'unavailable', 'live'] as const) {
      act(() => {
        binding.state = { ...binding.state, status, revision: binding.state.revision + 1, messages: [{
          id: 'cached-reply', role: 'assistant', diffs: [],
          parts: [{ id: 'text', type: 'text', text: 'Read this while offline' }],
        }] };
        host.handlers.get(binding.terminalId)?.({
          key: binding.transcriptKey, runtimeIncarnation: binding.runtimeIncarnation,
          revision: binding.state.revision, deltas: [{ type: 'reset', state: binding.state }],
        });
      });
      expect(ui('AgentChatView')).toBe(viewport);
      expect(ui('TerminalScreen').props.chatViewEnabled).toBe(true);
      expect(control().loading).toBe(false);
      expect(viewport.props.state.transcript.messages[0].parts[0].text).toBe('Read this while offline');
      expect(viewport.props.readAloud).toBeDefined();
    }
    expect(readSavedAgentTranscript).not.toHaveBeenCalled();
    expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
  });

  test('Herd round trips retain a valid chat without decoding its full host snapshot', async () => {
    const host = setup(agent);
    await openReadyChat(host, agent);
    revealChat();
    host.native.agentChatBindingIsCurrent.mockReturnValue(true);
    const reads = host.native.hostState.mock.calls.length;
    act(() => renderer.update(<SessionScreen {...host.props} visible={false} />));
    act(() => renderer.update(<SessionScreen {...host.props} visible />));
    expect(host.native.hostState).toHaveBeenCalledTimes(reads);
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(true);
  });

  test('foreground reconciles an agent exit without a new React snapshot', async () => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    host.injected.length = 0;
    act(() => { for (const listener of mockAppStateListeners) listener('background'); });
    host.native.currentAgentChat.mockReturnValue(undefined);
    host.native.hostState.mockReturnValue({
      syncStatus: 'synced', freshness: 'fresh',
      chatCapabilities: { version: 1, authoritative: true, panes: [] },
      snapshot: {
        ...host.props.snapshot,
        panes: [{ ...host.pane, agent: 'shell', display_agent: 'shell', agent_session: undefined, chat: chatCapability('shell') }],
      },
    });

    await act(async () => { for (const listener of mockAppStateListeners) listener('active'); });

    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
    expect(ui('TerminalScreen').props.renderViewportOverlay).toBeUndefined();
    expect(agentTranscriptService.getState(binding.bindingToken)).toBeNull();
    expect(ui('Alert').props.visible).toBe(false);
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
    expect(host.injected.join('\n')).not.toContain('window.herdrRemove(');
    act(() => renderer.update(<SessionScreen {...host.props} visible={false} />));
    act(() => renderer.update(<SessionScreen {...host.props} />));
    expect(host.injected.join('\n')).not.toContain('window.herdrCreate(');
    expect(host.client.terminal.closeTerminalBridge).not.toHaveBeenCalled();
  });

  test('foreground adopts a replacement native binding after a real reconnect', async () => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    act(() => { for (const listener of mockAppStateListeners) listener('background'); });
    const replacement = { ...binding, runtimeIncarnation: 2, bindingGeneration: 2, bindingToken: 'binding-2' };
    host.native.currentAgentChat.mockReturnValue(replacement);

    await act(async () => { for (const listener of mockAppStateListeners) listener('active'); });

    expect(agentTranscriptService.getState(binding.bindingToken)).toBeNull();
    expect(agentTranscriptService.getState(replacement.bindingToken)).not.toBeNull();
    revealChat();
    expect(control().active).toBe(true);
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
  });
  test.each(navigationPhases)(
    'bottom-tab navigation keeps %s Chat mounted and bound',
    async phase => {
      const host = setup(agent);
      await openReadyChat(host, agent);
      if (phase === AgentChatPresentationPhase.Visible) revealChat();
      const viewport = ui('AgentChatView');
      const state = viewport.props.state;
      mockChatFrames.length = 0;

      act(() => renderer.update(<SessionScreen {...host.props} visible={false} />));
      expect(ui('TerminalScreen').props.visible).toBe(false);
      expect(ui('AgentChatView')).toBe(viewport);
      act(() => renderer.update(<SessionScreen {...host.props} visible />));

      await act(async () => {});
      expect(ui('AgentChatView')).toBe(viewport);
      expect(ui('AgentChatView').props.state).toBe(state);
      if (phase === AgentChatPresentationPhase.Visible) {
        expect(mockChatFrames.filter(frame => frame.visible).every(frame => frame.chat)).toBe(true);
      }
      expect(control().loading).toBe(phase === AgentChatPresentationPhase.PreparingViewport);
      if (phase === AgentChatPresentationPhase.PreparingViewport) revealChat();
      expect(ui('TerminalScreen').props.chatViewEnabled).toBe(true);
      expect(control().active).toBe(true);
      expect(host.native.detachAgentChat).not.toHaveBeenCalled();
      expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
      expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
    },
  );

  test('attention cache eviction releases background Chat UI and restores its selection on return', async () => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    act(() => renderer.update(<SessionScreen {...host.props} visible={false} />));
    act(() => { ui('TerminalScreen').props.onResidencyEnd(host.props.terminalTargets[0], TerminalResidencyEndReason.Evicted); });
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    act(nativeCacheOutcome(host, true));
    expect(agentTranscriptService.getState(binding.bindingToken)).not.toBeNull();
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    act(nativeCacheOutcome(host));
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    expect(agentTranscriptService.getState(binding.bindingToken)).toBeNull();
    expect(renderer.root.findAll(node => String(node.type) === 'AgentChatView')).toHaveLength(0);
    await act(async () => renderer.update(<SessionScreen {...host.props} visible />));
    revealChat();
    expect(ui('AgentChatView').props.state.sessionId).toBe(binding.sessionId);
    expect(agentTranscriptService.getState(binding.bindingToken)).not.toBeNull();
  });

  test('restores selected Chat when priority preparation reloads it before returning', async () => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    act(() => renderer.update(<SessionScreen {...host.props} visible={false} />));
    act(nativeCacheOutcome(host));
    expect(agentTranscriptService.getState(binding.bindingToken)).toBeNull();

    host.props.priorityChatTargets = host.props.terminalTargets;
    await act(async () => renderer.update(<SessionScreen {...host.props} visible={false} />));
    expect(renderer.root.findAll(node => String(node.type) === 'AgentChatView')).toHaveLength(0);

    await act(async () => renderer.update(<SessionScreen {...host.props} visible />));
    expect(ui('AgentChatView').props.active).toBe(true);
    revealChat();
    expect(control()).toMatchObject({ active: true, loading: false, disabled: false });
    expect(ui('AgentChatView').props.state.sessionId).toBe(binding.sessionId);
  });

  test.each(['inactive', 'background'] as const)('%s keeps the selected Chat resident under cache pressure', async appState => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    const viewport = ui('AgentChatView');
    act(() => { for (const listener of mockAppStateListeners) listener(appState); });
    const applyPressure = nativeCacheOutcome(host, true);
    for (let update = 0; update < 5; update++) {
      await act(async () => { applyPressure(); });
      await act(async () => { renderer.update(<SessionScreen {...host.props} />); });
      expect(agentTranscriptService.getState(binding.bindingToken)).not.toBeNull();
      expect(ui('AgentChatView')).toBe(viewport);
      expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
      expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
    }
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();

    await act(async () => { for (const listener of mockAppStateListeners) listener('active'); });
    expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
    expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
    expect(agentTranscriptService.getState(binding.bindingToken)).not.toBeNull();
    expect(ui('AgentChatView')).toBe(viewport);
    expect(ui('AgentChatView').props.state.sessionId).toBe(binding.sessionId);
    expect(control().active).toBe(true);
  });

  test('an independent transcript subscriber protects hidden Chat from cache pressure until it releases ownership', async () => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    const onTranscript = jest.fn();
    const applyPressure = nativeCacheOutcome(host, true);
    let stopVoice!: () => void;
    act(() => { stopVoice = agentTranscriptService.subscribe(binding.bindingToken, onTranscript); });
    try {
      act(() => renderer.update(<SessionScreen {...host.props} visible={false} />));
      act(() => { ui('TerminalScreen').props.onResidencyEnd(host.props.terminalTargets[0], TerminalResidencyEndReason.Evicted); });
      act(applyPressure);
      expect(agentTranscriptService.getState(binding.bindingToken)).not.toBeNull();
      expect(host.native.detachAgentChat).not.toHaveBeenCalled();
      expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
      act(() => {
        binding.state = { ...binding.state, revision: 2 };
        host.handlers.get(binding.terminalId)?.({
          key: binding.transcriptKey, runtimeIncarnation: binding.runtimeIncarnation,
          revision: 2, deltas: [{ type: 'reset', state: binding.state }],
        });
      });
      expect(onTranscript.mock.calls.at(-1)?.[0]).toMatchObject({ revision: 2 });
    } finally {
      act(stopVoice);
    }
    await act(async () => { nativeCacheOutcome(host)(); });
    expect(agentTranscriptService.getState(binding.bindingToken)).toBeNull();
    expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
    expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
  });

  test('renderer LRU eviction preserves live Chat updates and returns without restarting its transcript', async () => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    const visits = addCachePressure(host);
    host.injected.length = 0;
    for (const visit of visits.slice(0, 2)) act(visit);
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    expect(agentTranscriptService.getState(binding.bindingToken)).not.toBeNull();
    expect(ui('AgentChatView')).toBeDefined();

    act(visits[2]);
    expect(host.injected.join('\n')).toContain('window.herdrRemove("target")');
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    expect(agentTranscriptService.getState(binding.bindingToken)).not.toBeNull();
    act(() => {
      binding.state = { ...binding.state, revision: 2 };
      host.handlers.get(binding.terminalId)?.({
        key: binding.transcriptKey, runtimeIncarnation: binding.runtimeIncarnation,
        revision: 2, deltas: [{ type: 'reset', state: binding.state }],
      });
    });
    expect(agentTranscriptService.getState(binding.bindingToken)?.revision).toBe(2);
    mockChatFrames.length = 0;
    act(() => renderer.update(<SessionScreen {...host.props} />));
    expect(control().loading).toBe(false);
    expect(ui('AgentChatView').props.state.revision).toBe(2);
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(true);
    expect(mockChatFrames.length).toBeGreaterThan(0);
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
    expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
  });

  test('closing a tab after renderer eviction releases its transcript', async () => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    const visits = addCachePressure(host);
    for (const visit of visits) act(visit);
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();

    const snapshot = { ...host.props.snapshot, panes: [], tabs: [] };
    host.setSnapshot(snapshot);
    act(() => renderer.update(<SessionScreen {...host.props}
      snapshot={snapshot} terminalTargets={[]} terminalState={{ sessions: [], activeTerminalId: null }}
    />));

    expect(host.native.detachAgentChat).toHaveBeenCalledTimes(1);
    expect(host.native.detachAgentChat).toHaveBeenCalledWith(binding.terminalId);
    expect(agentTranscriptService.getState(binding.bindingToken)).toBeNull();
    expect(renderer.root.findAll(node => String(node.type) === 'AgentChatView')).toHaveLength(0);
  });

  test.each(navigationPhases)(
    'switching terminals keeps A\'s %s Chat warm',
    async phase => {
      const host = setup(agent);
      const terminalB = {
        ...host.props.terminalState.sessions[0],
        terminalId: 'terminal-2',
        paneId: 'pane-2',
      };
      host.props.terminalState.sessions = [
        ...host.props.terminalState.sessions,
        terminalB,
      ];
      host.props.snapshot.panes.push({
        ...host.pane,
        terminal_id: terminalB.terminalId,
        pane_id: terminalB.paneId,
        focused: false,
      });
      host.props.terminalTargets = [
        ...host.props.terminalTargets,
        {
          key: 'target-2',
          hostSessionId: host.props.hostSessionId,
          client: host.client,
          session: terminalB,
        },
      ];
      await openReadyChat(host, agent);
      if (phase === AgentChatPresentationPhase.Visible) revealChat();
      const selectB = () => renderer.update(
        <SessionScreen
          {...host.props}
          terminalState={{
            ...host.props.terminalState,
            activeTerminalId: terminalB.terminalId,
          }}
        />,
      );

      act(selectB);
      expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
      expect(control().active).toBe(false);
      expect(ui('AgentChatView')).toBeDefined();
      act(() => renderer.update(<SessionScreen {...host.props} />));

      await act(async () => {});
      expect(control().loading).toBe(phase === AgentChatPresentationPhase.PreparingViewport);
      if (phase === AgentChatPresentationPhase.PreparingViewport) revealChat();
      expect(ui('TerminalScreen').props.chatViewEnabled).toBe(true);
      expect(control().active).toBe(true);
      act(selectB);
      expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
      expect(host.native.detachAgentChat).not.toHaveBeenCalled();
      expect(host.native.openAgentChat.mock.calls.map(call => call[0]))
        .toEqual(['terminal-1', 'terminal-2', 'terminal-2']);
      expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
    },
  );

  test('host selection keeps Chat attached to its resident terminal key', async () => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    const viewport = ui('AgentChatView');
    const other = setup(agent);
    other.props.hostSessionId = 'host-2';
    const targets = [...host.props.terminalTargets, {
      ...other.props.terminalTargets[0], key: 'other-host-target', hostSessionId: 'host-2',
    }];

    act(() => renderer.update(<SessionScreen {...other.props} terminalTargets={targets} />));
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
    expect(ui('AgentChatView')).toBe(viewport);
    expect(agentTranscriptService.getState(binding.bindingToken)).not.toBeNull();
    mockChatFrames.length = 0;
    act(() => renderer.update(<SessionScreen {...host.props} terminalTargets={targets} />));
    expect(ui('AgentChatView')).toBe(viewport);
    expect(mockChatFrames.every(frame => frame.chat)).toBe(true);
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    expect(host.native.openAgentChat).toHaveBeenCalledTimes(1);
    expect(host.native.startAgentChat).toHaveBeenCalledTimes(1);
    expect(other.native.openAgentChat).toHaveBeenCalledTimes(1);
    expect(other.native.startAgentChat).not.toHaveBeenCalled();
  });

  test('unmounting the terminal cache leaves transcript updates running until transcript cache eviction', async () => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    act(() => renderer.unmount());
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    act(() => {
      binding.state = { ...binding.state, revision: 2 };
      host.handlers.get(binding.terminalId)?.({
        key: binding.transcriptKey, runtimeIncarnation: binding.runtimeIncarnation,
        revision: 2, deltas: [{ type: 'reset', state: binding.state }],
      });
    });
    expect(agentTranscriptService.getState(binding.bindingToken)?.revision).toBe(2);
    act(nativeCacheOutcome(host, true));
    expect(agentTranscriptService.getState(binding.bindingToken)?.revision).toBe(2);
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    act(nativeCacheOutcome(host));
    expect(host.native.detachAgentChat).not.toHaveBeenCalled();
    expect(agentTranscriptService.getState(binding.bindingToken)).toBeNull();
  });

  test('explicitly toggling Chat off restores Terminal View across navigation', async () => {
    const host = setup(agent);
    await openReadyChat(host, agent);
    revealChat();

    act(() => { control().onPress(); });
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
    expect(control().active).toBe(false);
    act(() => renderer.update(<SessionScreen {...host.props} visible={false} />));
    act(() => renderer.update(<SessionScreen {...host.props} />));
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
  });

  test('removing a terminal clears its Chat selection and detaches its transcript', async () => {
    const host = setup(agent);
    const binding = await openReadyChat(host, agent);
    revealChat();
    expect(agentTranscriptService.getState(binding.bindingToken)).not.toBeNull();

    act(() => renderer.update(
      <SessionScreen
        {...host.props}
        visible={false}
        terminalState={{ sessions: [], activeTerminalId: null }}
        terminalTargets={[]}
      />,
    ));
    expect(host.native.detachAgentChat).toHaveBeenCalledWith(binding.terminalId);
    expect(agentTranscriptService.getState(binding.bindingToken)).toBeNull();
    // Reusing the ID must not resurrect the removed terminal's presentation.
    act(() => renderer.update(<SessionScreen {...host.props} />));
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
    expect(ui('TerminalScreen').props.renderViewportOverlay).toBeUndefined();
    expect(control().loading).toBe(false);
  });

  test('tap Chat starts the spinner immediately, then persistent native no-chat shows remediation and stops it', async () => {
    const host = setup(agent);
    act(() => {
      renderer = create(<SessionScreen {...host.props} />);
    });
    let opening!: Promise<void>;
    act(() => {
      opening = control().onPress();
    });
    expect(control().loading).toBe(true);
    await act(async () => {
      await opening;
    });
    expect(host.native.openAgentChat).toHaveBeenCalledTimes(3);
    expect(host.native.agentIntegrationStatus).toHaveBeenCalledWith(agent);
    expect(ui('IdentitySheet').props.warning).toMatchObject({
      agent,
      title: expect.stringContaining('identity unavailable'),
    });
    expect(control().loading).toBe(false);
  });

  test('stale native start after explicit open shows an alert and clears the presentation spinner', async () => {
    const host = setup(agent);
    bindChat(host, agent);
    act(() => {
      renderer = create(<SessionScreen {...host.props} />);
    });
    await act(async () => {
      await control().onPress();
    });
    expect(ui('Alert').props.visible).toBe(true);
    expect(ui('Alert').props.message).toContain('requested Chat binding');
    expect(control().loading).toBe(false);
    act(() => { ui('Alert').props.onClose(); });
    // Even if native reuses a token, a new explicit presentation must subscribe.
    await act(async () => {
      await control().onPress();
    });
    expect(ui('Alert').props.visible).toBe(true);
    expect(control().loading).toBe(false);
  });

  test('a usable transcript keeps loading until the viewport is ready, then becomes visible', async () => {
    const host = setup(agent);
    bindChat(host, agent);
    host.native.startAgentChat.mockReturnValue({
      type: 'started',
      state: {
        agent,
        sessionId: 'opaque-native-id',
        status: 'live',
        revision: 1,
        messages: [],
        turns: [],
      },
    });
    act(() => {
      renderer = create(<SessionScreen {...host.props} />);
    });
    await act(async () => {
      await control().onPress();
    });
    expect(control().loading).toBe(true);
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
    const viewport = ui('AgentChatView');
    act(() => { viewport.props.onInitialViewportReady(); });
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(true);
    expect(control().loading).toBe(false);
    expect(ui('Alert').props.visible).toBe(false);
  });

  test('integration remediation installs the actual agent and settles into a restart warning', async () => {
    const host = setup(agent);
    host.native.agentIntegrationStatus.mockResolvedValueOnce('not-installed');
    act(() => {
      renderer = create(<SessionScreen {...host.props} />);
    });
    await act(async () => {
      await control().onPress();
    });
    expect(ui('IntegrationSheet').props.integration.agent).toBe(agent);
    expect(control().loading).toBe(false);
    await act(async () => {
      await ui('IntegrationSheet').props.onInstall();
    });
    expect(host.native.installAgentIntegration).toHaveBeenCalledWith(agent);
    expect(ui('IdentitySheet').props.warning.title).toContain('Restart');
    expect(control().loading).toBe(false);
  });

  test('a confirmed agent-to-shell transition during cache restoration closes quietly', async () => {
    const host = setup(agent);
    bindChat(host, agent);
    let restore!: () => void;
    host.native.startAgentChat.mockImplementationOnce(() => new Promise(resolve => {
      restore = () => resolve({type:'stale-binding'});
    }));
    act(() => {
      renderer = create(<SessionScreen {...host.props} />);
    });
    await act(async () => {
      await control().onPress();
    });
    expect(control().loading).toBe(true);
    const snapshot = {
      ...host.props.snapshot,
      panes: [
        {
          ...host.pane,
          agent: 'shell',
          chat: chatCapability('shell'),
          display_agent: 'shell',
          agent_session: undefined,
        },
      ],
    };
    host.setSnapshot(snapshot);
    await act(async () => {
      renderer.update(<SessionScreen {...host.props} snapshot={snapshot} />);
      restore();
    });
    expect(ui('Alert').props.visible).toBe(false);
    expect(ui('TerminalScreen').props.chatViewEnabled).toBe(false);
    expect(control()).toBeUndefined();
  });
});

test('session renders before attachment and after its host runtime disconnects', async () => {
  const host = setup('codex');
  let runtime: typeof host.native | null = null;
  Object.defineProperties(host.client, {
    activeNative: { get: () => runtime },
    native: { get: () => {
      if (!runtime) throw new Error('Host runtime is not active');
      return runtime;
    } },
  });
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  expect(ui('TerminalScreen')).toBeDefined();
  expect(ui('TerminalScreen').props.voiceChatTarget).toBeUndefined();

  runtime = host.native;
  await act(async () => { renderer.update(<SessionScreen {...host.props} />); });
  expect(ui('TerminalScreen').props.voiceChatTarget.localSource).toMatchObject({
    runtimeId: host.native.runtimeId, incarnation: BigInt(host.native.runtimeIncarnation),
  });
  runtime = null;
  await act(async () => { renderer.update(<SessionScreen {...host.props} />); });
  expect(ui('TerminalScreen')).toBeDefined();
});

test('the neighboring browser control keeps its toolbar slot while disconnected', async () => {
  const host = setup('codex');
  const identity = { runtimeId: host.native.runtimeId, sessionId: 'browser-reconnect', paneId: host.pane.pane_id, terminalId: host.pane.terminal_id };
  browserRegistry.ensure(identity, host.native);
  await act(async () => { renderer = create(<SessionScreen {...host.props} />); });
  const browser = renderer.root.findByProps({ accessibilityLabel: 'terminal.openBrowser' });
  await act(async () => { renderer.update(<SessionScreen {...host.props} client={null} />); });
  expect(renderer.root.findByProps({ accessibilityLabel: 'terminal.openBrowser' })).toBe(browser);
  expect(browser.props.disabled).toBe(true);
  await act(async () => { await browserRegistry.close(identity.sessionId); });
  expect(renderer.root.findByProps({ accessibilityLabel: 'terminal.openBrowser' })).toBe(browser);
  expect(browser.props.disabled).toBe(true);
});
