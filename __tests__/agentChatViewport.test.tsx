import { ChatSearchBar, CHAT_SEARCH_BAR_HEIGHT } from '../src/components/ChatSearchBar';
import { SearchText } from '../src/components/SearchText';
import { NativeCodeBlock } from '../src/components/NativeCodeBlock';
import { JsonOutputViewer } from '../src/components/JsonOutputViewer';
import { ChatFileDiff } from '../src/components/ChatFileDiff';
import * as toolOutput from '../src/lib/toolOutput';
import { Fragment, Profiler, useState, type ReactElement } from 'react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { en } from '../src/locales/en';
import Clipboard from '@react-native-clipboard/clipboard';
import * as Haptics from 'expo-haptics';
import { ActivityIndicator, Linking } from 'react-native';
import { COPY_FEEDBACK_MS } from '../src/hooks/useCopyFeedback';
import type { ChatReadAloudControl } from '../src/hooks/useChatReadAloud';
import { ChatSpeechText } from '../src/components/ChatSpeechText';
import { MarkdownText } from '../src/components/MarkdownText';
import {
  act,
  create,
  type ReactTestInstance,
  type ReactTestRenderer,
} from 'react-test-renderer';

import {
  emptyTranscript,
  type AgentChatState,
  type TranscriptPart,
  type TranscriptToolPart,
  type TranscriptTurn,
} from '../src/agentChat';
import { AgentChatView } from '../src/components/AgentChatView';
import { ChatBlockMotionContext, ChatCell, useChatBlockAlignment } from '../src/components/ChatBlockMotion';
import { withTiming } from 'react-native-reanimated';
import { useReducedMotion } from '../src/components/app-ui';
import { useNativeChatRows } from '../src/hooks/useNativeChatRows';
import { ChatRowStore } from '../src/lib/nativeChatRows';
import { mockChatRows, useMockChatRows } from '../test-support/mockChatRows';
import { ChatComposerSelection } from '../src/components/ChatComposerSelection';
import type { ChatRow as ChatBlock } from '../src/lib/nativeChatRows';
import type { ChatViewportState } from '../src/lib/chatViewportState';
import type { ChatSearchResults } from 'react-native-whip-ssh/src/chatSearch';
import { CHAT_SEARCH_DELAY_MS } from '../src/hooks/useChatSearch';
import { ChatAttachmentPreview } from '../src/components/ChatAttachmentPreview';
import { SCROLL_IDLE_MS } from '../src/hooks/useScrollActivity';
import { FLOATING_WARNING_BANNER_HEIGHT } from '../src/components/FloatingWarningBanner';

const mockSearch = jest.fn<ChatSearchResults, [string]>();
const mockCaptionListeners = new Set<(json: string) => void>();
let mockCaptionSnapshot = 'null';
jest.mock('react-native-whip-ssh', () => ({ speechCaptionSnapshot: () => mockCaptionSnapshot }));
const mockSearchNavigate = jest.fn<ChatSearchResults, [boolean]>();
const mockSearchSelect = jest.fn<ChatSearchResults, [number]>();
const mockSearchDispose = jest.fn();
jest.mock('../src/hooks/useNativeChatRows', () => ({
  useNativeChatRows: jest.fn(jest.requireActual('../test-support/mockChatRows').useMockChatRows),
}));
jest.mock('react-native-whip-ssh/src/chatSearch', () => ({
  NativeChatSearchIndex: jest.fn().mockImplementation(() => ({
    search: mockSearch, navigate: mockSearchNavigate, select: mockSearchSelect, dispose: mockSearchDispose,
  })),
}));

beforeEach(() => {
  mockCaptionSnapshot = 'null';
  jest.mocked(useReducedMotion).mockReturnValue(true);
  jest.mocked(useNativeChatRows).mockImplementation(useMockChatRows);
  jest.mocked(Haptics.selectionAsync).mockClear();
  jest.mocked(Haptics.notificationAsync).mockClear();
  mockSearch.mockReset().mockImplementation(query => ({ query, matches: [], selected: undefined, truncated: false }));
  mockSearchNavigate.mockReset();
  mockSearchDispose.mockClear();
});

