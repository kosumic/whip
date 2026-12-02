import { memo, useContext, useImperativeHandle, type ComponentProps, type ReactNode, type Ref } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import * as Haptics from 'expo-haptics';
import Clipboard from '@react-native-clipboard/clipboard';
import {
  AppState,
  Keyboard,
  Platform,
} from 'react-native';

import { TerminalScreen } from '../src/components/TerminalScreen';
import { AgentChatView } from '../src/components/AgentChatView';
jest.mock('../src/hooks/useNativeChatRows', () => ({
  useNativeChatRows: jest.requireActual('../test-support/mockChatRows').useMockChatRows,
}));
jest.mock('react-native-whip-ssh/src/chatSearch', () => ({
  NativeChatSearchIndex: jest.fn().mockImplementation(() => ({
    setDocuments: jest.fn(),
    search: jest.fn((query: string) => ({ query, matches: [], selected: undefined, truncated: false })),
    dispose: jest.fn(),
  })),
}));
import { emptyTranscript, type AgentChatState, type TranscriptTurn } from '../src/agentChat';
import { SCROLL_IDLE_MS } from '../src/hooks/useScrollActivity';
import {
  TERMINAL_CURSOR_CLEARANCE,
  TERMINAL_FLOATING_ACTION_GAP,
  terminalControlBarInset,
  terminalSessionChromeHeight,
} from '../src/lib/floatingChrome';
import { commitKeyboardState, endKeyboard, moveKeyboard, publishKeyboard, resetKeyboardController } from '../test-support/keyboardAnimation';
import { uploadPastedComposerImage } from '../src/services/composerImagePaste';
import { TerminalComposerStore } from '../src/lib/terminalComposerStore';
import { ChatComposerSelection, ChatComposerSelectionScope } from '../src/components/ChatComposerSelection';
import { FLOATING_WARNING_BANNER_HEIGHT } from '../src/components/FloatingWarningBanner';
import { useAppGlassEnabled } from '../src/components/GlassSurface';
import type { TerminalSubmissionPermitLike } from 'react-native-whip-ssh/src/terminalSubmissions';
import { TerminalResidencyEndReason } from '../src/lib/terminalResidency';
import { browserRegistry } from '../src/browser/registry';
import { composerSpeechInput } from '../src/services/composerSpeechInput';

jest.mock('../src/services/composerImagePaste', () => ({ uploadPastedComposerImage: jest.fn() }));
jest.mock('../src/services/attachmentPaste', () => ({ discardClipboardAttachment: jest.fn() }));

jest.mock('react-native-css-interop/jsx-runtime', () =>
  jest.requireActual('react/jsx-runtime'),
);
// Voice chat is a leaf UI in these composer tests; avoid loading it through
// Jest's VM, which does not implement Metro's dynamic-import path.
jest.mock('react', () => ({ ...jest.requireActual('react'), lazy: () => 'VoiceChatScreen' }));
jest.mock('react-native', () => ({
  codegenNativeCommands: () => ({
    setTextAndSelection: (input: typeof mockComposerHandle, _version: number, text: string, start: number, end: number) => {
      input.setNativeProps({ text });
      input.setSelection(start, end);
    },
  }),
  View: 'View',
  ScrollView: 'ScrollView',
  Pressable: 'Pressable',
  Modal: 'Modal',
  Image: 'Image',
  ActivityIndicator: 'ActivityIndicator',
  NativeModules: {},
  Animated: { Value: jest.fn() },
  useWindowDimensions: () => require('../test-support/keyboardAnimation').keyboardWindow,
  Platform: { OS: 'android' },
  StyleSheet: { absoluteFill: {}, create: (styles: unknown) => styles },
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, listener: (state: string) => void) => {
      mockAppStateListeners.add(listener);
      return { remove: () => mockAppStateListeners.delete(listener) };
    },
  },
  Keyboard: {
    addListener: jest.fn(),
    metrics: jest.fn(),
    isVisible: jest.fn(),
    dismiss: jest.fn(),
  },
}));
jest.mock('react-native-reanimated', () => require('../test-support/keyboardAnimation').reanimatedKeyboardMock);
jest.mock('@rn-primitives/portal', () => ({ Portal: 'Portal' }));
jest.mock('@shopify/flash-list', () => ({ FlashList: 'FlashList' }));
jest.mock('../src/components/MarkdownText', () => ({ MarkdownText: 'MarkdownText' }));
jest.mock('react-native-whip-ssh', () => ({ chatSpeechHighlight: jest.fn((content: string) => content) }));
jest.mock('../src/components/ChatFileDiff', () => ({ ChatFileDiff: 'ChatFileDiff' }));
jest.mock('../src/components/ChatAttachmentPreview', () => ({ ChatAttachmentPreview: 'ChatAttachmentPreview' }));
jest.mock('../src/components/GitHubMark', () => ({ GitHubMark: 'GitHubMark' }));
jest.mock('../src/components/SelectableChatText', () => ({ SelectableChatText: 'SelectableChatText' }));
jest.mock('../src/services/remoteFileTransfer', () => ({ cacheRemoteFile: jest.fn() }));
jest.mock('lucide-react-native/icons/arrow-big-up', () => ('ArrowBigUp'));
jest.mock('lucide-react-native/icons/arrow-down', () => ('ArrowDown'));
jest.mock('lucide-react-native/icons/arrow-left', () => ('ArrowLeft'));
jest.mock('lucide-react-native/icons/arrow-right', () => ('ArrowRight'));
jest.mock('lucide-react-native/icons/arrow-right-to-line', () => ('ArrowRightToLine'));
jest.mock('lucide-react-native/icons/arrow-up', () => ('ArrowUp'));
jest.mock('lucide-react-native/icons/book-open', () => ('BookOpen'));
jest.mock('lucide-react-native/icons/check', () => ('Check'));
jest.mock('lucide-react-native/icons/chevron-down', () => ('ChevronDown'));
jest.mock('lucide-react-native/icons/chevron-left', () => ('ChevronLeft'));
jest.mock('lucide-react-native/icons/chevron-right', () => ('ChevronRight'));
jest.mock('lucide-react-native/icons/chevron-up', () => ('ChevronUp'));
jest.mock('lucide-react-native/icons/circle-alert', () => ('CircleAlert'));
jest.mock('lucide-react-native/icons/circle-arrow-out-up-left', () => ('CircleArrowOutUpLeft'));
jest.mock('lucide-react-native/icons/circle-check', () => ('CircleCheck'));
jest.mock('lucide-react-native/icons/circle-question-mark', () => ('CircleHelp'));
jest.mock('lucide-react-native/icons/circle-x', () => ('CircleX'));
jest.mock('lucide-react-native/icons/clipboard-paste', () => ('ClipboardPaste'));
jest.mock('lucide-react-native/icons/copy', () => ('Copy'));
jest.mock('lucide-react-native/icons/corner-down-left', () => ('CornerDownLeft'));
jest.mock('lucide-react-native/icons/earth', () => ('Globe2'));
jest.mock('lucide-react-native/icons/external-link', () => ('ExternalLink'));
jest.mock('lucide-react-native/icons/file', () => ('File'));
jest.mock('lucide-react-native/icons/file-diff', () => ('FileDiff'));
jest.mock('lucide-react-native/icons/file-plus', () => ('FilePlus'));
jest.mock('lucide-react-native/icons/folder-open', () => ('FolderOpen'));
jest.mock('lucide-react-native/icons/keyboard', () => ('Keyboard'));
jest.mock('lucide-react-native/icons/link', () => ('Link'));
jest.mock('lucide-react-native/icons/message-circle', () => ('MessageCircle'));
jest.mock('lucide-react-native/icons/minimize-2', () => ('Minimize2'));
jest.mock('lucide-react-native/icons/option', () => ('Option'));
jest.mock('lucide-react-native/icons/paperclip', () => ('Paperclip'));
jest.mock('lucide-react-native/icons/file', () => ('File'));
jest.mock('react-native-svg', () => ({ __esModule: true, default: 'Svg', Circle: 'Circle' }));
jest.mock('lucide-react-native/icons/phone', () => ('Phone'));
jest.mock('lucide-react-native/icons/rotate-ccw-clock', () => ('History'));
jest.mock('lucide-react-native/icons/search', () => ('Search'));
jest.mock('lucide-react-native/icons/send', () => ('Send'));
jest.mock('lucide-react-native/icons/square-terminal', () => ('SquareTerminal'));
jest.mock('lucide-react-native/icons/triangle-alert', () => ('TriangleAlert'));
jest.mock('lucide-react-native/icons/undo-2', () => ('Undo2'));
jest.mock('lucide-react-native/icons/volume-2', () => ('Volume2'));
jest.mock('lucide-react-native/icons/volume-x', () => ('VolumeX'));
jest.mock('lucide-react-native/icons/x', () => ('X'));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 34, left: 0, right: 0 }),
}));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
jest.mock('../src/components/TerminalRendererHost', () => ({
  TerminalRendererHost: 'TerminalRendererHost',
}));
jest.mock('../src/components/MessageComposer', () => ({
  MessageComposer: MockMessageComposer,
  ComposerInput: 'ComposerInput',
  ComposerVoiceButton: 'ComposerVoiceButton',
}));
jest.mock('../src/components/GlassSurface', () => ({
  GlassOverlayHost: 'GlassOverlayHost',
  GlassPortal: 'Portal',
  GlassSurface: 'GlassSurface',
  useAppGlassEnabled: jest.fn(() => false),
}));
jest.mock('../src/components/OverlayScrollbar', () => ({
  OverlayScrollbar: 'OverlayScrollbar',
}));
jest.mock('../src/components/app-ui', () => ({
  AnimatedAgentStatusGlyph: 'AgentGlyph',
  IconButton: 'IconButton',
  useReducedMotion: () => true,
}));
jest.mock('../src/components/ui/button', () => ({ Button: 'Button' }));
jest.mock('../src/components/ui/input', () => ({ Input: 'Input' }));
jest.mock('../src/components/ui/icon', () => ({ Icon: 'Icon' }));
jest.mock('../src/components/ui/text', () => ({ Text: 'Text' }));
jest.mock('../src/theme', () => ({
  colors: {},
  useTheme: () => ({ colors: {} }),
  latestButtonStyle: () => ({}),
}));
jest.mock('../src/services/volumeKeys', () => ({
  addTerminalVolumeKeyListener: (listener: (key: 'up' | 'down') => void) => {
    mockVolumeKeyListeners.add(listener);
    return { remove: () => mockVolumeKeyListeners.delete(listener) };
  },
}));
jest.mock('../src/services/operationalDiagnostics', () => ({
  recordOperationalDiagnostic: jest.fn(),
  operationalErrorDetails: () => ({}),
}));

const mockComposerHandle = { focus: jest.fn(), blur: jest.fn(), isFocused: jest.fn(() => true), clear: jest.fn(), setNativeProps: jest.fn(), setSelection: jest.fn() };
const mockVolumeKeyListeners = new Set<(key: 'up' | 'down') => void>();
const mockAppStateListeners = new Set<(state: string) => void>();
function MockMessageComposer(composerProps: { inputRef: Ref<unknown>; beforeInput?: ReactNode }) {
  useImperativeHandle(composerProps.inputRef, () => mockComposerHandle);
  return require('react/jsx-runtime').jsx('MessageComposer', { ...composerProps, children: composerProps.beforeInput });
}
const submitPastes = async (_target: unknown, parts: readonly string[], _first: boolean, permit: TerminalSubmissionPermitLike): Promise<void> => { await permit.dispatch([...parts]); };
const terminalHandle = {
  paste: jest.fn(),
  input: jest.fn(() => true),
  submitPastes: jest.fn(submitPastes),
  fit: jest.fn(),
  focus: jest.fn(),
  blur: jest.fn(),
  setKeyboardEnabled: jest.fn(),
  setInputModifiers: jest.fn(),
  clearSearch: jest.fn(),
  search: jest.fn(),
  cancelPendingResumeScroll: jest.fn(),
  changeFontSize: jest.fn(),
  scroll: jest.fn(),
};
const chatListHandle = {
  scrollToEnd: jest.fn(),
  scrollToOffset: jest.fn(),
  getAbsoluteLastScrollOffset: jest.fn(() => 0),
};
const screenHeight = 800;
const keyboardOcclusion = 300;
const keyboardHeight = keyboardOcclusion - 34;
const controlBarHeight = terminalControlBarInset(34);
type Props = ComponentProps<typeof TerminalScreen>;
const mockHostStatus = jest.fn(() => ({ state: 'connected' }));
const target = {
  key: 'target-1',
  hostSessionId: 'host-1',
  client: { native: { runtimeId: 'host-1', runtimeIncarnation: 1, status: mockHostStatus } },
  session: {
    terminalId: 'terminal-1',
    paneId: 'pane-1',
    kind: 'herdr',
    title: 'Terminal',
    status: 'connected',
    reconnectAttempt: 0,
  },
} as unknown as Props['targets'][number];
const props: Props = {
  activeTarget: target,
  targets: [target],
  visible: true,
  compact: true,
  preferences: {
    fullscreen: true,
    useModifierKeyIcons: false,
    volumeUpAction: 'none',
    volumeDownAction: 'none',
    fontSize: 14,
    scrollback: 2000,
    xtermCacheCapacity: 4,
    cursorBlink: true,
    doubleTapAction: 'none',
    afkMode: false,
    visualHints: false,
    backgroundImageUri: null,
    backgroundDimming: 0,
  },
  controlUsage: {},
  historyEntries: [],
  chatViewEnabled: false,
  onControlUse: jest.fn(),
  onHistoryEntry: jest.fn(),
  composerStore: new TerminalComposerStore(),
  onFontSizeChange: jest.fn(),
  onClose: jest.fn(),
  onStatus: jest.fn(),
};

let renderer: ReactTestRenderer;
const ui = (name: string) =>
  renderer.root.find(node => node.type === (name === 'MessageComposer' ? MockMessageComposer : name));
const button = (label: string) =>
  renderer.root.find(
    node =>
      String(node.type) === 'Button' &&
      node.props.accessibilityLabel === `terminal.${label}`,
  );

function emitKeyboard(visible: boolean) {
  act(() => publishKeyboard(visible));
}

function changeAppState(state: import('react-native').AppStateStatus) {
  act(() => {
    AppState.currentState = state;
    for (const listener of mockAppStateListeners) listener(state);
  });
}

