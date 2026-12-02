import { ChatSearchBar } from './ChatSearchBar';
import { prepareTerminalPaste } from '../lib/terminalPaste';
import { recordDiagnostic } from '../services/diagnosticFormatting';
import { FLOATING_WARNING_BANNER_HEIGHT, FloatingWarningBanner, FloatingWarningOffsetContext } from './FloatingWarningBanner';
import { GitHubMark } from './GitHubMark';
import { EMPTY_TERMINAL_SEARCH } from '../lib/terminalSearch';
import {
  forwardRef,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from 'react';
import type { TerminalInputPermitLike } from 'react-native-whip-ssh';
import ArrowBigUp from 'lucide-react-native/icons/arrow-big-up';
import ArrowDown from 'lucide-react-native/icons/arrow-down';
import ArrowLeft from 'lucide-react-native/icons/arrow-left';
import ArrowRight from 'lucide-react-native/icons/arrow-right';
import ArrowRightToLine from 'lucide-react-native/icons/arrow-right-to-line';
import ArrowUp from 'lucide-react-native/icons/arrow-up';
import BookOpen from 'lucide-react-native/icons/book-open';
import ChevronUp from 'lucide-react-native/icons/chevron-up';
import CircleArrowOutUpLeft from 'lucide-react-native/icons/circle-arrow-out-up-left';
import ClipboardPaste from 'lucide-react-native/icons/clipboard-paste';
import CornerDownLeft from 'lucide-react-native/icons/corner-down-left';
import FolderOpen from 'lucide-react-native/icons/folder-open';
import Globe2 from 'lucide-react-native/icons/earth';
import History from 'lucide-react-native/icons/rotate-ccw-clock';
import KeyboardIcon from 'lucide-react-native/icons/keyboard';
import MessageCircle from 'lucide-react-native/icons/message-circle';
import Minimize2 from 'lucide-react-native/icons/minimize-2';
import Option from 'lucide-react-native/icons/option';
import Paperclip from 'lucide-react-native/icons/paperclip';
import Search from 'lucide-react-native/icons/search';
import Send from 'lucide-react-native/icons/send';
import SquareTerminal from 'lucide-react-native/icons/square-terminal';
import TriangleAlert from 'lucide-react-native/icons/triangle-alert';
import Undo2 from 'lucide-react-native/icons/undo-2';
import X from 'lucide-react-native/icons/x';
import type { LucideIcon } from 'lucide-react-native';
import {
  ActivityIndicator,
  AppState,
  codegenNativeCommands,
  Image,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type TextInputInstance,
  type ViewInstance,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { useKeyboardInset } from '@/src/hooks/useKeyboardInset';
import { useHorizontalScrollBounds } from '../hooks/useHorizontalScrollBounds';
import { useClipboardCopyFeedback } from '../hooks/useClipboardCopyFeedback';
import { useScrollActivity } from '../hooks/useScrollActivity';
import { useSynchronousState } from '../hooks/useSynchronousState';
import { useComposerSpeechInput } from '../hooks/useComposerSpeechInput';
import { browserRegistry } from '../browser/registry';
import type { TranscriptMessage } from '../agentChat';
import {
  contentInsetsWithSessionChrome,
  LATEST_BUTTON_CLASS_NAME,
  LATEST_BUTTON_ICON_SIZE,
  TERMINAL_FLOATING_ACTION_GAP,
  terminalInsetsWithTopPull,
  terminalControlBarInset,
  terminalKeyboardOffset,
  terminalLatestButtonBottom,
  terminalViewportLayout,
  type VisualContentInsets,
} from '@/src/lib/floatingChrome';
import { shouldDisplayLatencyWarning } from '@/src/lib/latencyWarning';
import { cn } from '@/src/lib/utils';
import { APP_FROSTED_GLASS_SURFACE_PROPS } from '../lib/appGlass';
import {
  orderTerminalControls,
  swapTerminalArrowControls,
  terminalArrowControlCanSwap,
  terminalControlIsVisible,
  TERMINAL_CONTROL_HIT_SLOP,
  TERMINAL_ICON_CONTROL_CLASS,
  TERMINAL_TEXT_CONTROL_CLASS,
  type TerminalControlId,
  type TerminalControlUsage,
} from '../lib/terminalControls';
import { OfflineTerminalBackend } from '../lib/offlineTerminalBackend';
import {
  directTerminalKeyboardEnabled,
  terminalLatestButtonVisible,
  terminalScrollbackMode,
  type TerminalRenderTarget,
} from '../lib/terminalRenderer';
import type { TerminalProtocolState } from '../lib/terminalBridge';
import type { TerminalPreferences } from '../services/devicePreferences';
import {
  beginTerminalInputTrace,
  endTerminalWriteTrace,
  withTerminalWriteTrace,
} from '../services/performanceTrace';
import { reportBackgroundFailure } from '../services/backgroundOperations';
import { uploadPastedComposerImage } from '../services/composerImagePaste';
import {
  discardClipboardAttachment,
  type ClipboardAttachmentResult,
} from '../services/attachmentPaste';
import { hapticPress, hapticSend } from '../services/interactionFeedback';
import Clipboard from '@react-native-clipboard/clipboard';
import { KeyboardController } from 'react-native-keyboard-controller';
import Animated, { useAnimatedRef, useAnimatedStyle, useDerivedValue, type SharedValue } from 'react-native-reanimated';
import { recordTerminalKeyboardDiagnostic } from '../services/terminalKeyboardDiagnostics';
import {
  applyTerminalModifiers,
  type TerminalModifierState,
} from '../lib/terminalInput';
import {
  moveTerminalScroll,
  scrollOffsetFromDrag,
  terminalScrollThumb,
} from '../lib/terminalScroll';
import type {
  ComposeAttachment,
  QueuedComposerMessage,
  TerminalComposerStore,
} from '../lib/terminalComposerStore';
import { terminalSerializedTranscript } from '../lib/terminalTranscript';
import {
  resolveTerminalVolumeKeyAction,
  type TerminalVolumeKey,
} from '../lib/volumeKeys';
import { addTerminalVolumeKeyListener } from '../services/volumeKeys';
import { terminalFontFamily } from '../lib/terminalFonts';
import type { TerminalSessionStatus } from '../terminalSessions';
import { colors, latestButtonStyle, useTheme } from '../theme';
import {
  TerminalRendererHost,
  type TerminalRendererHandle,
} from './TerminalRendererHost';
import { ComposerInput, ComposerVoiceButton, MessageComposer } from './MessageComposer';
import { ComposerUploadRows } from './ComposerUploadRows';
import type { VoiceChatTarget } from '../services/voiceConversation';
import { sameVoiceChatTarget, voiceSessionManager } from '../services/voiceSessionManager';
import { GlassOverlayHost, GlassPortal, GlassSurface, useAppGlassEnabled } from './GlassSurface';
import {
  OverlayScrollbar,
  type OverlayScrollbarDragEvent,
} from './OverlayScrollbar';
import { AnimatedAgentStatusGlyph } from './app-ui';
import { Button, type ButtonProps } from './ui/button';
import { Icon } from './ui/icon';
import { Text } from './ui/text';

import type { TerminalResidencyEnd } from '../lib/terminalResidency';
import type { ComposerDraftRequest } from '../lib/composerDraftRequest';
import { ChatComposerSelection } from './ChatComposerSelection';
import { ChatSlashCommands } from './ChatSlashCommands';
import type { ChatAgent } from '../lib/agentChatSession';

const TERMINAL_INPUT_CONTEXT = 'terminal-input-send';
const DEFAULT_TERMINAL_PROTOCOL: TerminalProtocolState = { kittyKeyboardReportAll: false };
const VOICE_CONTEXT_MESSAGES = 10;
const VOICE_CONTEXT_CHARACTERS = 12_000;

const VoiceChatScreen = lazy(() => import('./VoiceChatScreen').then(module => ({ default: module.VoiceChatScreen })));
type VoiceChatHandle = import('./VoiceChatScreen').VoiceChatHandle;

interface Props {
  onResidencyEnd?: TerminalResidencyEnd;
  activeTarget: TerminalRenderTarget | null;
  targets: readonly TerminalRenderTarget[];
  visible: boolean;
  retainCanvas?: boolean;
  deferPrewarm?: boolean;
  preferences: TerminalPreferences;
  controlUsage: TerminalControlUsage;
  historyEntries: readonly string[];
  compact?: boolean;
  sessionChromeInset?: number;
  onControlBarHeightChange?: (height: number) => void;
  latencyMs?: number | null;
  latencyWarningActive?: boolean;
  onControlUse: (control: TerminalControlId) => void;
  onHistoryEntry: (entry: string) => void;
  composerDraftRequest?: ComposerDraftRequest;
  onComposerDraftConsumed?: (id: number) => void;
  composerStore: TerminalComposerStore;
  onComposerQueueChange?: (
    terminalId: string,
    messages: readonly TerminalComposerQueueItem[],
  ) => void;
  linkScanRequest?: number;
  pasteRequest?: {
    id: number;
    text: string;
  };
  onPasteConsumed?: (id: number) => void;
  onRequestAttachment?: (blurTarget?: RefObject<ViewInstance | null>) => void;
  onRequestFiles?: () => void;
  onRequestGithub?: () => void;
  githubStatusLabel?: string;
  githubDiscovering?: boolean;
  onRequestLinks?: () => void;
  chatControl?: {
    accessibilityLabel: string;
    active: boolean;
    disabled: boolean;
    loading: boolean;
    onPress: () => void;
  };
  chatViewEnabled: boolean;
  composerAgent?: ChatAgent | null;
  voiceChatTarget?: VoiceChatTarget;
  voiceContext?: { key: string; messages: readonly TranscriptMessage[] };
  renderViewportOverlay?: (
    insets: VisualContentInsets,
    latestButtonBottom: number,
    search: { open: boolean; onClose: () => void },
    animatedBottomInset: SharedValue<number>,
  ) => ReactNode;
  viewportOverlayBackground?: ReactNode;
  onOpenLink?: (link: string) => void;
  onLinksScanned?: (links: string[]) => void;
  onInteraction?: (target: TerminalRenderTarget) => void;
  onFontSizeChange: (target: TerminalRenderTarget, fontSize: number) => void;
  onClose: () => void;
  onStatus: (
    target: TerminalRenderTarget,
    status: TerminalSessionStatus,
    error?: string,
    reconnectAttempt?: number,
  ) => void;
}

export interface TerminalComposerQueueItem {
  id: string;
  historyEntry: string;
  sending: boolean;
  error: string | null;
}

export interface TerminalScreenHandle {
  enqueueComposerMessage: (
    text: string,
    attachmentPaths: readonly string[],
  ) => boolean;
}

type TerminalKeyDefinition = readonly [
  label: string,
  input: string,
  face: 'text' | 'symbol',
];

const ENTER_INPUT = '\r';
const TERMINAL_FIT_DEFER_MS = 40;
const TERMINAL_FOCUS_DEFER_MS = 40;
const COMPOSER_FOCUS_DEFER_MS = 40;
const IOS_COMPOSER_FOCUS_DEFER_MS = 100;
const COMPOSER_COLLAPSE_FOCUS_DEFER_MS = 80;
const TERMINAL_CONTROL_LONG_PRESS_MS = 450;

const TERMINAL_KEYS: Partial<Record<TerminalControlId, TerminalKeyDefinition>> =
  {
    esc: ['ESC', '\u001b', 'text'],
    tab: ['TAB', '\t', 'text'],
    up: ['↑', '\u001b[A', 'symbol'],
    left: ['←', '\u001b[D', 'symbol'],
    right: ['→', '\u001b[C', 'symbol'],
    down: ['↓', '\u001b[B', 'symbol'],
    enter: ['ENTER', ENTER_INPUT, 'text'],
    slash: ['/', '/', 'symbol'],
    pipe: ['|', '|', 'symbol'],
    tilde: ['~', '~', 'symbol'],
    end: ['END', '\u001b[F', 'text'],
    'page-up': ['PG↑', '\u001b[5~', 'text'],
    'page-down': ['PG↓', '\u001b[6~', 'text'],
    home: ['HOME', '\u001b[H', 'text'],
  };

interface TerminalIconDefinition {
  accessibilityKey: string;
  icon: LucideIcon;
}

const TERMINAL_KEY_ICONS: Partial<
  Record<TerminalControlId, TerminalIconDefinition>
> = {
  up: { icon: ArrowUp, accessibilityKey: 'terminal.upKey' },
  left: { icon: ArrowLeft, accessibilityKey: 'terminal.leftKey' },
  right: { icon: ArrowRight, accessibilityKey: 'terminal.rightKey' },
  down: { icon: ArrowDown, accessibilityKey: 'terminal.downKey' },
};

const ICONIC_TERMINAL_KEYS: Partial<
  Record<TerminalControlId, TerminalIconDefinition>
> = {
  esc: { icon: CircleArrowOutUpLeft, accessibilityKey: 'terminal.escapeKey' },
  tab: { icon: ArrowRightToLine, accessibilityKey: 'terminal.tabKey' },
  enter: { icon: CornerDownLeft, accessibilityKey: 'terminal.enterKey' },
};

const WEBVIEW_STYLE = { flex: 1, backgroundColor: 'transparent' } as const;
const BACKGROUND_SCREEN_STYLE = { mixBlendMode: 'screen' } as const;
const TERMINAL_ICON_BOX_CLASS = 'size-5 items-center justify-center';
const TERMINAL_ICON_SIZE = 18;
const TERMINAL_CONTROL_LABEL_STYLE = {
  includeFontPadding: false,
  textAlignVertical: 'center',
} as const;

interface TerminalScrollbarDragSnapshot {
  target: TerminalRenderTarget;
  startOffset: number;
  maxOffset: number;
  lastOffset: number;
  thumbHeight: number;
  trackHeight: number;
}

export function TerminalBackground({
  preferences,
}: {
  preferences: TerminalPreferences;
}) {
  if (!preferences.backgroundImageUri) return null;

  return (
    <View
      accessibilityElementsHidden
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, BACKGROUND_SCREEN_STYLE]}
    >
      <Image
        resizeMode="cover"
        source={{ uri: preferences.backgroundImageUri }}
        style={StyleSheet.absoluteFill}
      />
      <View
        style={[
          StyleSheet.absoluteFill,
          {
            backgroundColor: `rgba(0,0,0,${
              preferences.backgroundDimming / 100
            })`,
          },
        ]}
      />
    </View>
  );
}