jest.mock('lucide-react-native/icons/arrow-down', () => ('ArrowDown'));
jest.mock('../src/components/ChatAttachmentPreview', () => ({ ChatAttachmentPreview: jest.fn(() => null) }));
jest.mock('lucide-react-native/icons/check', () => ('Check'));
jest.mock('lucide-react-native/icons/chevron-down', () => ('ChevronDown'));
jest.mock('lucide-react-native/icons/chevron-left', () => ('ChevronLeft'));
jest.mock('lucide-react-native/icons/chevron-right', () => ('ChevronRight'));
jest.mock('lucide-react-native/icons/chevron-up', () => ('ChevronUp'));
jest.mock('lucide-react-native/icons/circle-alert', () => ('CircleAlert'));
jest.mock('lucide-react-native/icons/circle-check', () => ('CircleCheck'));
jest.mock('lucide-react-native/icons/circle-question-mark', () => ('CircleHelp'));
jest.mock('lucide-react-native/icons/circle-x', () => ('CircleX'));
jest.mock('lucide-react-native/icons/copy', () => ('Copy'));
jest.mock('lucide-react-native/icons/external-link', () => ('ExternalLink'));
jest.mock('lucide-react-native/icons/file', () => ('File'));
jest.mock('lucide-react-native/icons/file-diff', () => ('FileDiff'));
jest.mock('lucide-react-native/icons/file-plus', () => ('FilePlus'));
jest.mock('lucide-react-native/icons/link', () => ('Link'));
jest.mock('lucide-react-native/icons/search', () => ('Search'));
jest.mock('lucide-react-native/icons/square-terminal', () => ('SquareTerminal'));
jest.mock('lucide-react-native/icons/volume-2', () => ('Volume2'));
jest.mock('lucide-react-native/icons/volume-x', () => ('VolumeX'));
jest.mock('lucide-react-native/icons/x', () => ('X'));
let mockRenderChatCells = false;
jest.mock('@shopify/flash-list', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  return {
    FlashList: React.forwardRef(function FlashListMock(
      props: {
        data: ChatBlock[];
        renderItem: (args: { item: ChatBlock; index: number; target: 'Cell' }) => React.ReactNode;
        ListFooterComponent?: React.ReactNode;
      },
      ref: React.ForwardedRef<unknown>,
    ) {
      const cells = mockRenderChatCells
        ? props.data.map((item, index) => props.renderItem({ item, index, target: 'Cell' }))
        : null;
      return React.createElement('FlashList', { ...props, ref }, cells, props.ListFooterComponent);
    }),
  };
});
jest.mock('react-native-css-interop/jsx-runtime', () =>
  jest.requireActual('react/jsx-runtime'),
);
jest.mock('react-native', () => ({
  NativeModules: { HerdrBackground: {} },
  DeviceEventEmitter: { addListener: (_name: string, listener: (json: string) => void) => {
    mockCaptionListeners.add(listener);
    return { remove: () => mockCaptionListeners.delete(listener) };
  } },
  ActivityIndicator: 'ActivityIndicator',
  Keyboard: { dismiss: jest.fn() },
  Platform: { OS: 'android' },
  Linking: { openURL: jest.fn(async () => undefined) },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Text: 'Text',
  StyleSheet: { create: (styles: unknown) => styles },
  View: 'View',
}));
jest.mock('react-native-reanimated', () => {
  const transition = () => {
    const animation = { duration: (_ms: number) => animation, easing: (_easing: unknown) => animation,
      withInitialValues: (_values: unknown) => animation };
    return animation;
  };
  return {
  useFrameCallback: () => ({ setActive: jest.fn() }),
  __esModule: true,
  default: { View: 'AnimatedView' },
  cancelAnimation: jest.fn(),
  Easing: { inOut: (value: unknown) => value, out: (value: unknown) => value, quad: 'quad', cubic: 'cubic' },
  FadeInUp: transition(),
  LinearTransition: transition(),
  useAnimatedStyle: (factory: () => unknown) => factory(),
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withSequence: (...values: unknown[]) => values.at(-1),
  withTiming: jest.fn((value: unknown) => value),
  };
});
jest.mock('../src/components/app-ui', () => ({
  useReducedMotion: jest.fn(() => true),
  hapticPress: (callback: () => void) => callback,
}));
jest.mock('../src/components/GlassSurface', () => ({
  GlassSurface: 'GlassSurface',
  useAppGlassEnabled: () => false,
}));
jest.mock('../src/components/MarkdownText', () => ({
  MarkdownText: 'MarkdownText',
}));
jest.mock('../src/components/ChatFileDiff', () => ({ ChatFileDiff: 'ChatFileDiff' }));
jest.mock('../src/components/SelectableChatText', () => ({ SelectableChatText: 'SelectableChatText' }));
jest.mock('../src/services/remoteFileTransfer', () => ({ cacheRemoteFile: jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
jest.mock('../src/components/OverlayScrollbar', () => ({
  OverlayScrollbar: 'OverlayScrollbar',
}));
jest.mock('../src/components/ui/button', () => ({ Button: 'Button' }));
jest.mock('../src/components/ui/input', () => ({ Input: 'Input' }));
jest.mock('../src/components/ui/text', () => ({ Text: 'Text' }));
jest.mock('../src/services/operationalDiagnostics', () => ({
  operationalErrorDetails: () => ({}),
  recordOperationalDiagnostic: jest.fn(),
}));
let mockIsDark = false;
jest.mock('../src/theme', () => ({
  latestButtonStyle: () => undefined,
  useTheme: () => ({
    isDark: mockIsDark,
    colors: {
      error: '#f00',
      primary: '#00f',
      textSecondary: '#333',
      textTertiary: '#666',
    },
  }),
}));

const CONTENT_INSETS = { top: 0, bottom: 186 };

function chatState(turns: TranscriptTurn[]): AgentChatState {
  return {
    sessionId: 'session-1',
    transcript: { ...emptyTranscript('session-1'), turns,
      messages: turns.flatMap(turn => turn.messages ?? [...(turn.user ? [turn.user] : []), ...turn.assistants]) },
    status: 'live',
  };
}

function chatView(state: AgentChatState, active = true, onReady?: () => void, readAloud?: ChatReadAloudControl) {
  return (
    <AgentChatView
      agent="codex"
      savedSearchNamespace="test-host"
      active={active}
      agentStatus="working"
      contentInsets={CONTENT_INSETS}
      latestButtonBottom={297}
      onOpenFile={jest.fn()}
      onInitialViewportReady={onReady}
      state={state}
      readAloud={readAloud}
    />
  );
}

function isToolToggle(node: ReactTestInstance): boolean {
  return String(node.type) === 'Pressable' && node.props.testID === 'agent-tool-toggle';
}

function flatList(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.find(node => String(node.type) === 'FlashList');
}

const translations = createInstance();
void translations.init({ lng: 'en', resources: { en: { translation: en } }, initAsync: false });

function translatedBlocks(renderer: ReactTestRenderer) {
  return <I18nextProvider i18n={translations}>{renderedBlocks(renderer)}</I18nextProvider>;
}

function renderedText(root: ReactTestInstance) {
  return root.findAll(node => String(node.type) === 'Text')
    .flatMap(node => node.children.filter(child => typeof child === 'string')).join('\n');
}

function renderedBlocks(renderer: ReactTestRenderer) {
  const { data, renderItem } = flatList(renderer).props;
  return <Fragment>{data.map((item: ChatBlock, index: number) => renderItem({ item, index, target: 'Cell' }))}</Fragment>;
}

function finalBlock(renderer: ReactTestRenderer, turn: TranscriptTurn): ChatBlock {
  return flatList(renderer).props.data.findLast((block: ChatBlock) => block.turnId === turn.id);
}

function chatViewport(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.find(node => node.props.testID === 'agent-chat-viewport');
}

function floatingControlBottom(renderer: ReactTestRenderer, bottom: number): number {
  const chrome = renderer.root.findByProps({ testID: 'chat-floating-chrome' });
  return bottom - chrome.props.style.transform[0].translateY;
}

function scrollEvent(offset: number, contentHeight: number, viewportHeight = 400) {
  return {
    nativeEvent: {
      contentOffset: { y: offset },
      contentSize: { height: contentHeight },
      layoutMeasurement: { height: viewportHeight },
    },
  };
}

const TURN: TranscriptTurn = {
  assistants: [],
  diffs: [],
  id: 'turn-1',
  status: 'working',
};

test.each(['codex', 'claude', 'opencode', 'pi'] as const)('%s shows and copies the recognized voice request with opt-in unmodified source', agent => {
  const request = 'like how many exercises does it have';
  const source = '[Whip voice handoff 27862c16-5d20-4564-97b8-56cdc592125c; tracking metadata]\n'
    + 'quoted Fit3D context and native presentation metadata';
  const turn: TranscriptTurn = { ...TURN, status: 'idle', user: {
    id: 'voice-user', role: 'user', diffs: [],
    parts: [{ type: 'text', id: 'voice-text', text: source, voiceRequest: request }],
  } };
  const state = chatState([turn]);
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  try {
    act(() => { renderer = create(<AgentChatView {...chatView(state).props} agent={agent} />); });
    act(() => { rows = create(renderedBlocks(renderer)); });
    const text = () => JSON.stringify(rows.toJSON());
    expect(text()).toContain(request);
    expect(text()).not.toContain(source);
    expect(text()).not.toContain('quoted Fit3D context');
    const button = (label: string) => rows.root.find(node => String(node.type) === 'Button' && node.props.accessibilityLabel === label);
    act(() => { button('Copy prompt').props.onPress(); });
    expect(Clipboard.setString).toHaveBeenLastCalledWith(request);
    act(() => { button('Voice handoff details').props.onPress(); });
    expect(rows.root.findAll(node => node.props?.children === source).length).toBeGreaterThan(0);
    expect(state.transcript.messages[0].parts[0]).toMatchObject({ text: source });
    act(() => { button('Voice handoff details').props.onPress(); });
    expect(text()).not.toContain('quoted Fit3D context');
  } finally {
    act(() => { rows?.unmount(); renderer?.unmount(); });
  }
});

test('a user-authored handoff lookalike remains visible and copies unchanged', () => {
  const source = '[Whip voice handoff 27862c16-5d20-4564-97b8-56cdc592125c; tracking metadata]\n'
    + '{"request":"Please explain this format","voice_context":{"messages":[]}}';
  const turn: TranscriptTurn = { ...TURN, status: 'idle', user: {
    id: 'quoted-user', role: 'user', diffs: [], parts: [{ type: 'text', id: 'quoted-text', text: source }],
  } };
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  try {
    act(() => { renderer = create(chatView(chatState([turn]))); });
    act(() => { rows = create(renderedBlocks(renderer)); });
    const button = rows.root.find(node => String(node.type) === 'Button' && node.props.accessibilityLabel === 'Copy prompt');
    act(() => { button.props.onPress(); });
    expect(Clipboard.setString).toHaveBeenLastCalledWith(source);
    expect(rows.root.findAll(node => node.props?.accessibilityLabel === 'Voice handoff details')).toHaveLength(0);
    expect(JSON.stringify(rows.toJSON())).toContain('tracking metadata');
  } finally {
    act(() => { rows?.unmount(); renderer?.unmount(); });
  }
});

test('selection actions belong to the active chat session even when an old native callback arrives late', () => {
  const addToComposer = jest.fn();
  const state = chatState([TURN]);
  let renderer!: ReactTestRenderer;
  const view = (active: boolean, session = state) => <ChatComposerSelection.Provider value={addToComposer}>
    {chatView(session, active)}
  </ChatComposerSelection.Provider>;
  try {
    act(() => { renderer = create(view(true)); });
    const row = () => {
      const list = flatList(renderer);
      return list.props.renderItem({ item: list.props.data[0], index: 0 });
    };
    const select = row().props.onAddToComposer;
    act(() => { select('selected text'); });
    expect(addToComposer).toHaveBeenCalledWith('selected text');
    addToComposer.mockClear();
    act(() => renderer.update(view(false)));
    expect(row().props.onAddToComposer).toBe(select);
    act(() => { select('late hidden selection'); });
    act(() => renderer.update(view(true, {
      ...state, sessionId: 'new-session', transcript: { ...state.transcript, sessionId: 'new-session' },
    })));
    act(() => { select('late old session selection'); });
    expect(addToComposer).not.toHaveBeenCalled();
  } finally {
    act(() => renderer?.unmount());
  }
});

test.each([
  { target: 'prompt', gesture: 'tap' },
  { target: 'response', gesture: 'tap' },
] as const)('confirms a $target copy on $gesture and extends feedback on repeated copies', ({ target }) => {
  jest.useFakeTimers();
  const prompt = 'A prompt with exact whitespace\n  preserved.';
  const response = 'An answer with **Markdown**\n\nand another paragraph.';
  const turn: TranscriptTurn = {
    ...TURN,
    status: 'idle',
    user: { id: 'user-copy', role: 'user', diffs: [], parts: [{ id: 'prompt-copy', type: 'text', text: prompt }] },
    assistants: [{ id: 'assistant-copy', role: 'assistant', diffs: [], parts: [{ id: 'response-copy', type: 'text', text: response }] }],
  };
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  try {
    act(() => { renderer = create(chatView(chatState([turn]))); });
    act(() => { rows = create(renderedBlocks(renderer)); });
    const label = target === 'prompt' ? 'Copy prompt' : 'Copy response';
    const button = () => rows.root.find(node => String(node.type) === 'Button' && node.props.accessibilityLabel === label);
    const press = () => { button().props.onPress(); };
    expect(button().findAll(node => String(node.type) === 'Copy')).toHaveLength(1);
    jest.mocked(Clipboard.setString).mockImplementationOnce(() => { throw new Error('Clipboard unavailable'); });
    expect(() => act(press)).toThrow('Clipboard unavailable');
    expect(button().findAll(node => String(node.type) === 'Check')).toHaveLength(0);
    expect(Haptics.notificationAsync).not.toHaveBeenCalled();
    act(press);
    expect(Clipboard.setString).toHaveBeenLastCalledWith(target === 'prompt' ? prompt : response);
    expect(Haptics.notificationAsync).toHaveBeenCalledTimes(1);
    expect(Haptics.notificationAsync).toHaveBeenCalledWith(Haptics.NotificationFeedbackType.Success);
    expect(button().findAll(node => String(node.type) === 'Check')).toHaveLength(1);
    act(() => { jest.advanceTimersByTime(COPY_FEEDBACK_MS - 100); });
    act(press);
    expect(Haptics.notificationAsync).toHaveBeenCalledTimes(2);
    act(() => { jest.advanceTimersByTime(100); });
    expect(button().findAll(node => String(node.type) === 'Check')).toHaveLength(1);
    act(() => { jest.advanceTimersByTime(COPY_FEEDBACK_MS - 100); });
    expect(button().findAll(node => String(node.type) === 'Copy')).toHaveLength(1);
    act(press);
  } finally {
    act(() => { rows?.unmount(); renderer?.unmount(); });
    expect(jest.getTimerCount()).toBe(0);
    jest.useRealTimers();
  }
});

test('each response footer places its read-aloud icon next to copy and selects that response', () => {
  const turns: TranscriptTurn[] = ['older', 'newer'].map(id => ({
    ...TURN,
    id,
    status: 'idle',
    assistants: [{
      id: `${id}-message`, role: 'assistant', completedAt: 1, diffs: [],
      parts: [{ id: `${id}-text`, type: 'text', text: `${id} response` }],
    }],
  }));
  const state = chatState(turns);
  const readAloud: ChatReadAloudControl = { readingTurnId: null, canRead: jest.fn(() => true), toggle: jest.fn() };
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  try {
    act(() => { renderer = create(chatView(state, true, undefined, readAloud)); });
    act(() => { rows = create(renderedBlocks(renderer)); });
    const buttons = () => rows.root.findAll(node => String(node.type) === 'Button' && node.props.testID?.startsWith('chat-response-read-aloud-'));
    expect(buttons()).toHaveLength(2);
    for (const [index, button] of buttons().entries()) {
      expect(button.parent!.findAll(node => String(node.type) === 'Button' && node.props.accessibilityLabel === 'Copy response')).toHaveLength(1);
      expect(button.findAll(node => String(node.type) === 'Text')).toHaveLength(0);
      expect(button.findAll(node => String(node.type) === 'Volume2')).toHaveLength(1);
      act(() => { button.props.onPress(); });
      expect(readAloud.toggle).toHaveBeenLastCalledWith(turns[index]);
    }
    act(() => renderer.update(chatView(state, true, undefined, { ...readAloud, readingTurnId: 'older' })));
    act(() => rows.update(renderedBlocks(renderer)));
    expect(buttons()[0].props.accessibilityState.selected).toBe(true);
    expect(buttons()[0].findAll(node => String(node.type) === 'VolumeX')).toHaveLength(1);
    expect(buttons()[1].findAll(node => String(node.type) === 'Volume2')).toHaveLength(1);
  } finally {
    act(() => { rows?.unmount(); renderer?.unmount(); });
  }
});

test.each(['manual', 'automatic'])('mounted prose receives %s captions without a FlashList visibility report', playback => {
  const turn: TranscriptTurn = {
    ...TURN, status: 'idle',
    assistants: [{ id: 'reply', role: 'assistant', completedAt: 1, diffs: [],
      parts: [{ id: 'text', type: 'text', text: 'A visible response.' }] }],
  };
  const target = { agent: 'codex' as const, bindingToken: 'binding', hostId: 'host', paneId: 'pane', label: 'Codex' };
  const readAloud: ChatReadAloudControl = { target, readingTurnId: playback === 'manual' ? turn.id : null, canRead: () => true, toggle: jest.fn() };
  const state = chatState([turn]);
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  try {
    act(() => { renderer = create(chatView(state, true, undefined, readAloud), {
      createNodeMock: element => element.type === 'FlashList' ? {
        scrollToOffset: jest.fn(), getAbsoluteLastScrollOffset: () => 600,
      } : null,
    }); });
    act(() => { rows = create(renderedBlocks(renderer)); });
    expect(rows.root.findByType(ChatSpeechText).props.source).toBeUndefined();
    const footer = finalBlock(renderer, turn);
    act(() => {
      chatViewport(renderer).props.onLayout({ nativeEvent: { layout: { height: 400 } } });
      flatList(renderer).props.onContentSizeChange(0, 1000);
      flatList(renderer).props.onScroll(scrollEvent(600, 1000));
      // FlashList reports changes by index. A recycled/replaced prose row can
      // already be on screen without receiving another viewability callback.
      flatList(renderer).props.onViewableItemsChanged({ viewableItems: [{ item: footer, isViewable: true }] });
      flatList(renderer).props.onLoad();
    });
    act(() => rows.update(renderedBlocks(renderer)));
    expect(rows.root.findByType(ChatSpeechText).props.source).toEqual({
      bindingToken: target.bindingToken, hostId: target.hostId, paneId: target.paneId, messageId: 'reply', partId: 'text',
    });
    act(() => {
      mockCaptionSnapshot = JSON.stringify({
        bindingTokens: [target.bindingToken], hostId: target.hostId, paneId: target.paneId,
        messageId: 'reply', partId: 'text', id: 1, lease: 1, local: null, sessionId: playback, text: 'A visible response.',
        startUtf16: 0, spokenEndUtf16: 2, currentWordRangeUtf16: { start: 2, end: 9 }, phase: 'speaking', playedFrames: 100, endReason: null,
      });
      for (const listener of mockCaptionListeners) listener('null');
    });
    expect(rows.root.findByType(MarkdownText).props.content).toBe('A visible response.');
    expect(rows.root.findByType(MarkdownText).props.speechCaption).toMatchObject({ spokenEndUtf16: 2, currentWordRangeUtf16: { start: 2, end: 9 } });
    act(() => renderer.update(chatView(state, false, undefined, readAloud)));
    act(() => rows.update(renderedBlocks(renderer)));
    expect(rows.root.findByType(ChatSpeechText).props.source).toBeUndefined();
    expect(rows.root.findByType(MarkdownText).props.content).toBe('A visible response.');
  } finally { act(() => { rows?.unmount(); renderer?.unmount(); }); }
});

test('response read-aloud controls are disabled during dictation and absent from hidden chats or reasoning-only turns', () => {
  const turn: TranscriptTurn = {
    ...TURN, status: 'idle',
    assistants: [{ id: 'reply', role: 'assistant', diffs: [], parts: [{ id: 'text', type: 'text', text: 'Response' }] }],
  };
  const readAloud: ChatReadAloudControl = { readingTurnId: null, canRead: () => false, toggle: jest.fn() };
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  const buttons = () => rows.root.findAll(node => String(node.type) === 'Button' && node.props.testID?.startsWith('chat-response-read-aloud-'));
  try {
    act(() => { renderer = create(chatView(chatState([turn]), true, undefined, readAloud)); });
    act(() => { rows = create(renderedBlocks(renderer)); });
    expect(buttons()[0].props.disabled).toBe(true);
    act(() => renderer.update(chatView(chatState([turn]), false, undefined, readAloud)));
    act(() => rows.update(renderedBlocks(renderer)));
    expect(buttons()).toHaveLength(0);
    const reasoning = { ...turn, assistants: [{ ...turn.assistants[0], parts: [{ id: 'reasoning', type: 'reasoning' as const, text: 'Internal reasoning' }] }] };
    act(() => renderer.update(chatView(chatState([reasoning]), true, undefined, readAloud)));
    act(() => rows.update(renderedBlocks(renderer)));
    expect(buttons()).toHaveLength(0);
  } finally {
    act(() => { rows?.unmount(); renderer?.unmount(); });
  }
});

test('a paused visible chat keeps its response audio controls through reconnection', () => {
  const turn: TranscriptTurn = {
    ...TURN, status: 'idle',
    assistants: [{ id: 'reply', role: 'assistant', diffs: [], parts: [{ id: 'text', type: 'text', text: 'Cached response' }] }],
  };
  const state = { ...chatState([turn]), status: 'stale' as const };
  const readAloud: ChatReadAloudControl = { readingTurnId: null, canRead: () => true, toggle: jest.fn() };
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  try {
    for (const active of [true, false, true]) {
      const element = <AgentChatView {...chatView(state, active, undefined, readAloud).props} visible />;
      act(() => {
        if (renderer) renderer.update(element);
        else renderer = create(element);
      });
      act(() => {
        if (rows) rows.update(renderedBlocks(renderer));
        else rows = create(renderedBlocks(renderer));
      });
      const button = rows.root.find(node => String(node.type) === 'Button' && node.props.testID === `chat-response-read-aloud-${turn.id}`);
      expect(button.props.disabled).toBe(false);
      if (active) act(() => { button.props.onPress(); });
    }
    expect(readAloud.toggle).toHaveBeenCalledTimes(2);
    expect(readAloud.toggle).toHaveBeenLastCalledWith(turn);
  } finally {
    act(() => { rows?.unmount(); renderer?.unmount(); });
  }
});

test('renders a user message containing only an image', () => {
  const turn: TranscriptTurn = { ...TURN, user: { id: 'user-image', role: 'user', diffs: [], parts: [{ id: 'image', type: 'image', source: '/home/me/.whip/uploads/cat.png' }] } };
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  act(() => { renderer = create(chatView(chatState([turn]))); });
  act(() => { rows = create(renderedBlocks(renderer)); });
  expect(rows.root.findAll(node => node.props?.accessibilityLabel === 'Expand image /home/me/.whip/uploads/cat.png')).toHaveLength(1);
  act(() => { rows.unmount(); renderer.unmount(); });
});

test('renders files in an attachment-only prompt and its reply', () => {
  const turn: TranscriptTurn = { ...TURN, user: { id: 'u', role: 'user', diffs: [], parts: [
    { id: 'file', type: 'attachment', name: 'report.pdf', mimeType: 'application/pdf' },
  ] }, assistants: [{ id: 'a', role: 'assistant', diffs: [], parts: [
    { id: 'result', type: 'attachment', name: 'export.csv', mimeType: 'text/csv' },
  ] }] };
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  act(() => { renderer = create(chatView(chatState([turn]))); });
  act(() => { rows = create(renderedBlocks(renderer)); });
  const content = JSON.stringify(rows.toJSON());
  expect(content).toContain('report.pdf');
  expect(content).toContain('application/pdf');
  expect(content).toContain('export.csv');
  act(() => { rows.unmount(); renderer.unmount(); });
});

test('enables inline file previews in both prompts and assistant replies', () => {
  const file: TranscriptPart = { id: 'file', type: 'attachment', name: 'recording.mp4', source: '/repo/recording.mp4' };
  const turn: TranscriptTurn = { ...TURN,
    user: { id: 'u', role: 'user', diffs: [], parts: [file] },
    assistants: [{ id: 'a', role: 'assistant', diffs: [], parts: [{ ...file, id: 'reply-file' }] }],
  };
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  const imageClient = {} as NonNullable<Parameters<typeof AgentChatView>[0]['imageClient']>;
  try {
    act(() => { renderer = create(<AgentChatView {...chatView(chatState([turn])).props} imageClient={imageClient} />, {
      createNodeMock: element => element.type === 'FlashList' ? { scrollToOffset: jest.fn(), getAbsoluteLastScrollOffset: () => 600 } : null,
    }); });
    act(() => {
      chatViewport(renderer).props.onLayout({ nativeEvent: { layout: { height: 400 } } });
      flatList(renderer).props.onContentSizeChange(0, 1000);
      flatList(renderer).props.onScroll(scrollEvent(600, 1000));
      flatList(renderer).props.onViewableItemsChanged({ viewableItems: [{ item: finalBlock(renderer, turn), isViewable: true }] });
      flatList(renderer).props.onLoad();
    });
    act(() => { rows = create(renderedBlocks(renderer)); });
    const previews = rows.root.findAllByType(ChatAttachmentPreview);
    expect(previews).toHaveLength(2);
    expect(previews.every(preview => preview.props.source === '/repo/recording.mp4')).toBe(true);
  } finally {
    act(() => { rows?.unmount(); renderer?.unmount(); });
  }
});

const SHELL_TURN: TranscriptTurn = {
  assistants: [{
    diffs: [],
    id: 'assistant-1',
    parts: [{
      callId: 'call-1',
      id: 'tool-1',
      state: {
        diagnostics: [],
        files: [],
        input: { command: 'printf a-very-long-command-that-exceeds-the-chat-width' },
        loaded: [],
        output: 'a-very-long-output-row-that-also-exceeds-the-chat-width',
        status: 'completed',
      },
      tool: 'shell',
      type: 'tool',
    }],
    role: 'assistant',
  }],
  diffs: [],
  id: 'turn-shell',
  status: 'idle',
};

test('switching away and back preserves completed prose and expanded tool content', () => {
  const prose: TranscriptTurn = {
    ...TURN, id: 'prose', status: 'idle',
    assistants: [{ id: 'answer', role: 'assistant', diffs: [], completedAt: 1,
      parts: [{ id: 'text', type: 'text', text: 'A completed answer.' }] }],
  };
  const state = chatState([SHELL_TURN, prose]);
  const add = jest.fn();
  const view = (active: boolean) => <ChatComposerSelection.Provider value={add}>
    {chatView(state, active)}
  </ChatComposerSelection.Provider>;
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  try {
    act(() => { renderer = create(view(true)); });
    act(() => { rows = create(renderedBlocks(renderer)); });
    act(() => { rows.root.find(isToolToggle).props.onPress(); });
    act(() => rows.update(renderedBlocks(renderer)));
    const command = rows.root.findAllByType(NativeCodeBlock)[0];
    const commandProps = command.props;
    const answer = rows.root.findAllByType(MarkdownText).find(node => node.props.content === 'A completed answer.')!;
    const answerProps = answer.props;
    for (const active of [false, true, false, true]) {
      act(() => renderer.update(view(active)));
      act(() => rows.update(renderedBlocks(renderer)));
      expect(rows.root.findAllByType(NativeCodeBlock)[0]).toBe(command);
      expect(command.props).toBe(commandProps);
      expect(answer.props).toBe(answerProps);
      expect(rows.root.find(isToolToggle).props.accessibilityState.expanded).toBe(true);
    }
  } finally {
    act(() => { rows?.unmount(); renderer?.unmount(); });
  }
});

test('a running tool pauses its spinner offscreen and resumes in the retained row', () => {
  const tool = SHELL_TURN.assistants[0].parts[0] as TranscriptToolPart;
  const state = chatState([toolTurn({ ...tool, state: { ...tool.state, status: 'running' } })]);
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  try {
    act(() => { renderer = create(chatView(state)); });
    act(() => { rows = create(renderedBlocks(renderer)); });
    const spinner = rows.root.findByType(ActivityIndicator);
    expect(spinner.props.animating).toBe(true);
    for (const active of [false, true]) {
      act(() => renderer.update(chatView(state, active)));
      act(() => rows.update(renderedBlocks(renderer)));
      expect(rows.root.findByType(ActivityIndicator)).toBe(spinner);
      expect(spinner.props.animating).toBe(active);
    }
  } finally {
    act(() => { rows?.unmount(); renderer?.unmount(); });
  }
});

function toolTurn(part: TranscriptPart): TranscriptTurn {
  return {
    assistants: [{
      diffs: [],
      id: 'assistant-tool',
      parts: [part],
      role: 'assistant',
    }],
    diffs: [],
    id: 'turn-tool',
    status: 'idle',
  };
}

test('tool file changes show a file list first and expand only the selected diffs', () => {
  const file = { file: 'src/demo.ts', patch: '@@ -1 +1 @@\n-old\n+new', additions: 1, deletions: 1 };
  const otherFile = { ...file, file: 'src/other.ts' };
  const part = SHELL_TURN.assistants[0].parts[0] as TranscriptToolPart;
  const turn = toolTurn({ ...part, tool: 'patch', state: { ...part.state, files: [file, otherFile], output: undefined } });
  const state = chatState([turn]);
  state.transcript.info = { id: state.sessionId, directory: '/work/project' };
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  try {
    act(() => { renderer = create(chatView(state)); });
    act(() => { rows = create(renderedBlocks(renderer)); });
    const toggle = () => rows.root.find(isToolToggle);
    const diffs = () => rows.root.findAllByType(ChatFileDiff);

    expect(diffs()).toHaveLength(0);
    act(() => { toggle().props.onPress(); });
    act(() => { rows.update(renderedBlocks(renderer)); });
    expect(diffs().map(node => node.props.file)).toEqual([file, otherFile]);
    expect(diffs().map(node => node.props.directory)).toEqual(['/work/project', '/work/project']);
    expect(diffs().map(node => node.props.expanded)).toEqual([false, false]);

    act(() => { diffs()[1].props.onToggle(); });
    expect(diffs().map(node => node.props.expanded)).toEqual([false, true]);
    act(() => { diffs()[0].props.onToggle(); });
    expect(diffs().map(node => node.props.expanded)).toEqual([true, true]);
    act(() => { diffs()[1].props.onToggle(); });
    expect(diffs().map(node => node.props.expanded)).toEqual([true, false]);

    act(() => { toggle().props.onPress(); });
    act(() => { rows.update(renderedBlocks(renderer)); });
    expect(diffs()).toHaveLength(0);
    act(() => { toggle().props.onPress(); });
    act(() => { rows.update(renderedBlocks(renderer)); });
    expect(diffs().map(node => node.props.expanded)).toEqual([true, false]);
  } finally {
    act(() => { rows?.unmount(); renderer?.unmount(); });
  }
});

test('changed-files summaries reveal a file list with independently expandable diffs', () => {
  const file = { file: 'src/demo.ts', patch: '@@ -1 +1 @@\n-old\n+new', additions: 1, deletions: 1 };
  const otherFile = { ...file, file: 'src/other.ts' };
  const part = SHELL_TURN.assistants[0].parts[0] as TranscriptToolPart;
  const turn = { ...toolTurn({ ...part, tool: 'patch', state: { ...part.state, files: [file], output: undefined } }), diffs: [file, otherFile] };
  const state = chatState([turn]);
  state.transcript.info = { id: state.sessionId, directory: '/work/project' };
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  try {
    act(() => { renderer = create(chatView(state)); });
    act(() => { rows = create(renderedBlocks(renderer)); });
    act(() => { rows.root.find(isToolToggle).props.onPress(); });
    act(() => { rows.update(renderedBlocks(renderer)); });
    expect(rows.root.findAllByType(ChatFileDiff).map(node => node.props.file)).toEqual([file]);
    const changes = () => rows.root.find(node => String(node.type) === 'Pressable' && node.findAll(child => String(child.type) === 'Text')
      .some(child => child.children.some(value => typeof value === 'string' && value.startsWith('Changed '))));
    act(() => { changes().props.onPress(); });
    act(() => { rows.update(renderedBlocks(renderer)); });
    const diffs = () => rows.root.findAllByType(ChatFileDiff);
    expect(diffs().map(node => node.props.file)).toEqual([file, file, otherFile]);
    expect(diffs().map(node => node.props.directory)).toEqual(Array(3).fill('/work/project'));
    expect(diffs().slice(1).map(node => node.props.expanded)).toEqual([false, false]);
    act(() => { diffs()[1].props.onToggle(); });
    act(() => { rows.update(renderedBlocks(renderer)); });
    expect(diffs().slice(1).map(node => node.props.expanded)).toEqual([true, false]);
    act(() => { diffs()[2].props.onToggle(); });
    act(() => { rows.update(renderedBlocks(renderer)); });
    expect(diffs().slice(1).map(node => node.props.expanded)).toEqual([true, true]);
    act(() => { diffs()[1].props.onToggle(); });
    act(() => { rows.update(renderedBlocks(renderer)); });
    expect(diffs().slice(1).map(node => node.props.expanded)).toEqual([false, true]);
    act(() => { changes().props.onPress(); });
    act(() => { rows.update(renderedBlocks(renderer)); });
    expect(diffs().map(node => node.props.file)).toEqual([file]);
    act(() => { changes().props.onPress(); });
    act(() => { rows.update(renderedBlocks(renderer)); });
    expect(diffs().slice(1).map(node => node.props.expanded)).toEqual([false, true]);
  } finally {
    act(() => { rows?.unmount(); renderer?.unmount(); });
  }
});

function failedTool(tool: 'shell' | 'write'): TranscriptToolPart {
  return {
    callId: `call-${tool}`,
    id: `tool-${tool}`,
    state: {
      diagnostics: [],
      error: `${tool} failed details`,
      files: [],
      input: tool === 'shell'
        ? { command: 'exit 1' }
        : { content: 'replacement', path: 'failed.txt' },
      loaded: [],
      output: tool === 'shell' ? 'command failed output' : undefined,
      status: 'error',
    },
    tool,
    type: 'tool',
  };
}

describe('AgentChatView viewport insets', () => {
  let renderer: ReactTestRenderer;
  let boundaries: ReactTestRenderer;

  afterEach(() => {
    act(() => renderer?.unmount());
    act(() => boundaries?.unmount());
    jest.useRealTimers();
  });

  test('keeps the viewport edge-to-edge while insetting content and indicators', () => {
    jest.useFakeTimers();
    act(() => {
      renderer = create(
        <AgentChatView
          agent="codex"
          agentStatus="idle"
          contentInsets={CONTENT_INSETS}
          latestButtonBottom={297}
          onOpenFile={jest.fn()}
          state={{
            sessionId: 'session-1',
            transcript: emptyTranscript('session-1'),
            status: 'live',
          }}
        />,
      );
    });

    const list = flatList(renderer);
    expect(list.props.scrollIndicatorInsets).toEqual(CONTENT_INSETS);
    expect(list.props.contentContainerStyle).toEqual({
      flexGrow: 1,
      paddingHorizontal: 16,
    });
    expect(list.props.maintainVisibleContentPosition).toEqual({
      startRenderingFromBottom: true,
    });
    expect(list.props.onEndReachedThreshold).toBe(0);
    expect(list.props.estimatedItemSize).toBeUndefined();

    act(() => {
      boundaries = create(
        <Fragment>
          {list.props.ListHeaderComponent as ReactElement}
          {list.props.ListFooterComponent as ReactElement}
        </Fragment>,
      );
    });
    const spacerHeights = boundaries.root
      .findAll(node => String(node.type) === 'View')
      .flatMap(node =>
        typeof node.props.style?.height === 'number'
          ? [node.props.style.height]
          : [],
      );
    expect(spacerHeights).toEqual([16, 210]);

    act(() => {
      list.props.onScroll(scrollEvent(600, 1_000));
      list.props.onScrollBeginDrag(scrollEvent(600, 1_000));
      list.props.onScroll(scrollEvent(0, 1_000));
      list.props.onScrollEndDrag(scrollEvent(0, 1_000));
    });
    act(() => { jest.advanceTimersByTime(SCROLL_IDLE_MS); });
    const latestButton = renderer.root.find(
      node => node.props.accessibilityLabel === 'Jump to latest',
    );
    expect(floatingControlBottom(renderer, latestButton.props.style[0].bottom)).toBe(297);
    expect(latestButton.props.className.split(' ')).toContain('self-center');
    expect(latestButton.props.size).toBe('icon');
    expect(latestButton.findAll(node => String(node.type) === 'ArrowDown')).toHaveLength(1);
    expect(latestButton.findAll(node => String(node.type) === 'Text')).toHaveLength(0);
  });
});

describe('AgentChatView floating transcript notice', () => {
  let renderer: ReactTestRenderer;
  let boundaries: ReactTestRenderer;
  const turn = { ...SHELL_TURN, status: 'idle' as const };
  const state = chatState([turn]);
  const view = (chat: AgentChatState, active = true) => (
    <AgentChatView {...chatView(chat, active).props} agentStatus="idle" contentInsets={{ ...CONTENT_INSETS, top: 24 }} />
  );
  const notices = () => renderer.root.findAll(node => String(node.type) === 'View' && node.props.testID === 'chat-transcript-notice');
  const boundaryContent = () => (
    <Fragment>{flatList(renderer).props.ListHeaderComponent}{flatList(renderer).props.ListFooterComponent}</Fragment>
  );

  afterEach(() => {
    act(() => { renderer?.unmount(); boundaries?.unmount(); });
  });

  test('retry, loading and recovery leave list spacing and reading position unchanged', () => {
    const scrollToEnd = jest.fn();
    const scrollToOffset = jest.fn();
    act(() => {
      renderer = create(view(state), { createNodeMock: element => element.type === 'FlashList'
        ? { scrollToEnd, scrollToOffset, getAbsoluteLastScrollOffset: () => 600 } : null });
    });
    act(() => {
      chatViewport(renderer).props.onLayout({ nativeEvent: { layout: { height: 400 } } });
      flatList(renderer).props.onContentSizeChange(0, 1000);
      flatList(renderer).props.onScroll(scrollEvent(600, 1000));
      flatList(renderer).props.onViewableItemsChanged({ viewableItems: [{ item: finalBlock(renderer, turn), isViewable: true }] });
      flatList(renderer).props.onLoad();
      boundaries = create(boundaryContent());
    });
    const spacing = boundaries.toJSON();
    const rows = flatList(renderer).props.data;
    scrollToEnd.mockClear(); scrollToOffset.mockClear();

    const changes: Pick<AgentChatState, 'status' | 'error'>[] = [
      { status: 'stale', error: 'Rebinding remote transcript' },
      { status: 'stale', error: 'Codex transcript discovery failed: Failed to open channel (ConnectFailed)' },
      { status: 'loading' },
      { status: 'error', error: 'Transcript read failed' },
      { status: 'stale' },
      { status: 'live' },
    ];
    for (const change of changes) {
      act(() => { renderer.update(view({ ...state, ...change })); boundaries.update(boundaryContent()); });
      expect(boundaries.toJSON()).toEqual(spacing);
      expect(flatList(renderer).props.data).toEqual(rows);
      expect(flatList(renderer).props.scrollIndicatorInsets).toEqual({ ...CONTENT_INSETS, top: 24 });
      if (change.status === 'live') {
        expect(notices()).toHaveLength(0);
      } else {
        const notice = notices()[0];
        expect(notice.props.style).toMatchObject({ position: 'absolute', top: 24, height: FLOATING_WARNING_BANNER_HEIGHT });
        expect(notice.props.pointerEvents).toBe('none');
        expect(notice.props.accessibilityRole).toBe('alert');
        if (change.error) expect(notice.props.accessibilityLabel).toBe(change.error);
        for (let parent = notice.parent; parent; parent = parent.parent) expect(parent).not.toBe(flatList(renderer));
      }
    }
    expect(scrollToEnd).not.toHaveBeenCalled();
    expect(scrollToOffset).not.toHaveBeenCalled();
  });

  test('native row errors stay visible and inactive chats do not announce notices', () => {
    const error = 'Could not load transcript rows';
    const onReady = jest.fn();
    const store = new ChatRowStore();
    store.error = error;
    jest.mocked(useNativeChatRows).mockReturnValue(store);
    act(() => { renderer = create(<AgentChatView {...view(state).props} onInitialViewportReady={onReady} />); });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(notices()[0].props.accessibilityLabel).toBe(error);
    act(() => { renderer.update(view(state, false)); });
    expect(notices()).toHaveLength(0);
  });

  test('the notice stays below the search field and its expanded results', () => {
    act(() => { renderer = create(<AgentChatView {...view({ ...state, status: 'stale' }).props} searchOpen />); });
    const searchBar = () => renderer.root.findByType(ChatSearchBar);
    const expectBelowSearch = () => {
      const searchBounds: { top: number; height: number } = searchBar().find(node => typeof node.props.style?.height === 'number').props.style;
      expect(notices()[0].props.style.top).toBeGreaterThanOrEqual(searchBounds.top + searchBounds.height);
    };
    expectBelowSearch();
    act(() => { searchBar().props.search.setQuery('transcript'); });
    expectBelowSearch();
  });
});

describe('AgentChatView links', () => {
  let renderer: ReactTestRenderer;
  let rows: ReactTestRenderer;

  afterEach(() => {
    act(() => renderer?.unmount());
    act(() => rows?.unmount());
  });

  test.each(['text', 'reasoning', 'plan'] as const)('%s links route web URLs through the browser handler and files through the file viewer', type => {
    const onOpenWebLink = jest.fn();
    const onOpenFile = jest.fn();
    const state = chatState([{
      ...TURN,
      assistants: [{ id: 'assistant', role: 'assistant', diffs: [], parts: [{ type, id: 'part', text: 'Links' }] }],
    }]);
    jest.mocked(Linking.openURL).mockClear();
    act(() => {
      renderer = create(<AgentChatView {...chatView(state).props} onOpenWebLink={onOpenWebLink} onOpenFile={onOpenFile} />);
    });
    act(() => { rows = create(renderedBlocks(renderer)); });
    const markdown = rows.root.find(node => String(node.type) === 'MarkdownText');
    act(() => {
      markdown.props.onLinkPress({ url: 'https://example.com/docs' });
      markdown.props.onLinkPress({ url: '/repo/src/main.rs#L12' });
      markdown.props.onLinkPress({ url: 'mailto:dev@example.com' });
      markdown.props.onLinkPress({ url: 'tel:123456789' });
    });
    expect(onOpenWebLink).toHaveBeenCalledTimes(1);
    expect(onOpenWebLink).toHaveBeenCalledWith('https://example.com/docs');
    expect(onOpenFile).toHaveBeenCalledWith({ path: '/repo/src/main.rs', line: 12 });
    expect(Linking.openURL).toHaveBeenCalledTimes(2);
    expect(Linking.openURL).toHaveBeenCalledWith('mailto:dev@example.com');
    expect(Linking.openURL).toHaveBeenCalledWith('tel:123456789');
  });

  test('tool buttons and markdown output use the same browser handler', () => {
    const url = 'https://example.com/docs';
    const onOpenWebLink = jest.fn();
    const tool: TranscriptToolPart = {
      ...failedTool('shell'),
      tool: 'websearch',
      state: { diagnostics: [], files: [], input: { url }, loaded: [], status: 'completed', output: `[Docs](${url})` },
    };
    act(() => {
      renderer = create(<AgentChatView {...chatView(chatState([toolTurn(tool)])).props} onOpenWebLink={onOpenWebLink} />);
    });
    act(() => { rows = create(renderedBlocks(renderer)); });
    const stopPropagation = jest.fn();
    act(() => {
      rows.root.find(node => String(node.type) === 'Pressable' && node.props.accessibilityLabel === `Open ${url}`).props.onPress({ stopPropagation });
      rows.root.find(node => isToolToggle(node) && node.props.accessibilityState?.expanded === false).props.onPress();
    });
    act(() => { rows.update(renderedBlocks(renderer)); });
    act(() => { rows.root.find(node => String(node.type) === 'MarkdownText').props.onLinkPress({ url }); });
    expect(stopPropagation).toHaveBeenCalled();
    expect(onOpenWebLink.mock.calls).toEqual([[url], [url]]);
    // Tools retain their link action when their output is removed.
    act(() => {
      renderer.update(<AgentChatView {...chatView(chatState([toolTurn({ ...tool, state: { ...tool.state, output: undefined } })])).props} onOpenWebLink={onOpenWebLink} />);
    });
    act(() => { rows.update(renderedBlocks(renderer)); });
    act(() => { rows.root.find(node => String(node.type) === 'Pressable' && node.props.accessibilityLabel === `Open ${url}`).props.onPress({ stopPropagation }); });
    expect(onOpenWebLink).toHaveBeenCalledTimes(3);
  });
});

test.each(['opencode', 'codex', 'claude'] as const)('%s exposes turn accounting, timestamps and complete tool inputs', agent => {
  const startedAt = Date.UTC(2026, 9, 14, 12);
  const input = { command: 'echo hello', options: { paths: ['src', 'tests'], enabled: false } };
  const turn: TranscriptTurn = {
    ...SHELL_TURN, startedAt, completedAt: startedAt + 5000,
    details: { model: 'test-model', provider: 'test-provider', outcome: 'completed',
      reasoningEffort: agent === 'codex' ? 'high' : undefined,
      contextWindow: agent === 'codex' ? { used: 340, capacity: 8192 } : undefined,
      usage: { input: 1200, output: 300, cacheRead: 1000, cacheWrite: 0, reasoning: 100, total: 1500 } },
    assistants: [{ ...SHELL_TURN.assistants[0], createdAt: startedAt + 1000, completedAt: startedAt + 5000,
      parts: [{ ...SHELL_TURN.assistants[0].parts[0] as TranscriptToolPart,
        state: { ...(SHELL_TURN.assistants[0].parts[0] as TranscriptToolPart).state,
          input: { command: input.command }, inputJson: JSON.stringify(input), startedAt, completedAt: startedAt + 2500, durationMs: 2500, exitCode: 0 } }] }],
  };
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  const text = () => renderedText(rows.root);
  try {
    act(() => { renderer = create(<AgentChatView {...chatView(chatState([turn])).props} agent={agent} agentStatus="done" />); });
    act(() => { rows = create(translatedBlocks(renderer)); });
    expect(text()).toContain(agent === 'codex' ? 'test-model · high · ◈\u00a01.5K' : 'test-model · ◈\u00a01.5K');
    expect(text()).toContain('Completed');
    expect(text()).toContain(new Date(startedAt + 1000).toLocaleTimeString());
    expect(text()).not.toContain('test-provider');
    expect(text()).not.toContain('Context window');
    const details = rows.root.find(node => String(node.type) === 'Pressable' && node.props.accessibilityLabel === 'Turn details');
    expect(details.props.accessibilityValue.text).toBe('1,500 tokens');
    act(() => { details.props.onPress(); });
    act(() => { rows.update(translatedBlocks(renderer)); });
    expect(text()).toContain('test-provider');
    expect(text().includes('Reasoning level\nhigh')).toBe(agent === 'codex');
    expect(text()).toContain('1,200');
    expect(text().includes('Context window\n0.34K / 8.2K · 4.2%')).toBe(agent === 'codex');
    expect(text()).toContain('Cache reads');
    expect(text()).toContain('Reasoning');
    act(() => { rows.root.find(isToolToggle).props.onPress(); });
    act(() => { rows.update(translatedBlocks(renderer)); });
    expect(text()).toContain('2.5s · Exit 0');
    expect(text()).toContain(new Date(startedAt).toLocaleString());
    expect(rows.root.findAllByType(JsonOutputViewer.type)).toHaveLength(0);
    act(() => { rows.root.find(node => String(node.type) === 'Pressable' && node.props.accessibilityLabel === 'Tool input details').props.onPress(); });
    expect(rows.root.findByType(JsonOutputViewer.type).props.value).toEqual(input);
  } finally {
    act(() => { rows?.unmount(); renderer?.unmount(); });
  }
});

describe('AgentChatView tool output', () => {
  let renderer: ReactTestRenderer;
  let turnRenderer: ReactTestRenderer;
  const nixRg = '/nix/store/abc-ripgrep/bin/rg';
  const nixIp = '/nix/store/def-iproute2/sbin/ip';

  afterEach(() => {
    act(() => renderer?.unmount());
    act(() => turnRenderer?.unmount());
    mockIsDark = false;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test.each([
    { name: 'leading bin executable', command: `${nixRg} --files`, collapsed: 'rg --files' },
    { name: 'leading sbin executable', command: `${nixIp} route`, collapsed: 'ip route' },
    { name: 'argument path', command: `cat ${nixRg}`, collapsed: `cat ${nixRg}` },
    { name: 'quoted argument path', command: `echo "${nixRg}"`, collapsed: `echo "${nixRg}"` },
    { name: 'later pipeline executable', command: `printf text | ${nixRg} text`, collapsed: `printf text | ${nixRg} text` },
    { name: 'later chained command', command: `true && ${nixIp} route`, collapsed: `true && ${nixIp} route` },
    { name: 'leading executable with argument path', command: `${nixRg} pattern ${nixIp}`, collapsed: `rg pattern ${nixIp}` },
    { name: 'leading executable with pipeline', command: `${nixRg} --files | ${nixRg} tsx`, collapsed: `rg --files | ${nixRg} tsx` },
    { name: 'ordinary command', command: 'rg --files src', collapsed: 'rg --files src' },
    { name: 'absolute executable', command: '/usr/bin/rg --files', collapsed: 'rg --files' },
    { name: 'custom executable directory', command: '/opt/tools/custom/tool --flag', collapsed: 'tool --flag' },
    { name: 'root executable', command: '/tool --flag', collapsed: 'tool --flag' },
    { name: 'relative executable', command: './tools/tool --flag', collapsed: 'tool --flag' },
    { name: 'parent relative executable', command: '../tools/tool --flag', collapsed: 'tool --flag' },
    { name: 'local executable', command: 'tools/tool --flag', collapsed: 'tool --flag' },
    { name: 'home executable', command: '~/tools/tool --flag', collapsed: 'tool --flag' },
    { name: 'libexec executable', command: '/nix/store/abc-tool/libexec/tool', collapsed: 'tool' },
    { name: 'bare Nix bin directory', command: '/nix/store/abc-tool/bin/', collapsed: '/nix/store/abc-tool/bin/' },
    { name: 'directory without executable', command: '/opt/tools/ --flag', collapsed: '/opt/tools/ --flag' },
    { name: 'absolute argument path', command: 'cat /usr/local/bin/tool', collapsed: 'cat /usr/local/bin/tool' },
    { name: 'relative argument path', command: 'cat ./tools/tool', collapsed: 'cat ./tools/tool' },
    { name: 'absolute pipeline executable', command: 'printf text | /usr/bin/rg text', collapsed: 'printf text | /usr/bin/rg text' },
    { name: 'absolute executable with pipeline', command: '/usr/bin/rg --files | /usr/bin/sort', collapsed: 'rg --files | /usr/bin/sort' },
    { name: 'adjacent pipeline executable', command: '/usr/bin/rg text|/usr/bin/sort', collapsed: 'rg text|/usr/bin/sort' },
    { name: 'environment assignment', command: 'PATH=/usr/bin rg --files', collapsed: 'PATH=/usr/bin rg --files' },
    { name: 'command substitution', command: '$(/usr/bin/which rg) --files', collapsed: '$(/usr/bin/which rg) --files' },
    { name: 'long command', command: `${nixRg} ${'x'.repeat(180)}`, collapsed: `rg ${'x'.repeat(157)}…` },
  ])('preserves the original $name outside the collapsed shell header', ({ command, collapsed }) => {
    jest.useFakeTimers();
    const output = `executable: ${nixRg}`;
    const tool = failedTool('shell');
    tool.state = { ...tool.state, status: 'completed', input: { command }, output, error: undefined };
    act(() => { renderer = create(chatView(chatState([toolTurn(tool)]))); });
    act(() => { turnRenderer = create(renderedBlocks(renderer)); });
    const toggle = () => turnRenderer.root.find(isToolToggle);
    const header = () => toggle().findByType(SearchText).props.text;
    expect(header()).toBe(collapsed);
    expect(toggle().props.accessibilityLabel).toBe(`Shell, ${collapsed}`);

    act(() => { toggle().props.onPress(); });
    act(() => { turnRenderer.update(renderedBlocks(renderer)); });
    const expandedHeader = command.length > 160 ? `${command.slice(0, 160)}…` : command;
    expect(header()).toBe(expandedHeader);
    expect(toggle().props.accessibilityLabel).toBe(`Shell, ${expandedHeader}`);
    expect(turnRenderer.root.findByType(NativeCodeBlock).props.content).toBe(command);
    expect(turnRenderer.root.findAllByType(SearchText).some(node => node.props.text === output)).toBe(true);
    act(() => { turnRenderer.root.find(node => String(node.type) === 'Pressable' && node.props.accessibilityLabel === 'Copy shell command and output').props.onPress(); });
    expect(Clipboard.setString).toHaveBeenLastCalledWith(`$ ${command}\n\n${output}`);
    expect(tool.state.input.command).toBe(command);

    act(() => { toggle().props.onPress(); });
    act(() => { turnRenderer.update(renderedBlocks(renderer)); });
    expect(header()).toBe(collapsed);
  });

  test.each([nixRg, '/usr/bin/rg', './tools/tool'])('leaves %s in other tool headers unchanged', path => {
    const tool = failedTool('shell');
    tool.tool = 'mcp__data';
    tool.state = { ...tool.state, status: 'completed', input: { description: path }, error: undefined };
    act(() => { renderer = create(chatView(chatState([toolTurn(tool)]))); });
    act(() => { turnRenderer = create(renderedBlocks(renderer)); });
    expect(turnRenderer.root.find(isToolToggle).findAllByType(SearchText).map(node => node.props.text))
      .toContain(path);
  });

  test.each(['single line', 'heredoc'])('bounds a large %s command header while retaining expanded content, copy and search', async shape => {
    jest.useFakeTimers();
    const body = '正文 mixed text '.repeat(1500);
    const command = shape === 'heredoc' ? `cat > chapter.txt <<'EOF'\n${body}\nEOF` : `printf '${body}'`;
    const output = 'large tool output '.repeat(1500);
    const tool = failedTool('shell');
    tool.state = { ...tool.state, status: 'completed', input: { command }, output, error: undefined };
    act(() => { renderer = create(<AgentChatView {...chatView(chatState([toolTurn(tool)])).props} searchOpen />); });
    act(() => { turnRenderer = create(renderedBlocks(renderer)); });
    act(() => { renderer.root.findByType(ChatSearchBar).props.search.setQuery('正文'); });
    await act(async () => { jest.advanceTimersByTime(CHAT_SEARCH_DELAY_MS); });
    const toggle = () => turnRenderer.root.find(node => isToolToggle(node) && node.props.accessibilityState);
    const header = () => toggle().findAllByType(SearchText).map(node => node.props.text).join('');
    expect(header()).toContain(shape === 'heredoc' ? "cat > chapter.txt <<'EOF'…" : 'printf');
    expect(header().length).toBeLessThan(200);
    expect(toggle().props.accessibilityLabel.length).toBeLessThan(200);
    expect(turnRenderer.root.findAllByType(NativeCodeBlock)).toHaveLength(0);
    expect(turnRenderer.root.findAllByType(SearchText).some(node => node.props.text === output)).toBe(false);
    expect(mockSearch).toHaveBeenLastCalledWith('正文');

    act(() => { toggle().props.onPress(); });
    act(() => { turnRenderer.update(renderedBlocks(renderer)); });
    expect(header().length).toBeLessThan(200);
    expect(turnRenderer.root.findByType(NativeCodeBlock).props.content).toBe(command);
    act(() => { turnRenderer.root.find(node => String(node.type) === 'Pressable' && node.props.accessibilityLabel === 'Copy shell command and output').props.onPress(); });
    expect(Clipboard.setString).toHaveBeenLastCalledWith(`$ ${command}\n\n${output}`);

    act(() => { toggle().props.onPress(); });
    act(() => { turnRenderer.update(renderedBlocks(renderer)); });
    expect(turnRenderer.root.findAllByType(NativeCodeBlock)).toHaveLength(0);
    expect(turnRenderer.root.findAllByType(SearchText).every(node => node.props.text.length < 200)).toBe(true);
  });

  test('bounds generic tool descriptions and argument previews before rendering', () => {
    const tool = failedTool('shell');
    tool.tool = 'mcp__data';
    tool.state = {
      ...tool.state,
      status: 'completed',
      input: { description: '描述 '.repeat(7000), value: 'value '.repeat(7000) },
      error: undefined,
    };
    act(() => { renderer = create(chatView(chatState([toolTurn(tool)]))); });
    act(() => { turnRenderer = create(renderedBlocks(renderer)); });
    const previews = turnRenderer.root.findAllByType(SearchText).map(node => node.props.text);
    expect(previews.some(text => text.startsWith('描述'))).toBe(true);
    expect(previews.some(text => text.startsWith('value='))).toBe(true);
    expect(previews.every(text => text.length < 200)).toBe(true);
  });

  test('defers JSON parsing and rendering until expansion and reuses unchanged output', () => {
    const detect = jest.spyOn(toolOutput, 'parseJsonToolOutput');
    const tool = failedTool('shell');
    tool.tool = 'mcp__data';
    tool.state = { ...tool.state, status: 'completed', error: undefined, output: '{"value":1}' };
    act(() => { renderer = create(chatView(chatState([toolTurn(tool)]))); });
    act(() => { turnRenderer = create(renderedBlocks(renderer)); });
    expect(detect).not.toHaveBeenCalled();
    expect(turnRenderer.root.findAllByType(JsonOutputViewer.type)).toHaveLength(0);
    const toggle = turnRenderer.root.find(node => isToolToggle(node) && node.props.accessibilityState?.expanded === false);
    expect(Haptics.selectionAsync).not.toHaveBeenCalled();
    act(() => { toggle.props.onPress(); });
    expect(Haptics.selectionAsync).toHaveBeenCalledTimes(1);
    act(() => { turnRenderer.update(renderedBlocks(renderer)); });
    expect(detect).toHaveBeenCalledTimes(1);
    expect(turnRenderer.root.findAllByType(JsonOutputViewer.type)).toHaveLength(1);
    act(() => { turnRenderer.update(renderedBlocks(renderer)); });
    expect(detect).toHaveBeenCalledTimes(1);
  });

  test.each([
    { name: 'mcp__data', isDark: false },
    { name: 'mcp__data', isDark: true },
    { name: 'websearch', isDark: false },
    { name: 'shell', isDark: true },
  ])('highlights JSON from $name (isDark=$isDark) and preserves copy and search', async ({ name, isDark }) => {
    jest.useFakeTimers();
    mockIsDark = isDark;
    const output = ' {"count": 42,"items":[true,null,"value"]}\n';
    const tool = failedTool('shell');
    tool.tool = name;
    tool.state = { ...tool.state, status: 'completed', error: undefined, output };
    act(() => { renderer = create(<AgentChatView {...chatView(chatState([toolTurn(tool)])).props} searchOpen />); });
    act(() => { turnRenderer = create(renderedBlocks(renderer)); });
    const toggle = turnRenderer.root.find(node => isToolToggle(node) && node.props.accessibilityState?.expanded === false);
    act(() => { toggle.props.onPress(); });
    act(() => { renderer.root.findByType(ChatSearchBar).props.search.setQuery('"count": 42'); });
    await act(async () => { jest.advanceTimersByTime(CHAT_SEARCH_DELAY_MS); });
    await act(async () => { turnRenderer.update(renderedBlocks(renderer)); });

    const json = turnRenderer.root.findByType(JsonOutputViewer.type);
    expect(json.props.value).toEqual({ count: 42, items: [true, null, 'value'] });
    expect(json.findAll(node => String(node.type) === 'Text' && node.props.selectable === true).length).toBeGreaterThan(0);
    const original = name === 'shell' ? `$ exit 1\n\n${output}` : output;
    const highlights = json.findAllByProps({ testID: 'search-highlight' });
    expect(highlights.map(node => node.props.children).join('')).toBe('"count": 42');
    expect(turnRenderer.root.findAllByType(NativeCodeBlock)).toHaveLength(name === 'shell' ? 1 : 0);
    const copyLabel = name === 'shell' ? 'Copy shell command and output' : 'Copy tool output';
    const copy = turnRenderer.root.find(node => String(node.type) === 'Pressable' && node.props.accessibilityLabel === copyLabel);
    jest.mocked(Clipboard.setString).mockImplementationOnce(() => {
      throw new Error('Clipboard unavailable');
    });
    expect(() => act(() => { copy.props.onPress(); })).toThrow('Clipboard unavailable');
    expect(Haptics.notificationAsync).not.toHaveBeenCalled();
    act(() => { copy.props.onPress(); });
    expect(Clipboard.setString).toHaveBeenLastCalledWith(original);
    expect(Haptics.notificationAsync).toHaveBeenCalledTimes(1);
    expect(Haptics.notificationAsync).toHaveBeenCalledWith(Haptics.NotificationFeedbackType.Success);

    act(() => { toggle.props.onPress(); });
    act(() => { turnRenderer.update(renderedBlocks(renderer)); });
    expect(turnRenderer.root.findAllByType(JsonOutputViewer.type)).toHaveLength(0);
    expect(turnRenderer.root.findAllByType(NativeCodeBlock)).toHaveLength(0);
  });

  test.each(['{"incomplete":', 'plain output'])('keeps %s as selectable text', output => {
    const tool = failedTool('shell');
    tool.tool = 'mcp__data';
    tool.state = { ...tool.state, status: 'completed', error: undefined, output };
    act(() => { renderer = create(chatView(chatState([toolTurn(tool)]))); });
    act(() => { turnRenderer = create(renderedBlocks(renderer)); });
    const toggle = turnRenderer.root.find(node => isToolToggle(node) && node.props.accessibilityState?.expanded === false);
    act(() => { toggle.props.onPress(); });
    act(() => { turnRenderer.update(renderedBlocks(renderer)); });
    expect(turnRenderer.root.findAllByType(JsonOutputViewer.type)).toHaveLength(0);
    const selectedText = turnRenderer.root.find(node => String(node.type) === 'Text' && node.props.selectable === true);
    expect(selectedText.findByType(SearchText).props.text).toBe(output);
  });

  test.each(['shell', 'write'] as const)('confirms a %s code-block copy then restores the copy icon', tool => {
    jest.useFakeTimers();
    act(() => { renderer = create(chatView(chatState([toolTurn(failedTool(tool))]))); });
    act(() => { turnRenderer = create(renderedBlocks(renderer)); });
    const toggle = turnRenderer.root.find(node => isToolToggle(node) && node.props.accessibilityState?.expanded === false);
    act(() => { toggle.props.onPress(); });
    act(() => { turnRenderer.update(renderedBlocks(renderer)); });
    const label = tool === 'shell' ? 'Copy shell command and output' : 'Copy tool output';
    const copy = () => turnRenderer.root.find(node => String(node.type) === 'Pressable' && node.props.accessibilityLabel === label);
    expect(copy().findAll(node => String(node.type) === 'Copy')).toHaveLength(1);
    act(() => { copy().props.onPress(); });
    expect(Clipboard.setString).toHaveBeenLastCalledWith(tool === 'shell' ? '$ exit 1\n\ncommand failed output' : 'replacement');
    expect(copy().findAll(node => String(node.type) === 'Check')).toHaveLength(1);
    act(() => { jest.advanceTimersByTime(COPY_FEEDBACK_MS); });
    expect(copy().findAll(node => String(node.type) === 'Copy')).toHaveLength(1);
  });

  test.each([false, true])('renders shell commands natively and keeps output scrollable (isDark=%s)', isDark => {
    mockIsDark = isDark;
    act(() => {
      renderer = create(chatView(chatState([SHELL_TURN])));
    });
    act(() => {
      turnRenderer = create(renderedBlocks(renderer));
    });

    const toggle = turnRenderer.root.find(node => (
      isToolToggle(node)
      && node.props.accessibilityState?.expanded === false
    ));
    act(() => {
      void toggle.props.onPress();
    });
    act(() => { turnRenderer.update(renderedBlocks(renderer)); });

    const expandedToggle = turnRenderer.root.find(node => (
      isToolToggle(node)
      && node.props.accessibilityState?.expanded === true
    ));
    const horizontalScroller = turnRenderer.root.find(node => (
      String(node.type) === 'ScrollView' && node.props.horizontal === true
    ));
    const shellText = horizontalScroller.find(node => (
      String(node.type) === 'Text' && node.props.selectable === true
    ));
    expect(expandedToggle.findAll(node => String(node.type) === 'ScrollView')).toHaveLength(0);
    expect(turnRenderer.root.findByType(NativeCodeBlock).props).toMatchObject({
      content: 'printf a-very-long-command-that-exceeds-the-chat-width',
      language: 'bash',
    });
    expect(shellText.findByType(SearchText).props.text).toBe(
      'a-very-long-output-row-that-also-exceeds-the-chat-width',
    );
    expect(shellText.props.className).toBe('font-mono text-[11px] leading-[17px] text-foreground');
    expect(turnRenderer.root.findAll(node => String(node.type) === 'ScrollView')).toHaveLength(1);
    expect(horizontalScroller.props.className).toBe('w-full');
    expect(horizontalScroller.props.nestedScrollEnabled).toBe(true);
  });

  test('renders a running command natively before output arrives, only after expansion', () => {
    const tool = failedTool('shell');
    tool.state = { ...tool.state, status: 'running', input: { command: 'rg --files src' }, output: undefined, error: undefined };
    act(() => { renderer = create(chatView(chatState([toolTurn(tool)]))); });
    act(() => { turnRenderer = create(renderedBlocks(renderer)); });
    expect(turnRenderer.root.findAllByType(NativeCodeBlock)).toHaveLength(0);
    const toggle = turnRenderer.root.find(node => isToolToggle(node) && node.props.accessibilityState?.expanded === false);
    act(() => { toggle.props.onPress(); });
    act(() => { turnRenderer.update(renderedBlocks(renderer)); });
    expect(turnRenderer.root.findByType(NativeCodeBlock).props).toMatchObject({ content: 'rg --files src', language: 'bash' });
    expect(turnRenderer.root.findAllByType(JsonOutputViewer.type)).toHaveLength(0);
  });

  test.each(['shell', 'write'] as const)(
    'keeps a failed %s tool collapsed until manually expanded',
    tool => {
      const turn = toolTurn(failedTool(tool));
      act(() => {
        renderer = create(chatView(chatState([turn])));
      });
      act(() => {
        turnRenderer = create(renderedBlocks(renderer));
      });

      const collapsedToggle = turnRenderer.root.find(node => (
        isToolToggle(node)
        && node.props.accessibilityState?.expanded === false
      ));
      expect(turnRenderer.root.find(node => String(node.type) === 'CircleAlert')).toBeDefined();
      expect(turnRenderer.root.find(node => (
        String(node.type) === 'View'
        && node.props.className?.includes('bg-destructive/10')
      ))).toBeDefined();
      expect(turnRenderer.root.findAll(node => node.props?.text === `${tool} failed details`)).toHaveLength(0);

      act(() => {
        void collapsedToggle.props.onPress();
      });
      act(() => { turnRenderer.update(renderedBlocks(renderer)); });

      expect(turnRenderer.root.find(node => (
        isToolToggle(node)
        && node.props.accessibilityState?.expanded === true
      ))).toBeDefined();
      expect(turnRenderer.root.findAll(node => node.props?.text === `${tool} failed details`)).not.toHaveLength(0);
    },
  );

  test('does not expand when a running tool transitions to an error', () => {
    const running = failedTool('shell');
    running.state = { ...running.state, error: undefined, status: 'running' };
    const runningTurn = toolTurn(running);
    act(() => {
      renderer = create(chatView(chatState([runningTurn])));
    });
    act(() => {
      turnRenderer = create(renderedBlocks(renderer));
    });

    const failedTurn = toolTurn(failedTool('shell'));
    act(() => { renderer.update(chatView(chatState([failedTurn]))); });
    act(() => { turnRenderer.update(renderedBlocks(renderer)); });

    expect(turnRenderer.root.find(node => (
      isToolToggle(node)
      && node.props.accessibilityState?.expanded === false
    ))).toBeDefined();
    expect(turnRenderer.root.findAll(node => node.props?.text === 'shell failed details')).toHaveLength(0);
  });

  test('retains expansion by block identity when a tool scrolls out and back into the list', () => {
    const first = failedTool('shell');
    const second = { ...first, id: 'second-tool', callId: 'second-call' };
    const turn = toolTurn(first);
    turn.assistants[0].parts.push(second);
    act(() => { renderer = create(chatView(chatState([turn]))); });
    const row = (index: number) => {
      const list = flatList(renderer);
      return list.props.renderItem({ item: list.props.data[index], index });
    };
    act(() => { turnRenderer = create(row(0)); });
    const toggle = () => turnRenderer.root.find(node => isToolToggle(node)
      && typeof node.props.accessibilityState?.expanded === 'boolean');
    act(() => { toggle().props.onPress(); });
    act(() => { turnRenderer.update(row(0)); });
    expect(toggle().props.accessibilityState.expanded).toBe(true);
    act(() => { turnRenderer.update(row(1)); });
    expect(toggle().props.accessibilityState.expanded).toBe(false);
    act(() => { turnRenderer.update(row(0)); });
    expect(toggle().props.accessibilityState.expanded).toBe(true);
  });
});

test.each([
  { agent: 'codex' as const, tool: 'functions · request_user_input_async' },
  { agent: 'claude' as const, tool: 'AskUserQuestion' },
  { agent: 'opencode' as const, tool: 'question' },
])(
  '$agent shows a read-only question from transcript data while the pane is idle',
  ({ agent, tool }) => {
    const summary = 'Database\nWhich database?\n• SQLite: Local storage\n• Postgres: Shared storage';
    const part: TranscriptToolPart = {
      ...failedTool('shell'), tool,
      state: { input: { question_summary: summary }, status: 'running', files: [], loaded: [], diagnostics: [] },
    };
    const state = chatState([toolTurn(part)]);
    const props = { ...chatView(state).props, agent, agentStatus: 'idle' as const };
    let renderer!: ReactTestRenderer;
    let rows!: ReactTestRenderer;
    act(() => { renderer = create(<AgentChatView {...props} />); });
    act(() => { rows = create(renderedBlocks(renderer)); });
    expect(rows.root.findByProps({ testID: 'agent-question-notice' })).toBeDefined();
    expect(rows.root.findByType(SearchText).props.text).toBe(summary);
    for (const type of ['Input', 'Button', 'ActivityIndicator']) {
      expect(rows.root.findAll(node => String(node.type) === type)).toHaveLength(0);
    }
    act(() => { renderer.update(<AgentChatView {...props} active={false} state={{ ...state, status: 'stale' }} />); });
    act(() => { rows.update(renderedBlocks(renderer)); });
    expect(rows.root.findByType(SearchText).props.text).toBe(summary);
    act(() => { rows.unmount(); renderer.unmount(); });
  },
);

test('a blocked pane without transcript input events does not invent a notice', () => {
  let renderer!: ReactTestRenderer;
  let footer!: ReactTestRenderer;
  act(() => { renderer = create(<AgentChatView {...chatView(chatState([])).props} agentStatus="blocked" />); });
  act(() => { footer = create(flatList(renderer).props.ListFooterComponent as ReactElement); });
  expect(footer.root.findAll(node => String(node.type) === 'Text')).toHaveLength(0);
  act(() => { footer.unmount(); renderer.unmount(); });
});

test.each([
  { agent: 'codex' as const, tool: 'functions · request_user_input_async' },
  { agent: 'claude' as const, tool: 'AskUserQuestion' },
  { agent: 'opencode' as const, tool: 'question' },
  { agent: 'codex' as const, tool: undefined },
])('$agent adds exact option labels from a recorded $tool question to the composer', ({ agent, tool }) => {
  const addToComposer = jest.fn();
  jest.mocked(Clipboard.setString).mockClear();
  const label = 'SQLite: local ✓';
  const questions = [{
    header: 'Database', question: 'Which database?', multiple: false,
    options: [{ label, description: 'Local storage' }, { label: 'Postgres' }],
  }];
  const part: TranscriptPart = tool ? {
    ...failedTool('shell'), tool,
    state: { input: {}, status: 'completed', files: [], loaded: [], diagnostics: [], questions },
  } : { type: 'notice', id: 'question', level: 'info', text: 'Codex asked a question.', questions };
  const props = { ...chatView({ ...chatState([toolTurn(part)]), status: 'stale' }).props, agent, active: false, visible: true };
  const view = (visible = true) => <ChatComposerSelection.Provider value={addToComposer}>
    <AgentChatView {...props} visible={visible} />
  </ChatComposerSelection.Provider>;
  let renderer!: ReactTestRenderer;
  let rows!: ReactTestRenderer;
  try {
    act(() => { renderer = create(view()); });
    act(() => { rows = create(translatedBlocks(renderer)); });
    const option = (text: string) => rows.root.find(node => String(node.type) === 'Pressable'
      && node.props.accessibilityLabel === `Use option ${text}`);
    expect(option(label).props.accessibilityHint).toBe('Adds the option label to the chat composer without sending');
    act(() => { option(label).props.onPress(); });
    expect(addToComposer).toHaveBeenLastCalledWith(label);
    expect(Haptics.selectionAsync).toHaveBeenCalled();
    act(() => { option('Postgres').props.onPress(); });
    expect(addToComposer).toHaveBeenLastCalledWith('Postgres');
    expect(Clipboard.setString).not.toHaveBeenCalled();
    expect(rows.root.findAll(node => String(node.type) === 'Input')).toHaveLength(0);
    addToComposer.mockClear();
    act(() => { renderer.update(view(false)); });
    act(() => { option(label).props.onPress(); });
    expect(addToComposer).not.toHaveBeenCalled();
  } finally {
    act(() => { rows?.unmount(); renderer?.unmount(); });
  }
});

describe('AgentChatView activity presentation', () => {
  let renderer: ReactTestRenderer;
  let turnRenderer: ReactTestRenderer;

  beforeEach(() => {
    act(() => {
      renderer = create(chatView(chatState([])));
      turnRenderer = create(<Fragment />);
    });
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    act(() => turnRenderer?.unmount());
  });

  function renderTurn(turn: TranscriptTurn) {
    act(() => {
      renderer.update(chatView(chatState([turn])));
    });
    act(() => {
      const row = renderedBlocks(renderer);
      turnRenderer.update(row);
    });
  }

  function thinkingIndicators() {
    return turnRenderer.root.findAll(node => (
      String(node.type) === 'View' && node.props.accessibilityLiveRegion === 'polite'
    ));
  }

  test('a compaction notice expands and collapses only when its summary is available', () => {
    const notice = { type: 'notice', id: 'compact', level: 'info', text: 'Context compacted' } as const;
    const summary = 'Finished the migration.\n\n**Next step**: run the checks.';
    const toggles = () => turnRenderer.root.findAll(node => String(node.type) === 'Pressable'
      && node.props.accessibilityLabel === notice.text);
    const body = () => turnRenderer.root.findAll(node => String(node.type) === 'MarkdownText'
      && node.props.content === summary);
    renderTurn(toolTurn(notice));
    expect(toggles()).toHaveLength(0);
    expect(turnRenderer.root.findByProps({ text: notice.text })).toBeDefined();

    renderTurn(toolTurn({ ...notice, summary }));
    expect(toggles()).toHaveLength(1);
    expect(body()).toHaveLength(0);
    for (const expanded of [true, false]) {
      act(() => { toggles()[0].props.onPress(); });
      act(() => { turnRenderer.update(renderedBlocks(renderer)); });
      expect(toggles()[0].props.accessibilityState.expanded).toBe(expanded);
      expect(body()).toHaveLength(expanded ? 1 : 0);
    }
  });

  test('shows a terminal icon for shell tools and keeps the command accessible', () => {
    renderTurn(toolTurn(failedTool('shell')));
    expect(turnRenderer.root.find(node => String(node.type) === 'SquareTerminal')).toBeDefined();
    expect(turnRenderer.root.findAll(node => node.props?.text === 'Shell')).toHaveLength(0);
    expect(turnRenderer.root.find(node => isToolToggle(node)
      && node.props.accessibilityState?.expanded === false).props.accessibilityLabel)
      .toBe('Shell, exit 1');
  });

  test.each(['text', 'reasoning'] as const)(
    'streams unfinished %s without adding a generic placeholder on completion',
    type => {
      const message = {
        id: 'assistant', role: 'assistant' as const, diffs: [],
        parts: [{ type, id: 'text', text: 'I will check that.' }],
      };
      const turn = { ...TURN, assistants: [message] };
      renderTurn(turn);
      expect(turnRenderer.root.find(node => String(node.type) === 'MarkdownText').props.streaming).toBe(true);
      expect(thinkingIndicators()).toHaveLength(0);

      renderTurn({ ...turn, assistants: [{ ...message, completedAt: 2 }] });
      expect(turnRenderer.root.find(node => String(node.type) === 'MarkdownText').props.streaming).toBe(false);
      expect(thinkingIndicators()).toHaveLength(0);

      // A new, unfinished message can stream even after earlier text completed.
      renderTurn({ ...turn, assistants: [
        { ...message, completedAt: 2 },
        { ...message, id: 'next', parts: [{ type, id: 'next-text', text: 'Here is' }] },
      ] });
      expect(turnRenderer.root.findAll(node => String(node.type) === 'MarkdownText').map(node => node.props.streaming))
        .toEqual([false, true]);
      expect(thinkingIndicators()).toHaveLength(0);
    },
  );

  test.each(['pending', 'running'] as const)(
    'shows the %s tool spinner without redundant thinking and removes it on completion',
    status => {
      const tool = failedTool('shell');
      tool.state = { ...tool.state, error: undefined, status };
      const turn = {
        ...TURN,
        assistants: [{
          id: 'assistant', role: 'assistant' as const, diffs: [], completedAt: 2,
          parts: [{ type: 'text' as const, id: 'text', text: 'I will check that.' }, tool],
        }],
      };
      renderTurn(turn);
      expect(turnRenderer.root.findAll(node => String(node.type) === 'ActivityIndicator')).toHaveLength(1);
      expect(thinkingIndicators()).toHaveLength(0);
      expect(turnRenderer.root.find(node => String(node.type) === 'MarkdownText').props.streaming).toBe(false);

      renderTurn({ ...turn, assistants: [{ ...turn.assistants[0], parts: [
        turn.assistants[0].parts[0],
        { ...tool, state: { ...tool.state, status: 'completed' } },
      ] }] });
      expect(turnRenderer.root.findAll(node => String(node.type) === 'ActivityIndicator')).toHaveLength(0);
      expect(thinkingIndicators()).toHaveLength(0);
    },
  );

  test('shows a completed web search and its results while the turn is still working', () => {
    const tool: TranscriptToolPart = {
      id: 'exec-search', callId: 'exec-search', type: 'tool', tool: 'websearch',
      state: {
        status: 'completed', input: { query: 'weather history' },
        output: '[{"title":"Weather history","url":"https://example.test/weather"}]',
        files: [], diagnostics: [], loaded: [],
      },
    };
    renderTurn({ ...toolTurn(tool), status: 'working' });
    expect(turnRenderer.root.find(node => String(node.type) === 'Search')).toBeDefined();
    expect(turnRenderer.root.findAll(node => node.props?.text === 'Web search')).toHaveLength(0);
    expect(turnRenderer.root.find(node => node.props?.text === 'weather history')).toBeDefined();
    expect(thinkingIndicators()).toHaveLength(0);
    const toggle = turnRenderer.root.find(node => isToolToggle(node)
      && node.props.accessibilityState?.expanded === false);
    expect(toggle.props.accessibilityLabel).toBe('Web search, weather history');
    act(() => { toggle.props.onPress(); });
    act(() => { turnRenderer.update(renderedBlocks(renderer)); });
    expect(turnRenderer.root.findByType(JsonOutputViewer.type).props.value)
      .toEqual([{ title: 'Weather history', url: 'https://example.test/weather' }]);
  });

  test('a read tool supplies the only activity indicator', () => {
    const tool = failedTool('shell');
    tool.tool = 'read';
    tool.state = { ...tool.state, error: undefined, status: 'running', input: { path: 'README.md' } };
    renderTurn({ ...toolTurn(tool), status: 'working' });
    expect(turnRenderer.root.findAll(node => String(node.type) === 'ActivityIndicator')).toHaveLength(1);
    expect(thinkingIndicators()).toHaveLength(0);
  });
});

describe('AgentChatView pinned context', () => {
  let renderer: ReactTestRenderer;
  let turn: TranscriptTurn;
  const scrollToIndex = jest.fn();
  const scrollToEnd = jest.fn();
  const scrollToOffset = jest.fn();
  const firstPrompt = {
    id: 'first-prompt', role: 'user' as const, diffs: [],
    parts: [{ id: 'first-text', type: 'text' as const, text: 'First question\n  with spacing' }],
  };
  const followup = {
    ...firstPrompt, id: 'followup',
    parts: [{ id: 'followup-text', type: 'text' as const, text: 'Follow-up question' }],
  };
  const earlierAnswer = {
    id: 'earlier-answer', role: 'assistant' as const, diffs: [], completedAt: 2,
    parts: [{ id: 'answer-text', type: 'text' as const, text: 'Earlier answer' }],
  };
  const layouts = [
    { y: 0, height: 100 }, { y: 100, height: 500 },
    { y: 600, height: 300 }, { y: 900, height: 400 }, { y: 1300, height: 1 },
  ];
  let rowLayouts: typeof layouts;
  const pinnedPrompts = () => renderer.root.findAllByProps({ testID: 'chat-pinned-prompt' });
  const activityStrips = () => renderer.root.findAllByProps({ testID: 'chat-pinned-activity' });
  const workingLabel = (): string => renderer.root.findByProps({ testID: 'chat-working-status' }).props.accessibilityLabel;
  const activityButton = () => renderer.root.find(node => String(node.type) === 'Pressable'
    && node.props.accessibilityLabel?.startsWith('Current activity:'));
  const view = (options: Partial<React.ComponentProps<typeof AgentChatView>> = {}) => (
    <AgentChatView {...chatView(chatState([turn])).props} contentInsets={{ ...CONTENT_INSETS, top: 24 }} {...options} />
  );
  const scrollTo = (offset: number) => act(() => {
    const list = flatList(renderer);
    list.props.onScrollBeginDrag(scrollEvent(1600, 2000));
    list.props.onScroll(scrollEvent(offset, 2000));
    list.props.onScrollEndDrag(scrollEvent(offset, 2000));
  });
  const setParts = (parts: TranscriptPart[], completedAt?: number) => {
    const latest = { ...turn.assistants[1], parts, completedAt };
    turn = { ...turn, assistants: [earlierAnswer, latest], messages: [firstPrompt, earlierAnswer, followup, latest] };
    act(() => { renderer.update(view()); });
  };

  beforeEach(() => {
    jest.useFakeTimers();
    mockRenderChatCells = true;
    scrollToIndex.mockReset(); scrollToEnd.mockReset(); scrollToOffset.mockReset();
    rowLayouts = layouts;
    const latest = {
      ...SHELL_TURN.assistants[0],
      parts: SHELL_TURN.assistants[0].parts.map(part => part.type === 'tool'
        ? { ...part, state: { ...part.state, status: 'running' as const, input: { command: 'echo active' } } } : part),
    };
    turn = {
      ...TURN, assistants: [earlierAnswer, latest],
      messages: [firstPrompt, earlierAnswer, followup, latest],
    };
    act(() => {
      renderer = create(view(), {
        createNodeMock: element => element.type === 'FlashList' ? {
          scrollToIndex, scrollToEnd, scrollToOffset,
          getLayout: (index: number) => rowLayouts[index],
          getChildContainerDimensions: () => {
            const last = rowLayouts[rowLayouts.length - 1];
            return { height: last.y + last.height };
          },
          getFirstItemOffset: () => 40,
          getWindowSize: () => ({ height: 400 }),
          getAbsoluteLastScrollOffset: () => 1600,
        } : null,
      });
    });
    act(() => {
      chatViewport(renderer).props.onLayout({ nativeEvent: { layout: { height: 400 } } });
      flatList(renderer).props.onContentSizeChange(0, 2000);
      flatList(renderer).props.onScroll(scrollEvent(1600, 2000));
      flatList(renderer).props.onViewableItemsChanged({ viewableItems: [{ item: finalBlock(renderer, turn), isViewable: true }] });
      flatList(renderer).props.onLoad();
    });
    scrollToIndex.mockClear(); scrollToEnd.mockClear(); scrollToOffset.mockClear();
  });
  afterEach(() => {
    act(() => { renderer.unmount(); });
    mockRenderChatCells = false;
    jest.useRealTimers();
  });

  test('keeps a single visible prompt inline at the end of a bottom-aligned conversation', () => {
    turn = { ...turn, status: 'idle', assistants: [earlierAnswer], messages: [firstPrompt, earlierAnswer] };
    rowLayouts = [{ y: 0, height: 100 }, { y: 100, height: 79 }, { y: 179, height: 1 }];
    act(() => { renderer.update(view({ agentStatus: 'idle' })); });
    act(() => { flatList(renderer).props.onScroll(scrollEvent(210, 610)); });
    expect(pinnedPrompts()).toHaveLength(0);
  });

  test('follows the prompt above the screen, including follow-ups within a single turn, and yields to visible prompts', () => {
    scrollTo(180);
    expect(pinnedPrompts()[0].props.accessibilityLabel).toBe('Jump to prompt: First question with spacing');
    expect(pinnedPrompts()[0].props.style.top).toBe(24);
    scrollTo(580);
    expect(pinnedPrompts()[0].props.accessibilityLabel).toContain('First question');
    // The long follow-up is partially visible. Do not cover it with the previous prompt.
    scrollTo(650);
    expect(pinnedPrompts()).toHaveLength(0);
    scrollTo(850);
    expect(pinnedPrompts()).toHaveLength(0);
    scrollTo(950);
    expect(pinnedPrompts()[0].props.accessibilityLabel).toBe('Jump to prompt: Follow-up question');
    scrollTo(500);
    expect(pinnedPrompts()[0].props.accessibilityLabel).toContain('First question');
    scrollTo(50);
    expect(pinnedPrompts()).toHaveLength(0);
  });

  test('tapping the pinned prompt reveals its original row without re-enabling follow', () => {
    scrollTo(950);
    act(() => { pinnedPrompts()[0].props.onPress(); });
    expect(scrollToIndex).toHaveBeenCalledWith({ index: 2, animated: false, viewOffset: 24 });
    act(() => {
      flatList(renderer).props.onMomentumScrollBegin();
      flatList(renderer).props.onScroll(scrollEvent(616, 2000));
      flatList(renderer).props.onMomentumScrollEnd(scrollEvent(616, 2000));
      flatList(renderer).props.onContentSizeChange(0, 2100);
    });
    expect(pinnedPrompts()).toHaveLength(0);
    expect(scrollToEnd).not.toHaveBeenCalled();
  });

  test('the floating retry notice leaves room for the pinned prompt without changing list spacing', () => {
    scrollTo(180);
    const headerHeight = flatList(renderer).props.ListHeaderComponent.props.height;
    const label = pinnedPrompts()[0].props.accessibilityLabel;
    for (const error of ['Rebinding remote transcript', 'Failed to open the remote transcript channel']) {
      act(() => { renderer.update(view({ state: { ...chatState([turn]), status: 'stale', error } })); });
      const notice = renderer.root.find(node => String(node.type) === 'View' && node.props.testID === 'chat-transcript-notice');
      const bounds: { top: number; height: number } = notice.props.style;
      expect(bounds.top + bounds.height).toBeLessThanOrEqual(pinnedPrompts()[0].props.style.top);
      expect(pinnedPrompts()[0].props.accessibilityLabel).toBe(label);
      expect(flatList(renderer).props.ListHeaderComponent.props.height).toBe(headerHeight);
    }
    expect(scrollToEnd).not.toHaveBeenCalled();
    expect(scrollToOffset).not.toHaveBeenCalled();
  });

  test('supports image-only prompts, bounds pasted previews, and yields while searching', () => {
    const imagePrompt = { ...followup, parts: [{ id: 'image', type: 'image' as const, source: '/uploads/photo.png' }] };
    turn = { ...turn, messages: [firstPrompt, earlierAnswer, imagePrompt, turn.assistants[1]] };
    act(() => { renderer.update(view()); });
    scrollTo(950);
    expect(pinnedPrompts()[0].props.accessibilityLabel).toBe('Jump to prompt: [Image]');
    const pasted = { ...followup, parts: [{ id: 'paste', type: 'text' as const, text: 'Very long prompt '.repeat(1000) }] };
    turn = { ...turn, messages: [firstPrompt, earlierAnswer, pasted, turn.assistants[1]] };
    act(() => { renderer.update(view()); });
    expect(pinnedPrompts()[0].props.accessibilityLabel.length).toBeLessThan(300);
    expect(pinnedPrompts()[0].props.accessibilityLabel).toContain('…');
    act(() => { renderer.update(view({ searchOpen: true })); });
    expect(pinnedPrompts()).toHaveLength(0);
    act(() => { renderer.update(view({ searchOpen: false })); });
    expect(pinnedPrompts()).toHaveLength(1);
  });

  test('keeps the latest running activity visible during scrolling and updates it without moving the reader', () => {
    expect(activityStrips()).toHaveLength(0);
    expect(flatList(renderer).findByProps({ testID: 'chat-inline-working' })).toBeDefined();
    scrollTo(180);
    // The activity stays visible during the drag and the scroll-idle delay.
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Shell, echo active');
    const tool = turn.assistants[1].parts[0] as TranscriptToolPart;
    setParts([tool, { ...tool, id: 'read', callId: 'read', tool: 'read', state: { ...tool.state, input: { path: '/repo/src/main.rs' } } }]);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Read, main.rs');
    act(() => { flatList(renderer).props.onContentSizeChange(0, 2200); });
    expect(scrollToEnd).not.toHaveBeenCalled();
    expect(scrollToIndex).not.toHaveBeenCalled();
    expect(scrollToOffset).not.toHaveBeenCalled();
    setParts([{ id: 'stream', type: 'text', text: 'Here is the current answer' }]);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Read, main.rs');
    act(() => { jest.advanceTimersByTime(3_000); });
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Here is the current answer');
    setParts([{ id: 'reasoning', type: 'reasoning', text: 'Checking the result' }]);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Checking the result');
    setParts([{ ...tool, state: { ...tool.state, status: 'completed' } }]);
    expect(activityStrips()).toHaveLength(0);
  });

  test.each(['tool', 'response', 'summary'] as const)(
    'pins %s activity only away from the latest output and preserves the footer space',
    kind => {
      if (kind === 'response') setParts([{ id: 'stream', type: 'text', text: 'Answer in progress' }]);
      if (kind === 'summary') setParts([{ id: 'summary', type: 'reasoning', text: 'Checking the result' }], 2);
      const activity = () => renderer.root.findAllByProps({ testID: 'chat-pinned-activity' });
      const footerHeight = () => flatList(renderer).props.ListFooterComponent.props.children.at(-1).props.height;
      const initialFooterHeight = footerHeight();
      expect(activity()).toHaveLength(0);
      expect(flatList(renderer).findByProps({ testID: 'chat-inline-working' })).toBeDefined();
      scrollTo(180);
      expect(activity()).toHaveLength(1);
      expect(footerHeight()).toBe(initialFooterHeight);
      // Returning to the bottom hides floating chrome without changing the scroll range.
      act(() => {
        flatList(renderer).props.onMomentumScrollBegin();
        flatList(renderer).props.onScroll(scrollEvent(1540, 2000));
      });
      expect(activity()).toHaveLength(0);
      act(() => { flatList(renderer).props.onMomentumScrollEnd(scrollEvent(1600, 2000)); });
      expect(activity()).toHaveLength(0);
      // A small drag inside the bottom threshold leaves only the inline status.
      scrollTo(1580);
      expect(activity()).toHaveLength(0);
      expect(workingLabel()).toBe('Working (0s)');
      scrollTo(180);
      expect(activity()).toHaveLength(1);
      expect(workingLabel()).toBe('Working (0s)');
      act(() => { activityButton().props.onPress(); });
      expect(activity()).toHaveLength(0);
      expect(footerHeight()).toBe(initialFooterHeight);
      expect(scrollToEnd).toHaveBeenCalledWith({ animated: true });
    },
  );

  test('shows tools immediately, holds short calls for three seconds, then restores the newest reasoning summary', () => {
    const tool = turn.assistants[1].parts[0] as TranscriptToolPart;
    const summary: TranscriptPart = { id: 'summary', type: 'reasoning', text: 'Checking the network path' };
    const nextSummary: TranscriptPart = { id: 'next-summary', type: 'reasoning', text: 'Verifying the connection result' };
    setParts([summary], 2);
    scrollTo(180);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Checking the network path');
    setParts([summary, tool], 2);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Shell, echo active');
    act(() => { jest.advanceTimersByTime(250); });
    setParts([summary, { ...tool, state: { ...tool.state, status: 'completed' } }, nextSummary], 3);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Shell, echo active');
    act(() => { jest.advanceTimersByTime(2_749); });
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Shell, echo active');
    act(() => { jest.advanceTimersByTime(1); });
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Verifying the connection result');
    setParts([summary, nextSummary, { id: 'response', type: 'text', text: 'Here is the answer' }]);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Verifying the connection result');
    expect(scrollToEnd).not.toHaveBeenCalled();
    expect(scrollToIndex).not.toHaveBeenCalled();
    expect(scrollToOffset).not.toHaveBeenCalled();
  });

  test('uses Codex’s latest usable summary line and keeps it through incomplete headings', () => {
    const summary: TranscriptPart = { id: 'summary', type: 'reasoning', text: '**Checking files**' };
    setParts([summary], 2);
    scrollTo(180);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Checking files');
    setParts([{ ...summary, text: '**Checking files**\n\n<!-- internal marker -->\n**Verifying' }]);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Checking files');
    setParts([{ ...summary, text: '**Checking files**\n\n## Verifying connections\n\n<!-- internal marker -->' }], 3);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Verifying connections');
    const completed = { ...summary, text: '**Checking files**\n**Verifying connections**: running suite' };
    setParts([completed, { id: 'next-summary', type: 'reasoning', text: '**New incomplete heading' }], 4);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Verifying connections: running suite');
  });

  test('tool metadata and new summaries do not restart the minimum display time', () => {
    const tool = turn.assistants[1].parts[0] as TranscriptToolPart;
    const summary: TranscriptPart = { id: 'summary', type: 'reasoning', text: 'Checking files' };
    setParts([summary, tool], 2);
    scrollTo(180);
    act(() => { jest.advanceTimersByTime(1_000); });
    const updatedTool = { ...tool, state: { ...tool.state, input: { command: 'echo updated' } } };
    setParts([summary, updatedTool], 2);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Shell, echo updated');
    act(() => { jest.advanceTimersByTime(1_000); });
    const nextSummary = { ...summary, text: 'Verifying the result' };
    setParts([nextSummary, { ...updatedTool, state: { ...updatedTool.state, status: 'completed' } }], 3);
    act(() => { jest.advanceTimersByTime(999); });
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Shell, echo updated');
    act(() => { jest.advanceTimersByTime(1); });
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Verifying the result');
  });

  test('a long-running tool stays visible until completion and a newer call gets its own display window', () => {
    const tool = turn.assistants[1].parts[0] as TranscriptToolPart;
    const summary: TranscriptPart = { id: 'summary', type: 'reasoning', text: 'Checking files' };
    setParts([summary, tool], 2);
    scrollTo(180);
    act(() => { jest.advanceTimersByTime(4_000); });
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Shell, echo active');
    const completed = { ...tool, state: { ...tool.state, status: 'completed' as const } };
    setParts([summary, completed], 3);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Checking files');
    const read = { ...tool, id: 'read', callId: 'read', tool: 'read', state: { ...tool.state, input: { path: 'README.md' } } };
    setParts([summary, completed, read], 3);
    act(() => { jest.advanceTimersByTime(100); });
    setParts([summary, completed, { ...read, state: { ...read.state, status: 'completed' } }], 4);
    act(() => { jest.advanceTimersByTime(2_899); });
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Read, README.md');
    act(() => { jest.advanceTimersByTime(1); });
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Checking files');
  });

  test('finishing a turn cancels the held tool and cannot carry it into the next turn', () => {
    const tool = turn.assistants[1].parts[0] as TranscriptToolPart;
    scrollTo(180);
    setParts([{ ...tool, state: { ...tool.state, status: 'completed' } }], 2);
    expect(activityStrips()).toHaveLength(1);
    act(() => { renderer.update(view({ agentStatus: 'idle', state: chatState([{ ...turn, status: 'idle' }]) })); });
    expect(activityStrips()).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'chat-inline-working' })).toHaveLength(0);
    act(() => { jest.advanceTimersByTime(SCROLL_IDLE_MS); });
    expect(jest.getTimerCount()).toBe(0);
    turn = { ...turn, id: 'new-turn' };
    setParts([{ id: 'new-summary', type: 'reasoning', text: 'Checking the new request' }], 3);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Checking the new request');
  });

  test('a recorded completion ends Working even while the host still reports work', () => {
    const completed: TranscriptTurn = { ...turn, status: 'idle', details: { outcome: 'completed' } };
    act(() => { renderer.update(view({ agentStatus: 'working', state: chatState([completed]) })); });
    expect(renderer.root.findAllByProps({ testID: 'chat-working-status' })).toHaveLength(0);
    scrollTo(180);
    expect(activityStrips()).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'chat-working-status' })).toHaveLength(0);
    act(() => { renderer.update(view({ agentStatus: 'working', state: chatState([completed, { ...turn, id: 'next' }]) })); });
    scrollTo(1600);
    expect(workingLabel()).toBe('Working (0s)');
  });

  test('a pending question takes priority over earlier progress', () => {
    scrollTo(180);
    const tool = turn.assistants[1].parts[0] as TranscriptToolPart;
    setParts([
      { id: 'summary', type: 'reasoning', text: 'Checking the result' },
      { ...tool, tool: 'request_user_input', state: { ...tool.state, input: {} } },
    ], 2);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Question requested');
  });

  test('keeps Working in the transcript without a floating summary or tool', () => {
    setParts([]);
    scrollTo(180);
    const footerHeight = () => flatList(renderer).props.ListFooterComponent.props.children.at(-1).props.height;
    const initialFooterHeight = footerHeight();
    setParts([]);
    expect(activityStrips()).toHaveLength(0);
    expect(workingLabel()).toBe('Working (0s)');
    expect(footerHeight()).toBe(initialFooterHeight);
    setParts([{ id: 'summary', type: 'reasoning', text: '   \n<!-- hidden marker -->\n**Incomplete' }], 2);
    expect(activityStrips()).toHaveLength(0);
    setParts([{ id: 'summary', type: 'reasoning', text: 'Inspecting the result' }], 3);
    expect(activityStrips()).toHaveLength(1);
    expect(footerHeight()).toBe(initialFooterHeight);
  });

  test('a follow-up clears earlier thinking summaries while retaining outstanding tool activity', () => {
    const tool = turn.assistants[1].parts[0] as TranscriptToolPart;
    const summary: TranscriptPart = { id: 'summary', type: 'reasoning', text: 'Checking the previous request' };
    const appendPrompt = () => {
      turn = { ...turn, messages: [firstPrompt, earlierAnswer, turn.assistants[1], followup] };
      act(() => { renderer.update(view()); });
    };
    setParts([summary], 2);
    scrollTo(180);
    expect(activityButton().props.accessibilityLabel).toContain(summary.text);
    appendPrompt();
    expect(activityStrips()).toHaveLength(0);
    setParts([summary, tool], 2);
    appendPrompt();
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Shell, echo active');
    setParts([summary, { ...tool, state: { ...tool.state, status: 'completed' } }], 3);
    appendPrompt();
    act(() => { jest.advanceTimersByTime(3_000); });
    expect(activityStrips()).toHaveLength(0);
  });

  test.each(['exec', 'wait'])('retains recorded assistant progress through Codex %s calls with empty reasoning summaries', toolName => {
    const tool = turn.assistants[1].parts[0] as TranscriptToolPart;
    const progress: TranscriptPart = { id: 'progress', type: 'text', text: 'I found the cause. I’m checking the fix.' };
    const emptyReasoning: TranscriptPart = { id: 'reasoning', type: 'reasoning', text: '' };
    const raw: TranscriptToolPart = { ...tool, id: 'raw-tool:call', callId: 'call', tool: toolName,
      state: { ...tool.state, input: {}, inputJson: 'original tool arguments' } };
    setParts([progress, emptyReasoning], 2);
    scrollTo(180);
    expect(activityButton().props.accessibilityLabel).toBe(`Current activity: ${progress.text}`);
    setParts([progress, emptyReasoning, raw], 2);
    expect(activityButton().props.accessibilityLabel).toBe(`Current activity: ${progress.text}`);
    expect(flatList(renderer).props.data.some((block: ChatBlock) => block.type === 'part' && block.partId === raw.id)).toBe(false);
    // Raw output removes temporary activity; retained command history is already completed.
    setParts([progress, emptyReasoning, { ...tool, state: { ...tool.state, status: 'completed' } }], 2);
    expect(activityButton().props.accessibilityLabel).toBe(`Current activity: ${progress.text}`);
    const nextProgress = { ...progress, id: 'next-progress', text: 'The fix passes. I’m checking scrolling.' };
    setParts([progress, tool, nextProgress], 3);
    expect(activityButton().props.accessibilityLabel).toBe('Current activity: Shell, echo active');
    setParts([progress, { ...tool, state: { ...tool.state, status: 'completed' } }, nextProgress], 3);
    act(() => { jest.advanceTimersByTime(3_000); });
    expect(activityButton().props.accessibilityLabel).toBe(`Current activity: ${nextProgress.text}`);
    expect(scrollToEnd).not.toHaveBeenCalled();
    expect(scrollToIndex).not.toHaveBeenCalled();
    expect(scrollToOffset).not.toHaveBeenCalled();
  });

  test('counts from the recorded turn start through tool changes and time spent at the bottom', () => {
    turn = { ...turn, startedAt: Date.now() - 5_000 };
    act(() => { renderer.update(view()); });
    expect(workingLabel()).toBe('Working (5s)');
    act(() => { jest.advanceTimersByTime(1_000); });
    expect(workingLabel()).toBe('Working (6s)');
    setParts([]);
    expect(workingLabel()).toBe('Working (6s)');
    scrollTo(1600);
    expect(activityStrips()).toHaveLength(0);
    act(() => { jest.advanceTimersByTime(54_000); });
    expect(workingLabel()).toBe('Working (1m 0s)');
    scrollTo(180);
    act(() => { jest.advanceTimersByTime(1_000); });
    scrollTo(1600);
    expect(workingLabel()).toBe('Working (1m 1s)');
    act(() => { renderer.update(view({ agentStatus: 'idle', state: chatState([{ ...turn, status: 'idle' }]) })); });
    expect(activityStrips()).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'chat-inline-working' })).toHaveLength(0);
    act(() => { jest.advanceTimersByTime(SCROLL_IDLE_MS); });
    expect(jest.getTimerCount()).toBe(0);
  });

  test('reduced motion keeps the letters static and the timer outside the shimmer', () => {
    const status = renderer.root.findByProps({ testID: 'chat-working-status' });
    const letters = status.findAll(node => String(node.type) === 'AnimatedView');
    expect(letters).toHaveLength('Working'.length);
    expect(letters.every(letter => letter.props.style.opacity === 1)).toBe(true);
    expect(status.findAll(node => String(node.type) === 'Text' && node.props.children === ' (0s)')).toHaveLength(1);
  });

  test('preserves the fallback timer when following the latest output and resets it for a new turn', () => {
    act(() => { jest.advanceTimersByTime(5_000); });
    expect(workingLabel()).toBe('Working (5s)');
    scrollTo(180);
    act(() => { jest.advanceTimersByTime(3_000); });
    act(() => { activityButton().props.onPress(); });
    expect(workingLabel()).toBe('Working (8s)');
    turn = { ...turn, id: 'next-turn' };
    act(() => { renderer.update(view()); });
    expect(workingLabel()).toBe('Working (0s)');
    act(() => { jest.advanceTimersByTime(1_000); });
    scrollTo(1600);
    expect(workingLabel()).toBe('Working (1s)');
  });

  test('the activity strip clears for finished, interrupted, stale, and hidden chats, and a tap resumes follow', () => {
    scrollTo(180);
    act(() => { activityButton().props.onPress(); });
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: true });
    scrollToEnd.mockClear();
    act(() => { flatList(renderer).props.onContentSizeChange(0, 2200); });
    expect(scrollToOffset).toHaveBeenCalledWith({ offset: 1800, animated: false });
    for (const status of ['idle', 'interrupted', 'error'] as const) {
      act(() => { renderer.update(view({ state: chatState([{ ...turn, status }]), agentStatus: 'idle' })); });
      expect(renderer.root.findAllByProps({ testID: 'chat-pinned-activity' })).toHaveLength(0);
    }
    act(() => { renderer.update(view({ state: { ...chatState([turn]), status: 'stale' } })); });
    expect(renderer.root.findAllByProps({ testID: 'chat-pinned-activity' })).toHaveLength(0);
    act(() => { renderer.update(view({ active: false })); });
    expect(renderer.root.findAllByProps({ testID: 'chat-pinned-activity' })).toHaveLength(0);
    expect(pinnedPrompts()).toHaveLength(0);
  });

  test('keeps activity above the controls and hides the latest button until activity ends', () => {
    scrollTo(180);
    act(() => { jest.advanceTimersByTime(SCROLL_IDLE_MS); });
    act(() => { renderer.update(view({ latestButtonBottom: 198 })); });
    const activity = () => renderer.root.findByProps({ testID: 'chat-pinned-activity' });
    const latest = () => renderer.root.findAll(node => node.props.accessibilityLabel === 'Jump to latest');
    expect(activity().props.style.height).toBe(44);
    expect(floatingControlBottom(renderer, activity().props.style.bottom)).toBe(194);
    expect(latest()).toHaveLength(0);
    act(() => { renderer.update(view({ contentInsets: { top: 24, bottom: 486 }, latestButtonBottom: 498 })); });
    expect(floatingControlBottom(renderer, activity().props.style.bottom)).toBe(494);
    expect(latest()).toHaveLength(0);
    act(() => { renderer.update(view({
      contentInsets: { top: 24, bottom: 486 }, latestButtonBottom: 498,
      state: chatState([{ ...turn, status: 'idle' }]), agentStatus: 'idle',
    })); });
    expect(activityStrips()).toHaveLength(0);
    expect(latest()).toHaveLength(1);
    expect(floatingControlBottom(renderer, latest()[0].props.style[0].bottom)).toBe(498);
    expect(scrollToEnd).not.toHaveBeenCalled();
  });
});