function mount(overrides: Partial<Props> = {}) {
  act(() => {
    renderer = create(<TerminalScreen {...props} {...overrides} />, {
      createNodeMock: element => {
        if (element.type === 'TerminalRendererHost') return terminalHandle;
        if (element.type === 'ComposerInput') return mockComposerHandle;
        if (element.type === 'FlashList') return chatListHandle;
        return null;
      },
    });
  });
  act(() => {
    ui('TerminalRendererHost').props.onReady();
  });
  act(() => jest.advanceTimersByTime(100));
  terminalHandle.fit.mockClear();
}

async function press(label: string) {
  await act(async () => button(label).props.onPress());
}

// Check the rendered ancestors before dispatching callbacks: invoking a callback
// alone would still pass when a native pointerEvents boundary blocks the gesture.
function expectTouchEnabled(node: ReactTestInstance) {
  expect(node.props.pointerEvents).not.toBe('box-none');
  for (let ancestor: ReactTestInstance | null = node; ancestor; ancestor = ancestor.parent) {
    expect(ancestor.props.pointerEvents ?? 'auto').not.toBe('none');
    expect(ancestor.props.pointerEvents ?? 'auto').not.toBe('box-only');
  }
}

function scrollEvent(offset: number) {
  return { nativeEvent: {
    contentOffset: { y: offset },
    contentSize: { height: 1000 },
    layoutMeasurement: { height: 400 },
  } };
}

beforeEach(() => {
  props.composerStore = new TerminalComposerStore();
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockHostStatus.mockReturnValue({ state: 'connected' });
  jest.mocked(useAppGlassEnabled).mockReturnValue(false);
  mockVolumeKeyListeners.clear();
  AppState.currentState = 'active';
  resetKeyboardController();
});

test('chat speech controls are absent from the terminal control bar', () => {
  mount({ chatViewEnabled: true });
  for (const action of ['start', 'stop']) {
    expect(renderer.root.findAllByProps({ accessibilityLabel: `terminal.readAloud.${action}` })).toHaveLength(0);
  }
});

test.each([false, true])('voice chat is available before the first transcript in either view (chat=%s)', async chatViewEnabled => {
  mount({ chatViewEnabled });
  await press('compose');
  expect(ui('MessageComposer').props.voiceChatLabel).toBeUndefined();
  const voiceChatTarget = { agent: 'codex' as const, hostId: 'host', paneId: 'pane', tabId: 'tab', label: 'Codex' };
  act(() => renderer.update(<TerminalScreen {...props} chatViewEnabled={chatViewEnabled} voiceChatTarget={voiceChatTarget} />));
  expect(ui('MessageComposer').props.voiceChatLabel).toBe('terminal.voice.chat');
  act(() => renderer.update(<TerminalScreen {...props} chatViewEnabled={chatViewEnabled}
    voiceChatTarget={{ ...voiceChatTarget, bindingToken: 'live-chat' }} />));
  expect(ui('MessageComposer').props.voiceChatLabel).toBe('terminal.voice.chat');

  act(() => props.composerStore.addAttachment(target.key, {
    id: 1, remotePath: '/remote/image.png', previewUri: null, dispose: () => {},
  }));
  expect(ui('MessageComposer').props.voiceChatLabel).toBeUndefined();
});

test('the voice composer opens the text editor and preserves a draft when it loses focus', async () => {
  const voiceChatTarget = { agent: 'codex' as const, hostId: 'host', paneId: 'pane', tabId: 'tab', label: 'Codex' };
  mount({ chatViewEnabled: true, voiceChatTarget });
  await press('compose');
  act(() => { ui('MessageComposer').props.onVoiceChat(); });
  act(() => { ui('VoiceChatScreen').props.onMinimize(); });
  expect(ui('VoiceChatScreen').props.compactComposer).toBe(true);
  expect(renderer.root.findAllByType(MockMessageComposer)).toHaveLength(0);

  act(() => { ui('VoiceChatScreen').props.onCompose(); });
  expect(ui('VoiceChatScreen').props.compactComposer).toBe(false);
  act(() => { ui('MessageComposer').props.onChangeText('Keep my draft'); });
  act(() => { ui('MessageComposer').props.onBlur(); });
  expect(ui('MessageComposer').props.initialValue).toBe('Keep my draft');
  expect(ui('VoiceChatScreen').props.compactComposer).toBe(false);

  act(() => { ui('MessageComposer').props.onChangeText(''); });
  expect(ui('VoiceChatScreen').props.compactComposer).toBe(true);
  expect(renderer.root.findAllByType(MockMessageComposer)).toHaveLength(0);
});

test('switching to chat hides other terminal keys and retains Escape, Paste, History, and Scan links', () => {
  mount();
  expect(button('ctrlModifier')).toBeDefined();
  expect(button('upKey')).toBeDefined();

  act(() => renderer.update(<TerminalScreen {...props} chatViewEnabled />));
  for (const label of ['enableKeyboard', 'disableKeyboard', 'ctrlModifier', 'tabKey', 'upKey', 'enterKey']) {
    expect(renderer.root.findAllByProps({ accessibilityLabel: `terminal.${label}` })).toHaveLength(0);
  }
  for (const label of ['escapeKey', 'paste', 'history', 'scanLinks']) {
    expect(button(label)).toBeDefined();
  }

  act(() => renderer.update(<TerminalScreen {...props} />));
  expect(button('ctrlModifier')).toBeDefined();
  expect(button('upKey')).toBeDefined();
  expect(button('enableKeyboard')).toBeDefined();
});

describe.each([false, true])('Escape availability (chat=%s)', chatViewEnabled => {
  test.each(['closed', 'open', 'expanded'])('sends Escape with the composer %s without changing its draft', async state => {
    props.composerStore.restore(target.key, {
      text: 'Unsent draft', composeOpen: state !== 'closed', composeExpanded: state === 'expanded',
    });
    mount({ chatViewEnabled });
    const draft = props.composerStore.snapshot(target.key);

    for (const keyboardVisible of [false, true]) {
      emitKeyboard(keyboardVisible);
      const scope = state === 'expanded'
        ? renderer.root.find(node => String(node.type) === 'Modal' && node.props.animationType === 'slide')
        : renderer.root;
      const escape = scope.find(node => String(node.type) === 'Button' && node.props.accessibilityLabel === 'terminal.escapeKey');
      expectTouchEnabled(escape);
      await act(async () => escape.props.onPress());
      expect(terminalHandle.input).toHaveBeenLastCalledWith('\u001b');
      expect(props.composerStore.snapshot(target.key)).toBe(draft);
    }
  });
});

test('shows the reconnecting banner only while viewing the terminal', () => {
  const disconnected = { ...target, session: { ...target.session, status: 'disconnected' as const } };
  const screen = { ...props, activeTarget: disconnected, targets: [disconnected] };
  const banners = () => renderer.root.findAllByProps({ children: 'terminal.reconnecting' });

  mount({ ...screen, chatViewEnabled: true });
  expect(banners()).toHaveLength(0);
  act(() => renderer.update(<TerminalScreen {...screen} />));
  expect(banners()).toHaveLength(1);
  act(() => renderer.update(<TerminalScreen {...screen} visible={false} />));
  expect(banners()).toHaveLength(0);
});

test('removes the latency banner when RTT recovers even while warning state is latched', () => {
  const warningProps = { ...props, latencyWarningActive: true };
  const banners = () => renderer.root.findAllByProps({
    accessibilityLabel: 'terminal.highLatencyA11y',
  });
  mount({ latencyWarningActive: true, latencyMs: 240 });
  expect(banners()).toHaveLength(1);

  for (const latencyMs of [7, 8]) {
    act(() => renderer.update(<TerminalScreen {...warningProps} latencyMs={latencyMs} />));
    expect(banners()).toHaveLength(0);
  }

  act(() => renderer.update(<TerminalScreen {...warningProps} latencyMs={230} />));
  expect(banners()).toHaveLength(1);
});

test('latency and transcript notices stack without changing chat content insets', () => {
  const state = { sessionId: 'chat-1', status: 'stale' as const, error: 'Rebinding remote transcript', transcript: emptyTranscript('chat-1') };
  const renderViewportOverlay = jest.fn<ReactNode, Parameters<NonNullable<Props['renderViewportOverlay']>>>((contentInsets, latestButtonBottom) => (
    <AgentChatView agent="codex" agentStatus="idle" state={state} contentInsets={contentInsets}
      latestButtonBottom={latestButtonBottom} onOpenFile={jest.fn()} />
  ));
  const warningProps = { ...props, chatViewEnabled: true, renderViewportOverlay, latencyWarningActive: true, latencyMs: 240 };
  mount(warningProps);
  const retry = () => renderer.root.find(node => String(node.type) === 'View' && node.props.testID === 'chat-transcript-notice');
  const latency = renderer.root.findByProps({ accessibilityLabel: 'terminal.highLatencyA11y' });
  const initialInsets = ui('FlashList').props.scrollIndicatorInsets;
  const initialSpacing = ui('FlashList').props.ListHeaderComponent.props.height;
  const latencyBounds: { top: number; height: number } = latency.props.style;
  expect(latencyBounds.top + latencyBounds.height).toBeLessThanOrEqual(retry().props.style.top);
  expect(retry().props.style.top).toBe(FLOATING_WARNING_BANNER_HEIGHT);

  act(() => { renderer.update(<TerminalScreen {...warningProps} latencyMs={5} />); });
  expect(retry().props.style.top).toBe(0);
  expect(ui('FlashList').props.scrollIndicatorInsets).toEqual(initialInsets);
  expect(ui('FlashList').props.ListHeaderComponent.props.height).toBe(initialSpacing);
});

test('volume keys use the latest terminal action and ignore hidden terminals', () => {
  const fontPreferences = { ...props.preferences, volumeUpAction: 'font-size' as const };
  const scrollPreferences = { ...props.preferences, volumeUpAction: 'scroll' as const };
  mount({ preferences: fontPreferences });

  act(() => { for (const listener of mockVolumeKeyListeners) listener('up'); });
  expect(terminalHandle.changeFontSize).toHaveBeenCalledWith(1);

  act(() => renderer.update(<TerminalScreen {...props} preferences={scrollPreferences} />));
  act(() => { for (const listener of mockVolumeKeyListeners) listener('up'); });
  expect(terminalHandle.scroll).toHaveBeenCalledWith('up', 1);
  expect(terminalHandle.changeFontSize).toHaveBeenCalledTimes(1);

  act(() => renderer.update(<TerminalScreen {...props} visible={false} preferences={scrollPreferences} />));
  act(() => { for (const listener of mockVolumeKeyListeners) listener('up'); });
  expect(terminalHandle.scroll).toHaveBeenCalledTimes(1);
});

test('terminal keys and modifier locking give selection feedback while composer typing stays quiet', async () => {
  mount();

  await press('upKey');
  expect(props.onControlUse).toHaveBeenLastCalledWith('up');
  expect(Haptics.selectionAsync).toHaveBeenCalledTimes(1);

  await press('ctrlModifier');
  expect(props.onControlUse).toHaveBeenLastCalledWith('ctrl');
  expect(Haptics.selectionAsync).toHaveBeenCalledTimes(2);

  act(() => { button('ctrlModifier').props.onLongPress(); });
  expect(Haptics.selectionAsync).toHaveBeenCalledTimes(3);

  await press('compose');
  act(() => { ui('MessageComposer').props.onChangeText('hello'); });
  expect(Haptics.selectionAsync).toHaveBeenCalledTimes(3);
});

test('the terminal Paste control does nothing when the clipboard has no text', async () => {
  jest.mocked(Clipboard.getString).mockResolvedValueOnce('');
  mount();
  await press('paste');
  expect(terminalHandle.paste).not.toHaveBeenCalled();
  expect(props.onHistoryEntry).not.toHaveBeenCalled();
});

test('the terminal Paste control preserves deliberately copied null text', async () => {
  jest.mocked(Clipboard.getString).mockResolvedValueOnce('null');
  mount();
  await press('paste');
  expect(terminalHandle.paste).toHaveBeenCalledWith('null');
  expect(props.onHistoryEntry).toHaveBeenCalledWith('null');
});

test.each([false, true])('Paste inserts into the open composer without sending (chat=%s)', async chatViewEnabled => {
  jest.mocked(Clipboard.getString).mockResolvedValueOnce('copied text');
  mount({ chatViewEnabled });
  await press('compose');
  act(() => { ui('MessageComposer').props.onChangeText('Draft: '); });

  await press('paste');

  expect(props.composerStore.snapshot(target.key)).toMatchObject({ text: 'Draft: copied text', queue: [] });
  expect(mockComposerHandle.setNativeProps).toHaveBeenLastCalledWith({ text: 'Draft: copied text' });
  expect(mockComposerHandle.setSelection).toHaveBeenLastCalledWith(18, 18);
  expect(terminalHandle.paste).not.toHaveBeenCalled();
  expect(terminalHandle.submitPastes).not.toHaveBeenCalled();
  expect(props.onHistoryEntry).not.toHaveBeenCalled();
});

test.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])('completes an agent slash command and leaves it editable (chat=%s, expanded=%s)', async (chatViewEnabled, expanded) => {
  mount({ chatViewEnabled, composerAgent: 'opencode' });
  await press('compose');
  if (expanded) await act(async () => ui('MessageComposer').props.actions.onExpand());
  const input = ui(expanded ? 'ComposerInput' : 'MessageComposer');
  function type(draft: string) {
    act(() => { input.props.onChangeText(draft); });
  }
  const matches = () => renderer.root.findAll(node => String(node.type) === 'Button'
    && node.props.accessibilityLabel?.startsWith('/'));

  type('/');
  expect(matches().length).toBeGreaterThan(1);
  type('/Mo');
  expect(matches().map(node => node.props.accessibilityLabel)).toEqual(['/models']);
  act(() => { matches()[0].props.onPress(); });
  expect(matches()).toHaveLength(0);
  expect(mockComposerHandle.setNativeProps).toHaveBeenLastCalledWith({ text: '/models ' });
  expect(mockComposerHandle.setSelection).toHaveBeenLastCalledWith(8, 8);
  expect(props.composerStore.snapshot(target.key)).toMatchObject({ text: '/models ', queue: [] });
  expect(terminalHandle.submitPastes).not.toHaveBeenCalled();

  for (const draft of ['/models argument', 'try /mo', '/unknown', '/mo\n']) {
    type(draft);
    expect(matches()).toHaveLength(0);
  }
});

test('a completion tap cannot overwrite a newer draft', async () => {
  mount({ chatViewEnabled: true, composerAgent: 'codex' });
  await press('compose');
  act(() => { ui('MessageComposer').props.onChangeText('/mo'); });
  const select = renderer.root.findByProps({ accessibilityLabel: '/model' }).props.onPress;
  act(() => { ui('MessageComposer').props.onChangeText('/model custom'); });
  act(() => { select(); });
  expect(props.composerStore.snapshot(target.key).text).toBe('/model custom');
});