function TerminalLatencyWarning({
  latencyMs,
  top,
  visible,
}: {
  latencyMs: number | null;
  top: number;
  visible: boolean;
}) {
  const { t } = useTranslation();
  if (!visible) return null;

  const value = latencyMs ?? 0;

  return (
    <FloatingWarningBanner
      top={top}
      message={t('terminal.highLatency')}
      announcement={t('terminal.highLatencyA11y', { value })}
      icon={<TriangleAlert color={colors.warning} size={15} strokeWidth={2.25} />}
    >
      <Text className="font-mono text-[11px] font-semibold text-terminal-warning">
        {value} ms
      </Text>
    </FloatingWarningBanner>
  );
}

function useTerminalModifierState() {
  const [value, setValue] = useState<TerminalModifierState>('off');
  const valueRef = useRef<TerminalModifierState>('off');
  const update = useCallback(
    (
      next:
        | TerminalModifierState
        | ((current: TerminalModifierState) => TerminalModifierState),
    ) => {
      const resolved =
        typeof next === 'function' ? next(valueRef.current) : next;
      valueRef.current = resolved;
      setValue(resolved);
    },
    [],
  );
  return [value, valueRef, update] as const;
}

export const TerminalScreen = forwardRef<TerminalScreenHandle, Props>(
  function TerminalScreenComponent(
    {
      activeTarget,
      onResidencyEnd,
      targets,
      visible: screenVisible,
      retainCanvas,
      deferPrewarm,
      preferences,
      controlUsage,
      historyEntries,
      compact = false,
      sessionChromeInset = 0,
      onControlBarHeightChange,
      latencyMs = null,
      latencyWarningActive = false,
      onControlUse,
      onHistoryEntry,
      composerStore,
      composerDraftRequest,
      onComposerDraftConsumed,
      onComposerQueueChange,
      linkScanRequest = 0,
      pasteRequest,
      onPasteConsumed,
      onRequestAttachment,
      onRequestFiles,
      onRequestGithub,
      githubStatusLabel,
      githubDiscovering,
      onRequestLinks,
      chatControl,
      chatViewEnabled,
      composerAgent,
      voiceChatTarget,
      voiceContext,
      renderViewportOverlay,
      viewportOverlayBackground,
      onOpenLink,
      onLinksScanned,
      onInteraction,
      onFontSizeChange,
      onClose,
      onStatus,
    }: Props,
    ref,
  ) {
    const { colors: appColors } = useTheme();
    const [voiceChatOpen, setVoiceChatOpen] = useState<{ targetKey: string; target: VoiceChatTarget } | null>(() => {
      const call = voiceSessionManager.active;
      if (!call || call.ended || call.scope.kind === 'Global' || !activeTarget || !voiceChatTarget) return null;
      const target = call.scope.target;
      return sameVoiceChatTarget(target, voiceChatTarget)
        ? { targetKey: activeTarget.key, target } : null;
    });
    const [voiceChatExpanded, setVoiceChatExpanded] = useState(true);
    const browserVisible = useSyncExternalStore(
      browserRegistry.subscribe,
      () => browserRegistry.visibleId !== null,
    );
    // Suspend presentation and invalidate pending focus callbacks without changing
    // the per-pane draft, queue, keyboard preference, or expanded state.
    const visible = screenVisible && !browserVisible;
    const terminalViewVisible = visible && !chatViewEnabled;
    const [voiceChatComposing, setVoiceChatComposing] = useState(false);
    const voiceChatRef = useRef<VoiceChatHandle>(null);
    const voiceChatActive = Boolean(voiceChatOpen && voiceChatOpen.targetKey === activeTarget?.key);
    const callTarget = voiceChatActive && voiceChatTarget && !voiceChatOpen?.target.terminal && !voiceChatTarget.terminal
      ? voiceChatTarget : voiceChatOpen?.target;
    const voiceSubmissionTarget = useRef<string | undefined>(undefined);
    voiceSubmissionTarget.current = voiceChatOpen?.targetKey;
    useEffect(() => {
      if (voiceChatOpen && !targets.some(target => target.key === voiceChatOpen.targetKey)) {
        const call = voiceSessionManager.active;
        if (call && call.scope.kind !== 'Global' && call.scope.target.hostId === voiceChatOpen.target.hostId &&
            call.scope.target.tabId === voiceChatOpen.target.tabId && call.scope.target.paneId === voiceChatOpen.target.paneId) {
          void voiceSessionManager.hangup(call);
        }
        setVoiceChatOpen(null);
      }
    }, [targets, voiceChatOpen]);
    useEffect(() => {
      if (voiceChatActive && voiceChatTarget && !voiceChatTarget.terminal && !voiceChatOpen?.target.terminal) {
        setVoiceChatOpen(current => current && current.target !== voiceChatTarget
          ? { ...current, target: voiceChatTarget } : current);
      }
    }, [voiceChatActive, voiceChatTarget, voiceChatOpen?.target.terminal]);
    const openVoiceChat = () => {
      if (!activeTarget || !voiceChatTarget) return;
      Keyboard.dismiss(); setVoiceChatComposing(false); setVoiceChatExpanded(true);
      setVoiceChatOpen({ targetKey: activeTarget.key, target: voiceChatTarget });
    };
    const appGlassEnabled = useAppGlassEnabled();
    useClipboardCopyFeedback(visible);
    const { t } = useTranslation();
    const { bottom: bottomSafeAreaInset, top: topSafeAreaInset } =
      useSafeAreaInsets();
    const session = activeTarget?.session || null;
    const terminalId = session?.terminalId || '';
    const sessionTitle = session?.title || '';
    const status = session?.status || 'connecting';
    const renderer = useRef<TerminalRendererHandle | null>(null);
    const expandedComposerBlurTarget = useRef<ViewInstance | null>(null);
    const activeTargetRef = useRef(activeTarget);
    const keyboardViewportRef = useAnimatedRef();
    const handledPasteRequest = useRef(0);
    const imagePasteMountedRef = useRef(false);
    const [offlineBackend] = useState(() => new OfflineTerminalBackend());
    const enqueueComposerMessageRef = useRef<
      (text: string, attachmentPaths: readonly string[]) => boolean
    >(() => false);
    const targetsRef = useRef(targets);
    const onHistoryEntryRef = useRef(onHistoryEntry);
    onHistoryEntryRef.current = onHistoryEntry;
    const composeInputRef = useRef<TextInputInstance | null>(null);
    const lastComposeEdit = useRef<{ input: TextInputInstance | null; eventCount: number } | null>(null);
    const keyboardEnabledBeforeComposeRef = useRef<boolean | null>(null);
    const wasVisible = useRef(visible);
    const [ready, setReady] = useState(false);
    const { scrolling, beginScroll, endScroll, resetScroll } = useScrollActivity();
    useEffect(() => {
      resetScroll();
    }, [activeTarget?.key, visible, chatViewEnabled, resetScroll]);
    const [error, setError] = useState<string | null>(null);
    const [ctrl, ctrlRef, setCtrl] = useTerminalModifierState();
    const [shift, shiftRef, setShift] = useTerminalModifierState();
    const [alt, altRef, setAlt] = useTerminalModifierState();
    useEffect(() => {
      renderer.current?.setInputModifiers(ctrl !== 'off' || alt !== 'off' || shift !== 'off');
    }, [activeTarget?.key, alt, ctrl, ready, shift]);
    const [searchOpen, setSearchOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [searchCase, setSearchCase] = useState(false);
    const [searchRegex, setSearchRegex] = useState(false);
    const [searchResult, setSearchResult] = useState(EMPTY_TERMINAL_SEARCH);
    const searchResultsReady = searchResult.query === searchQuery
      && searchResult.caseSensitive === searchCase && searchResult.regex === searchRegex;
    const [composerHeight, setComposerHeight] = useState(0);
    const [controlBarHeight, setControlBarHeight] = useState(
      terminalControlBarInset(bottomSafeAreaInset),
    );
    const handledComposerDraft = useRef<number | null>(null);
    const composer = useSyncExternalStore(
      composerStore.subscribe,
      () => composerStore.snapshot(activeTarget?.key || ''),
    );
    const { composeOpen, composeExpanded } = composer;
    const voiceComposerVisible = voiceChatActive && !voiceChatComposing && !composeExpanded
      && !composer.text && !composer.attachments.length && !composer.queue.length && !composer.imagePastes.size;
    const normalComposerVisible = composeOpen && !voiceComposerVisible;
    const anyComposerVisible = normalComposerVisible || voiceComposerVisible;
    const composeOpenRef = useRef(composeOpen);
    // Each visit gets its own identity, including A -> B -> A and hide/show.
    const composerContextRef = useRef({ targetKey: activeTarget?.key, visible, restoration: composer.restoration, chatViewEnabled });
    if (composerContextRef.current.targetKey !== activeTarget?.key ||
        composerContextRef.current.visible !== visible ||
        composerContextRef.current.restoration !== composer.restoration ||
        composerContextRef.current.chatViewEnabled !== chatViewEnabled) {
      composerContextRef.current = { targetKey: activeTarget?.key, visible, restoration: composer.restoration, chatViewEnabled };
    }
    const composerContext = composerContextRef.current;
    const composeSelectionRef = useRef<{
      context: typeof composerContext;
      start: number;
      end: number;
    } | null>(null);
    const composerInputKey = JSON.stringify([activeTarget?.key, composer.restoration]);
    const composeTransitionRef = useRef(0);
    const imagePastePending = composer.imagePastes.size > 0;
    const [historyOpen, setHistoryOpen] = useState(false);
    const keyboardEnabled = composer.keyboardEnabled;
    const [keyboardRequest, setKeyboardRequest] = useState({ context: composerContext, enabled: false });
    const keyboardFocusRequested = keyboardRequest.enabled && visible && keyboardRequest.context === composerContext;
    const composerKeyboardEnabled = chatViewEnabled || keyboardEnabled;
    const keyboardFocusRequestedRef = useRef(keyboardFocusRequested);
    keyboardFocusRequestedRef.current = keyboardFocusRequested;
    const requestKeyboardFocus = useCallback((enabled: boolean) => {
      keyboardFocusRequestedRef.current = enabled;
      setKeyboardRequest({ context: composerContextRef.current, enabled });
    }, []);
    const setKeyboardEnabled = useCallback((enabled: boolean) => {
      const context = composerContextRef.current;
      requestKeyboardFocus(enabled);
      if (context.targetKey && !context.chatViewEnabled)
        composerStore.setKeyboardEnabled(context.targetKey, enabled);
    }, [composerStore, requestKeyboardFocus]);
    const dismissKeyboard = useCallback(() => {
      requestKeyboardFocus(false);
      renderer.current?.blur();
      composeInputRef.current?.blur();
      if (composerContextRef.current.visible) Keyboard.dismiss();
    }, [requestKeyboardFocus]);
    const [cursorGeometry, setCursorGeometry] = useState<{
      targetKey: string;
      bottom: number | null;
      viewportHeight: number;
    } | null>(null);
    const { inset: keyboardInset, animatedInset: animatedKeyboardInset, animatedHeight, visible: keyboardVisible, onLayout: onKeyboardViewportLayout } = useKeyboardInset(keyboardViewportRef);
    const [alternateScreen, setAlternateScreen] = useState(false);
    const [reportedTitle, setReportedTitle] = useState('');
    const [protocolState, setProtocolState] = useState(DEFAULT_TERMINAL_PROTOCOL);
    const [scrollPosition, getScrollPosition, setScrollPosition] =
      useSynchronousState(activeTarget?.scroll);
    const [visualBottomByTarget, setVisualBottomByTarget] = useState<
      Partial<Record<string, boolean>>
    >({});
    const terminalScrollbarDragRef =
      useRef<TerminalScrollbarDragSnapshot | null>(null);
    const pendingTerminalScrollRef = useRef<{
      targetKey: string;
      scroll: TerminalRenderTarget['scroll'];
    } | null>(null);
    const [controlOrder, setControlOrder] = useState(() =>
      orderTerminalControls(controlUsage),
    );
    const controlScroll = useHorizontalScrollBounds();
    const scrollThumb = alternateScreen
      ? null
      : terminalScrollThumb(scrollPosition);
    const atVisualBottom = activeTarget
      ? visualBottomByTarget[activeTarget.key] ?? false
      : false;
    const title = reportedTitle || sessionTitle;
    const directKeyboardEnabled = directTerminalKeyboardEnabled(
      keyboardEnabled && terminalViewVisible,
      composeOpen,
    );
    const keyboardControlDisabled = status !== 'connected' && !composeOpen && !keyboardEnabled;
    const keyboardControlSelected = keyboardEnabled && !keyboardControlDisabled;
    // Discrete visibility is only for content spacing; visual chrome uses native frames.
    const sessionChromeVisible = !keyboardVisible;
    const keyboardOffset = terminalKeyboardOffset(keyboardInset, bottomSafeAreaInset);
    composeOpenRef.current = composeOpen;
    // The target contains native runtime objects; only cursor numbers cross
    // into the animation worklet.
    const cursorBottom = cursorGeometry?.targetKey === activeTarget?.key
      ? cursorGeometry?.bottom : undefined;
    const cursorViewportHeight = cursorGeometry?.targetKey === activeTarget?.key
      ? cursorGeometry?.viewportHeight : undefined;
    const restingInputClearance = alternateScreen || Boolean(chatControl);
    const viewportLayout = useMemo(
      () =>
        terminalViewportLayout({
          composerExpanded: composeExpanded,
          composerHeight,
          composerVisible: anyComposerVisible,
          controlBarHeight,
          cursorBottom,
          keyboardInset: keyboardOffset,
          restingInputClearance,
          sessionChromeInset,
          topInset: 0,
          viewportHeight: cursorViewportHeight,
        }),
      [
        composeExpanded,
        anyComposerVisible,
        composerHeight,
        controlBarHeight,
        cursorBottom,
        cursorViewportHeight,
        keyboardOffset,
        restingInputClearance,
        sessionChromeInset,
      ],
    );
    const terminalTranslateY = viewportLayout.terminalTranslateY;
    const controlBarStyle = useAnimatedStyle(() => ({
      transform: [{ translateY: -terminalKeyboardOffset(animatedKeyboardInset.value, bottomSafeAreaInset) }],
    }));
    const animatedComposerBottom = useDerivedValue(() => {
      const offset = terminalKeyboardOffset(animatedKeyboardInset.value, bottomSafeAreaInset);
      return controlBarHeight + offset + (offset > 0 ? 0 : Math.max(0, sessionChromeInset));
    });
    const composerStyle = useAnimatedStyle(() => ({ bottom: animatedComposerBottom.value }));
    const animatedOverlayBottom = useDerivedValue(() => animatedComposerBottom.value
      + (anyComposerVisible && !composeExpanded ? Math.max(0, composerHeight) : 0));
    const terminalLatestButtonStyle = useAnimatedStyle(() => ({
      bottom: animatedOverlayBottom.value + TERMINAL_FLOATING_ACTION_GAP,
    }));
    const voiceChatDockStyle = useAnimatedStyle(() => ({ bottom: voiceComposerVisible
      ? animatedComposerBottom.value : animatedOverlayBottom.value }));
    const expandedComposerStyle = useAnimatedStyle(() => ({
      paddingTop: topSafeAreaInset,
      paddingBottom: Math.max(bottomSafeAreaInset, animatedHeight.value),
    }));
    const terminalCanvasStyle = useAnimatedStyle(() => ({
      transform: [{ translateY: terminalViewportLayout({
        composerExpanded: composeExpanded, composerHeight, composerVisible: anyComposerVisible,
        controlBarHeight, keyboardInset: terminalKeyboardOffset(animatedKeyboardInset.value, bottomSafeAreaInset), topInset: 0,
        restingInputClearance,
        sessionChromeInset,
        cursorBottom,
        viewportHeight: cursorViewportHeight,
      }).terminalTranslateY }],
    }));
    const terminalScrollingInsets = useMemo(
      () => contentInsetsWithSessionChrome({
        insets: viewportLayout.terminalInsets,
        sessionChromeInset,
        sessionChromeVisible,
      }),
      [sessionChromeInset, sessionChromeVisible, viewportLayout.terminalInsets],
    );
    // The overlay remains edge-to-edge. Chat View uses this clearance for its
    // end spacer, so manually scrolled rows can still pass beneath the chrome.
    const viewportOverlayInsets = useMemo(
      () => contentInsetsWithSessionChrome({
        insets: viewportLayout.overlayInsets,
        sessionChromeInset,
        sessionChromeVisible,
      }),
      [sessionChromeInset, sessionChromeVisible, viewportLayout.overlayInsets],
    );
    const terminalVisualInsets = useMemo(
      () =>
        // Keep the WebView's boundary reveal stable while native frames move
        // the canvas. A late keyboardDidHide injection must not shift it again.
        terminalInsetsWithTopPull(contentInsetsWithSessionChrome({
          insets: viewportLayout.terminalInsets,
          sessionChromeInset,
          sessionChromeVisible: true,
        }), sessionChromeInset / 2),
      [sessionChromeInset, viewportLayout.terminalInsets],
    );
    const terminalVisualViewport = useMemo(
      () => ({
        // Keep the renderer pullable below the top edge at the beginning of
        // scrollback without adding false occlusion to chat or the scrollbar.
        insets: terminalVisualInsets,
        // Floating controls overlay a genuinely full-screen xterm. Their measured
        // height is only a visual boundary allowance and never fitted geometry.
        geometryBottomInset: 0,
        alternateScreen,
        scroll: scrollPosition,
      }),
      [alternateScreen, scrollPosition, terminalVisualInsets],
    );
    const viewportLatestButtonBottom = terminalLatestButtonBottom({
      sessionChromeInset,
      sessionChromeVisible,
      terminalBottomInset: viewportLayout.overlayInsets.bottom,
    });
    const latencyWarningVisible = Boolean(
      session && status === 'connected'
      && shouldDisplayLatencyWarning(latencyWarningActive, latencyMs) && !searchOpen,
    );
    const viewportOverlay = renderViewportOverlay?.(
      viewportOverlayInsets,
      viewportLatestButtonBottom,
      { open: searchOpen && chatViewEnabled, onClose: () => setSearchOpen(false) },
      animatedOverlayBottom,
    );
    activeTargetRef.current = activeTarget;
    targetsRef.current = targets;

    useLayoutEffect(() => {
      onControlBarHeightChange?.(controlBarHeight);
    }, [onControlBarHeightChange, controlBarHeight]);

    const restoreKeyboardAfterCompose = useCallback(() => {
      const previouslyEnabled = keyboardEnabledBeforeComposeRef.current;
      if (previouslyEnabled === null) return;
      keyboardEnabledBeforeComposeRef.current = null;
      setKeyboardEnabled(previouslyEnabled);
      if (!previouslyEnabled) {
        renderer.current?.setKeyboardEnabled(false);
        renderer.current?.blur();
        Keyboard.dismiss();
      }
    }, [setKeyboardEnabled]);

    useImperativeHandle(
      ref,
      () => ({
        enqueueComposerMessage: (text, attachmentPaths) =>
          enqueueComposerMessageRef.current(text, attachmentPaths),
      }),
      [],
    );

    useEffect(() => {
      setError(null);
      setSearchOpen(false);
      setSearchResult(EMPTY_TERMINAL_SEARCH);
      setAlternateScreen(false);
      setReportedTitle('');
      setProtocolState(current => current.kittyKeyboardReportAll ? DEFAULT_TERMINAL_PROTOCOL : current);
      setHistoryOpen(false);
      setCtrl('off');
      setShift('off');
      setAlt('off');
    }, [
      activeTarget?.key,
      setAlt,
      setCtrl,
      setShift,
      terminalId,
    ]);

    useEffect(() => {
      keyboardEnabledBeforeComposeRef.current = null;
      composeInputRef.current?.blur();
      renderer.current?.blur();
      // Only blur our inputs while browsing: a global dismiss can steal the
      // keyboard from the browser's address field or a page input.
      if (!browserVisible) Keyboard.dismiss();
    }, [browserVisible, composerContext]);

    const cacheTargetKey = activeTarget?.key || '';
    const offlineSnapshot = useSyncExternalStore(
      offlineBackend.subscribe,
      () => offlineBackend.snapshot(cacheTargetKey),
    );

    useEffect(() => {
      offlineBackend.retain(
        new Set(targets.map(target => target.key)),
      );
    }, [offlineBackend, targets]);

    const activeUsesOfflineScroll = Boolean(
      activeTarget &&
        activeTarget.session.kind !== 'ssh' &&
        terminalScrollbackMode(activeTarget.session).offlineScrollback,
    );
    const activeTargetKey = activeTarget?.key || '';
    const activeRemoteScroll = activeTarget?.scroll;
    useEffect(() => {
      const nextScroll =
        activeUsesOfflineScroll && activeTargetKey
          ? offlineBackend.snapshot(activeTargetKey).scroll
          : activeRemoteScroll;
      if (terminalScrollbarDragRef.current?.target.key === activeTargetKey) {
        pendingTerminalScrollRef.current = {
          targetKey: activeTargetKey,
          scroll: nextScroll,
        };
        return;
      }
      pendingTerminalScrollRef.current = null;
      setScrollPosition(nextScroll);
    }, [activeRemoteScroll, activeTargetKey, activeUsesOfflineScroll, offlineBackend, setScrollPosition]);

    useEffect(() => {
      terminalScrollbarDragRef.current = null;
      pendingTerminalScrollRef.current = null;
    }, [activeTargetKey]);

    const requestTerminalScrollOffset = (
      target: TerminalRenderTarget,
      previousOffset: number,
      desiredOffset: number,
    ) => {
      const lineDifference = desiredOffset - previousOffset;
      const active = activeTargetRef.current;
      if (target.key !== active?.key) return;
      renderer.current?.cancelPendingResumeScroll();
      if (lineDifference === 0) return;

      const current = getScrollPosition();
      if (!current) return;
      const nextScroll = { ...current, offset_from_bottom: desiredOffset };
      setScrollPosition(nextScroll);

      const direction = lineDifference > 0 ? 'up' : 'down';
      const lines = Math.abs(lineDifference);
      if (active.session.status === 'connected' && !active.client.terminal.localScrollback) {
        active.client.terminal
          .scrollTerminal(active.session.terminalId, direction, lines)
          .catch(reason => {
            if (active.key === activeTargetRef.current?.key)
              setError(String(reason));
          });
      } else {
        renderer.current?.scroll(direction, lines);
      }
    };

    const beginTerminalScrollbarDrag = ({
      trackHeight,
      thumbHeight,
    }: Omit<OverlayScrollbarDragEvent, 'dy'>) => {
      const target = activeTargetRef.current;
      const current = getScrollPosition();
      if (!target || !current || trackHeight <= thumbHeight) {
        terminalScrollbarDragRef.current = null;
        return;
      }
      if (keyboardVisible) dismissKeyboard();
      beginScroll();
      terminalScrollbarDragRef.current = {
        target,
        startOffset: current.offset_from_bottom,
        maxOffset: current.max_offset_from_bottom,
        lastOffset: current.offset_from_bottom,
        thumbHeight,
        trackHeight,
      };
    };

    const dragTerminalScrollbar = ({ dy }: OverlayScrollbarDragEvent) => {
      const drag = terminalScrollbarDragRef.current;
      if (!drag) return;
      const desiredOffset = scrollOffsetFromDrag({
        startOffset: drag.startOffset,
        dragDistance: dy,
        maxOffset: drag.maxOffset,
        trackHeight: drag.trackHeight,
        thumbHeight: drag.thumbHeight,
        direction: -1,
        step: 1,
      });
      if (desiredOffset === drag.lastOffset) return;
      const previousOffset = drag.lastOffset;
      drag.lastOffset = desiredOffset;
      requestTerminalScrollOffset(drag.target, previousOffset, desiredOffset);
    };

    const adjustTerminalScrollbar = (direction: 'up' | 'down') => {
      const target = activeTargetRef.current;
      const current = getScrollPosition();
      if (!target || !current) return;
      const amount = Math.max(1, Math.round(current.viewport_rows));
      const desiredOffset = Math.max(
        0,
        Math.min(
          current.max_offset_from_bottom,
          current.offset_from_bottom + (direction === 'up' ? amount : -amount),
        ),
      );
      requestTerminalScrollOffset(
        target,
        current.offset_from_bottom,
        desiredOffset,
      );
    };

    const jumpTerminalToLatest = () => {
      renderer.current?.scrollToVisualBottom();
    };

    const finishTerminalScrollbarDrag = () => {
      terminalScrollbarDragRef.current = null;
      endScroll();
      const correction = pendingTerminalScrollRef.current;
      pendingTerminalScrollRef.current = null;
      if (!correction || correction.targetKey !== activeTargetRef.current?.key)
        return;
      setScrollPosition(correction.scroll);
    };

    const writeInput = async (
      data: string,
      target: TerminalRenderTarget | null = activeTargetRef.current,
      refocusTerminal = true,
      permit?: TerminalInputPermitLike,
    ): Promise<boolean> => {
      if (!target) return false;
      if (target.session.status !== 'connected') {
        return target.key === activeTargetRef.current?.key
          ? Boolean(renderer.current?.input(data))
          : false;
      }
      const inputTrace = beginTerminalInputTrace(
        target.key,
        data.includes('\r') || data.includes('\n') ? 'submit' : 'input',
      );
      onInteraction?.(target);
      setScrollPosition(current =>
        current ? { ...current, offset_from_bottom: 0 } : current,
      );
      try {
        await withTerminalWriteTrace(inputTrace, () =>
          inputTrace
            ? target.client.terminal.writeToTerminal(
                target.session.terminalId,
                data,
                inputTrace,
                permit,
              )
            : target.client.terminal.writeToTerminal(target.session.terminalId, data, null, permit),
        );
        if (target.key === activeTargetRef.current?.key) setError(null);
        if (
          refocusTerminal &&
          !composerContextRef.current.chatViewEnabled &&
          target.key === activeTargetRef.current?.key &&
          keyboardFocusRequestedRef.current &&
          keyboardVisible
        ) {
          renderer.current?.focus();
        }
        return true;
      } catch (reason) {
        endTerminalWriteTrace(inputTrace, false);
        if (target.key === activeTargetRef.current?.key)
          setError(String(reason));
        return false;
      }
    };

    const sendInput = async (
      data: string,
      target: TerminalRenderTarget | null = activeTargetRef.current,
      fromRenderer = false,
      permit?: TerminalInputPermitLike,
    ) => {
      if (!target) return false;
      if (
        !fromRenderer &&
        target.key === activeTargetRef.current?.key &&
        renderer.current?.input(data)
      )
        return true;
      if (target.key !== activeTargetRef.current?.key)
        return writeInput(data, target, false, permit);
      const value = applyTerminalModifiers(
        data,
        ctrlRef.current,
        altRef.current,
        shiftRef.current,
        protocolState.kittyKeyboardReportAll,
      );
      if (ctrlRef.current === 'armed') setCtrl('off');
      if (shiftRef.current === 'armed') setShift('off');
      if (altRef.current === 'armed') setAlt('off');
      return writeInput(value, target, true, permit);
    };

    const handleVolumeKey = (key: TerminalVolumeKey) => {
      if (!visible || !session) return;
      const configured =
        key === 'up'
          ? preferences.volumeUpAction
          : preferences.volumeDownAction;
      const action = resolveTerminalVolumeKeyAction(configured, key);
      if (!action || action.type === 'terminal-tab') return;
      if (action.type === 'font-size') {
        renderer.current?.changeFontSize(action.delta);
      } else if (action.type === 'scroll') {
        renderer.current?.scroll(action.direction, 1);
      } else {
        reportBackgroundFailure(sendInput(action.data), TERMINAL_INPUT_CONTEXT);
      }
    };
    const volumeKeyHandlerRef = useRef(handleVolumeKey);
    volumeKeyHandlerRef.current = handleVolumeKey;

    useEffect(() => {
      const subscription = addTerminalVolumeKeyListener(key => volumeKeyHandlerRef.current(key));
      return () => subscription.remove();
    }, []);

    useEffect(() => {
      if (!ready) {
        wasVisible.current = visible;
        return;
      }
      if (!visible) {
        if (wasVisible.current) renderer.current?.blur();
        wasVisible.current = false;
        return;
      }
      const enteredVisibility = !wasVisible.current;
      wasVisible.current = true;
      if (enteredVisibility && !composeOpenRef.current) {
        renderer.current?.blur();
        Keyboard.dismiss();
      }
      const timer = setTimeout(() => {
        renderer.current?.fit();
      }, TERMINAL_FIT_DEFER_MS);
      return () => clearTimeout(timer);
    }, [ready, terminalId, visible]);

    useEffect(() => {
      if (ready) renderer.current?.setKeyboardEnabled(directKeyboardEnabled);
    }, [activeTarget?.key, directKeyboardEnabled, ready]);

    const keyboardWasVisible = useRef(keyboardVisible);
    useEffect(() => {
      const dismissed = keyboardWasVisible.current && !keyboardVisible;
      keyboardWasVisible.current = keyboardVisible;
      if (!dismissed) return;
      if (composeOpenRef.current && !composeInputRef.current?.isFocused()) return;
      requestKeyboardFocus(false);
      if (composeOpenRef.current) composeInputRef.current?.blur();
      else renderer.current?.blur();
    }, [keyboardVisible, requestKeyboardFocus]);

    useEffect(() => {
      const dismissFocusedInput = (state: string) => {
        if (state !== 'background') return;
        dismissKeyboard();
      };
      const subscription = AppState.addEventListener(
        'change',
        dismissFocusedInput,
      );
      return () => subscription.remove();
    }, [dismissKeyboard]);

    useEffect(() => {
      if (!linkScanRequest || !ready || !visible) return;
      renderer.current?.scanLinks();
    }, [linkScanRequest, ready, visible]);

    // Only programmatic edits touch native text; IME edits stay uncontrolled.
    const replaceComposeText = useCallback((targetKey: string, text: string, cursor = text.length) => {
      composerStore.setText(targetKey, text);
      if (activeTargetRef.current?.key !== targetKey) return;
      composeSelectionRef.current = { context: composerContextRef.current, start: cursor, end: cursor };
      const input = composeInputRef.current;
      if (!input) return;
      if (Platform.OS === 'ios') {
        // Fabric's iOS text input accepts programmatic text through its versioned edit command.
        const { setTextAndSelection } = codegenNativeCommands<{
          setTextAndSelection: (input: TextInputInstance, eventCount: number, value: string, start: number, end: number) => void;
        }>({ supportedCommands: ['setTextAndSelection'] });
        const edit = lastComposeEdit.current;
        setTextAndSelection(input, edit?.input === input ? edit.eventCount : 0, text, cursor, cursor);
      } else {
        input.setNativeProps({ text });
        input.setSelection(cursor, cursor);
      }
    }, [composerStore]);

    const addToComposer = useCallback((text: string, targetKey = activeTargetRef.current?.key) => {
      if (!text || !targetKey || targetKey !== activeTargetRef.current?.key || !visible) return;
      const current = composerStore.snapshot(targetKey).text;
      replaceComposeText(targetKey, current ? `${current}\n\n${text}` : text);
      renderer.current?.blur();
      setSearchOpen(false);
      if (!composeOpenRef.current) {
        keyboardEnabledBeforeComposeRef.current = keyboardEnabled;
      }
      setKeyboardEnabled(true);
      composerStore.setToggles(targetKey, true, composerStore.snapshot(targetKey).composeExpanded);
      composeInputRef.current?.focus();
    }, [composerStore, keyboardEnabled, replaceComposeText, setKeyboardEnabled, visible]);

    // Bind native selection callbacks to the pane that rendered their text.
    const chatSelectionTargetKey = activeTarget?.key;
    const addChatSelectionToComposer = useCallback((text: string) => {
      if (chatViewEnabled && chatSelectionTargetKey) addToComposer(text, chatSelectionTargetKey);
    }, [chatSelectionTargetKey, addToComposer, chatViewEnabled]);

    const speechInput = useComposerSpeechInput({
      owner: JSON.stringify([activeTarget?.key, voiceContext?.key, chatViewEnabled]),
      enabled: visible && composeOpen && Boolean(activeTarget),
      readDraft: () => composerStore.snapshot(activeTarget?.key || '').text,
      context: async () => voiceContext
        ? voiceContext.messages.slice(-VOICE_CONTEXT_MESSAGES).flatMap(message => message.parts.flatMap(part =>
          part.type === 'text' ? [part.text.slice(-VOICE_CONTEXT_CHARACTERS)] : []))
        : [await renderer.current?.readContext?.() || ''],
      onText: text => {
        if (activeTarget) replaceComposeText(activeTarget.key, text);
      },
      onError: reason => setError(t(`terminal.voice.error.${reason}`)),
    });
    const voiceLabel = t(speechInput.phase === 'idle' ? 'terminal.voice.start'
      : speechInput.phase === 'listening' ? 'terminal.voice.stop' : `terminal.voice.${speechInput.phase}`);

    useEffect(() => {
      if (
        !pasteRequest ||
        !ready ||
        !visible ||
        pasteRequest.id === handledPasteRequest.current
      )
        return;
      handledPasteRequest.current = pasteRequest.id;
      renderer.current?.paste(pasteRequest.text);
      onHistoryEntry(pasteRequest.text);
      onPasteConsumed?.(pasteRequest.id);
    }, [
      onHistoryEntry,
      onPasteConsumed,
      pasteRequest,
      ready,
      terminalId,
      visible,
    ]);

    useEffect(() => {
      if (
        !composerDraftRequest || !ready || !visible ||
        composerDraftRequest.terminalId !== terminalId ||
        handledComposerDraft.current === composerDraftRequest.id
      ) return;
      handledComposerDraft.current = composerDraftRequest.id;
      const target = activeTargetRef.current;
      if (!target) return;
      addToComposer(composerDraftRequest.text, target.key);
      onComposerDraftConsumed?.(composerDraftRequest.id);
    }, [addToComposer, composerDraftRequest, onComposerDraftConsumed, ready, terminalId, visible]);

    const publishQueuedMessages = useCallback(
      (targetKey: string) => {
        const messages = composerStore.snapshot(targetKey).queue;
        const target = targetsRef.current.find(item => item.key === targetKey);
        if (target) {
          onComposerQueueChange?.(
            target.session.terminalId,
            messages.map(
              ({ id, historyEntry, sending, error: queueError }) => ({
                id,
                historyEntry,
                sending,
                error: queueError,
              }),
            ),
          );
        }
      },
      [composerStore, onComposerQueueChange],
    );

    useEffect(() => composerStore.subscribe(publishQueuedMessages), [composerStore, publishQueuedMessages]);

    useEffect(() => composerStore.attachSubmissions(async (permit, key, parts, firstAttempt) => {
      const target = targetsRef.current.find(item => item.key === key);
      const voice = voiceSubmissionTarget.current === key;
      if (voice) recordDiagnostic('info', 'VoiceChat', 'prompt-dispatch-start', { appState: AppState.currentState });
      if (target && target.session.kind !== 'ssh' && voice &&
          (AppState.currentState !== 'active' || activeTargetRef.current?.key !== key)) {
        // A paused terminal cannot acknowledge its IME barrier or attach a
        // viewport. The native queue still owns ordering and destination fencing.
        permit.checkActive();
        await permit.dispatch(parts.map(prepareTerminalPaste));
      } else {
        const terminalRenderer = renderer.current;
        if (!target || !terminalRenderer) throw new Error('Terminal renderer is unavailable');
        await terminalRenderer.submitPastes(target, parts, firstAttempt, permit);
      }
      if (voice) recordDiagnostic('info', 'VoiceChat', 'prompt-dispatch-complete', { appState: AppState.currentState });
    }, entry => onHistoryEntryRef.current(entry)), [composerStore]);

    useEffect(() => { composerStore.updateSubmissionTargets(targets); }, [composerStore, targets]);

    useEffect(() => {
      imagePasteMountedRef.current = true;
      return () => {
        imagePasteMountedRef.current = false;
        composeTransitionRef.current += 1;
        composerStore.releaseResources();
      };
    }, [composerStore]);

    useEffect(() => {
      const targetKeys = new Set(targets.map(target => target.key));
      composerStore.retain(targetKeys);
    }, [composerStore, targets]);

    useEffect(() => {
      if (!visible) {
        setHistoryOpen(false);
      }
    }, [visible]);

    useEffect(() => {
      if (!visible) return;
      recordTerminalKeyboardDiagnostic('viewport', {
        terminalId, keyboardEnabled, keyboardVisible, keyboardInset,
        composerVisible: composeOpen, translateY: terminalTranslateY,
      });
    }, [composeOpen, keyboardEnabled, keyboardInset, keyboardVisible, terminalId, terminalTranslateY, visible]);

    useEffect(() => {
      if (!visible || !composeOpen || composeExpanded || !keyboardFocusRequested || historyOpen) return;
      const timer = setTimeout(
        () => {
          if (composerContextRef.current !== composerContext || !keyboardFocusRequestedRef.current) return;
          composeInputRef.current?.focus();
        },
        Platform.OS === 'ios'
          ? IOS_COMPOSER_FOCUS_DEFER_MS
          : COMPOSER_FOCUS_DEFER_MS,
      );
      return () => clearTimeout(timer);
    }, [composeExpanded, composeOpen, composerContext, historyOpen, keyboardFocusRequested, visible]);

    useEffect(() => {
      setSearchOpen(false);
    }, [chatViewEnabled, visible]);

    useEffect(() => {
      if (!ready) return;
      if (!searchOpen || chatViewEnabled) {
        renderer.current?.clearSearch();
        return;
      }
      renderer.current?.search(searchQuery, searchCase, searchRegex, 0);
    }, [ready, searchCase, searchOpen, searchQuery, searchRegex, chatViewEnabled]);

    const pasteInput = (text: string, forComposer = composeOpenRef.current) => {
      const targetKey = composerContext.targetKey;
      if (!text || !targetKey || !visible || !imagePasteMountedRef.current ||
          composerContextRef.current !== composerContext) return;
      if (forComposer) {
        const draft = composerStore.snapshot(targetKey);
        const selection = composeSelectionRef.current;
        const start = Math.min(selection?.context === composerContext ? selection.start : draft.text.length, draft.text.length);
        const end = Math.min(selection?.context === composerContext ? selection.end : draft.text.length, draft.text.length);
        replaceComposeText(targetKey, draft.text.slice(0, start) + text + draft.text.slice(end), start + text.length);
        if (draft.composeOpen) {
          setKeyboardEnabled(true);
          composeInputRef.current?.focus();
        }
      } else {
        renderer.current?.paste(text);
        onHistoryEntry(text);
      }
    };

    const pasteClipboard = async () => {
      const forComposer = composeOpenRef.current;
      const value = await Clipboard.getString();
      pasteInput(value, forComposer || composeOpenRef.current);
    };

    const moveSearch = (direction: -1 | 1) => {
      renderer.current?.search(searchQuery, searchCase, searchRegex, direction);
    };

    const closeSearch = () => {
      setSearchOpen(false);
      if (keyboardFocusRequested) {
        setTimeout(() => {
          if (composerContextRef.current === composerContext) renderer.current?.focus();
        }, TERMINAL_FOCUS_DEFER_MS);
      }
    };

    const closeComposerKeyboard = async () => {
      composeInputRef.current?.blur();
      renderer.current?.blur();
      if (keyboardVisible) await KeyboardController.dismiss();
      else Keyboard.dismiss();
    };

    const retryNow = () => {
      renderer.current?.retry();
    };

    const isComposerCurrent = () => imagePasteMountedRef.current &&
      composerContextRef.current === composerContext;

    const closeCompose = async (afterClose?: () => void) => {
      const targetKey = composerContext.targetKey;
      if (!targetKey || !isComposerCurrent()) return;
      const transition = ++composeTransitionRef.current;
      speechInput.cancel();
      await closeComposerKeyboard();
      if (!isComposerCurrent() || transition !== composeTransitionRef.current) return;
      composerStore.setToggles(targetKey, false);
      setVoiceChatComposing(false);
      restoreKeyboardAfterCompose();
      afterClose?.();
    };

    const openCompose = () => {
      const targetKey = composerContext.targetKey;
      if (!targetKey || !isComposerCurrent()) return;
      setVoiceChatComposing(true);
      composeTransitionRef.current += 1;
      setSearchOpen(false);
      setHistoryOpen(false);
      // No native mode switch is needed. Commit the request before scheduling
      // focus, retaining the context guard for asynchronous focus callbacks.
      keyboardEnabledBeforeComposeRef.current = keyboardEnabled;
      setKeyboardEnabled(true);
      composerStore.setToggles(targetKey, true);
    };

    const expandCompose = () => {
      if (!isComposerCurrent()) return;
      renderer.current?.blur();
      setKeyboardEnabled(true);
      if (activeTarget) composerStore.setToggles(activeTarget.key, true, true);
    };

    const collapseCompose = () => {
      if (!isComposerCurrent()) return;
      if (activeTarget) composerStore.setToggles(activeTarget.key, true);
      if (keyboardFocusRequested) {
        setTimeout(
          () => {
            if (isComposerCurrent() && keyboardFocusRequestedRef.current) composeInputRef.current?.focus();
          },
          COMPOSER_COLLAPSE_FOCUS_DEFER_MS,
        );
      }
    };

    const enqueueComposeMessage = (
      text: string,
      attachments: readonly ComposeAttachment[],
      targetKey = activeTargetRef.current?.key,
    ): boolean => {
      const target = targetsRef.current.find(item => item.key === targetKey);
      if (!target) return false;
      if (target.key === activeTargetRef.current?.key) onInteraction?.(target);
      if (!composerStore.enqueue(target.key, text, attachments)) return false;
      publishQueuedMessages(target.key);
      composerStore.startSubmissions();
      return true;
    };

    enqueueComposerMessageRef.current = (text, attachmentPaths) =>
      enqueueComposeMessage(
        text,
        attachmentPaths.map(remotePath => ({
          id: composerStore.nextAttachmentId(),
          remotePath,
          previewUri: null,
          dispose: () => {},
        })),
      );

    const submitCompose = (): boolean => {
      if (speechInput.busy) return false;
      const target = activeTargetRef.current;
      if (!target || composerStore.snapshot(target.key).imagePastes.size) return false;
      onInteraction?.(target);
      const submitted = composerStore.submitDraft(target.key);
      if (!submitted) {
        reportBackgroundFailure(sendInput(ENTER_INPUT), TERMINAL_INPUT_CONTEXT);
        return false;
      }
      if (voiceChatActive) voiceChatRef.current?.submitted(submitted.text);
      // Clear the text prop retained by Fabric after dictation/paste as well as
      // the native value; clear() alone lets a later layout restore that prop.
      replaceComposeText(target.key, '');
      composeInputRef.current?.clear();
      publishQueuedMessages(target.key);
      composerStore.startSubmissions();
      return true;
    };

    const unqueueComposeMessage = (id: string) => {
      const target = activeTargetRef.current;
      if (!target) return;
      const restored = composerStore.unqueue(target.key, id);
      if (!restored) return;
      publishQueuedMessages(target.key);
      replaceComposeText(target.key, composerStore.snapshot(target.key).text);
    };

    const selectHistoryEntry = (entry: string) => {
      pasteInput(entry);
      setHistoryOpen(false);
    };

    const removeComposeAttachment = (id: number) => {
      const target = activeTargetRef.current;
      if (target) composerStore.removeAttachment(target.key, id);
    };

    const updateComposeText = (value: string) => {
      const target = activeTargetRef.current;
      if (!target) return;
      onInteraction?.(target);
      composerStore.setText(target.key, value);
    };

    const pasteComposerImage = useCallback((picked: ClipboardAttachmentResult) => {
      const target = activeTargetRef.current;
      if (!target || !imagePasteMountedRef.current) {
        discardClipboardAttachment(picked);
        return;
      }
      let upload: ReturnType<typeof uploadPastedComposerImage>;
      try {
        upload = uploadPastedComposerImage(target.client.native, picked,
          progress => composerStore.updateUploadProgress(target.key, id, progress));
      } catch (pasteError) {
        discardClipboardAttachment(picked);
        setError(pasteError instanceof Error ? pasteError.message : String(pasteError));
        return;
      }
      const id = composerStore.beginImagePaste(target.key, upload.cancel, picked.name);
      reportBackgroundFailure(upload.result.then(uploaded => {
        if (!uploaded) return;
        composerStore.finishImagePaste(target.key, id, uploaded);
      }).catch(pasteError => {
        if (imagePasteMountedRef.current && activeTargetRef.current?.key === target.key)
          setError(pasteError instanceof Error ? pasteError.message : String(pasteError));
        throw pasteError;
      }).finally(() => {
        composerStore.finishImagePaste(target.key, id);
      }), 'composer-image-upload');
    }, [composerStore]);

    const swapArrowControls = (control: TerminalControlId) => {
      setControlOrder(order => swapTerminalArrowControls(order, control));
    };

    const renderTerminalControl = (control: TerminalControlId) => {
      const key = TERMINAL_KEYS[control];
      if (key) {
        const fixedIcon = TERMINAL_KEY_ICONS[control];
        const iconicKey = ICONIC_TERMINAL_KEYS[control];
        const useIconicKey =
          preferences.useModifierKeyIcons && Boolean(iconicKey);
        const icon =
          fixedIcon?.icon ?? (useIconicKey ? iconicKey?.icon : undefined);
        return (
          <TerminalKey
            key={control}
            label={key[0]}
            icon={icon}
            accessibilityLabel={
              fixedIcon
                ? t(fixedIcon.accessibilityKey)
                : iconicKey
                ? t(iconicKey.accessibilityKey)
                : undefined
            }
            symbolic={!icon && key[2] === 'symbol'}
            onLongPress={
              terminalArrowControlCanSwap(control)
                ? () => swapArrowControls(control)
                : undefined
            }
            onPress={() => {
              onControlUse(control);
              reportBackgroundFailure(
                sendInput(key[1]),
                TERMINAL_INPUT_CONTEXT,
              );
            }}
          />
        );
      }
      if (control === 'keyboard') {
        return (
          <TerminalControlButton
            key={control}
            accessibilityLabel={
              keyboardControlSelected
                ? t('terminal.disableKeyboard')
                : t('terminal.enableKeyboard')
            }
            accessibilityState={{
              disabled: keyboardControlDisabled,
              selected: keyboardControlSelected,
            }}
            className={cn(
              TERMINAL_ICON_CONTROL_CLASS,
              keyboardControlSelected && 'border-primary bg-primary/15',
            )}
            disabled={keyboardControlDisabled}
            variant="secondary"
            onPress={() => {
              onControlUse(control);
              const enabled = !keyboardEnabled;
              if (enabled && status === 'connected' && !composeOpen) {
                renderer.current?.setKeyboardEnabled(true);
              }
              setKeyboardEnabled(enabled);
              if (enabled) {
                if (composeOpen) {
                  setTimeout(
                    () => {
                      if (isComposerCurrent() && keyboardFocusRequestedRef.current) composeInputRef.current?.focus();
                    },
                    COMPOSER_FOCUS_DEFER_MS,
                  );
                } else if (status === 'connected') {
                  setTimeout(
                    () => {
                      if (isComposerCurrent() && keyboardFocusRequestedRef.current) renderer.current?.focus();
                    },
                    TERMINAL_FOCUS_DEFER_MS,
                  );
                }
              } else {
                Keyboard.dismiss();
                renderer.current?.blur();
              }
            }}
          >
            <View className={TERMINAL_ICON_BOX_CLASS}>
              <KeyboardIcon
                size={TERMINAL_ICON_SIZE}
                color={
                  keyboardControlSelected ? appColors.primary : appColors.text
                }
              />
            </View>
          </TerminalControlButton>
        );
      }
      if (control === 'paste') {
        return (
          <TerminalControlButton
            key={control}
            accessibilityLabel={t('terminal.paste')}
            className={TERMINAL_ICON_CONTROL_CLASS}
            variant="secondary"
            onPress={hapticPress(() => {
              onControlUse(control);
              pasteClipboard().catch(reason => setError(String(reason)));
            })}
          >
            <View className={TERMINAL_ICON_BOX_CLASS}>
              <ClipboardPaste
                size={TERMINAL_ICON_SIZE}
                color={appColors.text}
              />
            </View>
          </TerminalControlButton>
        );
      }
      if (control === 'history') {
        return (
          <TerminalControlButton
            key={control}
            accessibilityLabel={t('terminal.history')}
            accessibilityState={{ expanded: historyOpen }}
            className={cn(
              TERMINAL_ICON_CONTROL_CLASS,
              historyOpen && 'border-primary',
            )}
            variant="secondary"
            onPress={() => {
              onControlUse(control);
              if (historyOpen) {
                setHistoryOpen(false);
              } else {
                setSearchOpen(false);
                if (composeOpen) {
                  composeInputRef.current?.blur();
                  Keyboard.dismiss();
                }
                setHistoryOpen(true);
              }
            }}
          >
            <View className={TERMINAL_ICON_BOX_CLASS}>
              <History
                size={TERMINAL_ICON_SIZE}
                color={historyOpen ? appColors.primary : appColors.text}
              />
            </View>
          </TerminalControlButton>
        );
      }
      if (control === 'compose') {
        return (
          <TerminalControlButton
            key={control}
            accessibilityLabel={t('terminal.compose')}
            accessibilityState={{ selected: composeOpen }}
            className={cn(
              TERMINAL_ICON_CONTROL_CLASS,
              composeOpen && 'border-primary',
            )}
            variant="secondary"
            onPress={() => {
              onControlUse(control);
              if (composeOpen) {
                reportBackgroundFailure(
                  closeCompose(),
                  'terminal-compose-close',
                );
              } else openCompose();
            }}
          >
            <View className={TERMINAL_ICON_BOX_CLASS}>
              <MessageCircle size={TERMINAL_ICON_SIZE} color={appColors.text} />
            </View>
          </TerminalControlButton>
        );
      }
      if (control === 'chat') {
        if (!chatControl) return null;
        return (
          <TerminalControlButton
            key={control}
            accessibilityLabel={chatControl.accessibilityLabel}
            accessibilityState={{
              busy: chatControl.loading,
              disabled: chatControl.disabled,
              selected: chatControl.active,
            }}
            className={cn(
              TERMINAL_ICON_CONTROL_CLASS,
              chatControl.active && 'border-primary bg-primary/15',
            )}
            disabled={chatControl.disabled}
            variant="secondary"
            onPress={() => {
              onControlUse(control);
              chatControl.onPress();
            }}
          >
            <View className={TERMINAL_ICON_BOX_CLASS}>
              {chatControl.loading ? (
                <AnimatedAgentStatusGlyph
                  status="working"
                  color={appColors.primary}
                  size={TERMINAL_ICON_SIZE}
                />
              ) : chatControl.active ? (
                <SquareTerminal
                  size={TERMINAL_ICON_SIZE}
                  color={appColors.primary}
                />
              ) : (
                <BookOpen size={TERMINAL_ICON_SIZE} color={appColors.text} />
              )}
            </View>
          </TerminalControlButton>
        );
      }
      if (control === 'attach') {
        return (
          <TerminalControlButton
            key={control}
            accessibilityLabel={t('terminal.attach')}
            className={TERMINAL_ICON_CONTROL_CLASS}
            variant="secondary"
            onPress={() => {
              onControlUse(control);
              onRequestAttachment?.();
            }}
          >
            <View className={TERMINAL_ICON_BOX_CLASS}>
              <Paperclip size={TERMINAL_ICON_SIZE} color={appColors.text} />
            </View>
          </TerminalControlButton>
        );
      }
      if (control === 'files') {
        return (
          <TerminalControlButton
            key={control}
            accessibilityLabel={t('terminal.openFiles')}
            className={TERMINAL_ICON_CONTROL_CLASS}
            variant="secondary"
            onPress={() => {
              onControlUse(control);
              onRequestFiles?.();
            }}
          >
            <View className={TERMINAL_ICON_BOX_CLASS}>
              <FolderOpen size={TERMINAL_ICON_SIZE} color={appColors.text} />
            </View>
          </TerminalControlButton>
        );
      }
      if (control === 'github') {
        if (!onRequestGithub) return null;
        return (
          <TerminalControlButton
            key={control}
            accessibilityLabel={githubStatusLabel ?? t('terminal.openGithub')}
            accessibilityHint={githubStatusLabel ? t('github.discovery.retry') : undefined}
            className={TERMINAL_ICON_CONTROL_CLASS}
            disabled={status !== 'connected'}
            variant="secondary"
            onPress={() => {
              onControlUse(control);
              onRequestGithub();
            }}
          >
            <View className={TERMINAL_ICON_BOX_CLASS}>
              {githubDiscovering ? <ActivityIndicator size="small" color={appColors.text} /> : <GitHubMark size={TERMINAL_ICON_SIZE} />}
              {githubStatusLabel && !githubDiscovering && <Text className="absolute -right-1 -top-1 text-xs">!</Text>}
            </View>
          </TerminalControlButton>
        );
      }
      if (control === 'links') {
        return (
          <TerminalControlButton
            key={control}
            accessibilityLabel={t('terminal.scanLinks')}
            className={TERMINAL_ICON_CONTROL_CLASS}
            disabled={status !== 'connected'}
            variant="secondary"
            onPress={() => {
              onControlUse(control);
              onRequestLinks?.();
            }}
          >
            <View className={TERMINAL_ICON_BOX_CLASS}>
              <Globe2 size={TERMINAL_ICON_SIZE} color={appColors.text} />
            </View>
          </TerminalControlButton>
        );
      }
      if (control === 'find') {
        return (
          <TerminalControlButton
            key={control}
            accessibilityLabel={t('terminal.find')}
            accessibilityState={{ selected: searchOpen }}
            className={cn(
              TERMINAL_ICON_CONTROL_CLASS,
              searchOpen && 'border-primary',
            )}
            variant="secondary"
            onPress={() => {
              onControlUse(control);
              setHistoryOpen(false);
              if (composeOpen) {
                reportBackgroundFailure(
                  closeCompose(() => {
                    setSearchOpen(true);
                  }),
                  'terminal-compose-close',
                );
              } else {
                if (searchOpen && chatViewEnabled) Keyboard.dismiss();
                setSearchOpen(value => !value);
              }
            }}
          >
            <View className={TERMINAL_ICON_BOX_CLASS}>
              <Search
                size={TERMINAL_ICON_SIZE}
                color={searchOpen ? appColors.primary : appColors.text}
              />
            </View>
          </TerminalControlButton>
        );
      }
      const modifier =
        control === 'ctrl'
          ? {
              value: ctrl,
              setValue: setCtrl,
              icon: ChevronUp,
              label: 'CTRL',
              accessibilityKey: 'terminal.ctrlModifier',
            }
          : control === 'shift'
          ? {
              value: shift,
              setValue: setShift,
              icon: ArrowBigUp,
              label: 'SHIFT',
              accessibilityKey: 'terminal.shiftModifier',
            }
          : control === 'alt'
          ? {
              value: alt,
              setValue: setAlt,
              icon: Option,
              label: 'ALT',
              accessibilityKey: 'terminal.altModifier',
            }
          : null;
      if (!modifier) return null;
      const modifierClassName = cn(
        modifier.value === 'armed' && 'text-primary',
        modifier.value === 'locked' && 'text-primary-foreground',
      );
      return (
        <TerminalControlButton
          key={control}
          accessibilityLabel={t(modifier.accessibilityKey)}
          accessibilityState={{ selected: modifier.value !== 'off' }}
          className={cn(
            preferences.useModifierKeyIcons
              ? TERMINAL_ICON_CONTROL_CLASS
              : TERMINAL_TEXT_CONTROL_CLASS,
            modifier.value === 'armed' && 'border-primary',
            modifier.value === 'locked' &&
              'border-primary bg-primary/70 active:bg-primary/80',
          )}
          delayLongPress={TERMINAL_CONTROL_LONG_PRESS_MS}
          variant="secondary"
          onLongPress={hapticPress(() => modifier.setValue('locked'))}
          onPress={hapticPress(() => {
            onControlUse(control);
            modifier.setValue(value => (value === 'off' ? 'armed' : 'off'));
          })}
        >
          {preferences.useModifierKeyIcons ? (
            <TerminalControlIcon
              icon={modifier.icon}
              className={modifierClassName}
            />
          ) : (
            <TerminalControlLabel
              label={modifier.label}
              className={modifierClassName}
            />
          )}
        </TerminalControlButton>
      );
    };

    const composerInputProps = {
      initialValue: composer.text,
      pasteTargetKey: activeTarget?.key,
      onImagePaste: pasteComposerImage,
      onImagePasteError: (pasteError: Error) => setError(pasteError.message),
      autoFocus: !chatViewEnabled && keyboardFocusRequested,
      showSoftInputOnFocus: composerKeyboardEnabled,
      // iPadOS otherwise keeps an empty shortcut bar above the hidden keyboard.
      disableKeyboardShortcuts: !composerKeyboardEnabled,
      multiline: true,
      textAlignVertical: 'top',
      onChange: Platform.OS === 'ios' ? ({ nativeEvent: { eventCount } }) => {
        lastComposeEdit.current = { input: composeInputRef.current, eventCount };
      } : undefined,
      onChangeText: updateComposeText,
      onFocus: () => {
        if (composerContextRef.current === composerContext) requestKeyboardFocus(true);
      },
      onBlur: () => {
        if (composerContextRef.current === composerContext &&
            composerStore.snapshot(activeTarget?.key || '').composeExpanded === composeExpanded) {
          requestKeyboardFocus(false);
          setVoiceChatComposing(false);
        }
      },
      onSelectionChange: ({ nativeEvent: { selection } }) => {
        if (composerContextRef.current === composerContext)
          composeSelectionRef.current = { context: composerContext, ...selection };
      },
      placeholder: t('terminal.composePlaceholder'),
      placeholderTextColor: appGlassEnabled ? appColors.textSecondary : colors.muted,
    } satisfies ComponentProps<typeof ComposerInput>;
    const uploadRows = imagePastePending && activeTarget ? (
      <ComposerUploadRows uploads={composer.imagePastes} glass={appGlassEnabled && normalComposerVisible && !composeExpanded}
        onCancel={id => composerStore.cancelUpload(activeTarget.key, id)} />
    ) : null;
    const composerAccessories = (
      <>
        {speechInput.busy && (
          <Text accessibilityLiveRegion="polite" className="px-4 pt-2 text-xs text-terminal-muted" numberOfLines={2}>
            {speechInput.interimText || t(`terminal.voice.${speechInput.phase}`)}
          </Text>
        )}
        {uploadRows}
        <ComposerQueueAndAttachments
          messages={composer.queue}
          attachments={composer.attachments}
          onUnqueue={unqueueComposeMessage}
          onRemove={removeComposeAttachment}
          expanded={composeExpanded}
        />
        {composerAgent && (
          <ChatSlashCommands agent={composerAgent} draft={composer.text} glass={appGlassEnabled && !composeExpanded}
            onSelect={command => {
              const key = composerContext.targetKey;
              if (!key || !isComposerCurrent() || composerStore.snapshot(key).text !== composer.text) return;
              replaceComposeText(key, command + ' ');
              composeInputRef.current?.focus();
            }}
          />
        )}
      </>
    );

    return (
      <View
        ref={keyboardViewportRef}
        onLayout={onKeyboardViewportLayout}
        collapsable={false}
        accessibilityElementsHidden={!visible || !session}
        importantForAccessibility={
          visible && session ? 'auto' : 'no-hide-descendants'
        }
        pointerEvents={visible && session ? 'auto' : 'none'}
        shouldRasterizeIOS={Platform.OS === 'ios'}
        className={cn(
          'flex-1 bg-transparent',
          !visible && session && 'absolute inset-0',
          !session && 'absolute inset-0 opacity-0',
        )}
      >
        {!compact && <TerminalBackground preferences={preferences} />}
        {!compact && (
          <View className="h-[30px] flex-row items-center gap-2 border-b border-terminal-divider bg-terminal-panel px-3">
            <View className="size-1.5 rounded-full bg-white" />
            <Text
              numberOfLines={1}
              className="flex-1 text-[9px] tracking-[1px] text-terminal-muted"
            >
              {t('terminal.agentTitle', { title, terminalId })}
            </Text>
            {error && (
              <Text className="text-[8px] text-terminal-error">
                {t('terminal.attachFailed')}
              </Text>
            )}
          </View>
        )}
        {searchOpen && !chatViewEnabled && (
          <ChatSearchBar
            label="Search terminal"
            search={{
              query: searchQuery, setQuery: setSearchQuery,
              ready: searchResultsReady,
              error: false, invalid: searchResultsReady && searchResult.invalid,
              results: { matches: searchResult.matches, selected: searchResult.index < 0 ? undefined : searchResult.index, truncated: searchResult.truncated },
              navigate: backwards => moveSearch(backwards ? -1 : 1),
              select: index => renderer.current?.search(searchQuery, searchCase, searchRegex, 0, index),
            }}
            onClose={closeSearch}
            options={<View className="flex-row gap-1">
              <Button accessibilityLabel="Match case" accessibilityState={{ selected: searchCase }} className={cn('h-6 px-2', searchCase && 'bg-primary/20')} variant="ghost" onPress={() => setSearchCase(value => !value)}><Text className="text-xs">Aa</Text></Button>
              <Button accessibilityLabel="Regular expression" accessibilityState={{ selected: searchRegex }} className={cn('h-6 px-2', searchRegex && 'bg-primary/20')} variant="ghost" onPress={() => setSearchRegex(value => !value)}><Text className="text-xs">.*</Text></Button>
            </View>}
          />
        )}
        <View className="relative flex-1 overflow-hidden">
          {/* Move the full-size canvas; fitting it to the IME reflows the PTY. */}
          <Animated.View
            // Keep this native parent mounted when translation starts or ends;
            // reparenting the WebView drops IME focus and can blank its surface.
            collapsable={false}
            className="flex-1"
            style={terminalCanvasStyle}
            onTouchStart={() => {
              if (composeOpenRef.current) dismissKeyboard();
            }}
          >
            <TerminalRendererHost
              onAddToComposer={(target, text) => addToComposer(text, target.key)}
              addToComposerLabel={t('terminal.addToChatComposer')}
              onResidencyEnd={onResidencyEnd}
              ref={renderer}
              activeTarget={activeTarget}
              targets={targets}
              visible={visible}
              renderingEnabled={terminalViewVisible}
              retainCanvas={retainCanvas && !screenVisible && !browserVisible && !chatViewEnabled}
              deferPrewarm={deferPrewarm}
              preferences={preferences}
              visualViewport={terminalVisualViewport}
              offlineTranscript={offlineSnapshot.transcript}
              offlineScroll={offlineSnapshot.scroll}
              onReady={() => {
                setReady(true);
              }}
              onInput={async (target, data, permit) => {
                await sendInput(data, target, true, permit);
              }}
              onScroll={(target, direction, lines) => {
                if (target.key === activeTarget?.key) {
                  setScrollPosition(current =>
                    moveTerminalScroll(current, direction, lines),
                  );
                }
              }}
              onScrollActivity={(target, nextScrolling) => {
                if (target.key !== activeTargetRef.current?.key) return;
                if (nextScrolling) {
                  if (keyboardVisible && !chatViewEnabled) dismissKeyboard();
                  beginScroll();
                }
                else endScroll();
              }}
              onOfflineScroll={(target, scroll) => {
                const mutation = offlineBackend.updateScroll(
                  target.key,
                  scroll,
                );
                if (mutation.changed && target.key === activeTarget?.key) {
                  setScrollPosition(mutation.snapshot.scroll);
                }
              }}
              onOfflineSnapshot={(targetKey, serialized) => {
                offlineBackend.updateTranscript(
                  targetKey,
                  terminalSerializedTranscript(serialized),
                );
              }}
              onSearchResult={setSearchResult}
              onLinksScanned={links => onLinksScanned?.(links)}
              onOpenLink={link => onOpenLink?.(link)}
              onPaste={(_target, text) => onHistoryEntry(text)}
              onBufferModeChange={(target, alternate) => {
                if (target.key !== activeTarget?.key) return;
                terminalScrollbarDragRef.current = null;
                pendingTerminalScrollRef.current = null;
                setAlternateScreen(alternate);

              }}
              onVisualScrollState={(target, nextAtVisualBottom) => {
                setVisualBottomByTarget(current =>
                  current[target.key] === nextAtVisualBottom
                    ? current
                    : { ...current, [target.key]: nextAtVisualBottom },
                );
              }}
              onCursorGeometry={(target, bottom, viewportHeight) => {
                if (target.key !== activeTargetRef.current?.key) return;
                setCursorGeometry(current =>
                  current?.targetKey === target.key
                    && current.bottom === bottom
                    && current.viewportHeight === viewportHeight
                    ? current
                    : { targetKey: target.key, bottom, viewportHeight },
                );
              }}
              onProtocolStateChange={(target, state) => {
                if (target.key === activeTarget?.key) setProtocolState(current =>
                  current.kittyKeyboardReportAll === state.kittyKeyboardReportAll ? current : state);
              }}
              onTitleChange={(target, nextTitle) => {
                if (target.key === activeTarget?.key) setReportedTitle(nextTitle);
              }}
              onFontSizeChange={onFontSizeChange}
              onStatus={(target, nextStatus, nextError, reconnectAttempt) => {
                if (
                  nextStatus === 'connected' &&
                  target.key === activeTargetRef.current?.key
                ) {
                  setError(null);
                }
                onStatus(target, nextStatus, nextError, reconnectAttempt);
              }}
              onError={(target, message) => {
                if (target.key === activeTarget?.key) setError(message);
              }}
              style={WEBVIEW_STYLE}
            />
            {scrollThumb && (
              <OverlayScrollbar
                accessibilityLabel="Terminal scroll position"
                heightPercent={scrollThumb.heightPercent}
                insets={terminalScrollingInsets}
                topPercent={scrollThumb.topPercent}
                onAccessibilityAdjust={adjustTerminalScrollbar}
                onDrag={dragTerminalScrollbar}
                onDragEnd={finishTerminalScrollbarDrag}
                onDragStart={beginTerminalScrollbarDrag}
              />
            )}
          </Animated.View>
          {activeTarget &&
            !chatControl &&
            !scrolling &&
            terminalLatestButtonVisible(alternateScreen, atVisualBottom) && (
              <Animated.View
                className="absolute inset-x-0"
                pointerEvents="box-none"
                style={terminalLatestButtonStyle}
              >
                <Button
                  accessibilityLabel="Jump to latest terminal output"
                  className={LATEST_BUTTON_CLASS_NAME}
                  style={latestButtonStyle(appColors)}
                  variant="secondary"
                  size="icon"
                  onPress={jumpTerminalToLatest}
                >
                  <ArrowDown size={LATEST_BUTTON_ICON_SIZE} color={appColors.text} />
                </Button>
              </Animated.View>
            )}
          {(viewportOverlay || chatViewEnabled) && (
            <>
              {chatViewEnabled && (
                <View
                  accessibilityElementsHidden
                  pointerEvents="none"
                  className="absolute inset-0 z-10 bg-background"
                >
                  {viewportOverlayBackground}
                </View>
              )}
              <View
                accessibilityElementsHidden={!chatViewEnabled}
                importantForAccessibility={
                  chatViewEnabled ? 'auto' : 'no-hide-descendants'
                }
                pointerEvents={chatViewEnabled ? 'auto' : 'none'}
                className="absolute inset-0 z-20"
                style={{ opacity: chatViewEnabled ? 1 : 0 }}
              >
                <FloatingWarningOffsetContext.Provider value={latencyWarningVisible ? FLOATING_WARNING_BANNER_HEIGHT : 0}>
                  <ChatComposerSelection.Provider value={addChatSelectionToComposer}>
                    {viewportOverlay}
                  </ChatComposerSelection.Provider>
                </FloatingWarningOffsetContext.Provider>
              </View>
            </>
          )}
        </View>
        <TerminalLatencyWarning
          latencyMs={latencyMs}
          top={0}
          visible={latencyWarningVisible}
        />
        {terminalViewVisible && session && status !== 'connected' && (
          <View
            pointerEvents="box-none"
            className="absolute inset-x-2 z-20"
            style={{ top: 8 }}
          >
            <View className="flex-row items-center gap-2 rounded-lg border border-terminal-divider bg-terminal-panel/95 p-2 shadow-lg">
              <View
                className={cn(
                  'size-2 rounded-full bg-terminal-success',
                  status === 'error' && 'bg-terminal-error',
                )}
              />
              <View className="min-w-0 flex-1">
                <Text
                  numberOfLines={1}
                  className="text-[12px] font-semibold text-terminal-text"
                >
                  {status === 'connecting'
                    ? t('terminal.connecting')
                    : status === 'disconnected'
                    ? t('terminal.reconnecting')
                    : t('terminal.failed')}
                </Text>
                <Text
                  numberOfLines={1}
                  className="text-[9px] text-terminal-muted"
                >
                  {status === 'disconnected' && session.reconnectAttempt > 0
                    ? t('terminal.attempt', {
                        attempt: session.reconnectAttempt,
                        total: 5,
                      })
                    : session.error ||
                      error ||
                      t('terminal.opening', { title })}
                </Text>
              </View>
              <Button
                className="h-8 rounded-full bg-terminal-accent px-3"
                onPress={retryNow}
              >
                <Text className="text-[10px] font-semibold text-terminal-ink">
                  {t('terminal.retry')}
                </Text>
              </Button>
              <Button
                accessibilityLabel={t('terminal.closeSession')}
                className="size-8 rounded-full px-0"
                variant="ghost"
                onPress={onClose}
              >
                <X size={16} color={colors.text} />
              </Button>
            </View>
          </View>
        )}
        {voiceChatOpen && callTarget && (
          <Suspense fallback={null}>
            <VoiceChatScreen key={voiceChatOpen.targetKey} ref={voiceChatRef} target={callTarget} send={text => enqueueComposeMessage(text, [], voiceChatOpen.targetKey)}
              visible={visible && voiceChatActive && (voiceChatExpanded || !composeExpanded)} expanded={voiceChatExpanded} dockStyle={voiceChatDockStyle}
              compactComposer={voiceComposerVisible} onComposerHeightChange={setComposerHeight}
              onCompose={openCompose} onAttach={() => onRequestAttachment?.()}
              onMinimize={() => { setVoiceChatComposing(false); setVoiceChatExpanded(false); }} onExpand={openVoiceChat} onClose={() => setVoiceChatOpen(null)} />
          </Suspense>
        )}
        {visible && normalComposerVisible && !composeExpanded && (
          <GlassPortal name={`terminal-composer-${terminalId}`}>
            <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
              <Animated.View
                className="absolute inset-x-0 bg-transparent px-3 py-2"
                style={composerStyle}
                onLayout={event => {
                  const height = Math.round(event.nativeEvent.layout.height);
                  if (height <= 0) return;
                  setComposerHeight(current =>
                    current === height ? current : height,
                  );
                }}
              >
                <MessageComposer
                  key={composerInputKey}
                  {...composerInputProps}
                  glass={appGlassEnabled}
                  inputRef={composeInputRef}
                  voiceChatLabel={voiceChatTarget && !composer.attachments.length ? t('terminal.voice.chat') : undefined}
                  onVoiceChat={openVoiceChat}
                  inputClassName={appGlassEnabled ? 'text-foreground' : 'text-terminal-text'}
                  surfaceClassName={appGlassEnabled ? undefined : 'border-terminal-divider bg-terminal-surface'}
                  actions={{
                    actionColor: colors.text,
                    attachLabel: t('terminal.attach'),
                    voiceLabel,
                    voicePhase: speechInput.phase,
                    voiceDisabled: speechInput.disabled,
                    expandLabel: t('terminal.expandComposer'),
                    onAttach: () => onRequestAttachment?.(),
                    onVoiceInput: speechInput.toggle,
                    onExpand: expandCompose,
                    onSend: submitCompose,
                    sendDisabled: imagePastePending || speechInput.busy,
                    sendColor: appColors.onPrimary,
                    sendLabel: t('terminal.sendBufferedInput'),
                  }}
                  beforeInput={composerAccessories}
                />
              </Animated.View>
            </View>
          </GlassPortal>
        )}
        <Animated.View
          collapsable={false}
          testID="terminal-control-bar"
          className="absolute inset-x-0 bottom-0 z-30"
          style={controlBarStyle}
          onLayout={event => {
            const height = Math.round(event.nativeEvent.layout.height);
            if (height <= 0) return;
            setControlBarHeight(current =>
              current === height ? current : height,
            );
          }}
        >
          {!normalComposerVisible && uploadRows}
          <ScrollView
            {...controlScroll}
            testID="terminal-controls"
            horizontal
            keyboardShouldPersistTaps="always"
            showsHorizontalScrollIndicator={false}
            className="flex-grow-0"
            contentContainerClassName="items-center gap-[5px] px-1.5 pt-[7px]"
            contentContainerStyle={{ paddingBottom: 7 + bottomSafeAreaInset }}
          >
            {controlOrder
              .filter(control =>
                terminalControlIsVisible(
                  control,
                  keyboardVisible,
                  chatViewEnabled,
                  composeOpen,
                ),
              )
              .map(renderTerminalControl)}
          </ScrollView>
        </Animated.View>
        {visible && composeOpen && composeExpanded && (
          <Modal
            animationType="slide"
            onRequestClose={collapseCompose}
            onShow={() => {
              if (!keyboardFocusRequested) return;
              setTimeout(
                () => {
                  if (isComposerCurrent() && keyboardFocusRequestedRef.current) composeInputRef.current?.focus();
                },
                COMPOSER_FOCUS_DEFER_MS,
              );
            }}
            statusBarTranslucent
            transparent={false}
            visible
          >
            <GlassOverlayHost blurTarget={expandedComposerBlurTarget}>
              <Animated.View
                className="flex-1 bg-terminal-canvas"
                style={expandedComposerStyle}
              >
                <View className="h-14 flex-row items-center gap-2 border-b border-terminal-divider bg-terminal-panel px-2">
                  <Button
                    accessibilityLabel={t('terminal.collapseComposer')}
                    className="size-10 rounded-full px-0"
                    variant="ghost"
                    onPress={collapseCompose}
                  >
                    <Minimize2 size={19} color={colors.text} />
                  </Button>
                  <View className="min-w-0 flex-1">
                    <Text className="font-mono text-[13px] font-bold text-terminal-text">
                      {t('terminal.expandedComposerTitle')}
                    </Text>
                    <Text
                      numberOfLines={1}
                      className="font-mono text-[9px] text-terminal-muted"
                    >
                      {title}
                    </Text>
                  </View>
                  <Button
                    accessibilityLabel={t('terminal.sendBufferedInput')}
                    className="h-10 flex-row gap-2 rounded-full bg-white px-4"
                    disabled={imagePastePending || speechInput.busy}
                    onPress={hapticSend(submitCompose)}
                  >
                    <Send size={16} color={colors.ink} />
                    <Text className="font-mono text-[11px] font-bold text-terminal-ink">
                      SEND
                    </Text>
                  </Button>
                </View>
                {composerAccessories}
                <ComposerInput
                  key={composerInputKey}
                  {...composerInputProps}
                  ref={composeInputRef}
                  placeholderTextColor={colors.muted}
                  className="h-auto min-h-0 flex-1 rounded-none border-0 bg-transparent dark:bg-transparent px-4 py-4 font-mono text-[15px] leading-[22px] text-terminal-text shadow-none"
                />
                <View className="h-14 flex-row items-center border-t border-terminal-divider bg-terminal-panel px-2">
                  {renderTerminalControl('esc')}
                  <Button
                    accessibilityLabel={t('terminal.attach')}
                    className="size-10 rounded-full px-0"
                    variant="ghost"
                    onPress={() => onRequestAttachment?.(expandedComposerBlurTarget)}
                  >
                    <Paperclip size={19} color={colors.text} />
                  </Button>
                  <ComposerVoiceButton
                    accessibilityLabel={voiceLabel}
                    className="size-10 rounded-full px-0"
                    variant="ghost"
                    disabled={speechInput.disabled}
                    onPress={speechInput.toggle}
                    phase={speechInput.phase}
                    iconColor={speechInput.phase === 'listening' ? appColors.primary : colors.text}
                  />
                  <Text className="ml-auto px-2 font-mono text-[9px] text-terminal-muted">
                    {t('terminal.composeCharacterCount', {
                      count: composer.text.length.toLocaleString(),
                    })}
                  </Text>
                </View>
              </Animated.View>
            </GlassOverlayHost>
          </Modal>
        )}
        <Modal
          animationType="fade"
          onRequestClose={() => setHistoryOpen(false)}
          statusBarTranslucent
          transparent
          visible={visible && historyOpen}
        >
          {historyOpen && <View className="flex-1 justify-end bg-black/50">
            <Pressable
              accessibilityLabel={t('terminal.closeHistory')}
              className="flex-1"
              onPress={() => setHistoryOpen(false)}
            />
            <GlassSurface
              {...APP_FROSTED_GLASS_SURFACE_PROPS}
              className="rounded-t-3xl px-4 pt-3"
              fallbackClassName="bg-background"
              style={{ paddingBottom: Math.max(16, bottomSafeAreaInset) }}
            >
              <View className="mb-2 flex-row items-center">
                <View className={cn('size-10 items-center justify-center rounded-full', appGlassEnabled ? 'bg-muted/40' : 'bg-muted')}>
                  <History size={18} color={appColors.text} />
                </View>
                <View className="min-w-0 flex-1 px-3">
                  <Text className="text-[17px] font-bold text-foreground">
                    {t('terminal.historyTitle')}
                  </Text>
                  <Text className="text-[11px] text-muted-foreground">
                    {t('terminal.historyCopy')}
                  </Text>
                </View>
                <Button
                  accessibilityLabel={t('terminal.closeHistory')}
                  className="size-10 rounded-full px-0"
                  variant="ghost"
                  onPress={() => setHistoryOpen(false)}
                >
                  <X size={19} color={appColors.text} />
                </Button>
              </View>
              {historyEntries.length === 0 ? (
                <View className="h-32 items-center justify-center px-6">
                  <Text className="text-center text-[13px] text-muted-foreground">
                    {t('terminal.historyEmpty')}
                  </Text>
                </View>
              ) : (
                <ScrollView
                  className="max-h-[420px]"
                  keyboardShouldPersistTaps="always"
                  showsVerticalScrollIndicator={false}
                >
                  {historyEntries.map((entry, index) => (
                    <Button
                      key={entry}
                      accessibilityLabel={t('terminal.useHistoryEntry', {
                        text: entry,
                      })}
                      className={cn(
                        'min-h-12 justify-start rounded-none px-2.5 py-2.5',
                        index > 0 && 'border-t border-border',
                      )}
                      variant="ghost"
                      onPress={() => selectHistoryEntry(entry)}
                    >
                      <Text
                        numberOfLines={3}
                        className="flex-1 text-left font-mono text-[14px] leading-5 text-foreground"
                        style={{ fontFamily: terminalFontFamily }}
                      >
                        {entry}
                      </Text>
                    </Button>
                  ))}
                </ScrollView>
              )}
            </GlassSurface>
          </View>}
        </Modal>
      </View>
    );
  },
);

function ComposerQueueAndAttachments({
  messages,
  attachments,
  onUnqueue,
  onRemove,
  expanded = false,
}: {
  messages: readonly QueuedComposerMessage[];
  attachments: readonly ComposeAttachment[];
  onUnqueue: (id: string) => void;
  onRemove: (id: number) => void;
  expanded?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      <QueuedMessagesStrip
        messages={messages}
        label={t('terminal.outbox')}
        queuedLabel={t('terminal.queued')}
        sendingLabel={t('terminal.sending')}
        retryingLabel={t('terminal.retrying')}
        unqueueLabel={t('terminal.unqueue')}
        onUnqueue={onUnqueue}
        expanded={expanded}
      />
      <ComposeAttachmentsStrip
        attachments={attachments}
        removeLabel={t('terminal.removeAttachment')}
        onRemove={onRemove}
        expanded={expanded}
      />
    </>
  );
}

function QueuedMessagesStrip({
  messages,
  label,
  queuedLabel,
  sendingLabel,
  retryingLabel,
  unqueueLabel,
  onUnqueue,
  expanded = false,
}: {
  messages: readonly QueuedComposerMessage[];
  label: string;
  queuedLabel: string;
  sendingLabel: string;
  retryingLabel: string;
  unqueueLabel: string;
  onUnqueue: (id: string) => void;
  expanded?: boolean;
}) {
  if (!messages.length) return null;
  return (
    <View
      className={cn(
        expanded
          ? 'border-b border-terminal-divider px-3 py-3'
          : 'border-b border-terminal-divider px-2 py-2',
      )}
    >
      <Text className="mb-1.5 font-mono text-[9px] font-bold uppercase tracking-widest text-terminal-muted">
        {label} · {messages.length}
      </Text>
      <ScrollView
        horizontal
        keyboardShouldPersistTaps="always"
        showsHorizontalScrollIndicator={false}
        contentContainerClassName="gap-2"
      >
        {messages.map(message => (
          <View
            key={message.id}
            className="h-12 w-56 flex-row items-center gap-2 rounded-md border border-terminal-divider bg-terminal-surface px-2"
          >
            <View className="min-w-0 flex-1">
              <Text
                numberOfLines={1}
                className="font-mono text-[10px] text-terminal-text"
              >
                {message.historyEntry}
              </Text>
              <Text
                numberOfLines={1}
                className={cn(
                  'font-mono text-[8px] text-terminal-muted',
                  message.error && 'text-terminal-error',
                )}
              >
                {message.sending
                  ? sendingLabel
                  : message.error
                  ? `${retryingLabel}: ${message.error}`
                  : queuedLabel}
              </Text>
            </View>
            <Button
              accessibilityLabel={unqueueLabel}
              className="size-8 rounded-full px-0"
              disabled={message.sending}
              variant="ghost"
              onPress={() => onUnqueue(message.id)}
            >
              <Undo2
                size={15}
                color={message.sending ? colors.muted : colors.text}
              />
            </Button>
          </View>
        ))}
      </ScrollView>
    </View>
  );
}

function ComposeAttachmentsStrip({
  attachments,
  expanded = false,
  removeLabel,
  onRemove,
}: {
  attachments: readonly ComposeAttachment[];
  expanded?: boolean;
  removeLabel: string;
  onRemove: (id: number) => void;
}) {
  if (attachments.length === 0) return null;
  return (
    <ScrollView
      horizontal
      keyboardShouldPersistTaps="always"
      showsHorizontalScrollIndicator={false}
      className={cn(
        'flex-grow-0',
        expanded ? 'border-b border-terminal-divider px-3 py-3' : 'mx-2 mt-2',
      )}
      contentContainerClassName="gap-2"
    >
      {attachments.map(attachment => (
        <View
          key={attachment.id}
          className="relative size-16 overflow-hidden rounded-lg border border-terminal-divider bg-terminal-surface"
        >
          {attachment.previewUri ? (
            <Image
              className="size-full"
              resizeMode="cover"
              source={{ uri: attachment.previewUri }}
            />
          ) : (
            <View className="size-full items-center justify-center">
              <Paperclip size={23} color={colors.muted} />
            </View>
          )}
          <Button
            accessibilityLabel={removeLabel}
            className="absolute right-0 top-0 size-11 items-end justify-start rounded-none bg-transparent p-0 active:bg-transparent"
            onPress={() => onRemove(attachment.id)}
          >
            <View className="size-6 items-center justify-center rounded-full bg-black/75">
              <X size={13} color="#fff" />
            </View>
          </Button>
        </View>
      ))}
    </ScrollView>
  );
}

function TerminalControlButton(props: ButtonProps) {
  return <Button hitSlop={TERMINAL_CONTROL_HIT_SLOP} {...props} />;
}

function TerminalKey({
  label,
  icon,
  accessibilityLabel,
  symbolic = false,
  onLongPress,
  onPress,
}: {
  label: string;
  icon?: LucideIcon;
  accessibilityLabel?: string;
  symbolic?: boolean;
  onLongPress?: () => void;
  onPress: () => void;
}) {
  return (
    <TerminalControlButton
      accessibilityLabel={accessibilityLabel}
      className={
        icon || symbolic
          ? TERMINAL_ICON_CONTROL_CLASS
          : TERMINAL_TEXT_CONTROL_CLASS
      }
      delayLongPress={TERMINAL_CONTROL_LONG_PRESS_MS}
      variant="secondary"
      onLongPress={onLongPress ? hapticPress(onLongPress) : undefined}
      onPress={hapticPress(onPress)}
    >
      {icon ? (
        <TerminalControlIcon icon={icon} />
      ) : (
        <TerminalControlLabel label={label} symbolic={symbolic} />
      )}
    </TerminalControlButton>
  );
}

function TerminalControlIcon({
  icon,
  className,
}: {
  icon: LucideIcon;
  className?: string;
}) {
  return (
    <View className={TERMINAL_ICON_BOX_CLASS}>
      <Icon as={icon} size={TERMINAL_ICON_SIZE} className={className} />
    </View>
  );
}

function TerminalControlLabel({
  label,
  symbolic = false,
  className,
}: {
  label: string;
  symbolic?: boolean;
  className?: string;
}) {
  const text = (
    <Text
      allowFontScaling={false}
      numberOfLines={1}
      className={cn(
        'text-center font-mono font-bold text-foreground',
        symbolic ? 'text-[18px] leading-5' : 'text-[12px] leading-4',
        className,
      )}
      style={TERMINAL_CONTROL_LABEL_STYLE}
    >
      {label}
    </Text>
  );
  return symbolic ? (
    <View className={TERMINAL_ICON_BOX_CLASS}>{text}</View>
  ) : (
    text
  );
}