describe('AgentChatView auto-follow', () => {
  let renderer: ReactTestRenderer;
  let rows: ReactTestRenderer | undefined;
  let scrollToEnd: jest.Mock;
  let scrollToOffset: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    scrollToEnd = jest.fn();
    scrollToOffset = jest.fn();
    act(() => {
      renderer = create(chatView(chatState([TURN])), {
        createNodeMock: element => element.type === 'FlashList'
          ? { scrollToEnd, scrollToOffset }
          : null,
      });
    });
  });

  afterEach(() => {
    act(() => { rows?.unmount(); });
    rows = undefined;
    act(() => renderer.unmount());
    jest.useRealTimers();
  });

  const establishScrollableContent = (testRenderer: ReactTestRenderer) => {
    act(() => {
      chatViewport(testRenderer).props.onLayout({ nativeEvent: { layout: { height: 400 } } });
      flatList(testRenderer).props.onLayout({ nativeEvent: { layout: { height: 400 } } });
      flatList(testRenderer).props.onContentSizeChange(0, 1_000);
      flatList(testRenderer).props.onScroll(scrollEvent(600, 1_000));
      flatList(testRenderer).props.onViewableItemsChanged({
        viewableItems: [{ item: finalBlock(testRenderer, TURN), isViewable: true }],
      });
      flatList(testRenderer).props.onLoad();
    });
  };

  const recentHistory = () => chatState([{
    ...TURN, id: 'whip:recent-history', status: 'idle',
    assistants: [{ id: 'notice', role: 'assistant', diffs: [],
      parts: [{ id: 'whip:recent-history', type: 'notice', level: 'info', text: 'Recent activity' }] }],
  }, TURN]);

  test('late page responses cannot replace another chat or leak their native owner', async () => {
    const dispose = jest.fn();
    const poll = jest.fn();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const read = jest.fn(async () => {
      await pending;
      return { cursor: 'old', rows: { dispose, poll } };
    });
    const runtime = { agentTranscriptPage: read, agentChatRows: jest.fn(), agentTranscriptSearch: jest.fn() };
    act(() => { renderer.update(<AgentChatView {...chatView(recentHistory()).props} searchRuntime={runtime} searchKey="old" />); });
    establishScrollableContent(renderer);
    act(() => {
      const list = flatList(renderer);
      list.props.onScrollBeginDrag(scrollEvent(300, 1000));
      list.props.onScroll(scrollEvent(50, 1000));
      list.props.onScroll(scrollEvent(20, 1000));
    });
    expect(read).toHaveBeenCalledTimes(1);
    act(() => { renderer.update(chatView(chatState([TURN]))); });
    await act(async () => { finish(); await pending; });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(poll).not.toHaveBeenCalled();
    expect(finalBlock(renderer, TURN)).toBeDefined();
  });

  test('scrolling through a large Codex chat evicts distant pages and refetches them on the way back', async () => {
    const state = recentHistory();
    const disposed: string[] = [];
    const read = jest.fn(async (_key: string, cursor = '1') => ({
      cursor, older: cursor === '4' ? undefined : String(Number(cursor) + 1),
      state: { sessionId: state.sessionId, revision: 1, agent: 'codex', status: 'live',
        messages: [{ id: cursor, role: 'user', diffs: [], parts: [{ type: 'text', id: cursor, text: cursor }] }],
        turns: [{ id: cursor, userMessageId: cursor, assistantMessageIds: [], status: 'idle', diffs: [] }] },
      rows: {
        poll: async () => ({ baseRevision: 0, revision: 1, transcriptRevision: 1,
          patches: [{ type: 'reset', rows: [{ type: 'user', id: cursor, turnId: cursor, messageId: cursor, spacing: 'turn' }] }] }),
        dispose: () => disposed.push(cursor),
      },
    }));
    const runtime = { agentTranscriptPage: read, agentChatRows: jest.fn(), agentTranscriptSearch: jest.fn() };
    act(() => { renderer.update(<AgentChatView {...chatView(state).props} searchRuntime={runtime} searchKey="chat" />); });
    establishScrollableContent(renderer);
    expect(read).not.toHaveBeenCalled();
    const scroll = async (older: boolean) => {
      await act(async () => {
        const list = flatList(renderer);
        list.props.onScrollBeginDrag(scrollEvent(300, 1000));
        list.props.onScroll(scrollEvent(older ? 30 : 570, 1000));
        list.props.onScrollEndDrag(scrollEvent(older ? 0 : 600, 1000));
      });
    };
    const prompts = () => flatList(renderer).props.data.filter((row: ChatBlock) => row.type === 'user')
      .map((row: ChatBlock) => row.id);
    await scroll(true);
    expect(prompts()).toEqual(['1']);
    expect(finalBlock(renderer, TURN)).toBeDefined();
    await scroll(true);
    await scroll(true);
    await scroll(true);
    expect(prompts()).toEqual(['4', '3', '2']);
    expect(disposed).toEqual(['1']);
    await scroll(true);
    expect(read).toHaveBeenCalledTimes(4);
    await scroll(false);
    expect(prompts()).toEqual(['3', '2', '1']);
    expect(read).toHaveBeenLastCalledWith('chat', '1');
    await scroll(false);
    expect(finalBlock(renderer, TURN)).toBeDefined();
    expect(prompts()).toEqual(['2', '1']);
    expect(disposed).toEqual(['1', '4', '3']);
    await scroll(true);
    act(() => { jest.advanceTimersByTime(SCROLL_IDLE_MS); });
    const latest = renderer.root.find(node => String(node.type) === 'Button' && node.props.accessibilityLabel === 'Jump to latest');
    act(() => { latest.props.onPress(); });
    expect(prompts()).toEqual([]);
    expect(finalBlock(renderer, TURN)).toBeDefined();
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: false });
  });

  test('new tool and message blocks enter once without replaying restored history', () => {
    jest.mocked(useReducedMotion).mockReturnValue(false);
    establishScrollableContent(renderer);
    act(() => { rows = create(renderedBlocks(renderer)); });
    const entrances = () => rows!.root.findAll(node => String(node.type) === 'AnimatedView' && node.props.entering);
    expect(entrances()).toHaveLength(0);

    const message = { id: 'progress-message', role: 'assistant' as const, diffs: [],
      parts: [{ id: 'progress-text', type: 'text' as const, text: 'Checking the result.' }] };
    act(() => {
      renderer.update(chatView(chatState([{ ...TURN, assistants: [...SHELL_TURN.assistants, message] }])));
    });
    act(() => { rows!.update(renderedBlocks(renderer)); });
    expect(entrances()).toHaveLength(2);

    // Streaming updates reuse the same mounted message and never start another entrance.
    const enteringNodes = entrances();
    act(() => {
      renderer.update(chatView(chatState([{ ...TURN, assistants: [...SHELL_TURN.assistants,
        { ...message, parts: [{ ...message.parts[0], text: 'Checking the result. Still working.' }] }] }])));
    });
    act(() => { rows!.update(renderedBlocks(renderer)); });
    expect(entrances()).toEqual(enteringNodes);

    // A recycled row mounts again already settled, including within the same update batch.
    act(() => { rows!.update(<Fragment />); });
    act(() => { rows!.update(renderedBlocks(renderer)); });
    expect(entrances()).toHaveLength(0);
  });

  test.each(['reduced motion', 'hidden chat', 'reading history'] as const)('new blocks stay settled with %s', mode => {
    jest.mocked(useReducedMotion).mockReturnValue(mode === 'reduced motion');
    establishScrollableContent(renderer);
    if (mode === 'hidden chat') act(() => { renderer.update(chatView(chatState([TURN]), false)); });
    if (mode === 'reading history') act(() => {
      flatList(renderer).props.onScrollBeginDrag(scrollEvent(600, 1_000));
      flatList(renderer).props.onScroll(scrollEvent(400, 1_000));
    });
    act(() => {
      renderer.update(chatView(chatState([{ ...TURN, assistants: SHELL_TURN.assistants }]), mode !== 'hidden chat'));
    });
    if (mode === 'hidden chat') act(() => {
      renderer.update(chatView(chatState([{ ...TURN, assistants: SHELL_TURN.assistants }])));
    });
    act(() => { rows = create(renderedBlocks(renderer)); });
    expect(rows!.root.findAll(node => String(node.type) === 'AnimatedView' && node.props.entering)).toHaveLength(0);
  });

  test('reflows an existing cell smoothly but settles recycled cells and viewport changes immediately', () => {
    const data = flatList(renderer).props.data as ChatBlock[];
    const onLayout = jest.fn();
    const cell = (items = data, enabled = true, width = 400, generation = 0) => (
      <ChatBlockMotionContext.Provider value={{ enabled, rows: items, width, generation }}>
        <ChatCell index={0} onLayout={onLayout} style={{ position: 'absolute', top: 200 }} />
      </ChatBlockMotionContext.Provider>
    );
    act(() => { rows = create(cell()); });
    const nativeCell = () => rows!.root.find(node => String(node.type) === 'AnimatedView');
    act(() => { rows!.update(cell()); });
    expect(nativeCell().props.layout).toBeDefined();
    expect(nativeCell().props.onLayout).toBe(onLayout);

    const recycled = [{ ...data[0], id: 'recycled-row' }] as ChatBlock[];
    act(() => { rows!.update(cell(recycled)); });
    expect(nativeCell().props.layout).toBeUndefined();
    act(() => { rows!.update(cell(recycled, true, 800)); });
    expect(nativeCell().props.layout).toBeUndefined();
    act(() => { rows!.update(cell(recycled, false, 800)); });
    expect(nativeCell().props.layout).toBeUndefined();
    act(() => { rows!.update(cell(recycled, true, 800, 1)); });
    expect(nativeCell().props.layout).toBeUndefined();
  });

  test('short conversations ease upward as their bottom alignment margin shrinks', () => {
    let height = 200;
    let width = 400;
    const list = { current: {
      getWindowSize: () => ({ width, height: 400 }),
      getChildContainerDimensions: () => ({ width, height }),
      getFirstItemOffset: () => 16,
    } } as Parameters<typeof useChatBlockAlignment>[0];
    let alignment!: ReturnType<typeof useChatBlockAlignment>;
    function Probe({ enabled = true }: { enabled?: boolean }) {
      alignment = useChatBlockAlignment(list, enabled, 0);
      return null;
    }
    const starts: number[] = [];
    const timing = jest.mocked(withTiming);
    timing.mockImplementation(target => { starts.push(alignment.correction.value); return target; });
    try {
      act(() => { rows = create(<Probe />); });
      act(() => { alignment.update(); });
      height += 44;
      act(() => { alignment.update(); });
      expect(starts).toEqual([44]);
      expect(alignment.correction.value).toBe(0);

      width = 800;
      height += 100;
      act(() => { alignment.update(); });
      expect(starts).toEqual([44]);
      act(() => { rows!.update(<Probe enabled={false} />); });
      height += 44;
      act(() => { alignment.update(); });
      act(() => { rows!.update(<Probe />); alignment.update(); });
      expect(starts).toEqual([44]);
    } finally {
      timing.mockImplementation(value => value);
    }
  });

  test.each([true, false])('follows a new tool in the current turn with reduced motion %s', reduced => {
    jest.mocked(useReducedMotion).mockReturnValue(reduced);
    establishScrollableContent(renderer);
    expect(scrollToEnd).not.toHaveBeenCalled();

    act(() => {
      renderer.update(chatView(chatState([{ ...TURN, assistants: SHELL_TURN.assistants }])));
    });
    act(() => {
      flatList(renderer).props.onScroll(scrollEvent(600, 1_100));
      flatList(renderer).props.onContentSizeChange(0, 1_100);
      flatList(renderer).props.onContentSizeChange(0, 1_100);
    });

    expect(scrollToOffset.mock.calls).toEqual([[{ offset: 700, animated: false }]]);
    expect(scrollToEnd).not.toHaveBeenCalled();
  });

  test('keeps the inline footer at the same viewport position through consecutive live insertions', () => {
    jest.mocked(useReducedMotion).mockReturnValue(false);
    establishScrollableContent(renderer);
    let nativeOffset = 600;
    scrollToOffset.mockImplementation(({ offset, animated }: { offset: number; animated: boolean }) => {
      // An animated native scroll leaves the footer displaced until a later frame.
      if (!animated) nativeOffset = offset;
    });
    const footerBottom = (contentHeight: number) => contentHeight - nativeOffset - CONTENT_INSETS.bottom;
    const before = footerBottom(1_000);
    for (const height of [1_044, 1_088, 1_200]) {
      act(() => { flatList(renderer).props.onContentSizeChange(0, height); });
      expect(footerBottom(height)).toBe(before);
    }
  });

  test('scrolling the active turn footer out of view takes Working with it', () => {
    const turn = { ...TURN, startedAt: Date.now(), assistants: SHELL_TURN.assistants };
    act(() => { renderer.update(chatView(chatState([turn]))); });
    establishScrollableContent(renderer);
    const turnFooter = () => flatList(renderer).props.renderItem({ item: finalBlock(renderer, turn), target: 'Cell' });
    act(() => { rows = create(turnFooter()); });
    expect(rows!.root.findByProps({ accessibilityLabel: 'Turn details' })).toBeDefined();
    expect(rows!.root.findByProps({ accessibilityLabel: 'Working (0s)' })).toBeDefined();
    act(() => {
      flatList(renderer).props.onScrollBeginDrag(scrollEvent(600, 1_000));
      flatList(renderer).props.onScroll(scrollEvent(200, 1_000));
      rows!.update(<Fragment />);
      jest.advanceTimersByTime(2_000);
    });
    expect(renderer.root.findAllByProps({ testID: 'chat-working-status' })).toHaveLength(0);
    act(() => { flatList(renderer).props.onScroll(scrollEvent(600, 1_000)); });
    act(() => { rows!.update(turnFooter()); });
    expect(rows!.root.findByProps({ accessibilityLabel: 'Working (2s)' })).toBeDefined();
  });

  test('keeps completed response actions in the transcript while scrolling near the end', () => {
    const turn: TranscriptTurn = {
      ...TURN, status: 'idle', startedAt: 0, completedAt: 10_000,
      assistants: [{ id: 'reply', role: 'assistant', diffs: [],
        parts: [{ id: 'reply-text', type: 'text', text: 'Finished response.' }] }],
    };
    const completed = <AgentChatView {...chatView(chatState([turn])).props} agentStatus="done" />;
    act(() => { renderer.update(completed); });
    establishScrollableContent(renderer);
    act(() => { rows = create(renderedBlocks(renderer)); });
    const checkResponseActions = () => {
      expect(renderer.root.findAllByProps({ accessibilityLabel: 'Copy response' })).toHaveLength(0);
      const copy = rows!.root.findByProps({ accessibilityLabel: 'Copy response' });
      for (let node: ReactTestInstance | null = copy; node; node = node.parent) {
        expect(node.props?.accessibilityElementsHidden).not.toBe(true);
        expect(node.props?.importantForAccessibility).not.toBe('no-hide-descendants');
      }
      act(() => { copy.props.onPress(); });
      expect(Clipboard.setString).toHaveBeenLastCalledWith('Finished response.');
    };
    checkResponseActions();
    act(() => {
      flatList(renderer).props.onScrollBeginDrag(scrollEvent(600, 1_000));
      flatList(renderer).props.onScroll(scrollEvent(500, 1_000));
      flatList(renderer).props.onScroll(scrollEvent(550, 1_000));
      flatList(renderer).props.onScrollEndDrag(scrollEvent(550, 1_000));
      jest.advanceTimersByTime(SCROLL_IDLE_MS);
    });
    act(() => { rows!.update(renderedBlocks(renderer)); });
    checkResponseActions();
  });

  test.each([
    [345, '0.345K'],
    [999_000, '999K'],
    [1_000_000, '1M'],
    [1_250_000, '1.25M'],
  ] as const)('formats the footer total for %i tokens', (total, expected) => {
    const turn = { ...TURN, details: { usage: { total } } };
    act(() => { renderer.update(chatView(chatState([turn]))); });
    act(() => { rows = create(translatedBlocks(renderer)); });
    const details = rows!.root.findByProps({ accessibilityLabel: 'Turn details' });
    expect(renderedText(details)).toContain(`◈\u00a0${expected}`);
    expect(details.props.accessibilityValue.text).toBe(`${total.toLocaleString()} tokens`);
  });

  test('keeps Working in the turn footer when its details are expanded', () => {
    act(() => { renderer.update(chatView(chatState([{ ...TURN, startedAt: Date.now() }]))); });
    establishScrollableContent(renderer);
    act(() => { rows = create(renderedBlocks(renderer)); });
    const details = rows!.root.findByProps({ accessibilityLabel: 'Turn details' });
    act(() => { details.props.onPress(); });
    act(() => { rows!.update(renderedBlocks(renderer)); });
    expect(rows!.root.findByProps({ accessibilityLabel: 'Turn details' }).props.accessibilityState.expanded).toBe(true);
    expect(rows!.root.findAllByProps({ testID: 'chat-inline-working' })).toHaveLength(1);
  });

  test('keeps following when the user drags against the current end', () => {
    jest.mocked(useReducedMotion).mockReturnValue(false);
    establishScrollableContent(renderer);

    act(() => {
      flatList(renderer).props.onScrollBeginDrag(scrollEvent(600, 1_000));
      flatList(renderer).props.onScroll(scrollEvent(600, 1_000));
    });

    expect(renderer.root.findAll(
      node => node.props.accessibilityLabel === 'Jump to latest',
    )).toHaveLength(0);

    act(() => {
      flatList(renderer).props.onContentSizeChange(0, 1_100);
    });
    expect(scrollToOffset).toHaveBeenCalledWith({ offset: 700, animated: false });
  });

  test('stops following user scroll-up and resumes after the user returns near the end', () => {
    establishScrollableContent(renderer);

    act(() => {
      flatList(renderer).props.onScrollBeginDrag(scrollEvent(600, 1_000));
      flatList(renderer).props.onScroll(scrollEvent(500, 1_000));
    });
    expect(renderer.root.findAll(
      node => node.props.accessibilityLabel === 'Jump to latest',
    )).toHaveLength(0);
    act(() => {
      flatList(renderer).props.onScrollEndDrag(scrollEvent(500, 1_000));
      flatList(renderer).props.onMomentumScrollBegin();
      jest.advanceTimersByTime(SCROLL_IDLE_MS);
    });
    expect(renderer.root.findAll(
      node => node.props.accessibilityLabel === 'Jump to latest',
    )).toHaveLength(0);
    act(() => {
      flatList(renderer).props.onMomentumScrollEnd(scrollEvent(500, 1_000));
      jest.advanceTimersByTime(SCROLL_IDLE_MS - 1);
    });
    expect(renderer.root.findAll(
      node => node.props.accessibilityLabel === 'Jump to latest',
    )).toHaveLength(0);
    act(() => { jest.advanceTimersByTime(1); });
    expect(renderer.root.findAll(
      node => node.props.accessibilityLabel === 'Jump to latest',
    )).toHaveLength(1);

    act(() => {
      flatList(renderer).props.onContentSizeChange(0, 1_100);
    });
    expect(scrollToEnd).not.toHaveBeenCalled();
    expect(scrollToOffset).not.toHaveBeenCalled();

    act(() => {
      flatList(renderer).props.onScrollBeginDrag(scrollEvent(500, 1_100));
      flatList(renderer).props.onScroll(scrollEvent(650, 1_100));
      flatList(renderer).props.onScrollEndDrag(scrollEvent(650, 1_100));
      jest.advanceTimersByTime(SCROLL_IDLE_MS);
    });
    expect(renderer.root.findAll(
      node => node.props.accessibilityLabel === 'Jump to latest',
    )).toHaveLength(0);

    act(() => {
      flatList(renderer).props.onContentSizeChange(0, 1_200);
    });
    expect(scrollToOffset.mock.calls).toEqual([[{ offset: 800, animated: false }]]);

    scrollToOffset.mockClear();
    act(() => {
      flatList(renderer).props.onScrollBeginDrag(scrollEvent(800, 1_200));
      flatList(renderer).props.onScroll(scrollEvent(800, 1_200));
      flatList(renderer).props.onScroll(scrollEvent(750, 1_200));
      flatList(renderer).props.onScrollEndDrag(scrollEvent(750, 1_200));
      jest.advanceTimersByTime(SCROLL_IDLE_MS);
    });
    expect(renderer.root.findAll(
      node => node.props.accessibilityLabel === 'Jump to latest',
    )).toHaveLength(0);
    act(() => {
      flatList(renderer).props.onContentSizeChange(0, 1_300);
    });
    expect(scrollToOffset).not.toHaveBeenCalled();
    expect(scrollToEnd).not.toHaveBeenCalled();
    expect(renderer.root.findAll(
      node => node.props.accessibilityLabel === 'Jump to latest',
    )).toHaveLength(1);
  });

  test('Latest re-enables follow without treating programmatic momentum as user intent', () => {
    establishScrollableContent(renderer);
    act(() => {
      flatList(renderer).props.onScrollBeginDrag(scrollEvent(600, 1_000));
      flatList(renderer).props.onScroll(scrollEvent(400, 1_000));
      flatList(renderer).props.onScrollEndDrag(scrollEvent(400, 1_000));
      jest.advanceTimersByTime(SCROLL_IDLE_MS);
    });

    const latestButton = renderer.root.find(
      node => node.props.accessibilityLabel === 'Jump to latest',
    );
    act(() => {
      latestButton.props.onPress();
    });
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: true });
    expect(renderer.root.findAll(
      node => node.props.accessibilityLabel === 'Jump to latest',
    )).toHaveLength(0);

    scrollToEnd.mockClear();
    act(() => {
      flatList(renderer).props.onMomentumScrollBegin();
      flatList(renderer).props.onScroll(scrollEvent(450, 1_000));
      flatList(renderer).props.onMomentumScrollEnd(scrollEvent(450, 1_000));
      flatList(renderer).props.onContentSizeChange(0, 1_100);
    });

    expect(scrollToOffset.mock.calls).toEqual([[{ offset: 700, animated: false }]]);
    expect(renderer.root.findAll(
      node => node.props.accessibilityLabel === 'Jump to latest',
    )).toHaveLength(0);
  });
});