test('the terminal composer hides agent commands when the pane returns to the shell', async () => {
  mount({ composerAgent: 'codex' });
  await press('compose');
  act(() => { ui('MessageComposer').props.onChangeText('/mo'); });
  expect(renderer.root.findByProps({ accessibilityLabel: '/model' })).toBeDefined();
  act(() => renderer.update(<TerminalScreen {...props} />));
  expect(renderer.root.findAllByProps({ accessibilityLabel: '/model' })).toHaveLength(0);
  expect(props.composerStore.snapshot(target.key).text).toBe('/mo');
});

test('Paste replaces the selected composer text', async () => {
  jest.mocked(Clipboard.getString).mockResolvedValueOnce('new');
  mount();
  await press('compose');
  act(() => {
    ui('MessageComposer').props.onChangeText('Review old code');
    ui('MessageComposer').props.onSelectionChange({ nativeEvent: { selection: { start: 7, end: 10 } } });
  });

  await press('paste');

  expect(props.composerStore.snapshot(target.key).text).toBe('Review new code');
  expect(mockComposerHandle.setSelection).toHaveBeenLastCalledWith(10, 10);
  expect(terminalHandle.paste).not.toHaveBeenCalled();
});

test.each([false, true])('History targets the active input without closing the composer (compose=%s)', async composeOpen => {
  mount({ chatViewEnabled: true, historyEntries: ['previous input'] });
  if (composeOpen) {
    await press('compose');
    act(() => { ui('MessageComposer').props.onChangeText('Draft: '); });
  }

  await press('history');
  expect(props.composerStore.snapshot(target.key).composeOpen).toBe(composeOpen);
  await press('useHistoryEntry');

  expect(button('history').props.accessibilityState.expanded).toBe(false);
  if (composeOpen) {
    expect(props.composerStore.snapshot(target.key)).toMatchObject({ text: 'Draft: previous input', composeOpen: true, queue: [] });
    expect(mockComposerHandle.setNativeProps).toHaveBeenLastCalledWith({ text: 'Draft: previous input' });
    expect(terminalHandle.paste).not.toHaveBeenCalled();
    expect(props.onHistoryEntry).not.toHaveBeenCalled();
  } else {
    expect(terminalHandle.paste).toHaveBeenCalledWith('previous input');
    expect(props.onHistoryEntry).toHaveBeenCalledWith('previous input');
  }
  expect(terminalHandle.submitPastes).not.toHaveBeenCalled();
});

test('a pending clipboard paste cannot follow a pane switch', async () => {
  let resolve!: (value: string) => void;
  jest.mocked(Clipboard.getString).mockReturnValueOnce(new Promise<string>(accept => { resolve = accept; }));
  const other = { ...target, key: 'target-2', session: { ...target.session, terminalId: 'terminal-2' } };
  const targets = [target, other];
  mount({ targets });
  await press('compose');
  await press('paste');
  act(() => renderer.update(<TerminalScreen {...props} targets={targets} activeTarget={other} />));
  await act(async () => resolve('old clipboard'));

  expect(props.composerStore.snapshot(target.key).text).toBe('');
  expect(props.composerStore.snapshot(other.key).text).toBe('');
  expect(terminalHandle.paste).not.toHaveBeenCalled();
});

test.each([false, true])('a pending paste targets the draft across composer toggles (initially open=%s)', async composeOpen => {
  let resolve!: (value: string) => void;
  jest.mocked(Clipboard.getString).mockReturnValueOnce(new Promise<string>(accept => { resolve = accept; }));
  mount();
  if (composeOpen) await press('compose');
  await press('paste');
  await press('compose');
  await act(async () => resolve('draft only'));

  expect(props.composerStore.snapshot(target.key)).toMatchObject({ text: 'draft only', composeOpen: !composeOpen });
  expect(terminalHandle.paste).not.toHaveBeenCalled();
  expect(props.onHistoryEntry).not.toHaveBeenCalled();
});

test.each([false, true])('composer reports message acceptance in terminal and chat (chat=%s)', async chatViewEnabled => {
  mount({ chatViewEnabled });
  await press('compose');

  act(() => {
    expect(ui('MessageComposer').props.actions.onSend()).toBe(false);
  });
  act(() => { ui('MessageComposer').props.onChangeText('hello'); });
  await act(async () => {
    expect(ui('MessageComposer').props.actions.onSend()).toBe(true);
  });

  expect(terminalHandle.submitPastes).toHaveBeenCalledTimes(1);
  expect(props.composerStore.snapshot(target.key).text).toBe('');
});

test('background voice prompts finish sending while the terminal renderer is paused', async () => {
  const voiceChatTarget = { agent: 'opencode' as const, hostId: 'host-1', paneId: 'pane-1', tabId: 'tab', label: 'OpenCode' };
  mount({ voiceChatTarget });
  await press('compose');
  await act(async () => { ui('MessageComposer').props.onVoiceChat(); });
  terminalHandle.submitPastes.mockImplementation(() => new Promise<void>(() => {}));
  try {
    changeAppState('background');
    const releasedTarget = { ...target, session: { ...target.session, status: 'disconnected' as const } };
    act(() => renderer.update(<TerminalScreen {...props} activeTarget={releasedTarget} targets={[releasedTarget]} voiceChatTarget={voiceChatTarget} />));
    await act(async () => {
      const voice = ui('VoiceChatScreen');
      expect(voice.props.send('First voice prompt')).toBe(true);
      expect(voice.props.send('Second voice prompt')).toBe(true);
    });
    expect(props.composerStore.snapshot(target.key).queue).toHaveLength(0);
    expect(jest.mocked(props.onHistoryEntry).mock.calls.map(([entry]) => entry)).toEqual(['First voice prompt', 'Second voice prompt']);
  } finally {
    terminalHandle.submitPastes.mockImplementation(submitPastes);
  }
});

test('switching tabs preserves the call, sends to its original agent, and restores its orb', async () => {
  const voiceChatTarget = { agent: 'opencode' as const, bindingToken: 'original-chat', hostId: 'host-1', paneId: 'pane-1', tabId: 'tab', label: 'OpenCode' };
  const other = { ...target, key: 'target-2', session: { ...target.session, terminalId: 'terminal-2', paneId: 'pane-2' } };
  const otherVoiceTarget = { ...voiceChatTarget, bindingToken: 'other-chat', paneId: 'pane-2', tabId: 'other-tab' };
  const targets = [target, other];
  mount({ targets, voiceChatTarget });
  await press('compose');
  await act(async () => { ui('MessageComposer').props.onVoiceChat(); });
  const call = ui('VoiceChatScreen');
  act(() => { call.props.onMinimize(); });

  act(() => renderer.update(<TerminalScreen {...props} targets={targets} activeTarget={other} voiceChatTarget={otherVoiceTarget} />));
  expect(ui('VoiceChatScreen')).toBe(call);
  expect(call.props.target).toEqual(voiceChatTarget);
  expect(call.props.visible).toBe(false);
  const submissions = terminalHandle.submitPastes.mock.calls.length;
  await act(async () => { expect(call.props.send('Continue the original conversation')).toBe(true); });
  expect(terminalHandle.submitPastes).toHaveBeenCalledTimes(submissions);
  expect(props.composerStore.snapshot(target.key).queue).toHaveLength(0);
  expect(props.composerStore.snapshot(other.key).queue).toHaveLength(0);
  expect(props.onHistoryEntry).toHaveBeenCalledWith('Continue the original conversation');

  act(() => renderer.update(<TerminalScreen {...props} targets={targets} voiceChatTarget={voiceChatTarget} />));
  expect(ui('VoiceChatScreen')).toBe(call);
  expect(call.props.visible).toBe(true);
  expect(call.props.expanded).toBe(false);
  act(() => { call.props.onExpand(); });
  expect(call.props.expanded).toBe(true);
  act(() => { call.props.onClose(); });
  expect(renderer.root.findAll(node => String(node.type) === 'VoiceChatScreen')).toHaveLength(0);
});

test('the voice transcript survives renderer eviction while closing its tab still ends the call', async () => {
  const voiceChatTarget = { agent: 'codex' as const, hostId: 'host-1', paneId: 'pane-1', tabId: 'tab', label: 'Codex' };
  const other = { ...target, key: 'target-2', session: { ...target.session, terminalId: 'terminal-2', paneId: 'pane-2' } };
  const onResidencyEnd = jest.fn();
  mount({ targets: [target, other], voiceChatTarget, onResidencyEnd });
  await press('compose');
  await act(async () => { ui('MessageComposer').props.onVoiceChat(); });
  act(() => renderer.update(<TerminalScreen {...props} targets={[target, other]} activeTarget={other} onResidencyEnd={onResidencyEnd} />));
  act(() => { ui('TerminalRendererHost').props.onResidencyEnd(target, TerminalResidencyEndReason.Evicted); });
  expect(onResidencyEnd).toHaveBeenCalledWith(target, TerminalResidencyEndReason.Evicted);
  expect(renderer.root.findAll(node => String(node.type) === 'VoiceChatScreen')).toHaveLength(1);
  act(() => { ui('TerminalRendererHost').props.onResidencyEnd(other, TerminalResidencyEndReason.Evicted); });
  expect(onResidencyEnd).toHaveBeenCalledWith(other, TerminalResidencyEndReason.Evicted);

  const send = ui('VoiceChatScreen').props.send;
  act(() => {
    ui('TerminalRendererHost').props.onResidencyEnd(target, TerminalResidencyEndReason.Closed);
    renderer.update(<TerminalScreen {...props} targets={[other]} activeTarget={other} onResidencyEnd={onResidencyEnd} />);
  });
  expect(onResidencyEnd).toHaveBeenCalledWith(target, TerminalResidencyEndReason.Closed);
  expect(renderer.root.findAll(node => String(node.type) === 'VoiceChatScreen')).toHaveLength(0);
  expect(send('Late recognition')).toBe(false);
});

test('starting voice chat in another tab replaces the previous call and its destination', async () => {
  const voiceChatTarget = { agent: 'codex' as const, bindingToken: 'first-chat', hostId: 'host-1', paneId: 'pane-1', tabId: 'tab', label: 'Codex' };
  const other = { ...target, key: 'target-2', session: { ...target.session, terminalId: 'terminal-2', paneId: 'pane-2' } };
  const otherVoiceTarget = { ...voiceChatTarget, bindingToken: 'second-chat', paneId: 'pane-2', tabId: 'other-tab' };
  const targets = [target, other];
  mount({ targets, voiceChatTarget });
  await press('compose');
  await act(async () => { ui('MessageComposer').props.onVoiceChat(); });
  act(() => { ui('VoiceChatScreen').props.onMinimize(); });
  act(() => renderer.update(<TerminalScreen {...props} targets={targets} activeTarget={other} voiceChatTarget={otherVoiceTarget} />));
  await press('compose');
  await act(async () => { ui('MessageComposer').props.onVoiceChat(); });
  expect(renderer.root.findAll(node => String(node.type) === 'VoiceChatScreen')).toHaveLength(1);
  expect(ui('VoiceChatScreen').props.target).toEqual(otherVoiceTarget);
  expect(ui('VoiceChatScreen').props.visible).toBe(true);
  expect(ui('VoiceChatScreen').props.expanded).toBe(true);
  await act(async () => { expect(ui('VoiceChatScreen').props.send('Talk to the second agent')).toBe(true); });
  expect(terminalHandle.submitPastes).toHaveBeenLastCalledWith(other, ['Talk to the second agent'], true, expect.anything());
  act(() => renderer.update(<TerminalScreen {...props} targets={targets} voiceChatTarget={voiceChatTarget} />));
  expect(ui('VoiceChatScreen').props.target).toEqual(otherVoiceTarget);
  expect(ui('VoiceChatScreen').props.visible).toBe(false);
});

test('batched native edits submit the latest text and keep the next draft', async () => {
  mount();
  await press('compose');
  const input = ui('MessageComposer').props;
  act(() => {
    input.onChangeText('first edit');
    input.onChangeText('latest edit');
    expect(input.actions.onSend()).toBe(true);
    input.onChangeText('next draft');
  });
  await act(async () => {});

  expect(terminalHandle.submitPastes).toHaveBeenCalledWith(target, ['latest edit'], true, expect.objectContaining({ dispatch: expect.any(Function) }));
  expect(ui('MessageComposer').props.initialValue).toBe('next draft');
  expect(props.composerStore.snapshot(target.key)).toMatchObject({ text: 'next draft', queue: [] });
});

test('a remount preserves unsent messages and rejects the old renderer permit', async () => {
  let oldPermit!: TerminalSubmissionPermitLike;
  let finishOld!: () => void;
  let finishNew!: () => void;
  terminalHandle.submitPastes
    .mockImplementationOnce(async (_target, _parts, _first, permit) => {
      oldPermit = permit;
      await new Promise<void>(resolve => { finishOld = resolve; });
      await permit.dispatch(['old screen']);
    })
    .mockImplementationOnce(async (_target, parts, _first, permit) => {
      await new Promise<void>(resolve => { finishNew = resolve; });
      await permit.dispatch([...parts]);
    });
  mount();
  await press('compose');
  act(() => {
    ui('MessageComposer').props.onChangeText('old screen');
    ui('MessageComposer').props.actions.onSend();
  });
  await act(async () => {});
  act(() => renderer.unmount());
  mount();
  act(() => {
    ui('MessageComposer').props.onChangeText('new screen');
    ui('MessageComposer').props.actions.onSend();
  });

  await act(async () => finishOld());

  expect(terminalHandle.submitPastes).toHaveBeenCalledTimes(2);
  expect(() => oldPermit.checkActive()).toThrow();
  expect(props.composerStore.snapshot(target.key).queue.map(message => message.text)).toEqual(['old screen', 'new screen']);
  await act(async () => finishNew());
  expect(props.composerStore.snapshot(target.key).queue).toEqual([]);
  expect(jest.mocked(props.onHistoryEntry).mock.calls.map(([entry]) => entry)).toEqual(['old screen', 'new screen']);
});

test('a scrollbar drag sees native scroll updates from the same event batch', () => {
  const scrollTarget = {
    ...target,
    client: { terminal: { scrollTerminal: jest.fn(async () => '') } },
    scroll: { offset_from_bottom: 0, max_offset_from_bottom: 100, viewport_rows: 24 },
  } as unknown as Props['targets'][number];
  mount({ activeTarget: scrollTarget, targets: [scrollTarget] });
  const terminal = ui('TerminalRendererHost');
  const scrollbar = ui('OverlayScrollbar');

  act(() => {
    terminal.props.onScroll(scrollTarget, 'up', 10);
    scrollbar.props.onDragStart({ trackHeight: 400, thumbHeight: 80 });
    scrollbar.props.onDrag({ dy: -32, trackHeight: 400, thumbHeight: 80 });
    scrollbar.props.onDragEnd();
  });

  // Ten rows of scrolling plus ten rows of dragging leave 80 of 124 rows above.
  expect(ui('OverlayScrollbar').props.topPercent).toBeCloseTo(80 / 124 * 100);
});

test('draft text stays with its tab across switches and screen remounts', async () => {
  const other = { ...target, key: 'target-2', session: { ...target.session, terminalId: 'terminal-2' } };
  const targets = [target, other];
  mount({ targets });
  await press('compose');
  act(() => { ui('MessageComposer').props.onChangeText('first tab'); });
  act(() => renderer.update(<TerminalScreen {...props} targets={targets} activeTarget={other} />));
  await press('compose');
  expect(ui('MessageComposer').props.initialValue).toBe('');
  act(() => { ui('MessageComposer').props.onChangeText('second tab'); });
  act(() => renderer.update(<TerminalScreen {...props} targets={targets} activeTarget={target} />));
  expect(ui('MessageComposer').props.initialValue).toBe('first tab');

  act(() => renderer.unmount());
  mount({ targets });
  expect(ui('MessageComposer').props.initialValue).toBe('first tab');
  expect(props.composerStore.snapshot(other.key).text).toBe('second tab');
});

describe.each(['android', 'ios'] as const)('browser foreground on %s', platform => {
  beforeEach(() => { Platform.OS = platform; });
  afterEach(async () => {
    act(() => renderer.unmount());
    await act(async () => {
      await Promise.all([...browserRegistry.entries.keys()].map(id => browserRegistry.close(id)));
    });
    Platform.OS = 'android';
  });

  test.each([
    { expanded: false, chatViewEnabled: false },
    { expanded: true, chatViewEnabled: false },
    { expanded: false, chatViewEnabled: true },
    { expanded: true, chatViewEnabled: true },
  ])('suspends and restores the draft without focus (expanded=$expanded, chat=$chatViewEnabled)', async ({ expanded, chatViewEnabled }) => {
    mockHostStatus.mockReturnValue({ state: 'disconnected' });
    mount({ chatViewEnabled });
    await press('compose');
    act(() => {
      ui('MessageComposer').props.onChangeText('queued text');
      ui('MessageComposer').props.actions.onSend();
      ui('MessageComposer').props.onChangeText('unsent draft');
      props.composerStore.addAttachment(target.key, {
        id: 1, remotePath: '/remote/image.png', previewUri: 'file:///image.png', dispose: jest.fn(),
      });
    });
    if (expanded) act(() => { ui('MessageComposer').props.actions.onExpand(); });
    const input = ui(expanded ? 'ComposerInput' : 'MessageComposer');
    const staleFocus = input.props.onFocus;
    const staleModalShow = expanded ? ui('GlassOverlayHost').parent!.props.onShow : undefined;
    if (expanded) act(() => { staleModalShow(); });
    const draft = props.composerStore.snapshot(target.key);
    const cancelPaste = jest.fn();
    act(() => { props.composerStore.beginImagePaste(target.key, cancelPaste); });
    const pendingDraft = props.composerStore.snapshot(target.key);
    mockComposerHandle.focus.mockClear();
    terminalHandle.focus.mockClear();
    jest.mocked(Keyboard.dismiss).mockClear();

    // The toolbar uses this same registry, including the phone-local browser.
    await act(async () => { await browserRegistry.openLocal(); });
    expect(renderer.root.findAllByType(MockMessageComposer)).toHaveLength(0);
    expect(renderer.root.findAll(node => String(node.type) === 'ComposerInput')).toHaveLength(0);
    expect(renderer.root.findAll(node => String(node.type) === 'Modal' && node.props.visible)).toHaveLength(0);
    const controls = renderer.root.findByProps({ testID: 'terminal-control-bar' });
    expect(controls.parent!.props.pointerEvents).toBe('none');
    expect(controls.parent!.props.accessibilityElementsHidden).toBe(true);
    // A browser input can show the shared IME while late terminal scroll events
    // are still arriving. Those events must not dismiss the browser keyboard.
    emitKeyboard(true);
    act(() => { ui('TerminalRendererHost').props.onScrollActivity(target, true); });
    act(() => { staleFocus(); staleModalShow?.(); jest.advanceTimersByTime(1100); });
    expect(Keyboard.dismiss).not.toHaveBeenCalled();
    expect(mockComposerHandle.focus).not.toHaveBeenCalled();
    expect(terminalHandle.focus).not.toHaveBeenCalled();
    expect(props.composerStore.snapshot(target.key)).toBe(pendingDraft);

    act(() => { browserRegistry.hide(); });
    const restored = ui(expanded ? 'ComposerInput' : 'MessageComposer');
    expect(restored.props.initialValue).toBe('unsent draft');
    expect(restored.props.autoFocus).toBe(false);
    if (expanded) act(() => { ui('GlassOverlayHost').parent!.props.onShow(); });
    act(() => jest.advanceTimersByTime(1100));
    expect(props.composerStore.snapshot(target.key)).toBe(pendingDraft);
    expect(pendingDraft).toMatchObject({ composeOpen: true, composeExpanded: expanded, queue: draft.queue, attachments: draft.attachments });
    expect(cancelPaste).not.toHaveBeenCalled();
    expect(draft.attachments[0].dispose).not.toHaveBeenCalled();
    expect(terminalHandle.submitPastes).not.toHaveBeenCalled();
    expect(mockComposerHandle.focus).not.toHaveBeenCalled();
    expect(terminalHandle.focus).not.toHaveBeenCalled();

    // The restored input still accepts an explicit tap/focus.
    act(() => { restored.props.onFocus(); });
    expect(ui(expanded ? 'ComposerInput' : 'MessageComposer').props.autoFocus).toBe(!chatViewEnabled);
    expect(ui(expanded ? 'ComposerInput' : 'MessageComposer').props.showSoftInputOnFocus).toBe(true);
  });

  test('switching panes while browsing preserves independent presentations and the browser keyboard', async () => {
    const other = { ...target, key: 'target-2', session: { ...target.session, terminalId: 'terminal-2' } };
    const targets = [target, other];
    const select = (activeTarget: Props['activeTarget']) => {
      act(() => renderer.update(<TerminalScreen {...props} targets={targets} activeTarget={activeTarget} />));
    };
    mount({ targets });
    await press('compose');
    act(() => { ui('MessageComposer').props.onChangeText('first pane'); ui('MessageComposer').props.actions.onExpand(); });
    await act(async () => { await browserRegistry.openLocal(); });
    jest.mocked(Keyboard.dismiss).mockClear();
    mockComposerHandle.focus.mockClear();
    select(other);
    // A draft arriving from another app-wide flow must stay suspended too.
    act(() => props.composerStore.restore(other.key, { text: 'second pane', composeOpen: true, composeExpanded: false }));
    select(target);
    act(() => jest.advanceTimersByTime(1100));
    expect(renderer.root.findAllByType(MockMessageComposer)).toHaveLength(0);
    expect(renderer.root.findAll(node => String(node.type) === 'ComposerInput')).toHaveLength(0);
    expect(Keyboard.dismiss).not.toHaveBeenCalled();
    expect(mockComposerHandle.focus).not.toHaveBeenCalled();

    act(() => browserRegistry.hide());
    expect(ui('ComposerInput').props.initialValue).toBe('first pane');
    expect(ui('ComposerInput').props.autoFocus).toBe(false);
    select(other);
    expect(ui('MessageComposer').props.initialValue).toBe('second pane');
    expect(ui('MessageComposer').props.autoFocus).toBe(false);
  });

  test('agent links and reopening an agent browser suspend the voice composer and its modal', async () => {
    const voiceChatTarget = { agent: 'codex' as const, hostId: 'host', paneId: 'pane', tabId: 'tab', label: 'Codex' };
    mount({ chatViewEnabled: true, voiceChatTarget });
    await press('compose');
    act(() => { ui('MessageComposer').props.onVoiceChat(); });
    expect(ui('VoiceChatScreen').props.visible).toBe(true);
    expect(ui('VoiceChatScreen').props.expanded).toBe(true);

    const identity = { runtimeId: 'host', sessionId: 'agent-browser', paneId: 'pane', terminalId: 'terminal-1' };
    const entry = browserRegistry.ensure(identity, {
      startWebPreview: jest.fn(), stopPreview: jest.fn(),
    });
    // Reuse a page as the agent-link picker does, without needing a native WebView.
    const tab = entry.controller.tab();
    entry.controller.navigation(tab.id, { url: 'https://example.test/', title: 'Example', canGoBack: false, canGoForward: false });
    await act(async () => { await browserRegistry.openLink(identity.sessionId, tab.url); });
    expect(ui('VoiceChatScreen').props.visible).toBe(false);
    act(() => browserRegistry.hide());
    expect(ui('VoiceChatScreen').props.visible).toBe(true);

    act(() => browserRegistry.open(identity.sessionId));
    expect(ui('VoiceChatScreen').props.visible).toBe(false);
    act(() => browserRegistry.hide());
    expect(ui('VoiceChatScreen').props.visible).toBe(true);
    expect(ui('VoiceChatScreen').props.expanded).toBe(true);
  });
});

describe('per-pane composer toggles', () => {
  const other = { ...target, key: 'target-2', session: { ...target.session, terminalId: 'terminal-2' } };
  const hostTab = { ...target, key: 'host-2-target-1', hostSessionId: 'host-2' };
  const targets = [target, other, hostTab];
  const select = (next: Props['activeTarget']) => {
    act(() => renderer.update(<TerminalScreen {...props} targets={targets} activeTarget={next} />));
  };

  test.each([other, hostTab])('restores independent open, closed, and expanded states for $key', async next => {
    mount({ targets });
    await press('compose');
    await act(async () => ui('MessageComposer').props.actions.onExpand());

    select(next);
    expect(button('compose').props.accessibilityState.selected).toBe(false);
    expect(props.composerStore.snapshot(next.key)).toMatchObject({ composeOpen: false, composeExpanded: false });
    await press('compose');
    expect(ui('MessageComposer').props.autoFocus).toBe(true);

    mockComposerHandle.focus.mockClear();
    terminalHandle.focus.mockClear();
    select(target);
    expect(ui('ComposerInput').props.autoFocus).toBe(false);
    expect(ui('ComposerInput').props.showSoftInputOnFocus).toBe(true);
    act(() => { ui('GlassOverlayHost').parent!.props.onShow(); });
    act(() => jest.advanceTimersByTime(100));
    expect(mockComposerHandle.focus).not.toHaveBeenCalled();
    expect(terminalHandle.focus).not.toHaveBeenCalled();

    select(next);
    expect(ui('MessageComposer').props.autoFocus).toBe(false);
    expect(props.composerStore.snapshot(next.key)).toMatchObject({ composeOpen: true, composeExpanded: false });
    await press('compose');
    select(target);
    expect(ui('ComposerInput').props.autoFocus).toBe(false);
    await press('collapseComposer');
    expect(ui('MessageComposer').props.autoFocus).toBe(false);
    select(next);
    expect(button('compose').props.accessibilityState.selected).toBe(false);
    select(target);
    expect(ui('MessageComposer').props.autoFocus).toBe(false);
    expect(props.composerStore.snapshot(target.key)).toMatchObject({ composeOpen: true, composeExpanded: false });
  });

  test.each([false, true])('hiding and remounting preserve the composer without keyboard focus (expanded=%s)', async expanded => {
    mount({ targets });
    await press('compose');
    if (expanded) await act(async () => ui('MessageComposer').props.actions.onExpand());
    act(() => renderer.update(<TerminalScreen {...props} targets={targets} visible={false} />));
    mockComposerHandle.focus.mockClear();
    select(target);
    const inputName = expanded ? 'ComposerInput' : 'MessageComposer';
    expect(ui(inputName).props.autoFocus).toBe(false);
    if (expanded) act(() => { ui('GlassOverlayHost').parent!.props.onShow(); });
    act(() => jest.advanceTimersByTime(100));
    expect(mockComposerHandle.focus).not.toHaveBeenCalled();
    act(() => renderer.unmount());
    mount({ targets });
    expect(ui(inputName).props.autoFocus).toBe(false);
    expect(props.composerStore.snapshot(target.key)).toMatchObject({ composeOpen: true, composeExpanded: expanded });
    expect(mockComposerHandle.focus).not.toHaveBeenCalled();
  });

  test.each([false, true])('late disk restoration updates the native draft without opening the keyboard (expanded=%s)', async expanded => {
    mount({ targets });
    await press('compose');
    mockComposerHandle.focus.mockClear();
    act(() => props.composerStore.restore(target.key, { text: 'restored from disk', composeOpen: true, composeExpanded: expanded }));
    const input = ui(expanded ? 'ComposerInput' : 'MessageComposer');
    expect(input.props.initialValue).toBe('restored from disk');
    expect(input.props.autoFocus).toBe(false);
    expect(input.props.showSoftInputOnFocus).toBe(true);
    if (expanded) act(() => { ui('GlassOverlayHost').parent!.props.onShow(); });
    act(() => jest.advanceTimersByTime(100));
    expect(mockComposerHandle.focus).not.toHaveBeenCalled();
  });


  test.each(['compose', 'find'])('a stale %s close cannot change another pane or a later visit', async action => {
    mount({ targets });
    await press('compose');
    select(other);
    await press('compose');
    emitKeyboard(true);
    await press(action);
    // Return to the same key before the old keyboard-hide wait completes.
    select(target);
    select(other);
    mockComposerHandle.focus.mockClear();
    await act(async () => emitKeyboard(false));
    act(() => jest.advanceTimersByTime(1100));
    expect(button('compose').props.accessibilityState.selected).toBe(true);
    expect(button('history').props.accessibilityState.expanded).toBe(false);
    expect(button('find').props.accessibilityState.selected).toBe(false);
    expect(ui('MessageComposer').props.autoFocus).toBe(false);
    expect(props.composerStore.snapshot(target.key).composeOpen).toBe(true);
    expect(mockComposerHandle.focus).not.toHaveBeenCalled();
  });


  test('delayed collapse and keyboard focus callbacks cannot focus the next pane', async () => {
    mount({ targets });
    await press('compose');
    select(other);
    await press('compose');
    await act(async () => ui('MessageComposer').props.actions.onExpand());
    act(() => { ui('GlassOverlayHost').parent!.props.onShow(); });
    await press('collapseComposer');
    await press('disableKeyboard');
    await press('enableKeyboard');
    select(target);
    mockComposerHandle.focus.mockClear();
    terminalHandle.focus.mockClear();
    act(() => jest.advanceTimersByTime(1100));
    expect(ui('MessageComposer').props.autoFocus).toBe(false);
    expect(mockComposerHandle.focus).not.toHaveBeenCalled();
    expect(terminalHandle.focus).not.toHaveBeenCalled();
  });
});