test.each([true, false])('a chat rendered offscreen opens immediately on tab selection (already at end=%s)', atEnd => {
  const state = chatState([TURN]);
  const onReady = jest.fn();
  const scrollToOffset = jest.fn();
  const offset = atEnd ? 600 : 250;
  let renderer!: ReactTestRenderer;
  const element = (active: boolean) => <AgentChatView {...chatView(state, active, onReady).props} prewarm />;
  try {
    act(() => {
      renderer = create(element(false), {
        createNodeMock: node => node.type === 'FlashList'
          ? { scrollToOffset, getAbsoluteLastScrollOffset: () => offset } : null,
      });
    });
    const list = flatList(renderer);
    act(() => {
      chatViewport(renderer).props.onLayout({ nativeEvent: { layout: { height: 400 } } });
      list.props.onContentSizeChange(0, 1_000);
      list.props.onScroll(scrollEvent(offset, 1_000));
      list.props.onViewableItemsChanged({ viewableItems: atEnd ? [{ item: finalBlock(renderer, TURN), isViewable: true }] : [] });
      list.props.onLoad();
    });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(chatViewport(renderer).parent?.props.style.opacity).toBe(0);
    expect(chatViewport(renderer).parent?.props.pointerEvents).toBe('none');
    scrollToOffset.mockClear();
    onReady.mockClear();
    act(() => { renderer.update(element(true)); });
    expect(flatList(renderer)).toBe(list);
    expect(chatViewport(renderer).parent?.props.style.opacity).toBe(1);
    expect(onReady).toHaveBeenCalledTimes(1);
    if (atEnd) expect(scrollToOffset).not.toHaveBeenCalled();
    else expect(scrollToOffset).toHaveBeenCalledWith({ offset: 600, animated: false });
  } finally {
    act(() => renderer?.unmount());
  }
});