test('unqueue restores text and attachments into the current draft', async () => {
  mockHostStatus.mockReturnValue({ state: 'disconnected' });
  const offline = { ...target, session: { ...target.session, status: 'disconnected' as const } };
  const dispose = jest.fn();
  props.composerStore.setText(target.key, 'queued text');
  props.composerStore.addAttachment(target.key, { id: 1, remotePath: '/remote/file', previewUri: null, dispose });
  mount({ activeTarget: offline, targets: [offline] });
  await press('compose');
  act(() => { expect(ui('MessageComposer').props.actions.onSend()).toBe(true); });
  expect(terminalHandle.submitPastes).not.toHaveBeenCalled();
  expect(props.composerStore.snapshot(target.key)).toMatchObject({ text: '', attachments: [], queue: [expect.anything()] });
  act(() => { ui('MessageComposer').props.onChangeText('new draft'); });

  await press('unqueue');

  expect(ui('MessageComposer').props.initialValue).toBe('queued text\nnew draft');
  expect(mockComposerHandle.setNativeProps).toHaveBeenLastCalledWith({ text: 'queued text\nnew draft' });
  expect(props.composerStore.snapshot(target.key)).toMatchObject({ queue: [], attachments: [expect.objectContaining({ remotePath: '/remote/file' })] });
  expect(dispose).not.toHaveBeenCalled();
  await press('removeAttachment');
  expect(props.composerStore.snapshot(target.key).attachments).toEqual([]);
  expect(dispose).toHaveBeenCalledTimes(1);
});

test.each([
  { chatViewEnabled: false, expanded: false },
  { chatViewEnabled: true, expanded: false },
  { chatViewEnabled: false, expanded: true },
  { chatViewEnabled: true, expanded: true },
])('sending dictated text clears the native draft (chat=$chatViewEnabled, expanded=$expanded)', async ({ chatViewEnabled, expanded }) => {
  const dictatedText = 'Please fix the composer';
  // Fabric retains setNativeProps separately from the visible text cleared by
  // TextInput.clear(). Layout updates can reapply those retained text props.
  const nativeProps = { text: '' };
  const start = jest.spyOn(composerSpeechInput, 'start').mockImplementation(async request => {
    request.append(dictatedText);
  });
  mockComposerHandle.setNativeProps.mockImplementation((next: { text: string }) => {
    Object.assign(nativeProps, next);
  });
  try {
    mount({ chatViewEnabled });
    await press('compose');
    if (expanded) act(() => { ui('MessageComposer').props.actions.onExpand(); });
    const composer = () => ui(expanded ? 'ComposerInput' : 'MessageComposer');
    await act(async () => {
      if (expanded) ui('ComposerVoiceButton').props.onPress();
      else composer().props.actions.onVoiceInput();
    });
    expect(nativeProps.text).toBe(dictatedText);
    expect(props.composerStore.snapshot(target.key).text).toBe(dictatedText);

    if (expanded) await press('sendBufferedInput');
    else await act(async () => { expect(composer().props.actions.onSend()).toBe(true); });

    expect(props.onHistoryEntry).toHaveBeenCalledWith(dictatedText);
    expect(props.composerStore.snapshot(target.key).text).toBe('');
    expect(nativeProps.text).toBe('');
    expect(composer().props.initialValue).toBe('');

    act(() => { composer().props.onChangeText('Next draft'); });
    expect(props.composerStore.snapshot(target.key).text).toBe('Next draft');
  } finally {
    start.mockRestore();
    mockComposerHandle.setNativeProps.mockReset();
  }
});

function pendingImageUpload() {
  let resolve!: (attachment: { remotePath: string; previewUri: string; dispose: () => void }) => void;
  const result = new Promise<{ remotePath: string; previewUri: string; dispose: () => void }>(accept => { resolve = accept; });
  const cancel = jest.fn();
  const dispose = jest.fn();
  jest.mocked(uploadPastedComposerImage).mockReturnValue({ result, cancel });
  return { resolve: () => resolve({ remotePath: '/remote/photo.png', previewUri: 'file:///photo.png', dispose }), cancel, dispose };
}
const pastedImage = { uri: 'file:///clipboard/photo.png', name: 'photo.png', mimeType: 'image/png' };

test.each([false, true])('the composer shows byte progress and cancels just the selected upload (expanded=%s)', async expanded => {
  const upload = pendingImageUpload();
  mount();
  await press('compose');
  if (expanded) act(() => { ui('MessageComposer').props.actions.onExpand(); });
  const input = () => ui(expanded ? 'ComposerInput' : 'MessageComposer');
  act(() => { input().props.onImagePaste(pastedImage); });
  act(() => { input().props.onChangeText('Keep this draft'); });
  const progress = jest.mocked(uploadPastedComposerImage).mock.lastCall?.[2];
  act(() => progress?.({ transferId: 'photo', bytesTransferred: 64, totalBytes: 100, state: 'running', rateCalculating: false }));
  const ring = renderer.root.findByProps({ accessibilityRole: 'progressbar', accessibilityLabel: 'photo.png' });
  expect(ring.props.accessibilityValue.now).toBe(64);
  expect(renderer.root.findAll(node => node.props.children === '64%')).toHaveLength(0);
  act(() => { renderer.root.findByProps({ accessibilityLabel: 'attachments.cancel, photo.png' }).props.onPress(); });
  expect(upload.cancel).toHaveBeenCalledTimes(1);
  await act(async () => upload.resolve());
  expect(upload.dispose).toHaveBeenCalledTimes(1);
  expect(props.composerStore.snapshot(target.key)).toMatchObject({ text: 'Keep this draft', attachments: [] });
});

test.each([false, true])('image paste previews and sends an attachment in terminal and chat (chat=%s)', async chatViewEnabled => {
  const upload = pendingImageUpload();
  mount({ chatViewEnabled });
  await press('compose');
  act(() => { ui('MessageComposer').props.onImagePaste(pastedImage); });
  expect(ui('MessageComposer').props.actions.sendDisabled).toBe(true);
  act(() => { expect(ui('MessageComposer').props.actions.onSend()).toBe(false); });
  expect(terminalHandle.submitPastes).not.toHaveBeenCalled();
  await act(async () => upload.resolve());
  expect(ui('MessageComposer').props.actions.sendDisabled).toBe(false);
  expect(ui('Image').props.source).toEqual({ uri: 'file:///photo.png' });
  await act(async () => { expect(ui('MessageComposer').props.actions.onSend()).toBe(true); });
  expect(terminalHandle.submitPastes).toHaveBeenCalledWith(target, ['/remote/photo.png'], true, expect.objectContaining({ dispatch: expect.any(Function) }));
  expect(upload.dispose).toHaveBeenCalledTimes(1);
});

test('an image pasted before switching chats stays with the original draft', async () => {
  const upload = pendingImageUpload();
  const other = { ...target, key: 'target-2', session: { ...target.session, terminalId: 'terminal-2' } };
  const targets = [target, other];
  mount({ targets });
  await press('compose');
  act(() => { ui('MessageComposer').props.onImagePaste(pastedImage); });
  act(() => renderer.update(<TerminalScreen {...props} targets={targets} activeTarget={other} />));
  await act(async () => upload.resolve());
  await press('compose');
  expect(renderer.root.findAll(node => String(node.type) === 'Image')).toHaveLength(0);
  expect(upload.dispose).not.toHaveBeenCalled();
  act(() => renderer.update(<TerminalScreen {...props} targets={targets} activeTarget={target} />));
  expect(ui('Image').props.source).toEqual({ uri: 'file:///photo.png' });
});

test.each(['remove-target', 'unmount'])('image upload is cancelled on %s and its late preview is discarded', async cleanup => {
  const upload = pendingImageUpload();
  mount();
  await press('compose');
  act(() => { ui('MessageComposer').props.onImagePaste(pastedImage); });
  act(() => {
    if (cleanup === 'unmount') renderer.unmount();
    else renderer.update(<TerminalScreen {...props} activeTarget={null} targets={[]} />);
  });
  expect(upload.cancel).toHaveBeenCalledTimes(1);
  await act(async () => upload.resolve());
  expect(upload.dispose).toHaveBeenCalledTimes(1);
});

test('the expanded composer handles image paste and waits for its upload', async () => {
  const upload = pendingImageUpload();
  mount();
  await press('compose');
  await act(async () => ui('MessageComposer').props.actions.onExpand());
  act(() => { ui('ComposerInput').props.onImagePaste(pastedImage); });
  expect(button('sendBufferedInput').props.disabled).toBe(true);
  await act(async () => upload.resolve());
  expect(button('sendBufferedInput').props.disabled).toBe(false);
  expect(ui('Image').props.source).toEqual({ uri: 'file:///photo.png' });
});

test('attachments use the expanded composer as their blur source and reset to navigation when collapsed', async () => {
  const onRequestAttachment = jest.fn();
  mount({ onRequestAttachment });
  await press('compose');
  act(() => { ui('MessageComposer').props.actions.onAttach(); });
  expect(onRequestAttachment).toHaveBeenLastCalledWith();

  await act(async () => ui('MessageComposer').props.actions.onExpand());
  const capture = ui('GlassOverlayHost');
  const attachButton = capture.find(node => node.props.accessibilityLabel === 'terminal.attach');
  act(() => { attachButton.props.onPress(); });
  expect(onRequestAttachment).toHaveBeenLastCalledWith(capture.props.blurTarget);

  await press('collapseComposer');
  act(() => { ui('MessageComposer').props.actions.onAttach(); });
  expect(onRequestAttachment).toHaveBeenLastCalledWith();
});

test.each(['android', 'ios'] as const)('the expanded composer stays opaque with glass enabled on %s', async platform => {
  Platform.OS = platform;
  jest.mocked(useAppGlassEnabled).mockReturnValue(true);
  mount();
  await press('compose');
  await act(async () => ui('MessageComposer').props.actions.onExpand());
  const modal = ui('GlassOverlayHost').parent!;
  expect(modal.type).toBe('Modal');
  expect(modal.props.transparent).toBe(false);
  expect(modal.props.presentationStyle).toBeUndefined();
  expect(modal.findAll(node => String(node.type) === 'GlassSurface')).toHaveLength(0);
  expect(ui('ComposerInput').parent!.props.className).toContain('bg-terminal-canvas');
  expect(ui('ComposerInput').props.className).toContain('text-terminal-text');

  jest.mocked(useAppGlassEnabled).mockReturnValue(false);
  act(() => renderer.update(<TerminalScreen {...props} />));
  expect(ui('GlassOverlayHost').parent!.props.transparent).toBe(false);

  act(() => renderer.update(<TerminalScreen {...props} visible={false} />));
  expect(renderer.root.findAll(node => String(node.type) === 'ComposerInput')).toHaveLength(0);
});

afterEach(() => {
  act(() => renderer?.unmount());
  jest.clearAllTimers();
  jest.useRealTimers();
});

test('Chat mode covers the terminal while the evicted transcript has no viewport yet', () => {
  mount();
  const onResidencyEnd = jest.fn();
  act(() => renderer.update(<TerminalScreen {...props} chatViewEnabled onResidencyEnd={onResidencyEnd} />));
  const background = renderer.root.find(node => node.props.className === 'absolute inset-0 z-10 bg-background');
  expect(background.props.accessibilityElementsHidden).toBe(true);
  expect(ui('TerminalRendererHost').props.onResidencyEnd).toBe(onResidencyEnd);
  act(() => renderer.update(<TerminalScreen {...props} />));
  expect(renderer.root.findAll(node => node.props.className === 'absolute inset-0 z-10 bg-background')).toHaveLength(0);
});

test('terminal search shares four-result pages, direct selection, and stale-result handling', async () => {
  mount();
  await press('find');
  act(() => { ui('Input').props.onChangeText('needle'); });
  const matches = Array.from({ length: 6 }, (_, index) => ({ before: `${index} `, matched: 'needle', after: '', leading: false, trailing: false }));
  act(() => { ui('TerminalRendererHost').props.onSearchResult({ query: 'needle', caseSensitive: false, regex: false, matches, index: 0, invalid: false, truncated: false }); });
  const results = () => renderer.root.findAll(node => String(node.type) === 'Pressable' && node.props.accessibilityLabel?.startsWith('Result '));
  const searchButton = (label: string) => renderer.root.find(node => String(node.type) === 'Button' && node.props.accessibilityLabel === label);
  expect(results()).toHaveLength(4);
  act(() => { results()[2].props.onPress(); });
  expect(terminalHandle.search).toHaveBeenLastCalledWith('needle', false, false, 0, 2);
  act(() => { searchButton('Next results page').props.onPress(); });
  expect(terminalHandle.search).toHaveBeenLastCalledWith('needle', false, false, 0, 4);
  act(() => { ui('TerminalRendererHost').props.onSearchResult({ query: 'needle', caseSensitive: false, regex: false, matches, index: 4, invalid: false, truncated: false }); });
  expect(results()).toHaveLength(2);
  expect(results()[0].props.accessibilityLabel).toMatch(/^Result 5:/);
  act(() => { searchButton('Match case').props.onPress(); });
  expect(terminalHandle.search).toHaveBeenLastCalledWith('needle', true, false, 0);
  expect(results()).toHaveLength(0);
  expect(searchButton('Next match').props.disabled).toBe(true);
});

test.each(['opencode', 'codex', 'claude'] as const)('bottom rail Find searches %s chat and follows the visible view', async agent => {
  const state = { sessionId: 'chat-1', status: 'stale' as const, transcript: emptyTranscript('chat-1') };
  const renderChat: Props['renderViewportOverlay'] = (contentInsets, latestButtonBottom, search) => (
    <AgentChatView agent={agent} agentStatus="idle" state={state} contentInsets={contentInsets}
      latestButtonBottom={latestButtonBottom} searchOpen={search.open} onCloseSearch={search.onClose}
      onOpenFile={jest.fn()} />
  );
  mount({ chatViewEnabled: true, renderViewportOverlay: renderChat });
  expect(renderer.root.findAll(node => node.props.accessibilityLabel === 'Search conversation')).toHaveLength(0);
  await press('find');
  expect(ui('Input').props.accessibilityLabel).toBe('Search chat');
  expect(button('find').props.accessibilityState.selected).toBe(true);
  act(() => { ui('Input').props.onChangeText('needle'); });
  act(() => jest.advanceTimersByTime(200));
  expect(terminalHandle.search).not.toHaveBeenCalled();

  act(() => { renderer.root.find(node => String(node.type) === 'Button' && node.props.accessibilityLabel === 'Close search').props.onPress(); });
  expect(button('find').props.accessibilityState.selected).toBe(false);
  expect(renderer.root.findAll(node => String(node.type) === 'Input')).toHaveLength(0);
  await press('find');
  await press('find');
  expect(renderer.root.findAll(node => String(node.type) === 'Input')).toHaveLength(0);

  await press('find');
  act(() => renderer.update(<TerminalScreen {...props} renderViewportOverlay={renderChat} />));
  expect(button('find').props.accessibilityState.selected).toBe(false);
  expect(renderer.root.findAll(node => String(node.type) === 'Input')).toHaveLength(0);
  await press('find');
  expect(ui('Input').props.placeholder).toBe('Search terminal');
  act(() => { ui('Input').props.onChangeText('terminal needle'); });
  expect(terminalHandle.search).toHaveBeenLastCalledWith('terminal needle', false, false, 0);
  act(() => renderer.update(<TerminalScreen {...props} chatViewEnabled renderViewportOverlay={renderChat} />));
  expect(button('find').props.accessibilityState.selected).toBe(false);
  await press('find');
  expect(ui('Input').props.accessibilityLabel).toBe('Search chat');
  expect(ui('Input').props.value).toBe('');
});