describe('AgentChatView warm viewport restoration', () => {
  let renderer: ReactTestRenderer;
  let state: AgentChatState;
  let scrollToEnd: jest.Mock;
  let scrollToOffset: jest.Mock;
  let onReady: jest.Mock;
  let committedOpacities: number[];
  let observeCommits: boolean;
  let overrides: Partial<Parameters<typeof AgentChatView>[0]>;

  const profiledChat = (active: boolean) => <Profiler id="chat-resume" onRender={() => {
    if (observeCommits) committedOpacities.push(chatViewport(renderer).parent!.props.style.opacity);
  }}><AgentChatView {...chatView(state, active, onReady).props} {...overrides} /></Profiler>;

  const latestButtons = () => renderer.root.findAll(
    node => node.props.accessibilityLabel === 'Jump to latest',
  );
  const update = (active: boolean) => {
    act(() => renderer.update(profiledChat(active)));
  };
  const userScrollTo = (offset: number) => {
    act(() => {
      flatList(renderer).props.onScrollBeginDrag(scrollEvent(600, 1_000));
      flatList(renderer).props.onScroll(scrollEvent(offset, 1_000));
      flatList(renderer).props.onScrollEndDrag(scrollEvent(offset, 1_000));
    });
  };
  const appendHiddenTurn = () => {
    const next = { ...TURN, id: 'turn-2' };
    state = chatState([TURN, next]);
    update(false);
    act(() => {
      flatList(renderer).props.onContentSizeChange(0, 1_500);
      flatList(renderer).props.onViewableItemsChanged({
        viewableItems: [{ item: finalBlock(renderer, TURN), isViewable: true }],
      });
    });
    return next;
  };

  beforeEach(() => {
    state = chatState([TURN]);
    scrollToEnd = jest.fn();
    scrollToOffset = jest.fn();
    onReady = jest.fn();
    committedOpacities = [];
    observeCommits = false;
    overrides = {};
    act(() => {
      renderer = create(profiledChat(true), {
        createNodeMock: element => element.type === 'FlashList'
          ? { scrollToEnd, scrollToOffset, getAbsoluteLastScrollOffset: () => 600 }
          : null,
      });
    });
    act(() => {
      chatViewport(renderer).props.onLayout({ nativeEvent: { layout: { width: 300, height: 400 } } });
      flatList(renderer).props.onContentSizeChange(0, 1_000);
      flatList(renderer).props.onScroll(scrollEvent(600, 1_000));
      flatList(renderer).props.onViewableItemsChanged({
        viewableItems: [{ item: finalBlock(renderer, TURN), isViewable: true }],
      });
      flatList(renderer).props.onLoad();
    });
    expect(onReady).toHaveBeenCalledTimes(1);
    onReady.mockClear();
  });

  afterEach(() => { act(() => renderer.unmount()); });

  test('reuses a middle viewport without scrolling and keeps auto-follow disabled', () => {
    userScrollTo(250);
    const list = flatList(renderer);
    update(false);
    update(true);
    expect(flatList(renderer)).toBe(list);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(scrollToOffset).not.toHaveBeenCalled();
    expect(scrollToEnd).not.toHaveBeenCalled();
    expect(latestButtons()).toHaveLength(1);
    act(() => { list.props.onContentSizeChange(0, 1_100); });
    expect(scrollToEnd).not.toHaveBeenCalled();
    expect(scrollToOffset).not.toHaveBeenCalled();
  });

  test('a warm viewport left at bottom stays there with auto-follow enabled', () => {
    update(false);
    update(true);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(scrollToOffset).not.toHaveBeenCalled();
    expect(latestButtons()).toHaveLength(0);
    act(() => { flatList(renderer).props.onContentSizeChange(0, 1_100); });
    expect(scrollToOffset).toHaveBeenCalledWith({ offset: 700, animated: false });
  });

  test('backgrounding the selected chat pauses activity without hiding its ready native viewport', () => {
    overrides.visible = true;
    update(true);
    const list = flatList(renderer);
    observeCommits = true;
    update(false);
    expect(chatViewport(renderer).parent?.props.style.opacity).toBe(1);
    expect(chatViewport(renderer).parent?.props.pointerEvents).toBe('auto');
    update(true);
    expect(committedOpacities.every(opacity => opacity === 1)).toBe(true);
    expect(flatList(renderer)).toBe(list);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(scrollToOffset).not.toHaveBeenCalled();
  });

  test('offline search keeps its query and viewport through backgrounding and inset changes', async () => {
    jest.useFakeTimers();
    try {
      overrides.visible = true;
      overrides.searchOpen = true;
      update(true);
      const list = flatList(renderer);
      const input = () => renderer.root.find(node => String(node.type) === 'Input');
      act(() => { input().props.onChangeText('cached response'); });
      await act(async () => { jest.advanceTimersByTime(CHAT_SEARCH_DELAY_MS); });
      observeCommits = true;
      state = { ...state, status: 'stale' };
      update(false);
      overrides.contentInsets = { ...CONTENT_INSETS, bottom: 200 };
      update(false);
      expect(input().props.value).toBe('cached response');
      expect(flatList(renderer)).toBe(list);
      expect(mockSearchDispose).not.toHaveBeenCalled();
      expect(chatViewport(renderer).parent?.props.pointerEvents).toBe('auto');
      update(true);
      expect(input().props.value).toBe('cached response');
      expect(committedOpacities.every(opacity => opacity === 1)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test('foregrounding a ready retained list never commits a hidden chat root', () => {
    const list = flatList(renderer);
    update(false);
    observeCommits = true;
    update(true);
    expect(committedOpacities.length).toBeGreaterThan(0);
    expect(committedOpacities.every(opacity => opacity === 1)).toBe(true);
    expect(flatList(renderer)).toBe(list);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(scrollToOffset).not.toHaveBeenCalled();
    expect(scrollToEnd).not.toHaveBeenCalled();
  });

  test('Herd can park a prepared conversation without leaving it interactive', () => {
    const list = flatList(renderer);
    overrides.retainContent = true;
    update(false);
    expect(chatViewport(renderer).parent?.props).toMatchObject({ pointerEvents: 'none', style: { opacity: 1 } });
    overrides.retainContent = false;
    update(true);
    expect(chatViewport(renderer).parent?.props).toMatchObject({ pointerEvents: 'auto', style: { opacity: 1 } });
    expect(flatList(renderer)).toBe(list);
  });

  test('evicting an inactive list preserves the checkpoint from before hidden native movement', () => {
    const onSaveViewport = jest.fn();
    overrides.onSaveViewport = onSaveViewport;
    update(true);
    userScrollTo(250);
    update(false);
    act(() => { flatList(renderer).props.onScroll(scrollEvent(800, 1_500)); });
    act(() => renderer.unmount());
    expect(onSaveViewport.mock.calls.every(([saved]) => saved.offset === 250 && !saved.followEnd)).toBe(true);
    expect(onSaveViewport).toHaveBeenCalled();
  });

  test('a retained bottom follower waits for new content measurements without hiding old rows', () => {
    const list = flatList(renderer);
    update(false);
    state = chatState([TURN, { ...TURN, id: 'unmeasured-tail' }]);
    observeCommits = true;
    update(true);
    expect(committedOpacities.every(opacity => opacity === 1)).toBe(true);
    expect(flatList(renderer)).toBe(list);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(scrollToOffset).not.toHaveBeenCalled();
    act(() => { flatList(renderer).props.onContentSizeChange(0, 1_500); });
    expect(scrollToOffset).toHaveBeenCalledWith({ offset: 1100, animated: false });
    expect(chatViewport(renderer).parent?.props.style.opacity).toBe(1);
  });

  test.each(['session', 'agent', 'binding', 'namespace', 'row-owner', 'row-reset', 'transcript-restart'] as const)(
    '%s replacement still prepares a fresh list before reveal', reason => {
      state = { ...state, revision: 10 };
      update(true);
      const previousList = flatList(renderer);
      update(false);
      if (reason === 'session') state = { ...state, sessionId: 'replacement-session' };
      if (reason === 'agent') overrides.agent = 'opencode';
      if (reason === 'binding') overrides.searchKey = 'replacement-binding';
      if (reason === 'namespace') overrides.savedSearchNamespace = 'replacement-host';
      if (reason === 'transcript-restart') state = { ...state, revision: 1 };
      if (reason === 'row-owner') {
        const replacement = mockChatRows(undefined, state, false, new Set());
        jest.mocked(useNativeChatRows).mockImplementation((...args) => {
          useMockChatRows(...args);
          return replacement;
        });
      }
      if (reason === 'row-reset') {
        const store = jest.mocked(useNativeChatRows).mock.results.at(-1)!.value as ChatRowStore;
        store.apply({
          baseRevision: store.revision, revision: store.revision + 1,
          transcriptRevision: state.revision!, patches: [{ type: 'reset', rows: store.rows }],
        });
      }
      update(false);
      update(true);
      expect(flatList(renderer)).not.toBe(previousList);
      expect(onReady).not.toHaveBeenCalled();
      expect(chatViewport(renderer).parent?.props.style.opacity).toBe(0);
      act(() => {
        flatList(renderer).props.onContentSizeChange(0, 1_000);
        flatList(renderer).props.onViewableItemsChanged({
          viewableItems: [{ item: finalBlock(renderer, TURN), isViewable: true }],
        });
        flatList(renderer).props.onScroll(scrollEvent(600, 1_000));
        flatList(renderer).props.onLoad();
      });
      expect(onReady).toHaveBeenCalledTimes(1);
      expect(chatViewport(renderer).parent?.props.style.opacity).toBe(1);
    },
  );

  test.each(['hidden', 'reactivation'] as const)('chrome inset changes during %s keep a warm chat mounted and visible on return', timing => {
    userScrollTo(250);
    const list = flatList(renderer);
    for (let visit = 0; visit < 4; visit++) {
      observeCommits = false;
      update(false);
      overrides.contentInsets = { top: 0, bottom: CONTENT_INSETS.bottom + (visit % 2 ? 0 : 44) };
      if (timing === 'hidden') update(false);
      committedOpacities.length = 0;
      observeCommits = true;
      update(true);
      expect(flatList(renderer)).toBe(list);
      expect(committedOpacities.length).toBeGreaterThan(0);
      expect(committedOpacities.every(opacity => opacity === 1)).toBe(true);
    }
    expect(scrollToOffset).not.toHaveBeenCalled();
    expect(scrollToEnd).not.toHaveBeenCalled();
    expect(latestButtons()).toHaveLength(1);
  });

  test.each(['following latest', 'reading history'])('rotating a visible chat keeps it interactive while %s', mode => {
    jest.mocked(useReducedMotion).mockReturnValue(false);
    const following = mode === 'following latest';
    if (!following) userScrollTo(250);
    observeCommits = true;
    for (const [width, height, contentHeight] of [[400, 300, 800], [300, 400, 1_000]]) {
      scrollToEnd.mockClear();
      scrollToOffset.mockClear();
      act(() => { chatViewport(renderer).props.onLayout({ nativeEvent: { layout: { width, height } } }); });
      expect(chatViewport(renderer).parent?.props.pointerEvents).toBe('auto');
      act(() => { flatList(renderer).props.onContentSizeChange(width, contentHeight); });
      if (following) {
        expect(scrollToOffset).toHaveBeenCalledWith({ offset: contentHeight - height, animated: false });
      } else {
        expect(scrollToEnd).not.toHaveBeenCalled();
        expect(scrollToOffset).not.toHaveBeenCalled();
      }
    }
    expect(committedOpacities.every(opacity => opacity === 1)).toBe(true);
  });

  test.each(['width', 'height'] as const)('%s changes revalidate retained geometry with the chat visible', change => {
    update(false);
    act(() => { chatViewport(renderer).props.onLayout({ nativeEvent: { layout: {
      width: change === 'width' ? 500 : 300,
      height: change === 'height' ? 300 : 400,
    } } }); });
    update(true);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(chatViewport(renderer).parent?.props.style.opacity).toBe(1);
    act(() => {
      flatList(renderer).props.onContentSizeChange(0, 1_200);
      flatList(renderer).props.onViewableItemsChanged({
        viewableItems: [{ item: finalBlock(renderer, TURN), isViewable: true }],
      });
      const height = change === 'height' ? 300 : 400;
      flatList(renderer).props.onScroll(scrollEvent(1_200 - height, 1_200, height));
      flatList(renderer).props.onLoad();
    });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(chatViewport(renderer).parent?.props.style.opacity).toBe(1);
  });

  test('leaving near bottom shows the conversation while restoring the exact bottom', () => {
    userScrollTo(560);
    expect(latestButtons()).toHaveLength(0);
    update(false);
    observeCommits = true;
    update(true);
    expect(scrollToOffset).toHaveBeenCalledWith({ offset: 600, animated: false });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(committedOpacities).toContain(1);
    expect(committedOpacities).not.toContain(0);
    act(() => { flatList(renderer).props.onScroll(scrollEvent(600, 1_000)); });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(latestButtons()).toHaveLength(0);
  });

  test('hidden messages preserve a manual position and Latest remains available', () => {
    userScrollTo(250);
    update(false);
    appendHiddenTurn();
    update(true);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(scrollToOffset).not.toHaveBeenCalled();
    expect(scrollToEnd).not.toHaveBeenCalled();
    expect(latestButtons()).toHaveLength(1);
    act(() => { flatList(renderer).props.onContentSizeChange(0, 1_600); });
    expect(scrollToEnd).not.toHaveBeenCalled();
    act(() => { latestButtons()[0].props.onPress(); });
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: true });
    expect(latestButtons()).toHaveLength(0);
  });

  test('hidden native movement cannot overwrite the saved manual offset', () => {
    userScrollTo(250);
    update(false);
    appendHiddenTurn();
    act(() => { flatList(renderer).props.onScroll(scrollEvent(800, 1_500)); });
    update(true);
    expect(scrollToOffset).toHaveBeenCalledWith({ offset: 250, animated: false });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(chatViewport(renderer).parent?.props).toMatchObject({ pointerEvents: 'auto', style: { opacity: 1 } });
    act(() => { flatList(renderer).props.onScroll(scrollEvent(250, 1_500)); });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(chatViewport(renderer).parent?.props.style.opacity).toBe(1);
    expect(latestButtons()).toHaveLength(1);
    expect(scrollToEnd).not.toHaveBeenCalled();
  });

  test('scrolling during restoration keeps the new reading position', () => {
    const save = jest.fn();
    overrides.onSaveViewport = save;
    update(true);
    userScrollTo(250);
    update(false);
    act(() => { flatList(renderer).props.onScroll(scrollEvent(500, 1_000)); });
    update(true);
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 250, animated: false });
    scrollToOffset.mockClear();
    userScrollTo(150);
    act(() => { flatList(renderer).props.onContentSizeChange(0, 1_200); });
    expect(scrollToOffset).not.toHaveBeenCalled();
    update(false);
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 150, followEnd: false }));
  });

  test('restoring a manual position does not wait for an offscreen final turn to measure', () => {
    userScrollTo(250);
    update(false);
    state = chatState([TURN, { ...TURN, id: 'unmeasured-turn' }]);
    update(false);
    update(true);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(latestButtons()).toHaveLength(1);
    act(() => { flatList(renderer).props.onContentSizeChange(0, 1_500); });
    expect(scrollToOffset).not.toHaveBeenCalled();
    expect(scrollToEnd).not.toHaveBeenCalled();
  });

  test('a bottom follower shows retained content while catching up with hidden messages', () => {
    const list = flatList(renderer);
    update(false);
    const next = appendHiddenTurn();
    expect(scrollToEnd).not.toHaveBeenCalled();
    observeCommits = true;
    update(true);
    expect(flatList(renderer)).toBe(list);
    expect(committedOpacities.every(opacity => opacity === 1)).toBe(true);
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: false });
    expect(onReady).toHaveBeenCalledTimes(1);
    act(() => {
      flatList(renderer).props.onViewableItemsChanged({
        viewableItems: [{ item: finalBlock(renderer, next), isViewable: true }],
      });
    });
    expect(onReady).toHaveBeenCalledTimes(1);
    act(() => { flatList(renderer).props.onScroll(scrollEvent(1_100, 1_500)); });
    expect(onReady).toHaveBeenCalledTimes(1);
    const ids = flatList(renderer).props.data.map((row: ChatBlock) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(latestButtons()).toHaveLength(0);
  });
});