describe.each(['android', 'ios'] as const)(
  '%s terminal composer keyboard',
  platform => {
    beforeEach(() => {
      Platform.OS = platform;
    });

    test('chat input accepts the keyboard on focus without enabling it or stealing focus on restore', () => {
      props.composerStore.setToggles(target.key, true);
      mount({ chatViewEnabled: true });

      expect(ui('MessageComposer').props.autoFocus).toBe(false);
      expect(ui('MessageComposer').props.showSoftInputOnFocus).toBe(true);
      expect(ui('MessageComposer').props.disableKeyboardShortcuts).toBe(false);
      expect(mockComposerHandle.focus).not.toHaveBeenCalled();
      expect(terminalHandle.setKeyboardEnabled).toHaveBeenLastCalledWith(false);

      changeAppState('background');
      changeAppState('active');
      act(() => jest.advanceTimersByTime(100));
      expect(ui('MessageComposer').props.showSoftInputOnFocus).toBe(true);
      expect(mockComposerHandle.focus).not.toHaveBeenCalled();
    });

    test('chat keyboard dismissal does not reopen or disable the composer keyboard', async () => {
      mount({ chatViewEnabled: true });
      await press('compose');
      act(() => jest.advanceTimersByTime(100));
      expect(mockComposerHandle.focus).toHaveBeenCalled();
      emitKeyboard(true);
      mockComposerHandle.focus.mockClear();
      mockComposerHandle.blur.mockClear();

      emitKeyboard(false);
      act(() => jest.advanceTimersByTime(100));

      expect(mockComposerHandle.blur).toHaveBeenCalled();
      expect(mockComposerHandle.focus).not.toHaveBeenCalled();
      expect(ui('MessageComposer').props.autoFocus).toBe(false);
      expect(ui('MessageComposer').props.showSoftInputOnFocus).toBe(true);
      expect(props.composerStore.snapshot(target.key).composeOpen).toBe(true);

      await act(async () => ui('MessageComposer').props.actions.onExpand());
      expect(ui('ComposerInput').props.showSoftInputOnFocus).toBe(true);
      expect(ui('ComposerInput').props.autoFocus).toBe(false);
    });

    test('blurring chat input cancels a pending focus request', async () => {
      mount({ chatViewEnabled: true });
      await press('compose');
      act(() => { ui('MessageComposer').props.onBlur(); });
      act(() => jest.advanceTimersByTime(100));

      expect(mockComposerHandle.focus).not.toHaveBeenCalled();
      expect(ui('MessageComposer').props.showSoftInputOnFocus).toBe(true);
    });

    test.each([false, true])('blur cancels chat focus during composer size changes (expanded=%s)', async expanded => {
      mount({ chatViewEnabled: true });
      await press('compose');
      await act(async () => ui('MessageComposer').props.actions.onExpand());
      if (expanded) act(() => { ui('GlassOverlayHost').parent!.props.onShow(); });
      else await press('collapseComposer');
      act(() => { ui(expanded ? 'ComposerInput' : 'MessageComposer').props.onBlur(); });
      mockComposerHandle.focus.mockClear();
      act(() => jest.advanceTimersByTime(100));

      expect(mockComposerHandle.focus).not.toHaveBeenCalled();
      expect(ui(expanded ? 'ComposerInput' : 'MessageComposer').props.showSoftInputOnFocus).toBe(true);
    });

    test('expanding chat input transfers focus while the old native input blurs', async () => {
      mount({ chatViewEnabled: true });
      await press('compose');
      const blur = ui('MessageComposer').props.onBlur;
      emitKeyboard(true);
      await act(async () => ui('MessageComposer').props.actions.onExpand());
      act(() => { blur(); });
      mockComposerHandle.isFocused.mockReturnValueOnce(false);
      emitKeyboard(false);
      act(() => { ui('GlassOverlayHost').parent!.props.onShow(); });
      mockComposerHandle.focus.mockClear();
      act(() => jest.advanceTimersByTime(100));

      expect(mockComposerHandle.focus).toHaveBeenCalledTimes(1);
    });

    test('switching to Chat disables direct terminal input and cancels its pending focus', async () => {
      mount();
      await press('enableKeyboard');
      act(() => renderer.update(<TerminalScreen {...props} chatViewEnabled />));
      act(() => jest.advanceTimersByTime(100));

      expect(terminalHandle.setKeyboardEnabled).toHaveBeenLastCalledWith(false);
      expect(terminalHandle.focus).not.toHaveBeenCalled();
    });

    test('chat stays touch-enabled and scrolls before, during, and after composing', async () => {
      mount({
        chatViewEnabled: true,
        renderViewportOverlay: (contentInsets, latestButtonBottom) => <AgentChatView
          agent="codex"
          agentStatus="idle"
          contentInsets={contentInsets}
          latestButtonBottom={latestButtonBottom}
          onOpenFile={jest.fn()}
          state={{ sessionId: 'chat-1', status: 'live', transcript: emptyTranscript('chat-1') }}
        />,
      });
      const list = ui('FlashList');
      expect(list.props.keyboardDismissMode).toBe(platform === 'ios' ? 'interactive' : 'on-drag');
      const chatRoot = renderer.root.findByProps({ testID: 'agent-chat-root' });
      expect(chatRoot.props.pointerEvents).toBe('none');
      act(() => {
        renderer.root.findByProps({ testID: 'agent-chat-viewport' }).props.onLayout({
          nativeEvent: { layout: { height: 400 } },
        });
        list.props.onLayout({ nativeEvent: { layout: { height: 400 } } });
        list.props.onContentSizeChange(400, 1000);
        list.props.onLoad();
      });
      expect(chatRoot.props.pointerEvents).toBe('auto');
      act(() => {
        list.props.onScroll(scrollEvent(600));
      });
      expect(chatRoot.props.pointerEvents).toBe('auto');

      for (const composing of [false, true, false]) {
        if (composing) {
          await press('compose');
          emitKeyboard(true);
          const composer = ui('MessageComposer');
          expectTouchEnabled(composer);
          expect(composer.parent?.parent?.props.pointerEvents).toBe('box-none');
          expect(composer.props.showSoftInputOnFocus).toBe(true);
          expect(terminalHandle.setKeyboardEnabled).toHaveBeenLastCalledWith(false);
        } else if (renderer.root.findAllByType(MockMessageComposer).length) {
          await press('compose');
          await act(async () => emitKeyboard(false));
        }

        expect(ui('FlashList')).toBe(list);
        expectTouchEnabled(list);
        act(() => {
          list.props.onScrollBeginDrag(scrollEvent(600));
          list.props.onScroll(scrollEvent(400));
          list.props.onScrollEndDrag(scrollEvent(400));
          list.props.onMomentumScrollBegin();
          list.props.onScroll(scrollEvent(300));
          list.props.onMomentumScrollEnd(scrollEvent(300));
        });
        const scrollbar = ui('OverlayScrollbar');
        expectTouchEnabled(scrollbar);
        act(() => {
          scrollbar.props.onDragStart({ trackHeight: 400, thumbHeight: 160 });
          scrollbar.props.onDrag({ dy: -40, trackHeight: 400, thumbHeight: 160 });
          scrollbar.props.onDragEnd();
        });
        expect(chatListHandle.scrollToOffset).toHaveBeenLastCalledWith({ offset: 200, animated: false });
        expect(renderer.root.findAll(node => node.props.accessibilityLabel === 'Jump to latest')).toHaveLength(0);
        act(() => { jest.advanceTimersByTime(SCROLL_IDLE_MS); });
        const latest = renderer.root.find(node => node.props.accessibilityLabel === 'Jump to latest');
        expectTouchEnabled(latest);
        act(() => { latest.props.onPress(); });
        expect(chatListHandle.scrollToEnd).toHaveBeenLastCalledWith({ animated: true });
        act(() => { list.props.onScroll(scrollEvent(600)); });
      }
    });

    test.each(['working', 'idle'] as const)('chat %s output control follows native dismissal before React receives the hide', async status => {
      const assistant = {
        id: 'progress', role: 'assistant' as const, diffs: [],
        parts: [{ id: 'summary', type: 'reasoning' as const, text: 'Checking files' }],
      };
      const turn: TranscriptTurn = { id: 'turn-1', status, assistants: [assistant], diffs: [] };
      const state: AgentChatState = {
        sessionId: 'chat-1', status: 'live',
        transcript: { ...emptyTranscript('chat-1'), turns: [turn], messages: [assistant] },
      };
      const renderChat: NonNullable<Props['renderViewportOverlay']> = (contentInsets, latestButtonBottom, _search, animatedBottomInset) => (
        <AgentChatView agent="codex" agentStatus={status} state={state} contentInsets={contentInsets}
          latestButtonBottom={latestButtonBottom} animatedBottomInset={animatedBottomInset} onOpenFile={jest.fn()} />
      );
      const renderViewportOverlay = jest.fn(renderChat);
      const sessionChromeInset = terminalSessionChromeHeight(2);
      mount({ chatViewEnabled: true, sessionChromeInset, renderViewportOverlay });
      await press('compose');
      const measuredComposerHeight = 102;
      act(() => {
        ui('MessageComposer').parent!.props.onLayout({ nativeEvent: { layout: { height: measuredComposerHeight } } });
        renderer.root.findByProps({ testID: 'agent-chat-viewport' }).props.onLayout({ nativeEvent: { layout: { height: 400 } } });
        const list = ui('FlashList');
        list.props.onContentSizeChange(400, 1000);
        list.props.onScroll(scrollEvent(600));
        list.props.onViewableItemsChanged({ viewableItems: [{ item: list.props.data.at(-1), isViewable: true }] });
        list.props.onLoad();
      });
      act(() => {
        const list = ui('FlashList');
        list.props.onScrollBeginDrag(scrollEvent(600));
        list.props.onScroll(scrollEvent(200));
        list.props.onScrollEndDrag(scrollEvent(200));
      });
      act(() => jest.advanceTimersByTime(SCROLL_IDLE_MS));
      const control = status === 'working'
        ? renderer.root.findByProps({ testID: 'chat-pinned-activity' })
        : renderer.root.findByProps({ accessibilityLabel: 'Jump to latest' });
      expectTouchEnabled(control);
      const controlBottom = () => {
        const translation = renderer.root.findByProps({ testID: 'chat-floating-chrome' }).props.style.transform[0].translateY;
        const bottom = status === 'working' ? control.props.style.bottom : control.props.style[0].bottom;
        return bottom - translation;
      };
      const composerTopInset = () => {
        const bottom: number = ui('MessageComposer').parent!.props.style.bottom;
        return bottom + measuredComposerHeight;
      };
      const gap = controlBottom() - composerTopInset();
      expect(gap).toBeGreaterThan(0);
      emitKeyboard(true);
      expect(controlBottom()).toBe(controlBarHeight + keyboardHeight + measuredComposerHeight + gap);
      const renderCount = renderViewportOverlay.mock.calls.length;

      // The JS keyboard snapshot remains open throughout these native frames.
      for (const height of [220, 150, 34, 0]) {
        act(() => moveKeyboard(height));
        expect(controlBottom()).toBe(composerTopInset() + gap);
        expect(renderViewportOverlay).toHaveBeenCalledTimes(renderCount);
      }
      act(() => endKeyboard(false));
      const restingBottom = controlBarHeight + sessionChromeInset + measuredComposerHeight + gap;
      expect(controlBottom()).toBe(restingBottom);
      act(() => commitKeyboardState(false));
      expect(controlBottom()).toBe(restingBottom);
      expectTouchEnabled(control);
    });

    test('terminal scrollback and scrollbar stay interactive while composer owns the keyboard', async () => {
      const scrollTerminal = jest.fn(async () => '');
      const scrollTarget = {
        ...target,
        client: { terminal: { scrollTerminal } },
        scroll: { offset_from_bottom: 0, max_offset_from_bottom: 100, viewport_rows: 24 },
      } as unknown as Props['targets'][number];
      mount({ activeTarget: scrollTarget, targets: [scrollTarget] });
      await press('enableKeyboard');
      await press('compose');
      emitKeyboard(true);
      act(() => jest.advanceTimersByTime(100));
      terminalHandle.focus.mockClear();
      mockComposerHandle.blur.mockClear();
      jest.mocked(Keyboard.dismiss).mockClear();

      const terminal = ui('TerminalRendererHost');
      expectTouchEnabled(terminal);
      const scrollbar = ui('OverlayScrollbar');
      expectTouchEnabled(scrollbar);
      const previousTop = scrollbar.props.topPercent;
      const latestButtons = () => renderer.root.findAll(
        node => node.props.accessibilityLabel === 'Jump to latest terminal output',
      );
      act(() => { terminal.props.onVisualScrollState(scrollTarget, false); });
      expect(latestButtons()).toHaveLength(1);
      act(() => {
        terminal.props.onScrollActivity(scrollTarget, true);
        jest.advanceTimersByTime(SCROLL_IDLE_MS);
      });
      expect(latestButtons()).toHaveLength(0);
      act(() => { terminal.props.onScroll(scrollTarget, 'up', 10); });
      expect(ui('OverlayScrollbar').props.topPercent).toBeLessThan(previousTop);
      act(() => {
        terminal.props.onScrollActivity(scrollTarget, false);
        jest.advanceTimersByTime(SCROLL_IDLE_MS - 1);
      });
      expect(latestButtons()).toHaveLength(0);
      act(() => { jest.advanceTimersByTime(1); });
      expect(latestButtons()).toHaveLength(1);
      act(() => {
        scrollbar.props.onDragStart({ trackHeight: 400, thumbHeight: 80 });
        scrollbar.props.onDrag({ dy: -32, trackHeight: 400, thumbHeight: 80 });
      });
      expect(latestButtons()).toHaveLength(0);
      act(() => {
        scrollbar.props.onDragEnd();
        jest.advanceTimersByTime(SCROLL_IDLE_MS);
      });
      expect(latestButtons()).toHaveLength(1);
      act(() => { terminal.props.onVisualScrollState(scrollTarget, true); });
      expect(latestButtons()).toHaveLength(0);
      expect(scrollTerminal).toHaveBeenCalledWith('terminal-1', 'up', 10);
      expect(terminalHandle.setKeyboardEnabled).toHaveBeenLastCalledWith(false);
      expect(terminalHandle.focus).not.toHaveBeenCalled();
      expect(mockComposerHandle.blur).toHaveBeenCalled();
      expect(Keyboard.dismiss).toHaveBeenCalled();
      expect(props.composerStore.snapshot(scrollTarget.key).keyboardEnabled).toBe(true);

      await press('compose');
      await act(async () => emitKeyboard(false));
      expectTouchEnabled(terminal);
      expectTouchEnabled(ui('OverlayScrollbar'));
      expect(terminalHandle.setKeyboardEnabled).toHaveBeenLastCalledWith(true);
    });

    test.each([false, true])(
      'opening over an already visible IME restores previous keyboard preference %s',
      async previouslyEnabled => {
        mount();
        if (previouslyEnabled) await press('enableKeyboard');
        // The IME may belong to another input while direct terminal input is disabled.
        emitKeyboard(true);
        const subscriptionCount = jest.mocked(Keyboard.addListener).mock.calls
          .length;
        await press('compose');

        const composer = ui('MessageComposer');
        expect(composer.parent?.props.style.bottom).toBe(
          controlBarHeight + keyboardHeight,
        );
        expect(composer.props.autoFocus).toBe(true);
        expect(composer.props.showSoftInputOnFocus).toBe(true);
        // Repeated native geometry must measure the viewport, not translated chrome.
        emitKeyboard(true);
        expect(ui('MessageComposer').parent?.props.style.bottom).toBe(
          controlBarHeight + keyboardHeight,
        );
        expect(ui('TerminalRendererHost').parent?.props.style).toEqual({ transform: [{ translateY: 0 }] });
        expect(Keyboard.addListener).toHaveBeenCalledTimes(subscriptionCount);
        expect(terminalHandle.setKeyboardEnabled).toHaveBeenLastCalledWith(
          false,
        );
        act(() => jest.advanceTimersByTime(40));
        expect(mockComposerHandle.focus).toHaveBeenCalledTimes(
          platform === 'ios' ? 0 : 1,
        );
        act(() => jest.advanceTimersByTime(60));
        expect(mockComposerHandle.focus).toHaveBeenCalledTimes(1);
        expect(terminalHandle.fit).not.toHaveBeenCalled();

        await press('compose');
        // Closing waits for the actual hide before removing the floating composer.
        expect(ui('MessageComposer').parent?.props.style.bottom).toBe(
          controlBarHeight + keyboardHeight,
        );
        await act(async () => emitKeyboard(false));
        expect(
          renderer.root.findAll(
            node => String(node.type) === 'MessageComposer',
          ),
        ).toHaveLength(0);
        expect(
          button(previouslyEnabled ? 'disableKeyboard' : 'enableKeyboard').props
            .accessibilityState.selected,
        ).toBe(previouslyEnabled);
        expect(terminalHandle.setKeyboardEnabled).toHaveBeenLastCalledWith(
          previouslyEnabled,
        );
      },
    );

    test.each([1, 2])('composer hides the %s-pane rail while typing and restores it immediately on dismissal', async paneCount => {
      const sessionChromeInset = terminalSessionChromeHeight(paneCount);
      const onControlBarHeightChange = jest.fn();
      const renderViewportOverlay = jest.fn(() => null);
      mount({ sessionChromeInset, onControlBarHeightChange, renderViewportOverlay });
      await press('compose');
      await press('disableKeyboard');
      expect(ui('MessageComposer').parent?.props.style.bottom).toBe(
        controlBarHeight + sessionChromeInset,
      );
      emitKeyboard(true);
      expect(ui('MessageComposer').parent?.props.style.bottom).toBe(
        controlBarHeight + keyboardHeight,
      );
      expect(onControlBarHeightChange).toHaveBeenLastCalledWith(controlBarHeight);
      await press('enableKeyboard');
      await press('disableKeyboard');
      expect(ui('MessageComposer').parent?.props.style.bottom).toBe(
        controlBarHeight + keyboardHeight,
      );

      const measuredControlHeight = controlBarHeight + 8;
      const measuredComposerHeight = 102;
      act(() => {
        renderer.root.findByProps({ className: 'absolute inset-x-0 bottom-0 z-30' })
          .props.onLayout({ nativeEvent: { layout: { height: measuredControlHeight } } });
        ui('MessageComposer').parent?.props.onLayout({
          nativeEvent: { layout: { height: measuredComposerHeight } },
        });
      });
      expect(ui('MessageComposer').parent?.props.style.bottom).toBe(
        measuredControlHeight + keyboardHeight,
      );
      expect(onControlBarHeightChange).toHaveBeenLastCalledWith(measuredControlHeight);
      expect(renderViewportOverlay).toHaveBeenLastCalledWith(
        { top: 0, bottom: measuredControlHeight + keyboardHeight + measuredComposerHeight },
        expect.any(Number),
        expect.any(Object),
        expect.objectContaining({ value: measuredControlHeight + keyboardHeight + measuredComposerHeight }),
      );

      // Native dismissal frames arrive before the JS keyboardDidHide event.
      act(() => moveKeyboard(0));
      expect(ui('MessageComposer').parent?.props.style.bottom).toBe(
        measuredControlHeight + sessionChromeInset,
      );
      emitKeyboard(false);
      expect(onControlBarHeightChange).toHaveBeenLastCalledWith(measuredControlHeight);
      act(() => jest.advanceTimersByTime(100));
      expect(terminalHandle.fit).not.toHaveBeenCalled();
    });

    test('returning from another app restores composer and controls even when the keyboard hide was missed', async () => {
      const sessionChromeInset = terminalSessionChromeHeight(2);
      mount({ sessionChromeInset });
      await press('compose');
      emitKeyboard(true);
      const controls = () => renderer.root.findByProps({ className: 'absolute inset-x-0 bottom-0 z-30' }).props.style.transform[0].translateY;
      expect(controls()).toBe(-keyboardHeight);
      changeAppState('background');
      expect(mockComposerHandle.blur).toHaveBeenCalled();
      expect(ui('MessageComposer').props.autoFocus).toBe(false);
      expect(ui('MessageComposer').props.showSoftInputOnFocus).toBe(true);
      // No keyboardDidHide arrives while another app owns the window.
      act(() => endKeyboard(true, keyboardOcclusion));
      changeAppState('active');
      expect(ui('MessageComposer').props.autoFocus).toBe(false);
      expect(controls()).toBeCloseTo(0);
      expect(ui('MessageComposer').parent?.props.style.bottom).toBe(controlBarHeight + sessionChromeInset);

      // The stale controller cache must not leave closing the composer waiting
      // for a hide event from a keyboard that is no longer on screen.
      await press('compose');
      expect(renderer.root.findAllByType(MockMessageComposer)).toHaveLength(0);

      await press('compose');
      emitKeyboard(true);
      expect(controls()).toBe(-keyboardHeight);
      expect(ui('MessageComposer').parent?.props.style.bottom).toBe(controlBarHeight + keyboardHeight);
    });

    test('plain terminal scrollback fills the space behind the rail and controls', () => {
      const scrollTarget = {
        ...target,
        scroll: { offset_from_bottom: 0, max_offset_from_bottom: 100, viewport_rows: 40 },
      };
      mount({ activeTarget: scrollTarget, targets: [scrollTarget], sessionChromeInset: terminalSessionChromeHeight(2) });
      const terminal = ui('TerminalRendererHost');
      const canvas = () => terminal.parent!.props.style.transform[0].translateY;

      // A prompt near the bottom used to lift the entire WebView, leaving a
      // blank strip where history should pass behind the floating controls.
      act(() => { terminal.props.onCursorGeometry(scrollTarget, 780, screenHeight); });
      expect(canvas()).toBe(0);
      act(() => { terminal.props.onScroll(scrollTarget, 'up', 4); });
      act(() => { terminal.props.onCursorGeometry(scrollTarget, null, screenHeight); });
      expect(canvas()).toBe(0);
      act(() => { terminal.props.onScroll(scrollTarget, 'down', 4); });
      act(() => { terminal.props.onCursorGeometry(scrollTarget, 780, screenHeight); });
      expect(canvas()).toBe(0);
      expect(terminal.props.visualViewport.geometryBottomInset).toBe(0);
      expect(terminalHandle.fit).not.toHaveBeenCalled();
    });

    test.each([
      ['alternate', 1], ['alternate', 2], ['agent', 1], ['agent', 2],
    ] as const)('dismissal keeps a %s TUI above the %s-pane rail before the JS hide event', async (application, paneCount) => {
      const sessionChromeInset = terminalSessionChromeHeight(paneCount);
      const restingClearance = controlBarHeight + sessionChromeInset;
      const renderViewportOverlay = jest.fn(() => null);
      mount({ sessionChromeInset, renderViewportOverlay, chatControl: application === 'agent' ? {
        accessibilityLabel: 'Open Codex Chat view', active: false, disabled: false, loading: false, onPress: jest.fn(),
      } : undefined });
      if (application === 'alternate') {
        act(() => { ui('TerminalRendererHost').props.onBufferModeChange(target, true); });
      }
      const canvas = (): number => ui('TerminalRendererHost').parent!.props.style.transform[0].translateY;
      const restingInsets = { top: sessionChromeInset / 2, bottom: restingClearance };

      // Cover both an untouched grid and a WebView already pulled to its bottom boundary.
      for (const boundaryReveal of [0, restingClearance]) {
        const inputBottom = 780 - boundaryReveal;
        act(() => { ui('TerminalRendererHost').props.onCursorGeometry(target, inputBottom, screenHeight); });
        const restingOffset = canvas();
        expect(inputBottom + restingOffset).toBeLessThanOrEqual(screenHeight - restingClearance);
        await press('enableKeyboard');
        emitKeyboard(true);
        expect(ui('TerminalRendererHost').props.visualViewport.insets).toEqual(restingInsets);
        await press('disableKeyboard');
        renderViewportOverlay.mockClear();
        let previousBottom = inputBottom + canvas();
        for (const height of [300, 240, 180, 120, 70, 35, 34, 1, 0]) {
          act(() => moveKeyboard(height));
          const nextBottom = inputBottom + canvas();
          expect(nextBottom).toBeGreaterThanOrEqual(previousBottom);
          expect(nextBottom).toBeLessThanOrEqual(screenHeight - restingClearance);
          previousBottom = nextBottom;
        }
        expect(canvas()).toBe(restingOffset);
        expect(renderViewportOverlay).not.toHaveBeenCalled();
        // Neither a delayed hide commit nor the resulting WebView props can move it again.
        act(() => commitKeyboardState(false, keyboardOcclusion));
        expect(canvas()).toBe(restingOffset);
        expect(ui('TerminalRendererHost').props.visualViewport.insets).toEqual(restingInsets);
      }
      expect(terminalHandle.fit).not.toHaveBeenCalled();
    });

    test('toggling the keyboard restores controls and canvas when hidden events retain the IME height', async () => {
      mount();
      const canvas = (): number => ui('TerminalRendererHost').parent!.props.style.transform[0].translateY;
      const controls = (): number => renderer.root.findByProps({ className: 'absolute inset-x-0 bottom-0 z-30' }).props.style.transform[0].translateY;
      act(() => { ui('TerminalRendererHost').props.onCursorGeometry(target, 780, screenHeight); });
      const restingOffset = canvas();
      for (const animationEndReceived of [true, false]) {
        await press('enableKeyboard');
        emitKeyboard(true);
        expect(controls()).toBe(-keyboardHeight);
        expect(780 + canvas() + TERMINAL_CURSOR_CLEARANCE).toBe(screenHeight - keyboardHeight - controlBarHeight);
        await press('disableKeyboard');
        if (animationEndReceived) {
          act(() => endKeyboard(false, keyboardOcclusion));
          expect(controls()).toBeCloseTo(0);
          expect(canvas()).toBe(restingOffset);
        }
        act(() => commitKeyboardState(false, keyboardOcclusion));
        expect(controls()).toBeCloseTo(0);
        expect(canvas()).toBe(restingOffset);
      }
      expect(terminalHandle.fit).not.toHaveBeenCalled();
    });

    test('the direct keyboard shifts the canvas to keep the reported input region visible without fitting', async () => {
      const onControlBarHeightChange = jest.fn();
      mount({ onControlBarHeightChange });
      const terminal = ui('TerminalRendererHost');
      expect(terminal.parent?.props.collapsable).toBe(false);
      await press('enableKeyboard');
      emitKeyboard(true);
      expect(onControlBarHeightChange).toHaveBeenLastCalledWith(controlBarHeight);
      expect(ui('TerminalRendererHost').parent?.props.style).toEqual({ transform: [{ translateY: 0 }] });
      const cursorBottom = 700;
      act(() => { void ui('TerminalRendererHost').props.onCursorGeometry(target, cursorBottom, screenHeight); });
      const cursorShift = cursorBottom + TERMINAL_CURSOR_CLEARANCE
        - (screenHeight - keyboardHeight - controlBarHeight);
      expect(ui('TerminalRendererHost').parent?.props.style).toEqual({
        transform: [{ translateY: -cursorShift }],
      });
      // Repeated show events measure the stationary outer viewport.
      emitKeyboard(true);
      expect(ui('TerminalRendererHost').parent?.props.style).toEqual({
        transform: [{ translateY: -cursorShift }],
      });
      act(() => jest.advanceTimersByTime(100));
      expect(terminalHandle.fit).not.toHaveBeenCalled();
      await press('disableKeyboard');
      expect(ui('TerminalRendererHost').parent?.props.style).toEqual({
        transform: [{ translateY: -cursorShift }],
      });
      emitKeyboard(false);
      expect(ui('TerminalRendererHost').parent?.props.style).toEqual({ transform: [{ translateY: 0 }] });
      expect(onControlBarHeightChange).toHaveBeenLastCalledWith(controlBarHeight);
      act(() => jest.advanceTimersByTime(100));
      expect(ui('TerminalRendererHost')).toBe(terminal);
      expect(terminalHandle.fit).not.toHaveBeenCalled();
      act(() => renderer.update(<TerminalScreen {...props} visible={false} />));
    });

    test('jump to latest stays just above the controls as the keyboard and terminal canvas move', async () => {
      const sessionChromeInset = terminalSessionChromeHeight(2);
      mount({ sessionChromeInset });
      const terminal = ui('TerminalRendererHost');
      const latest = renderer.root.findByProps({ accessibilityLabel: 'Jump to latest terminal output' });
      const latestBottom = () => {
        const buttonBottom: number = latest.props.style[0]?.bottom ?? 0;
        const parentStyle: { bottom?: number; transform?: [{ translateY: number }] } = latest.parent!.props.style;
        return buttonBottom + (parentStyle.bottom ?? 0) - (parentStyle.transform?.[0].translateY ?? 0);
      };
      const restingBottom = controlBarHeight + sessionChromeInset + TERMINAL_FLOATING_ACTION_GAP;
      const keyboardBottom = controlBarHeight + keyboardHeight + TERMINAL_FLOATING_ACTION_GAP;
      expect(latestBottom()).toBe(restingBottom);

      await press('enableKeyboard');
      emitKeyboard(true);
      expect(latestBottom()).toBe(keyboardBottom);
      act(() => { terminal.props.onCursorGeometry(target, 780, screenHeight); });
      expect(terminal.parent!.props.style.transform[0].translateY).toBeLessThan(0);
      expect(latestBottom()).toBe(keyboardBottom);
      act(() => { terminal.props.onCursorGeometry(target, null, screenHeight); });
      expect(latestBottom()).toBe(keyboardBottom);

      const intermediateHeight = 150;
      act(() => moveKeyboard(intermediateHeight));
      expect(latestBottom()).toBe(keyboardBottom - (keyboardOcclusion - intermediateHeight));
      act(() => endKeyboard(false));
      expect(latestBottom()).toBe(restingBottom);
      act(() => commitKeyboardState(false));
      expect(latestBottom()).toBe(restingBottom);
      expectTouchEnabled(latest);
    });
  },
);

test('diff questions append to the draft and open the composer without pasting into the terminal', () => {
  const consumed = jest.fn();
  const request = { id: 101, terminalId: target.session.terminalId, text: 'Please explain this diff:\n-old\n+new' };
  props.composerStore.setText(target.key, 'Existing question');
  const overrides = { composerDraftRequest: request, onComposerDraftConsumed: consumed };
  mount(overrides);
  expect(ui('MessageComposer').props.initialValue).toBe(`Existing question\n\n${request.text}`);
  const draft = props.composerStore.snapshot(target.key);
  expect(draft.text).toBe(`Existing question\n\n${request.text}`);
  expect(consumed).toHaveBeenCalledWith(request.id);
  expect(props.onHistoryEntry).not.toHaveBeenCalled();
  act(() => renderer.update(<TerminalScreen {...props} {...overrides} composerDraftRequest={{ ...request }} />));
  expect(consumed).toHaveBeenCalledTimes(1);
  expect(props.composerStore.snapshot(target.key)).toBe(draft);
});

test('diff draft requests wait for the originating terminal', () => {
  const consumed = jest.fn();
  mount({ composerDraftRequest: { id: 102, terminalId: 'another-terminal', text: 'private diff' }, onComposerDraftConsumed: consumed });
  expect(renderer.root.findAllByType(MockMessageComposer)).toHaveLength(0);
  expect(props.composerStore.snapshot(target.key).text).toBe('');
  expect(consumed).not.toHaveBeenCalled();
});

test('terminal selections append to an existing draft and open the composer for editing', () => {
  props.composerStore.setText(target.key, 'Existing draft');
  mount();
  const add = ui('TerminalRendererHost').props.onAddToComposer;
  act(() => { add(target, 'selected\ntext'); });
  expect(ui('MessageComposer').props.initialValue).toBe('Existing draft\n\nselected\ntext');
  expect(props.composerStore.snapshot(target.key).text).toBe('Existing draft\n\nselected\ntext');
  act(() => { add(target, 'another selection'); });
  expect(mockComposerHandle.setNativeProps).toHaveBeenLastCalledWith({ text: 'Existing draft\n\nselected\ntext\n\nanother selection' });
  expect(mockComposerHandle.focus).toHaveBeenCalled();
  expect(props.onHistoryEntry).not.toHaveBeenCalled();
  act(() => { add({ ...target, key: 'another-pane' }, 'wrong pane'); });
  expect(props.composerStore.snapshot('another-pane').text).toBe('');
});

test('chat selections use the same composer draft and stop accepting events when chat is hidden', () => {
  function ChatSelection() {
    const add = useContext(ChatComposerSelection);
    return <button onClick={() => add?.('selected reply')} />;
  }
  const renderViewportOverlay = () => <ChatSelection />;
  mount({ chatViewEnabled: true, renderViewportOverlay });
  const select = renderer.root.findByType('button').props.onClick;
  act(() => { select(); });
  expect(props.composerStore.snapshot(target.key).text).toBe('selected reply');
  expect(ui('MessageComposer').props.initialValue).toBe('selected reply');
  act(() => renderer.update(<TerminalScreen {...props} chatViewEnabled={false} renderViewportOverlay={renderViewportOverlay} />));
  act(() => { renderer.root.findByType('button').props.onClick(); });
  expect(props.composerStore.snapshot(target.key).text).toBe('selected reply');
  expect(props.onHistoryEntry).not.toHaveBeenCalled();
});

test('routine host updates do not invalidate retained chat selection consumers', () => {
  const renders = jest.fn();
  const ChatSelection = memo(function RetainedSelection() {
    const add = useContext(ChatComposerSelection);
    renders();
    return <button onClick={() => add?.('selected reply')} />;
  });
  const renderViewportOverlay = () => <ChatSelection />;
  mount({ chatViewEnabled: true, renderViewportOverlay });
  renders.mockClear();
  const updatedTarget = { ...target, session: { ...target.session } };
  act(() => renderer.update(<TerminalScreen {...props} chatViewEnabled
    renderViewportOverlay={renderViewportOverlay} activeTarget={updatedTarget} targets={[updatedTarget]} />));
  expect(renders).not.toHaveBeenCalled();
  act(() => { renderer.root.findByType('button').props.onClick(); });
  expect(props.composerStore.snapshot(target.key).text).toBe('selected reply');
});

test('tab switches keep retained chat menus stable and late selections stay with their terminal', () => {
  const other = { ...target, key: 'target-2', session: { ...target.session, terminalId: 'terminal-2' } };
  const renders = jest.fn();
  const ChatSelection = memo(function RetainedSelection({ id }: { id: string }) {
    const add = useContext(ChatComposerSelection);
    renders(id);
    return <button id={id} onClick={() => add?.(`reply from ${id}`)} />;
  });
  let selected = target.key;
  const renderViewportOverlay = () => <>{[target, other].map(item => (
    <ChatComposerSelectionScope key={item.key} enabled={selected === item.key}>
      <ChatSelection id={item.key} />
    </ChatComposerSelectionScope>
  ))}</>;
  const targets = [target, other];
  mount({ targets, chatViewEnabled: true, renderViewportOverlay });
  const menu = (id: string) => renderer.root.findAllByType('button').find(node => node.props.id === id)!;
  const lateSelection = menu(target.key).props.onClick;
  renders.mockClear();
  selected = other.key;
  act(() => renderer.update(<TerminalScreen {...props} targets={targets} activeTarget={other}
    chatViewEnabled renderViewportOverlay={renderViewportOverlay} />));
  expect(renders).not.toHaveBeenCalled();
  act(() => { lateSelection(); });
  expect(props.composerStore.snapshot(target.key).text).toBe('');
  expect(props.composerStore.snapshot(other.key).text).toBe('');
  act(() => { menu(other.key).props.onClick(); });
  expect(props.composerStore.snapshot(other.key).text).toBe(`reply from ${other.key}`);
  selected = target.key;
  act(() => renderer.update(<TerminalScreen {...props} targets={targets} activeTarget={target}
    chatViewEnabled renderViewportOverlay={renderViewportOverlay} />));
  expect(renders).not.toHaveBeenCalled();
  act(() => { lateSelection(); });
  expect(props.composerStore.snapshot(target.key).text).toBe(`reply from ${target.key}`);
});

test('reconnection preserves the visible keyboard without dismissing or refitting', async () => {
  mount();
  await press('enableKeyboard');
  emitKeyboard(true);
  jest.mocked(Keyboard.dismiss).mockClear();
  for (const status of ['connecting', 'disconnected', 'connected'] as const) {
    const nextTarget = { ...target, client: target.client, session: { ...target.session, status } };
    act(() => renderer.update(<TerminalScreen {...props} activeTarget={nextTarget} targets={[nextTarget]} />));
    expect(terminalHandle.setKeyboardEnabled).toHaveBeenLastCalledWith(true);
    expect(button('disableKeyboard').props.disabled).toBe(false);
  }
  expect(Keyboard.dismiss).not.toHaveBeenCalled();
  expect(terminalHandle.fit).not.toHaveBeenCalled();
});

test('tab switching restores each terminal keyboard preference without focusing its input', async () => {
  const other = { ...target, key: 'target-2', session: { ...target.session, terminalId: 'terminal-2' } };
  const onControlBarHeightChange = jest.fn();
  const targets = [target, other];
  mount({ targets, onControlBarHeightChange });
  await press('enableKeyboard');
  emitKeyboard(true);
  onControlBarHeightChange.mockClear();
  jest.mocked(Keyboard.dismiss).mockClear();
  const select = (selected: Props['targets'][number]) => {
    act(() => renderer.update(<TerminalScreen {...props} targets={targets} activeTarget={selected} onControlBarHeightChange={onControlBarHeightChange} />));
  };
  terminalHandle.focus.mockClear();
  select(other);
  expect(button('enableKeyboard').props.accessibilityState.selected).toBe(false);
  expect(terminalHandle.setKeyboardEnabled).toHaveBeenLastCalledWith(false);
  expect(Keyboard.dismiss).toHaveBeenCalled();
  emitKeyboard(false);
  await press('enableKeyboard');
  await press('disableKeyboard');
  select(target);
  act(() => jest.advanceTimersByTime(100));

  expect(button('disableKeyboard').props.accessibilityState.selected).toBe(true);
  expect(terminalHandle.setKeyboardEnabled).toHaveBeenLastCalledWith(true);
  expect(terminalHandle.focus).not.toHaveBeenCalled();
  expect(props.composerStore.snapshot(other.key).keyboardEnabled).toBe(false);
  expect(onControlBarHeightChange).not.toHaveBeenCalled();
  expect(renderer.root.findByProps({ className: 'absolute inset-x-0 bottom-0 z-30' }).props.style.transform[0].translateY).toBeCloseTo(0);
});

test.each([false, true])('Herd navigation and remount retain keyboard eligibility without focus (enabled=%s)', async enabled => {
  mount();
  if (enabled) {
    await press('enableKeyboard');
    emitKeyboard(true);
  }
  act(() => renderer.update(<TerminalScreen {...props} visible={false} />));
  expect(props.composerStore.snapshot(target.key).keyboardEnabled).toBe(enabled);
  emitKeyboard(false);
  terminalHandle.focus.mockClear();
  mockComposerHandle.focus.mockClear();

  act(() => renderer.update(<TerminalScreen {...props} visible />));
  act(() => jest.advanceTimersByTime(100));
  expect(button(enabled ? 'disableKeyboard' : 'enableKeyboard').props.accessibilityState.selected).toBe(enabled);
  expect(terminalHandle.focus).not.toHaveBeenCalled();
  expect(mockComposerHandle.focus).not.toHaveBeenCalled();

  act(() => renderer.unmount());
  mount();
  expect(button(enabled ? 'disableKeyboard' : 'enableKeyboard').props.accessibilityState.selected).toBe(enabled);
  expect(terminalHandle.focus).not.toHaveBeenCalled();
  expect(mockComposerHandle.focus).not.toHaveBeenCalled();
});

test.each([false, true])('Chat focus changes preserve the terminal keyboard preference (enabled=%s)', async enabled => {
  mount();
  if (enabled) await press('enableKeyboard');
  act(() => renderer.update(<TerminalScreen {...props} chatViewEnabled />));
  await press('compose');
  act(() => { ui('MessageComposer').props.onBlur(); });
  terminalHandle.focus.mockClear();
  mockComposerHandle.focus.mockClear();

  act(() => renderer.update(<TerminalScreen {...props} />));
  act(() => jest.advanceTimersByTime(100));

  expect(button(enabled ? 'disableKeyboard' : 'enableKeyboard').props.accessibilityState.selected).toBe(enabled);
  expect(ui('MessageComposer').props.showSoftInputOnFocus).toBe(enabled);
  expect(ui('MessageComposer').props.autoFocus).toBe(false);
  expect(terminalHandle.focus).not.toHaveBeenCalled();
  expect(mockComposerHandle.focus).not.toHaveBeenCalled();
});

test.each([false, true])('GitHub discovery status stays actionable and hides with the keyboard (loading=%s)', loading => {
  const onRequestGithub = jest.fn();
  const label = 'GitHub discovery status';
  mount({ onRequestGithub, githubStatusLabel: label, githubDiscovering: loading });
  const statusButton = () => renderer.root.findAll(node => String(node.type) === 'Button' && node.props.accessibilityLabel === label);
  expect(statusButton()).toHaveLength(1);
  act(() => { statusButton()[0].props.onPress(); });
  expect(onRequestGithub).toHaveBeenCalledTimes(1);
  emitKeyboard(true);
  expect(statusButton()).toHaveLength(0);
  emitKeyboard(false);
  expect(statusButton()).toHaveLength(1);
});