test('an evicted viewport shows reloaded rows while restoring its expanded blocks and reading position', () => {
  let renderer: ReactTestRenderer;
  let rows: ReactTestRenderer;
  let saved: ChatViewportState | undefined;
  const state = chatState([SHELL_TURN, TURN]);
  const onReady = jest.fn();
  const scrollToOffset = jest.fn();
  const layout = { x: 0, y: 200, width: 300, height: 100 };
  const mount = () => act(() => {
    renderer = create(<AgentChatView
      {...chatView(state, true, onReady).props}
      savedViewport={saved}
      onSaveViewport={value => { saved = value; }}
    />, {
      createNodeMock: element => element.type === 'FlashList' ? {
        scrollToEnd: jest.fn(), scrollToOffset,
        getFirstVisibleIndex: () => 0,
        getFirstItemOffset: () => 30,
        getWindowSize: () => ({ height: 400 }),
        getChildContainerDimensions: () => ({ height: 760 }),
        getAbsoluteLastScrollOffset: () => 0,
        getLayout: () => layout,
      } : null,
    });
  });
  const load = () => act(() => {
    chatViewport(renderer).props.onLayout({ nativeEvent: { layout: { height: 400 } } });
    flatList(renderer).props.onContentSizeChange(0, 1_000);
    flatList(renderer).props.onLoad();
  });
  mount();
  load();
  act(() => {
    flatList(renderer).props.onScroll(scrollEvent(600, 1_000));
    flatList(renderer).props.onViewableItemsChanged({
      viewableItems: [{ item: finalBlock(renderer, TURN), isViewable: true }],
    });
    rows = create(renderedBlocks(renderer));
  });
  expect(onReady).toHaveBeenCalledTimes(1);
  const toolToggle = () => rows.root.find(node => isToolToggle(node)
    && typeof node.props.accessibilityState?.expanded === 'boolean');
  act(() => { toolToggle().props.onPress(); });
  act(() => {
    flatList(renderer).props.onScrollBeginDrag(scrollEvent(600, 1_000));
    flatList(renderer).props.onScroll(scrollEvent(250, 1_000));
    flatList(renderer).props.onScrollEndDrag(scrollEvent(250, 1_000));
  });
  const anchorId = flatList(renderer!).props.data[0].id;
  act(() => { renderer.unmount(); rows.unmount(); });
  expect(saved).toMatchObject({ offset: 250, followEnd: false, anchor: { blockId: anchorId, offset: 20 } });
  expect(saved!.expandedBlocks.size).toBe(1);

  // A layout change above the saved block should not change the reading position.
  layout.y = 300;
  onReady.mockClear();
  scrollToOffset.mockClear();
  mount();
  expect(flatList(renderer!).props.initialScrollIndex).toBe(0);
  load();
  expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 350, animated: false });
  expect(onReady).toHaveBeenCalledTimes(1);
  expect(chatViewport(renderer!).parent?.props.style.opacity).toBe(1);
  act(() => {
    flatList(renderer).props.onScroll(scrollEvent(350, 1_000));
    rows = create(renderedBlocks(renderer));
  });
  expect(onReady).toHaveBeenCalledTimes(1);
  expect(toolToggle().props.accessibilityState.expanded).toBe(true);
  act(() => { renderer.unmount(); rows.unmount(); });
});

describe.each(['codex', 'opencode', 'claude'] as const)('AgentChatView initial viewport readiness (%s)', agent => {
  let renderer: ReactTestRenderer;
  let scrollToEnd: jest.Mock;
  let scrollToOffset: jest.Mock;
  let getAbsoluteLastScrollOffset: jest.Mock;

  beforeEach(() => {
    scrollToEnd = jest.fn();
    scrollToOffset = jest.fn();
    getAbsoluteLastScrollOffset = jest.fn(() => 0);
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    jest.restoreAllMocks();
  });

  const renderChat = (state: AgentChatState, onReady: jest.Mock) => {
    act(() => {
      renderer = create(
        <AgentChatView
          agent={agent}
          agentStatus="idle"
          contentInsets={CONTENT_INSETS}
          latestButtonBottom={297}
          onOpenFile={jest.fn()}
          onInitialViewportReady={onReady}
          state={state}
        />,
        {
          createNodeMock: element => element.type === 'FlashList'
            ? { scrollToEnd, scrollToOffset, getAbsoluteLastScrollOffset }
            : null,
        },
      );
    });
  };

  const layoutAndMeasure = (contentHeight: number) => {
    act(() => {
      chatViewport(renderer).props.onLayout({
        nativeEvent: { layout: { height: 400 } },
      });
      flatList(renderer).props.onContentSizeChange(0, contentHeight);
    });
  };

  const reportViewableTurns = (turns: TranscriptTurn[]) => {
    act(() => {
      flatList(renderer).props.onViewableItemsChanged({
        changed: [],
        viewableItems: turns.map((turn, index) => ({
          index,
          isViewable: true,
          item: finalBlock(renderer, turn),
          key: finalBlock(renderer, turn).id,
          timestamp: 0,
        })),
      });
    });
  };

  const reportEndReached = (offset = 600) => {
    getAbsoluteLastScrollOffset.mockReturnValue(offset);
    act(() => {
      flatList(renderer).props.onEndReached();
      flatList(renderer).props.onLoad();
    });
  };

  test('layout and content measurement alone do not report that messages have painted', () => {
    const onReady = jest.fn();
    renderChat(chatState([TURN]), onReady);

    layoutAndMeasure(1_000);
    expect(onReady).not.toHaveBeenCalled();

    reportViewableTurns([TURN]);
    expect(onReady).not.toHaveBeenCalled();
  });

  test('latches readiness exactly once when FlashList reports the latest turn at the real end', () => {
    const onReady = jest.fn();
    renderChat(chatState([TURN]), onReady);
    layoutAndMeasure(1_000);
    reportViewableTurns([TURN]);
    reportEndReached();
    expect(onReady).toHaveBeenCalledTimes(1);

    act(() => {
      flatList(renderer).props.onScroll(scrollEvent(500, 1_000));
      flatList(renderer).props.onContentSizeChange(0, 1_200);
    });
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  test('an early end callback still scrolls towards the bottom with the chat visible', () => {
    const onReady = jest.fn();
    renderChat(chatState([TURN]), onReady);
    layoutAndMeasure(1_000);
    reportViewableTurns([TURN]);
    reportEndReached(0);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(scrollToOffset).toHaveBeenCalledWith({ offset: 600, animated: false });
    reportEndReached();
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  test('a rebuilt list shows loaded messages even if native scroll confirmation never arrives', () => {
    const onReady = jest.fn();
    const state = chatState([TURN]);
    renderChat(state, onReady);
    layoutAndMeasure(1_000);
    reportViewableTurns([TURN]);
    reportEndReached();
    expect(onReady).toHaveBeenCalledTimes(1);
    act(() => renderer.unmount());

    // Reopen the same transcript with a new list and no saved viewport.
    onReady.mockClear();
    getAbsoluteLastScrollOffset.mockReturnValue(0);
    renderChat(state, onReady);
    const props = renderer.root.findByType(AgentChatView).props as Parameters<typeof AgentChatView>[0];
    act(() => renderer.update(<AgentChatView {...props} active={false} prewarm />));
    const list = flatList(renderer);
    act(() => renderer.update(<AgentChatView {...props} contentInsets={{ ...CONTENT_INSETS, bottom: 100 }} />));
    expect(flatList(renderer)).toBe(list);
    layoutAndMeasure(1_000);

    act(() => {
      flatList(renderer).props.onLoad({ elapsedTimeInMs: 10 });
    });

    expect(scrollToEnd).not.toHaveBeenCalled();
    expect(scrollToOffset).toHaveBeenCalledTimes(1);
    expect(scrollToOffset).toHaveBeenCalledWith({
      animated: false,
      offset: 600,
    });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(chatViewport(renderer).parent?.props.style.opacity).toBe(1);
    expect(chatViewport(renderer).parent?.props).toMatchObject({
      collapsable: false,
      pointerEvents: 'auto',
    });
    act(() => renderer.update(<AgentChatView {...props} active={false} />));
    expect(chatViewport(renderer).parent?.props).toMatchObject({
      collapsable: false,
      pointerEvents: 'none',
      style: { opacity: 0 },
    });
  });

  test('keeps readiness latched when native geometry jitters after reaching the bottom', () => {
    const onReady = jest.fn();
    renderChat(chatState([TURN]), onReady);
    layoutAndMeasure(1_000);
    reportViewableTurns([TURN]);
    reportEndReached();
    expect(onReady).toHaveBeenCalledTimes(1);

    act(() => {
      flatList(renderer).props.onContentSizeChange(0, 1_100);
    });
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  test('a long transcript stays visible while only an early turn is on screen', () => {
    const onReady = jest.fn();
    const turns = Array.from({ length: 100 }, (_value, index): TranscriptTurn => ({
      assistants: [],
      diffs: [],
      id: `turn-${index + 1}`,
      status: 'idle',
    }));
    renderChat(chatState(turns), onReady);
    expect(flatList(renderer).props.data.map((block: ChatBlock) => block.turnId))
      .toEqual(Array.from({ length: 100 }, (_value, index) => `turn-${index + 1}`));
    layoutAndMeasure(20_000);
    reportEndReached(19_600);

    reportViewableTurns([turns[0]]);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(chatViewport(renderer).parent?.props.style.opacity).toBe(1);

    reportViewableTurns([turns[99]]);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  test('shows a turn even when its final block has not reported viewability', () => {
    const onReady = jest.fn();
    renderChat(chatState([SHELL_TURN]), onReady);
    layoutAndMeasure(2_000);
    reportEndReached(1_600);
    act(() => {
      const list = flatList(renderer);
      list.props.onViewableItemsChanged({
        viewableItems: [{ item: list.props.data[0], isViewable: true }],
      });
    });
    expect(onReady).toHaveBeenCalledTimes(1);
    reportViewableTurns([SHELL_TURN]);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  test('remeasures a growing final turn while its transcript stays visible', () => {
    const onReady = jest.fn();
    const turns = Array.from({ length: 100 }, (_, index) => ({ ...TURN, id: `turn-${index}` }));
    renderChat(chatState(turns), onReady);
    layoutAndMeasure(20_000);
    act(() => { flatList(renderer).props.onLoad(); });
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 19_600, animated: false });
    reportViewableTurns([turns[99]]);
    act(() => { flatList(renderer).props.onContentSizeChange(0, 21_000); });
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 20_600, animated: false });
    act(() => { flatList(renderer).props.onScroll(scrollEvent(19_600, 21_000)); });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(chatViewport(renderer).parent?.props.style.opacity).toBe(1);
    act(() => { flatList(renderer).props.onScroll(scrollEvent(20_600, 21_000)); });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(chatViewport(renderer).parent?.props.style.opacity).toBe(1);
    expect(scrollToEnd).not.toHaveBeenCalled();
  });

  test('an empty loaded transcript can complete initial readiness', () => {
    const onReady = jest.fn();
    renderChat(chatState([]), onReady);

    act(() => {
      chatViewport(renderer).props.onLayout({
        nativeEvent: { layout: { height: 400 } },
      });
      flatList(renderer).props.onContentSizeChange(0, 0);
      expect(onReady).not.toHaveBeenCalled();
      flatList(renderer).props.onLoad();
    });

    expect(onReady).toHaveBeenCalledTimes(1);
    expect(scrollToEnd).not.toHaveBeenCalled();
    expect(scrollToOffset).not.toHaveBeenCalled();
  });
});


describe.each(['opencode', 'codex', 'claude'] as const)('shared tool expansion lifecycle (%s)', agent => {
  let renderer: ReactTestRenderer;
  let rows: ReactTestRenderer | undefined;
  let saved: ChatViewportState | undefined;
  const scrollToEnd = jest.fn();
  const scrollToOffset = jest.fn();
  const scrollToIndex = jest.fn(async () => undefined);
  let firstVisibleIndex = 0;
  const answerTurn: TranscriptTurn = {
    ...TURN,
    id: 'answer-turn', status: 'idle',
    assistants: [{ id: 'answer-message', role: 'assistant', diffs: [], parts: [{ id: 'answer', type: 'text', text: 'Result' }] }],
  };
  const state = chatState([SHELL_TURN, answerTurn]);
  const onReady = jest.fn();
  const mount = () => act(() => {
    renderer = create(<AgentChatView
      {...chatView(state, true, onReady).props}
      agent={agent}
      savedViewport={saved}
      onSaveViewport={value => { saved = value; }}
    />, { createNodeMock: element => element.type === 'FlashList' ? {
      scrollToEnd, scrollToOffset, scrollToIndex,
      getFirstVisibleIndex: () => firstVisibleIndex,
      getFirstItemOffset: () => 30,
      getWindowSize: () => ({ height: 400 }),
      getChildContainerDimensions: () => ({ height: 760 }),
      getAbsoluteLastScrollOffset: () => 600,
      getLayout: () => ({ x: 0, y: 200, width: 300, height: 500 }),
    } : null });
  });
  const load = () => act(() => {
    chatViewport(renderer).props.onLayout({ nativeEvent: { layout: { height: 400 } } });
    flatList(renderer).props.onContentSizeChange(0, 1000);
    flatList(renderer).props.onLoad();
    flatList(renderer).props.onViewableItemsChanged({
      viewableItems: [{ item: finalBlock(renderer, answerTurn), isViewable: true }],
    });
  });
  beforeEach(() => {
    saved = undefined;
    rows = undefined;
    firstVisibleIndex = 0;
    jest.clearAllMocks();
  });
  afterEach(() => {
    act(() => { renderer?.unmount(); rows?.unmount(); });
  });

  test('retains individual tool expansion through viewport eviction', () => {
    mount(); load();
    act(() => { rows = create(renderedBlocks(renderer)); });
    const toggles = () => rows!.root.findAll(node => isToolToggle(node)
      && typeof node.props.accessibilityState?.expanded === 'boolean');
    act(() => { toggles()[0].props.onPress(); });
    act(() => { rows!.update(renderedBlocks(renderer)); });
    expect(toggles().map(node => node.props.accessibilityState.expanded)).toEqual([true]);
    act(() => { renderer.unmount(); rows!.unmount(); });
    expect(saved).toMatchObject({ followEnd: true });
    expect(saved!.expandedBlocks.size).toBe(1);
    mount(); load();
    act(() => { rows = create(renderedBlocks(renderer)); });
    expect(toggles().map(node => node.props.accessibilityState.expanded)).toEqual([true]);
  });
});


describe.each(['opencode', 'codex', 'claude'] as const)('chat search navigation (%s)', agent => {
  let renderer: ReactTestRenderer;
  let setSearchOpen: (open: boolean) => void;
  function SearchableChat({ state: chat }: { state: AgentChatState }) {
    const [open, setOpen] = useState(false);
    setSearchOpen = setOpen;
    return <AgentChatView {...chatView(chat).props} agent={agent} searchOpen={open} onCloseSearch={() => setOpen(false)} />;
  }
  const scrollToIndex = jest.fn(async () => undefined);
  const scrollToEnd = jest.fn();
  const state = chatState([{
    ...SHELL_TURN,
    assistants: SHELL_TURN.assistants.map(message => ({ ...message, parts: message.parts.map(part => part.type === 'tool'
      ? { ...part, tool: agent === 'claude' ? 'Bash' : 'shell', state: { ...part.state, output: 'first needle and second needle' } }
      : part) })),
    user: { id: 'prompt', role: 'user', diffs: [], parts: [{ id: 'prompt-text', type: 'text', text: 'Find needle' }] },
  }]);
  const button = (label: string) => renderer.root.find(node => String(node.type) === 'Button' && node.props.accessibilityLabel === label);
  const input = () => renderer.root.find(node => String(node.type) === 'Input');
  const hit = (documentId: string, offset = 0n) => ({ documentId, reveal: [documentId], offset, before: 'before ', matched: 'needle', after: ' after', leading: false, trailing: false });
  let result: ChatSearchResults;
  let toolId: string;
  beforeEach(() => {
    jest.useFakeTimers();
    scrollToIndex.mockClear(); scrollToEnd.mockClear();
    act(() => {
      renderer = create(<SearchableChat state={{ ...state, status: 'stale' }} />, {
        createNodeMock: element => element.type === 'FlashList' ? {
          scrollToEnd, scrollToIndex, scrollToOffset: jest.fn(), getAbsoluteLastScrollOffset: () => 600,
        } : null,
      });
    });
    act(() => {
      chatViewport(renderer).props.onLayout({ nativeEvent: { layout: { height: 400 } } });
      flatList(renderer).props.onContentSizeChange(0, 1000);
      flatList(renderer).props.onLoad();
      flatList(renderer).props.onViewableItemsChanged({ viewableItems: [{ item: finalBlock(renderer, state.transcript.turns[0]), isViewable: true }] });
      setSearchOpen(true);
    });
    mockSearch.mockImplementation(query => {
      if (!query) return { query, matches: [], selected: undefined, truncated: false };
      const rows: ChatBlock[] = flatList(renderer).props.data;
      toolId = rows.find(row => row.type === 'part' && row.partKind === 'tool')!.id;
      const userId = rows.find(row => row.type === 'user')!.id;
      result = { query, matches: [hit(toolId), hit(userId)], selected: 0, truncated: false };
      return result;
    });
  });
  afterEach(() => {
    act(() => { renderer.unmount(); });
    jest.useRealTimers();
  });
  const searchForNeedle = async () => {
    act(() => { input().props.onChangeText('needle'); });
    await act(async () => { jest.advanceTimersByTime(CHAT_SEARCH_DELAY_MS); });
    act(() => { flatList(renderer).props.onCommitLayoutEffect(); });
  };

  test('highlights prompt and tool occurrences, selects a candidate, and clears highlights on close', async () => {
    await searchForNeedle();
    let content: ReactTestRenderer;
    act(() => { content = create(renderedBlocks(renderer)); });
    expect(content!.root.findAllByProps({ testID: 'search-highlight' }).map(node => node.props.children)).toEqual(['needle', 'needle']);
    expect(content!.root.find(node => String(node.type) === 'SelectableChatText').props.text).toBe('Find needle');
    mockSearchSelect.mockReturnValue({ ...result, selected: 1 });
    const candidate = renderer.root.find(node => String(node.type) === 'Pressable' && node.props.accessibilityLabel?.startsWith('Result 2:'));
    act(() => { candidate.props.onPress(); });
    act(() => { flatList(renderer).props.onCommitLayoutEffect(); });
    expect(mockSearchSelect).toHaveBeenLastCalledWith(1);
    const userIndex = flatList(renderer).props.data.findIndex((row: ChatBlock) => row.type === 'user');
    expect(scrollToIndex).toHaveBeenLastCalledWith({ index: userIndex, animated: false, viewOffset: CHAT_SEARCH_BAR_HEIGHT });
    act(() => { button('Close search').props.onPress(); });
    act(() => { content.update(renderedBlocks(renderer)); });
    expect(content!.root.findAllByProps({ testID: 'search-highlight' })).toHaveLength(0);
    act(() => { content.unmount(); });
  });

  test('reveals cached tool output and navigates both directions', async () => {
    await searchForNeedle();
    const list = flatList(renderer);
    const toolIndex = list.props.data.findIndex((row: ChatBlock) => row.id === toolId);
    expect(toolIndex).toBeGreaterThanOrEqual(0);
    expect(scrollToIndex).toHaveBeenLastCalledWith({ index: toolIndex, animated: false, viewOffset: CHAT_SEARCH_BAR_HEIGHT });
    const rendered = list.props.renderItem({ item: list.props.data[toolIndex], index: toolIndex });
    expect(rendered.props.expanded).toBe(true);
    expect(rendered.props.searchSelected).toBe(true);
    expect(renderer.root.findAll(node => node.props.testID === 'chat-search-excerpt')).toHaveLength(2);
    mockSearchNavigate.mockReturnValue({ ...result, selected: 1 });
    act(() => { button('Next match').props.onPress(); });
    act(() => { flatList(renderer).props.onCommitLayoutEffect(); });
    expect(mockSearchNavigate).toHaveBeenLastCalledWith(false);
    const userIndex = flatList(renderer).props.data.findIndex((row: ChatBlock) => row.type === 'user');
    expect(scrollToIndex).toHaveBeenLastCalledWith({ index: userIndex, animated: false, viewOffset: CHAT_SEARCH_BAR_HEIGHT });
    mockSearchNavigate.mockReturnValue(result);
    act(() => { button('Previous match').props.onPress(); });
    act(() => { flatList(renderer).props.onCommitLayoutEffect(); });
    expect(mockSearchNavigate).toHaveBeenLastCalledWith(true);
    expect(scrollToEnd).not.toHaveBeenCalled();
  });

  test('expands the changes group supplied by the native result before revealing a diff', async () => {
    const turn = state.transcript.turns[0];
    const diffId = JSON.stringify([turn.id, 'diff', 'src/main.rs', '0']);
    const changesId = JSON.stringify([turn.id, 'changes']);
    const updated = { ...state, transcript: { ...state.transcript, turns: [{
      ...turn, diffs: [{ file: 'src/main.rs', before: 'old', after: 'needle', additions: 1, deletions: 1 }],
    }] } };
    act(() => { renderer.update(<SearchableChat state={updated} />); });
    mockSearch.mockImplementation(query => ({
      query, selected: 0, truncated: false,
      matches: [{ ...hit(diffId), reveal: [changesId, diffId] }],
    }));
    await searchForNeedle();
    const rows: ChatBlock[] = flatList(renderer).props.data;
    const diffIndex = rows.findIndex(row => row.id === diffId);
    expect(diffIndex).toBeGreaterThanOrEqual(0);
    const list = flatList(renderer);
    const rendered = list.props.renderItem({ item: rows[diffIndex], index: diffIndex });
    expect(rendered.props.expanded).toBe(true);
    expect(scrollToIndex).toHaveBeenLastCalledWith({ index: diffIndex, animated: false, viewOffset: CHAT_SEARCH_BAR_HEIGHT });
  });

  test('does not pull the reader back to a match on streaming updates, and closes cleanly', async () => {
    await searchForNeedle();
    scrollToIndex.mockClear();
    const updated = { ...state, transcript: { ...state.transcript, turns: [...state.transcript.turns] } };
    act(() => { renderer.update(<SearchableChat state={updated} />); });
    await act(async () => { jest.advanceTimersByTime(CHAT_SEARCH_DELAY_MS); });
    act(() => { flatList(renderer).props.onCommitLayoutEffect(); });
    expect(scrollToIndex).not.toHaveBeenCalled();
    act(() => { input().props.onChangeText(''); });
    expect(button('Next match').props.disabled).toBe(true);
    act(() => { button('Close search').props.onPress(); });
    expect(mockSearchDispose).toHaveBeenCalledTimes(1);
    expect(renderer.root.findAll(node => String(node.type) === 'Input')).toHaveLength(0);
    expect(flatList(renderer).props.data.some((row: ChatBlock) => row.id === toolId)).toBe(true);
  });

  test('explicit navigation can return to the same occurrence after manually scrolling away', async () => {
    await searchForNeedle();
    scrollToIndex.mockClear();
    // A single-result search wraps to the same occurrence, but still means "reveal".
    mockSearchNavigate.mockReturnValue({ ...result, matches: [result.matches[0]], selected: 0 });
    act(() => { flatList(renderer).props.onScrollBeginDrag(scrollEvent(200, 1000)); });
    act(() => { button('Next match').props.onPress(); });
    act(() => { flatList(renderer).props.onCommitLayoutEffect(); });
    expect(scrollToIndex).toHaveBeenCalledTimes(1);
    scrollToIndex.mockClear();
    act(() => { button('Next match').props.onPress(); });
    act(() => { flatList(renderer).props.onCommitLayoutEffect(); });
    expect(scrollToIndex).toHaveBeenCalledTimes(1);
  });

  test('switching conversations closes the old search without revealing stale hits', async () => {
    await searchForNeedle();
    scrollToIndex.mockClear();
    act(() => {
      renderer.update(<SearchableChat state={{ ...state, sessionId: 'other-session' }} />);
    });
    await act(async () => { jest.advanceTimersByTime(CHAT_SEARCH_DELAY_MS); });
    act(() => { flatList(renderer).props.onCommitLayoutEffect(); });
    expect(mockSearchDispose).toHaveBeenCalledTimes(1);
    expect(renderer.root.findAll(node => String(node.type) === 'Input')).toHaveLength(0);
    expect(scrollToIndex).not.toHaveBeenCalled();
  });
});

test('waits for native rows before mounting FlashList with the restored anchor index', () => {
  const state = chatState([SHELL_TURN]);
  const store = new ChatRowStore();
  jest.mocked(useNativeChatRows).mockReturnValue(store);
  const ready = mockChatRows(undefined, state, false, new Set());
  const anchor = ready.rows.at(-1)!;
  const savedViewport: ChatViewportState = { offset: 20, followEnd: false, expandedBlocks: new Set(), anchor: { blockId: anchor.id, offset: 3 } };
  const element = <AgentChatView state={state} agent="codex" agentStatus="idle" contentInsets={CONTENT_INSETS}
    latestButtonBottom={297} onOpenFile={jest.fn()} savedViewport={savedViewport} />;
  let renderer!: ReactTestRenderer;
  act(() => { renderer = create(element); });
  expect(renderer.root.findAll(node => String(node.type) === 'FlashList')).toHaveLength(0);
  store.apply({ baseRevision: 0, revision: 1, transcriptRevision: 0, patches: [{ type: 'reset', rows: ready.rows }] });
  act(() => { renderer.update(<AgentChatView state={{ ...state }} agent="codex" agentStatus="idle" contentInsets={CONTENT_INSETS}
    latestButtonBottom={297} onOpenFile={jest.fn()} savedViewport={savedViewport} />); });
  expect(flatList(renderer).props.initialScrollIndex).toBe(ready.indexOf(anchor.id));
  act(() => renderer.unmount());
});

test('historical tool groups expose an accessible toggle and preserve individual detail expansion after reopening', () => {
  const state = chatState([SHELL_TURN]);
  const groupId = JSON.stringify([SHELL_TURN.id, 'tools', 'boundary']);
  const group: ChatBlock = { type: 'toolGroup', id: groupId, turnId: SHELL_TURN.id,
    spacing: 'none', count: 2, tools: ['Read', 'Shell'] };
  jest.mocked(useNativeChatRows).mockImplementation((source, value, working, expanded) => {
    const store = useMockChatRows(source, value, working, expanded);
    const tools = store.rows.filter(row => row.type === 'part' && row.partKind === 'tool');
    store.apply({ baseRevision: store.revision, revision: store.revision + 1, transcriptRevision: 0,
      patches: [{ type: 'splice', index: 0, deleteCount: store.rows.length,
        rows: [group, ...(expanded.has(groupId) ? tools : [])] }] });
    return store;
  });
  let renderer!: ReactTestRenderer;
  let blocks!: ReactTestRenderer;
  const renderRows = () => translatedBlocks(renderer);
  try {
    act(() => { renderer = create(chatView(state)); });
    act(() => { blocks = create(renderRows()); });
    const groupButton = () => blocks.root.find(node => String(node.type) === 'Pressable' && node.props.testID === 'chat-tool-group');
    const refresh = () => act(() => { blocks.update(renderRows()); });
    expect(groupButton().props.accessibilityLabel).toBe('2 tools · Read, Shell');
    expect(groupButton().props.accessibilityState).toEqual({ expanded: false });
    expect(blocks.root.findAll(isToolToggle)).toHaveLength(0);
    act(() => { groupButton().props.onPress(); });
    refresh();
    expect(groupButton().props.accessibilityState).toEqual({ expanded: true });
    const tool = blocks.root.findAll(isToolToggle)[0];
    expect(tool).toBeDefined();
    act(() => { tool.props.onPress(); });
    refresh();
    const choices = jest.mocked(useNativeChatRows).mock.calls.at(-1)![3];
    expect(choices.has(groupId)).toBe(true);
    expect(choices.size).toBe(2);
    act(() => { groupButton().props.onPress(); });
    refresh();
    expect(blocks.root.findAll(isToolToggle)).toHaveLength(0);
    act(() => { groupButton().props.onPress(); });
    refresh();
    expect(jest.mocked(useNativeChatRows).mock.calls.at(-1)![3]).toEqual(choices);
  } finally {
    act(() => { blocks?.unmount(); renderer?.unmount(); });
  }
});

test('retains its native source through a host client gap and clears it for a different binding key', () => {
  const state = chatState([SHELL_TURN]);
  const runtime = { agentTranscriptSearch: jest.fn(), agentChatRows: jest.fn() };
  const element = (connected: boolean, key = 'transcript-key') => <AgentChatView state={state} agent="codex" agentStatus="idle"
    contentInsets={CONTENT_INSETS} latestButtonBottom={297} onOpenFile={jest.fn()}
    searchRuntime={connected ? runtime : undefined} searchKey={key} />;
  let renderer!: ReactTestRenderer;
  act(() => { renderer = create(element(true)); });
  const first = jest.mocked(useNativeChatRows).mock.calls.at(-1)![0];
  expect(first?.type).toBe('live');
  act(() => { renderer.update(element(false)); });
  expect(jest.mocked(useNativeChatRows).mock.calls.at(-1)![0]).toBe(first);
  act(() => { renderer.update(element(false, 'replacement-key')); });
  expect(jest.mocked(useNativeChatRows).mock.calls.at(-1)![0]).toBeUndefined();
  act(() => renderer.unmount());
});
