import {
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react';
import { useChatViewportRetention } from '../hooks/useChatViewportRetention';
import { PRIORITY_CHAT_VIEWPORT_CAPACITY } from '../lib/chatViewportState';
import { VoiceConversationSettingsContext } from '../lib/voiceConversationSettingsContext';
import { useViewedAgent } from '../hooks/useViewedAgent';
import { useGithubRepository } from '../hooks/useGithubRepository';
import { useSshShellDirectory } from '../hooks/useSshShellDirectory';
import { useTranscriptTabTitles } from '../hooks/useTranscriptTabTitles';
import { ScreenUpdates, WarmScreenReveal } from './ScreenUpdates';
import { SessionExitGesture } from './SessionExitGesture';
import { EdgeBackGesture } from './EdgeBackGesture';
import ChevronLeft from 'lucide-react-native/icons/chevron-left';
import Globe2 from 'lucide-react-native/icons/earth';
import SquareTerminal from 'lucide-react-native/icons/square-terminal';
import X from 'lucide-react-native/icons/x';
import {
  ActivityIndicator,
  AppState,
  Linking,
  Modal,
  Platform,
  ScrollView,
  View,
  type ViewInstance,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { readSavedAgentTranscript, type HostRuntimeConnection, type HostRuntimeState, type RuntimeTransferProgress } from 'react-native-whip-ssh';
import WebView from 'react-native-webview';
import Animated, { useAnimatedProps, useAnimatedStyle, useDerivedValue, type SharedValue } from 'react-native-reanimated';
import { useAnimatedKeyboardHeight } from '../hooks/useKeyboardInset';
import { browserRegistry } from '../browser/registry';
import { supportsBrowserControl } from '../browser/native';
import { OpenBrowserButton } from '../browser/OpenBrowserButton';
import { BrowserTunnelingSetting } from '../browser/BrowserTunnelingSetting';
import { browserLibrary } from '../browser/library';
import {
  orderByAgentStatusPriority,
  tabAgentStateChangeSequence,
} from '@/src/herdQueue';
import {
  terminalControlBarInset,
  terminalKeyboardOffset,
  terminalSessionChromeHeight,
} from '@/src/lib/floatingChrome';
import { runWithInFlightGuard } from '@/src/lib/inFlightSubmission';
import { cn } from '@/src/lib/utils';
import {
  activateCreatedTabLocally,
  includePendingCreatedSelection,
  reconcilePendingCreatedSelection,
  serverFocusMatchesPendingPane,
  shouldFollowServerTerminalFocus,
  type CreatedTabFocusResult,
} from '@/src/lib/terminalFocus';
import { terminalWebLinkTarget } from '@/src/lib/terminalLinks';
import {
  resolveTranscriptFilePath,
  type TranscriptFileLinkTarget,
} from '@/src/lib/transcriptLinks';
import type { ChatAttentionTarget, TerminalRenderTarget } from '@/src/lib/terminalRenderer';
import type { ComposerDraftRequest } from '../lib/composerDraftRequest';
import type { TerminalComposerStore } from '../lib/terminalComposerStore';
import { TerminalResidencyEndReason, type TerminalResidencyEnd } from '../lib/terminalResidency';
import {
  resolveTerminalVolumeKeyAction,
  type TerminalVolumeKey,
} from '@/src/lib/volumeKeys';
import type {
  TerminalControlId,
  TerminalControlUsage,
} from '../lib/terminalControls';
import {
  activePaneForTerminal,
  agentChatControlState,
  chatAgentForPane,
  chatAgentDisplayName,
  type ChatAgent,
} from '../lib/agentChatSession';
import { agentChatStateFromNative } from '../lib/nativeAgentTranscript';
import {
  AgentChatPresentationPhase,
  chatPresentationLoading,
  chatPresentationMountsViewport,
  chatPresentationRequested,
  chatPresentationVisible,
  closeChatPresentation,
  dormantChatPresentation,
  requestChatPresentation,
  revealPreparedChat,
  updateChatTranscriptReadiness,
  type AgentChatPresentation,
} from '../lib/agentChatPresentation';
import {
  reconcileAgentChatViews,
  chatBindingLost,
  confirmedChatExit,
  type AgentChatViewState,
} from '../lib/agentChatReconciliation';
import { useAgentChatOpen } from '../hooks/useAgentChatOpen';
import { useChatReadAloud } from '../hooks/useChatReadAloud';
import type { AgentChatState } from '../agentChat';
import type { HerdrClient } from '../services/HerdrClient';
import {
  agentTranscriptReadiness,
  agentTranscriptService,
  type AgentChatProjection,
} from '../services/NativeTranscriptService';
import {
  agentChatDiagnosticToken,
  recordAgentChatDiagnostic,
} from '../services/agentChatDiagnostics';
import { terminalTabSelectionStarted, withAppPerformanceTrace } from '../services/performanceTrace';
import { ChatComposerSelectionScope } from './ChatComposerSelection';
import { reportBackgroundFailure } from '../services/backgroundOperations';
import type { TerminalSessionsState } from '../terminalSessions';
import type { TerminalSessionStatus } from '../terminalSessions';
import type { TerminalPreferences } from '../services/devicePreferences';
import { addTerminalVolumeKeyListener } from '../services/volumeKeys';
import {
  sessionTabGlassStyle,
  statusColor,
  useTheme,
} from '../theme';
import type { HerdrSnapshot, PaneInfo, TabInfo } from '../types';
import { hapticPress } from './app-ui';
import { TerminalTabRail, type TerminalTab } from './TerminalTabRail';
import { AgentIdentityWarningSheet } from './AgentIdentityWarningSheet';
import { AppAlertPopup, type AppAlertContent } from './AppAlertPopup';
import { AppBackground, FrostedAppBackground } from './AppBackground';
import { AttachmentPasteSheet } from './AttachmentPasteSheet';
import type { UploadedAttachment } from '../services/attachmentUpload';
import { AgentIntegrationInstallSheet } from './AgentIntegrationInstallSheet';
import {
  ResourceEditorField,
  ResourceEditorSheet,
} from './ResourceEditorSheet';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Text } from './ui/text';
import { TerminalBackground, TerminalScreen } from './TerminalScreen';
import { AgentChatView } from './AgentChatView';
import { GlassSurface, useAppGlassEnabled } from './GlassSurface';
import { APP_FROSTED_GLASS_SURFACE_PROPS, appGlassBackgroundClassName, appGlassModalPresentation } from '../lib/appGlass';

interface Props {
  attentionVisible?: boolean;
  hostId: string;
  hostSessionId: string;
  visible: boolean;
  retainCanvas?: boolean;
  ttsEnabled: boolean;
  snapshot: HerdrSnapshot;
  client: HerdrClient | null;
  terminalState: TerminalSessionsState;
  terminalTargets: readonly TerminalRenderTarget[];
  priorityChatTargets?: readonly TerminalRenderTarget[];
  attentionChatTargets?: readonly ChatAttentionTarget[];
  appBackgroundImageUri: string | null;
  appBackgroundDimming: number;
  latencyMs: number | null;
  latencyWarningActive: boolean;
  onRefresh: () => Promise<void>;
  onOpenPane: (pane: PaneInfo) => void;
  onActivateTerminal: (pane: PaneInfo) => void;
  onOpenSshShell: (title?: string) => void;
  onSelectSshShell: (terminalId: string) => void;
  onRenameSshShell: (terminalId: string, title: string) => void;
  onCloseTerminal: (terminalId: string) => void;
  onTerminalStatus: (
    hostSessionId: string,
    terminalId: string,
    status: TerminalSessionStatus,
    error?: string,
    reconnectAttempt?: number,
  ) => void;
  onTerminalFontSizeChange: (
    hostSessionId: string,
    terminalId: string,
    fontSize: number,
  ) => void;
  onTerminalChatSelect: (hostSessionId: string, terminalId: string, selected: boolean) => void;
  terminalPreferences: TerminalPreferences;
  terminalControlUsage: TerminalControlUsage;
  terminalHistory: readonly string[];
  onOpenFiles: (terminalId: string, target?: TranscriptFileLinkTarget) => void;
  composerDraftRequest?: ComposerDraftRequest;
  onComposerDraftConsumed?: (id: number) => void;
  composerStore: TerminalComposerStore;
  onTerminalControlUse: (control: TerminalControlId) => void;
  onTerminalHistoryEntry: (entry: string) => void;
  onInteraction: (tabId: string) => void;
  onExit: () => void;
}

type EditorTarget =
  | { mode: 'tab' | 'ssh-tab' | 'rename-tab' }
  | { mode: 'rename-ssh-tab'; terminalId: string }
  | { mode: 'rename-pane'; paneId: string };

type EditorState = { name: string } & (EditorTarget | { mode: null });

type EditorAction =
  | { type: 'opened'; target: EditorTarget; name?: string }
  | { type: 'name-changed'; name: string }
  | { type: 'closed' };

const CLOSED_EDITOR: EditorState = { mode: null, name: '' };

function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case 'opened':
      return { ...action.target, name: action.name ?? '' };
    case 'name-changed':
      return state.mode === null ? state : { ...state, name: action.name };
    case 'closed':
      return CLOSED_EDITOR;
  }
}

interface SavedChatViewState {
  chat: { host: string; paneId: string; agent: ChatAgent; state: AgentChatState } | null;
  open: boolean;
  loading: boolean;
  error: string | null;
}

type SavedChatAction =
  | { type: 'opened' }
  | { type: 'loading' }
  | { type: 'loaded'; chat: NonNullable<SavedChatViewState['chat']> }
  | { type: 'failed'; error: string }
  | { type: 'closed' };

const CLOSED_SAVED_CHAT: SavedChatViewState = { chat: null, open: false, loading: false, error: null };

function savedChatReducer(state: SavedChatViewState, action: SavedChatAction): SavedChatViewState {
  switch (action.type) {
    case 'opened':
      return { ...state, open: true, error: null };
    case 'loading':
      return { ...state, loading: true };
    case 'loaded':
      return { ...state, chat: action.chat, loading: false };
    case 'failed':
      return { ...state, error: action.error, loading: false };
    case 'closed':
      return CLOSED_SAVED_CHAT;
  }
}

type PendingFocus = {
  previousId: string | null;
};

interface BrowserWebViewHandle {
  goBack: () => void;
}

const BROWSER_WEBVIEW_STYLE = { flex: 1 } as const;
const NO_PRIORITY_CHAT_TARGETS: readonly TerminalRenderTarget[] = [];
const NO_ATTENTION_CHAT_TARGETS: readonly ChatAttentionTarget[] = [];

// Share one decoded snapshot per runtime within an effect, never across resumes.
function hostStatesForPass() {
  const states = new Map<HostRuntimeConnection, HostRuntimeState>();
  return (runtime: HostRuntimeConnection): HostRuntimeState => {
    let state = states.get(runtime);
    if (!state) {
      state = runtime.hostState();
      states.set(runtime, state);
    }
    return state;
  };
}

export function SessionScreen(props: Props) {
  const contentKey = (props.visible || props.retainCanvas) && props.terminalState.activeTerminalId
    ? JSON.stringify([props.hostSessionId, props.client?.activeNative?.runtimeIncarnation, props.terminalState.activeTerminalId])
    : null;
  return (
    <WarmScreenReveal active={props.visible} contentKey={contentKey}>
      {deferRefresh => <SessionContent {...props} deferRefresh={deferRefresh} />}
    </WarmScreenReveal>
  );
}

function SessionContent({
  deferRefresh,
  hostId,
  hostSessionId,
  visible,
  retainCanvas,
  attentionVisible = true,
  snapshot,
  client,
  terminalState,
  terminalTargets,
  priorityChatTargets = NO_PRIORITY_CHAT_TARGETS,
  attentionChatTargets = NO_ATTENTION_CHAT_TARGETS,
  appBackgroundImageUri,
  appBackgroundDimming,
  latencyMs,
  latencyWarningActive,
  onRefresh,
  onActivateTerminal,
  onOpenSshShell,
  onSelectSshShell,
  onRenameSshShell,
  onCloseTerminal,
  onTerminalStatus,
  onTerminalFontSizeChange,
  onTerminalChatSelect,
  terminalPreferences,
  terminalControlUsage,
  terminalHistory,
  onOpenFiles,
  composerStore,
  composerDraftRequest,
  onComposerDraftConsumed,
  onTerminalControlUse,
  onTerminalHistoryEntry,
  onInteraction,
  onExit,
}: Props & { deferRefresh: boolean }) {
  const priorityTargets = useMemo(() => priorityChatTargets.slice(0, PRIORITY_CHAT_VIEWPORT_CAPACITY), [priorityChatTargets]);
  const priorityChatKeys = useMemo(() => new Set(priorityTargets.map(target => target.key)), [priorityTargets]);
  // Priority chats need no terminal renderer or rail entry before their first visit.
  const chatTargets = useMemo(() => [...new Map(
    [...priorityTargets, ...attentionChatTargets, ...terminalTargets].map(target => [target.key, target]),
  ).values()], [priorityTargets, attentionChatTargets, terminalTargets]);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const appGlassEnabled = useAppGlassEnabled();
  const safeAreaInsets = useSafeAreaInsets();
  const focusedWorkspace =
    snapshot.workspaces.find(item => item.focused) || snapshot.workspaces[0];
  const [workspaceId, setWorkspaceId] = useState(
    focusedWorkspace?.workspace_id || '',
  );
  const [tabId, setTabId] = useState(focusedWorkspace?.active_tab_id || '');
  const [pendingCreatedSelection, setPendingCreatedSelection] =
    useState<CreatedTabFocusResult | null>(null);
  const [editor, dispatchEditor] = useReducer(editorReducer, CLOSED_EDITOR);
  const { mode: editorMode, name } = editor;
  const [busy, setBusy] = useState(false);
  const [{ chat: savedChat, open: savedChatOpen, loading: savedChatLoading, error: savedChatError }, dispatchSavedChat] =
    useReducer(savedChatReducer, CLOSED_SAVED_CHAT);
  const savedChatGeneration = useRef(0);
  const clientRuntime = client?.activeNative;
  const browserRuntimeIdRef = useRef(clientRuntime?.runtimeId);
  if (clientRuntime) browserRuntimeIdRef.current = clientRuntime.runtimeId;
  const [terminalControlBarHeight, setTerminalControlBarHeight] =
    useState(() => terminalControlBarInset(safeAreaInsets.bottom));
  const keyboardHeight = useAnimatedKeyboardHeight();
  const [appAlert, setAppAlert] = useState<AppAlertContent | null>(null);
  const [linkScanRequest, setLinkScanRequest] = useState(0);
  const [linksOpen, setLinksOpen] = useState(false);
  const [terminalLinks, setTerminalLinks] = useState<string[]>([]);
  const [linksBusy, setLinksBusy] = useState(false);
  const [linksError, setLinksError] = useState<string | null>(null);
  const [browserUrl, setBrowserUrl] = useState<string | null>(null);
  const [browserDisplayUrl, setBrowserDisplayUrl] = useState('');
  const [browserCanGoBack, setBrowserCanGoBack] = useState(false);
  const [browserLoading, setBrowserLoading] = useState(false);
  const [attachmentsOpen, setAttachmentsOpen] = useState(false);
  const [attachmentBlurTarget, setAttachmentBlurTarget] = useState<RefObject<ViewInstance | null>>();
  const [attachmentTarget, setAttachmentTarget] = useState<TerminalRenderTarget | null>(null);
  const [chatViews, setChatViews] = useState(
    () => new Map<string, AgentChatViewState>(),
  );
  const transcriptResidency = useSyncExternalStore(
    agentTranscriptService.subscribeResidency, agentTranscriptService.bindingsVersion,
  );
  const [appActive, setAppActive] = useState(() => AppState.currentState !== 'background');
  useEffect(() => {
    let previous = AppState.currentState;
    const subscription = AppState.addEventListener('change', state => {
      recordAgentChatDiagnostic('chat-app-state-changed', { from: previous, to: state });
      previous = state;
      setAppActive(state === 'active');
    });
    return () => subscription.remove();
  }, []);
  const pasteSequence = useRef(0);
  const [pendingPastes, setPendingPastes] = useState<{
    id: number;
    hostSessionId: string;
    terminalId: string;
    text: string;
  }[]>([]);
  const consumePaste = useCallback((id: number) => {
    setPendingPastes(current => current.filter(request => request.id !== id));
  }, []);
  useEffect(() => {
    if (!pendingPastes.length) return;
    setPendingPastes(current => {
      const retained = current.filter(request => request.hostSessionId === hostSessionId &&
        terminalState.sessions.some(session => session.terminalId === request.terminalId));
      return retained.length === current.length ? current : retained;
    });
  }, [hostSessionId, pendingPastes.length, terminalState.sessions]);
  const browserWebView = useRef<BrowserWebViewHandle | null>(null);
  const browserRequestRef = useRef(0);
  const pendingPaneFocus = useRef<string | null>(null);
  const lastActivePaneId = useRef<string | null>(null);
  const pendingFocus = useRef<PendingFocus | null>(null);
  const chatViewsRef = useRef(chatViews);
  // Eviction drops hydrated resources, but keeps Chat-mode intent during restore.
  // This holds only transcript identities, never a second residency/capacity policy.
  const [chatRestoreIntents, setChatRestoreIntents] = useState(new Map<string, string>());
  const chatRestoreIntentsRef = useRef(chatRestoreIntents);
  chatRestoreIntentsRef.current = chatRestoreIntents;
  const activeTerminalIdRef = useRef(terminalState.activeTerminalId);
  const chatPresentationGenerationRef = useRef(0);
  const lastActiveChatDiagnosticRef = useRef('');
  const reportedChatFailureGenerationsRef = useRef(new Set<number>());
  const mutationInFlight = useRef(false);
  const completionAcknowledgements = useRef(
    new Map<string, NonNullable<HerdrClient['activeNative']>>(),
  );

  const nextChatPresentationGeneration = useCallback(() => {
    chatPresentationGenerationRef.current += 1;
    return chatPresentationGenerationRef.current;
  }, []);

  const requestedChatPresentation = useCallback(
    (state: AgentChatState) =>
      requestChatPresentation(
        dormantChatPresentation(),
        agentTranscriptReadiness(state),
        nextChatPresentationGeneration(),
      ),
    [nextChatPresentationGeneration],
  );

  activeTerminalIdRef.current = terminalState.activeTerminalId;

  const showAppAlert = useCallback((title: string, error: unknown) => {
    setAppAlert({ title, message: String(error) });
  }, []);

  const showHerdrError = useCallback(
    (error: unknown) => {
      showAppAlert(t('herd.commandFailed'), error);
    },
    [showAppAlert, t],
  );

  const workspace =
    snapshot.workspaces.find(item => item.workspace_id === workspaceId) ||
    focusedWorkspace;
  const selectableResources = includePendingCreatedSelection(
    snapshot,
    pendingCreatedSelection,
  );
  const tabs = orderByAgentStatusPriority(
    selectableResources.tabs.filter(
      item => item.workspace_id === workspace?.workspace_id,
    ),
    item => item.agent_status,
    item => tabAgentStateChangeSequence(item, snapshot.agents),
  );
  const selectedTab =
    tabs.find(item => item.tab_id === tabId) ||
    tabs.find(item => item.focused) ||
    tabs[0];
  const editorTitle =
    editorMode === 'rename-tab' || editorMode === 'rename-ssh-tab'
      ? t('session.renameTab')
      : editorMode === 'rename-pane'
      ? t('session.renamePane')
      : t('session.newTab');
  const editorContext =
    editorMode === 'ssh-tab' || editorMode === 'rename-ssh-tab'
      ? t('terminal.sshShell')
      : editorMode === 'rename-pane'
      ? selectedTab?.label || selectedTab?.tab_id
      : workspace?.label || workspace?.workspace_id;
  const panes = selectableResources.panes.filter(
    item => item.tab_id === selectedTab?.tab_id,
  );
  const serverWorkspace =
    snapshot.workspaces.find(item => item.focused) || snapshot.workspaces[0];
  const serverTab =
    snapshot.tabs.find(
      item =>
        item.workspace_id === serverWorkspace?.workspace_id &&
        item.tab_id === serverWorkspace.active_tab_id,
    ) ||
    snapshot.tabs.find(
      item =>
        item.workspace_id === serverWorkspace?.workspace_id && item.focused,
    );
  const serverPane =
    snapshot.panes.find(
      item => item.tab_id === serverTab?.tab_id && item.focused,
    ) || snapshot.panes.find(item => item.tab_id === serverTab?.tab_id);
  const serverWorkspaceId = serverWorkspace?.workspace_id || '';
  const serverTabId = serverTab?.tab_id || '';
  const serverPaneId = serverPane?.pane_id || '';
  const pendingCreatedPaneId =
    pendingCreatedSelection?.tab.workspace_id === workspaceId &&
    pendingCreatedSelection.tab.tab_id === tabId
      ? pendingCreatedSelection.root_pane.pane_id
      : null;
  const selectedPane =
    panes.find(item => item.terminal_id === terminalState.activeTerminalId) ||
    panes.find(item => item.focused) ||
    panes[0];
  const activeTerminalSession = terminalState.sessions.find(
    session => session.terminalId === terminalState.activeTerminalId,
  );
  const sshTabsVisible = activeTerminalSession?.kind === 'ssh' || !workspace;
  const sessionChromeInset = terminalSessionChromeHeight(
    sshTabsVisible ? 0 : panes.length,
  );
  const transcriptTabTitles = useTranscriptTabTitles(
    hostSessionId,
    selectableResources.panes,
    tabs,
    terminalState.activeTerminalId,
    savedChat,
  );
  const visibleTabs: TerminalTab[] = sshTabsVisible
    ? terminalState.sessions
        .filter(session => session.kind === 'ssh')
        .map(session => ({
          id: session.terminalId,
          label: session.title,
          agentStatus: 'idle',
          status: session.status,
          paneCount: 1,
        }))
    : tabs.map(tab => ({
        id: tab.tab_id,
        label: transcriptTabTitles.label(hostSessionId, tab, selectableResources.panes, terminalState.activeTerminalId),
        agentStatus: tab.agent_status,
        status: terminalState.sessions.find(session =>
          selectableResources.panes.some(
            pane => pane.tab_id === tab.tab_id && pane.terminal_id === session.terminalId,
          ),
        )?.status,
        paneCount: tab.pane_count,
        herdrTab: tab,
      }));
  const selectedVisibleTabId = sshTabsVisible
    ? terminalState.activeTerminalId
    : selectedTab?.tab_id;
  const activePane = activePaneForTerminal(
    selectableResources.panes,
    terminalState.sessions,
    terminalState.activeTerminalId,
  );
  const activePaneId = activePane?.pane_id;
  const activePaneWorkspaceId = activePane?.workspace_id;
  const activePaneTabId = activePane?.tab_id;
  const shellDirectory = useSshShellDirectory(client, activePane ? undefined : activeTerminalSession?.terminalId);
  const github = useGithubRepository(client, activePane ? [
    activePane.foreground_cwd,
    activePane.cwd,
    snapshot.workspaces.find(item => item.workspace_id === activePane.workspace_id)?.worktree?.checkout_path,
  ] : [shellDirectory], visible && activeTerminalSession?.status === 'connected', activeTerminalSession?.terminalId);
  useEffect(() => {
    if (client || !activePaneId) return;
    setWorkspaceId(activePaneWorkspaceId || '');
    setTabId(activePaneTabId || '');
  }, [activePaneId, activePaneTabId, activePaneWorkspaceId, client]);
  useEffect(() => {
    savedChatGeneration.current += 1;
    dispatchSavedChat({ type: 'closed' });
  }, [activePane?.pane_id, hostSessionId]);
  const openSavedChat = useCallback(async () => {
    const agent = chatAgentForPane(activePane);
    const sessionId = activePane?.agent_session?.value;
    const generation = ++savedChatGeneration.current;
    dispatchSavedChat({ type: 'opened' });
    if (!activePane || !agent || !sessionId) {
      dispatchSavedChat({ type: 'failed', error: t('cachedHost.empty') });
      return;
    }
    if (savedChat?.paneId === activePane?.pane_id) return;
    dispatchSavedChat({ type: 'loading' });
    try {
      const state = await readSavedAgentTranscript(hostSessionId, agent, sessionId);
      if (!state) throw new Error(t('cachedHost.empty'));
      if (generation !== savedChatGeneration.current) return;
      const restored = agentChatStateFromNative(state);
      dispatchSavedChat({ type: 'loaded', chat: { host: hostSessionId, paneId: activePane.pane_id, agent, state: restored } });
      onTerminalChatSelect(hostSessionId, activePane.terminal_id, true);
    } catch (error) {
      if (generation === savedChatGeneration.current) dispatchSavedChat({ type: 'failed', error: String(error) });
    }
  }, [activePane, hostSessionId, onTerminalChatSelect, savedChat?.paneId, t]);
  const savedChatRestoreAttemptRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeTerminalSession?.chatSelected || client) {
      savedChatRestoreAttemptRef.current = null;
      return;
    }
    if (!visible || !chatAgentForPane(activePane)) return;
    const key = `${hostSessionId}:${activeTerminalSession.terminalId}`;
    if (savedChatRestoreAttemptRef.current === key) return;
    savedChatRestoreAttemptRef.current = key;
    reportBackgroundFailure(openSavedChat(), 'saved-chat-selection-restore');
  }, [activePane, activeTerminalSession, client, hostSessionId, openSavedChat, visible]);
  const activeTarget =
    terminalTargets.find(
      target =>
        target.hostSessionId === hostSessionId &&
        target.session.terminalId === activeTerminalSession?.terminalId,
    ) || null;
  const activeChatView = activeTarget
    ? chatViews.get(activeTarget.key) || null
    : null;
  const chatOpen = useAgentChatOpen({
    hostSessionId,
    terminalId: terminalState.activeTerminalId,
    pane: activePane,
    visible,
    client,
    onRefresh,
    onBound: projection => {
      const presentation = requestedChatPresentation(projection.state);
      if (!activeTarget) return;
      onTerminalChatSelect(hostSessionId, activeTarget.session.terminalId, true);
      setChatViews(current => new Map(current).set(activeTarget.key, {
        binding: projection.binding, presentation, state: projection.state,
      }));
    },
  });
  const liveChatResumeRef = useRef<string | null>(null);
  useEffect(() => {
    if (!client) liveChatResumeRef.current = null;
  }, [client]);
  useEffect(() => {
    if (!savedChatOpen || !client || !activeTarget || !visible) return;
    if (liveChatResumeRef.current === activeTarget.key) return;
    liveChatResumeRef.current = activeTarget.key;
    reportBackgroundFailure(chatOpen.open(), 'saved-chat-live-resume');
  }, [activeTarget, chatOpen, client, savedChatOpen, visible]);
  useEffect(() => {
    if (savedChatOpen && chatPresentationVisible(activeChatView?.presentation)) {
      dispatchSavedChat({ type: 'closed' });
    }
  }, [activeChatView?.presentation, savedChatOpen]);
  const cancelChatOpen = chatOpen.cancel;
  const pendingChatOpenTerminalId = chatOpen.pendingTerminalId;
  const visibleAppAlert = appAlert || (chatOpen.notice?.type === 'error' ? chatOpen.notice : null);
  const viewedNative = activeTarget?.client.activeNative ?? undefined;
  const viewedTerminal = attentionVisible && visible && appActive && !browserUrl && !savedChatOpen && !attachmentsOpen &&
    !linksOpen && editorMode === null && !chatOpen.notice && !visibleAppAlert &&
    activeTarget?.session.kind === 'herdr' && activeTarget.session.status === 'connected' &&
    (!activeTarget.session.chatSelected || chatPresentationVisible(activeChatView?.presentation))
    ? activeTarget.session.terminalId : undefined;
  useViewedAgent(viewedNative, viewedTerminal);
  const restoringChat = Boolean(activeTarget && chatRestoreIntents.has(activeTarget.key));
  const chatControlLoading =
    (restoringChat &&
      !chatPresentationVisible(activeChatView?.presentation)) ||
    chatPresentationLoading(activeChatView?.presentation) ||
    pendingChatOpenTerminalId === activeTerminalSession?.terminalId ||
    savedChatLoading;
  const activeChatControl = agentChatControlState(
    activePane,
    busy,
    chatControlLoading,
  );
  const followServerFocus = activeTerminalSession?.kind !== 'ssh' &&
    shouldFollowServerTerminalFocus(visible, activePane?.pane_id || null);
  const chatVisible = savedChatOpen
    || chatPresentationVisible(activeChatView?.presentation) || restoringChat;
  const activeSavedChat = savedChat?.paneId === activePane?.pane_id ? savedChat : null;
  const voiceChatState = savedChatOpen ? activeSavedChat?.state : activeChatView?.state;
  const voiceChatKey = savedChatOpen ? activeSavedChat?.state.sessionId : activeChatView?.binding.bindingToken;
  const voiceChatAgent = savedChatOpen ? activeSavedChat?.agent : activeChatView?.binding.agent;
  const liveVoiceChatAgent = chatAgentForPane(activePane);
  const { settings: voiceSettings } = useContext(VoiceConversationSettingsContext);
  const terminalVoiceAvailable = voiceSettings.provider === 'openai' && voiceSettings.mode === 'Realtime';
  // Selection owns the local conversation across app suspension and offline work.
  const selectedChatRequested = activeChatView && chatPresentationRequested(activeChatView.presentation);
  const foregroundTranscriptHost = visible && (appActive || selectedChatRequested) && liveVoiceChatAgent && activeTarget?.session.kind !== 'ssh'
    ? activeTarget?.hostSessionId : undefined;
  const foregroundTranscriptTerminal = foregroundTranscriptHost ? activeTarget?.session.terminalId : undefined;
  useLayoutEffect(() => {
    if (!foregroundTranscriptHost || !foregroundTranscriptTerminal) return;
    return agentTranscriptService.retainForegroundTerminal(foregroundTranscriptHost, foregroundTranscriptTerminal);
  }, [foregroundTranscriptHost, foregroundTranscriptTerminal]);
  const onChatSpeechError = useCallback((error: unknown) => {
    setAppAlert({ title: 'Could not read chat aloud', message: String(error) });
  }, []);
  const chatReadAloud = useChatReadAloud(
    visible && chatVisible && voiceChatKey && voiceChatAgent && activePane
      ? {
          agent: voiceChatAgent,
          bindingToken: voiceChatKey,
          hostId: hostSessionId,
          paneId: activePane.pane_id,
          label: chatAgentDisplayName(voiceChatAgent),
          tabName: visibleTabs.find(tab => tab.id === activePane.tab_id)?.label,
        }
      : null,
    onChatSpeechError,
  );
  const chatViewportMounted = Boolean(
    activeChatView &&
      chatPresentationMountsViewport(activeChatView.presentation) &&
      agentTranscriptReadiness(activeChatView.state) === 'usable',
  );
  const chatViewportCandidates = [...chatViews.entries()]
    .filter(
      ([key, view]) =>
        (priorityChatKeys.has(key) || chatPresentationMountsViewport(view.presentation)) &&
        agentTranscriptReadiness(view.state) === 'usable',
    )
    .map(([key, view]) => ({
      key,
      view,
      identity: JSON.stringify([
        key,
        view.binding.bindingToken,
        view.presentation.generation,
      ]),
    }));
  const activeChatKey =
    visible &&
    appActive &&
    activeTarget &&
    activeChatView &&
    chatPresentationRequested(activeChatView.presentation)
      ? activeTarget.key
      : null;
  // A foreground subscription synchronously delivers the latest transcript.
  // Reveal the retained list before promoting that subscription and restoring scroll.
  const selectionIdentity = activeChatView && chatPresentationVisible(activeChatView.presentation)
    ? chatViewportCandidates.find(item => item.key === activeTarget?.key)?.identity : undefined;
  const lastShownChat = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (activeChatKey) {
      if (!deferRefresh) lastShownChat.current = selectionIdentity;
    } else if (!retainCanvas || selectionIdentity !== lastShownChat.current) {
      lastShownChat.current = undefined;
    }
  }, [activeChatKey, deferRefresh, retainCanvas, selectionIdentity]);
  const cachedChat = deferRefresh && activeChatKey && activeChatView && selectionIdentity && selectionIdentity === lastShownChat.current
    ? agentTranscriptService.getState(activeChatView.binding.bindingToken) : null;
  const revealRetainedChat = !!cachedChat && cachedChat.sessionId === activeChatView?.state.sessionId &&
    (cachedChat.revision ?? 0) >= (activeChatView?.state.revision ?? 0) && agentTranscriptReadiness(cachedChat) === 'usable';
  const foregroundChatKey = revealRetainedChat ? null : activeChatKey;
  const activeChatNative = foregroundChatKey ? client?.activeNative : null;
  const activeCodexChatPaneId = foregroundChatKey && chatAgentForPane(activePane) === 'codex'
    ? activePane?.pane_id : null;
  const activeCodexChatStatus = activeCodexChatPaneId ? activePane?.agent_status : null;
  useEffect(() => {
    if (!activeChatNative || !activeCodexChatPaneId) return;
    // Herdr may omit a session-only event for /resume. Read once on Chat
    // entry/foreground and agent activity; Rust reconciles identity safely.
    reportBackgroundFailure(activeChatNative.requestHerdrApi({
      method: 'pane.get',
      params: { pane_id: activeCodexChatPaneId },
    }), 'agent-chat-identity-refresh');
  }, [foregroundChatKey, activeChatNative, activeCodexChatPaneId, activeCodexChatStatus]);
  const attention = appActive ? attentionChatTargets : NO_ATTENTION_CHAT_TARGETS;
  // Reserve the slot at transition time so slow transcript loads cannot reorder the LRU.
  const viewportRetention = useChatViewportRetention(
    [...chatViewportCandidates.map(item => item.key), ...attentionChatTargets.map(target => target.key)],
    activeChatKey,
    attention,
    chatViewportCandidates.map(item => item.identity),
  );
  const mountedChatViews = chatViewportCandidates.filter(item =>
    viewportRetention.retained.has(item.key),
  );
  const evictedVisibleChat = chatViewportCandidates.find(({ key, view }) =>
    chatPresentationVisible(view.presentation) && !viewportRetention.retained.has(key),
  );
  useLayoutEffect(() => {
    if (!evictedVisibleChat) return;
    // A cached transcript keeps its Chat selection and scroll checkpoint, but
    // its replacement list must report readiness before it covers the terminal.
    const { key, view } = evictedVisibleChat;
    setChatViews(current => {
      const latest = current.get(key);
      if (latest?.presentation !== view.presentation) return current;
      return new Map(current).set(key, {
        ...latest,
        presentation: { ...latest.presentation, phase: AgentChatPresentationPhase.PreparingViewport },
      });
    });
  }, [evictedVisibleChat]);
  const attentionKeys = new Set(attentionChatTargets.filter(target => viewportRetention.retained.has(target.key)).map(target => target.key));
  const backgroundChatKeys = new Set([...priorityChatKeys, ...attentionKeys]);
  const pinnedChatKeys = new Set(backgroundChatKeys.size ? [
    ...backgroundChatKeys, ...mountedChatViews.map(item => item.key),
  ] : []);
  const pinnedChatTerminals = JSON.stringify(chatTargets
    .filter(target => pinnedChatKeys.has(target.key))
    .map(target => [target.hostSessionId, target.session.terminalId]).sort());
  useLayoutEffect(() => {
    // Protect both UI budgets even when the transcript cache is set to three.
    // Priority pins also allow speculative admission before a viewport mounts.
    const terminals = JSON.parse(pinnedChatTerminals) as [string, string][];
    const release = terminals.map(([host, terminal]) =>
      agentTranscriptService.retainForegroundTerminal(host, terminal));
    return () => release.forEach(dispose => dispose());
  }, [pinnedChatTerminals]);
  const chatSubscriptionIdentity = [...chatViews.entries()]
    .map(([key, view]) =>
      [key, view.binding.bindingToken, view.presentation.generation].join(':'),
    )
    .sort()
    .join('|');
  chatViewsRef.current = chatViews;

  useEffect(() => {
    if (!activeTerminalSession) return;
    const details = {
      agent: activeChatView?.binding.agent ?? activeChatControl?.agent,
      bindingToken: activeChatView
        ? agentChatDiagnosticToken(activeChatView.binding.bindingToken)
        : null,
      paneId: activePane?.pane_id,
      pendingOpen:
        pendingChatOpenTerminalId === activeTerminalSession.terminalId,
      phase: activeChatView?.presentation.phase ?? null,
      state: activeChatView?.state.status ?? null,
      stateRevision: activeChatView?.state.revision,
      terminalId: activeTerminalSession.terminalId,
      viewportMounted: chatViewportMounted,
      visible: chatVisible,
    };
    const fingerprint = JSON.stringify(details);
    if (lastActiveChatDiagnosticRef.current === fingerprint) return;
    lastActiveChatDiagnosticRef.current = fingerprint;
    recordAgentChatDiagnostic('active-presentation-projected', details);
  }, [
    activeChatControl?.agent,
    activeChatView,
    activePane?.pane_id,
    activeTerminalSession,
    chatViewportMounted,
    chatVisible,
    pendingChatOpenTerminalId,
  ]);
  const registerInteraction = (
    target: TerminalRenderTarget | null = activeTarget,
  ) => {
    if (!target || target.session.kind === 'ssh') return;
    const pane = selectableResources.panes.find(
      item => item.pane_id === target.session.paneId,
    );
    const interactionTabId = pane?.tab_id || selectedTab?.tab_id;
    if (interactionTabId) onInteraction(interactionTabId);

    if (
      !visible || !appActive || target.hostSessionId !== hostSessionId ||
      pane?.agent_status !== 'done'
    ) return;
    const native = client?.activeNative;
    if (!native || completionAcknowledgements.current.get(target.key) === native) return;
    const host = native.hostState();
    const livePane = host.snapshot?.panes.find(
      item => item.terminal_id === target.session.terminalId,
    );
    if (
      host.syncStatus !== 'synced' || host.freshness !== 'fresh' ||
      livePane?.pane_id !== pane?.pane_id || livePane?.agent_status !== 'done'
    ) return;

    // Acknowledge through Herdr so every client receives its seen/idle status.
    completionAcknowledgements.current.set(target.key, native);
    reportBackgroundFailure(
      native.requestHerdrApi({
        method: 'pane.focus',
        params: { pane_id: livePane.pane_id },
      }).finally(() => {
        if (completionAcknowledgements.current.get(target.key) === native) {
          completionAcknowledgements.current.delete(target.key);
        }
      }),
      'session-completion-acknowledge',
    );
  };

  const scanTerminalLinks = () => {
    browserRequestRef.current += 1;
    setLinksOpen(true);
    setBrowserUrl(null);
    setTerminalLinks([]);
    setLinksError(null);
    setLinksBusy(true);
    setLinkScanRequest(value => value + 1);
  };

  const dismissLinks = () => {
    browserRequestRef.current += 1;
    setLinksOpen(false);
    setBrowserUrl(null);
    setBrowserCanGoBack(false);
  };

  const leaveBrowser = () => {
    browserRequestRef.current += 1;
    setBrowserUrl(null);
    setBrowserCanGoBack(false);
    setBrowserLoading(false);
  };
  const backFromBrowser = () => browserCanGoBack
    ? browserWebView.current?.goBack()
    : leaveBrowser();

  const openNativeBrowser = async () => {
    if (!supportsBrowserControl() || !client) return undefined;
    await browserRegistry.loadArchive();
    const shared = browserRegistry.forPane(client.native.runtimeId, activePane?.pane_id);
    const sessionId = shared?.identity.sessionId || 'manual-' + hostSessionId + '-' + (activePane?.terminal_id || 'shell');
    const entry = shared || browserRegistry.ensure({
      runtimeId: client.native.runtimeId,
      sessionId,
      paneId: activePane?.pane_id || '',
      terminalId: activePane?.terminal_id || '',
    }, client.native, false);
    if (!entry.controller.tabs.length) entry.controller.newTab();
    browserRegistry.open(entry.identity.sessionId);
    setLinksOpen(false);
    return entry;
  };
  const openWebLink = async (value: string) => {
    const request = ++browserRequestRef.current;
    setLinksBusy(true);
    setLinksError(null);
    try {
      const target = terminalWebLinkTarget(value);
      const entry = await openNativeBrowser();
      if (entry) {
        await browserRegistry.openLink(entry.identity.sessionId, target.url);
        return;
      }
      setLinksOpen(true);
      await browserLibrary.load();
      if (browserLibrary.tunneling(hostId)) {
        throw new Error(t('browser.tunnelingUnavailable'));
      }
      if (request !== browserRequestRef.current) return;
      setBrowserDisplayUrl(target.url);
      setBrowserUrl(target.url);
      setBrowserCanGoBack(false);
      setBrowserLoading(true);
    } catch (reason) {
      if (request === browserRequestRef.current) setLinksError(String(reason));
    } finally {
      if (request === browserRequestRef.current) setLinksBusy(false);
    }
  };

  const handleOpenWebLink = (url: string) => {
    reportBackgroundFailure(openWebLink(url), 'web-link-open');
  };

  useEffect(
    () => () => {
      browserRequestRef.current += 1;
    },
    [client],
  );

  useEffect(() => {
    pendingPaneFocus.current = null;
    lastActivePaneId.current = null;
    pendingFocus.current = null;
    setPendingCreatedSelection(null);
    browserRequestRef.current += 1;
    dispatchEditor({ type: 'closed' });
    setAppAlert(null);
    setLinksOpen(false);
    setBrowserUrl(null);
    setBrowserCanGoBack(false);
    setBrowserLoading(false);
    setAttachmentsOpen(false);
    setAttachmentTarget(null);
    setPendingPastes([]);
    reportedChatFailureGenerationsRef.current.clear();
  }, [hostSessionId]);

  useEffect(() => {
    setPendingCreatedSelection(current =>
      reconcilePendingCreatedSelection(current, snapshot),
    );
  }, [snapshot]);

  const updateChatRestoreIntent = useCallback((key: string, transcriptKey?: string) => {
    const current = chatRestoreIntentsRef.current;
    if (current.get(key) === transcriptKey) return;
    const next = new Map(current);
    if (transcriptKey) next.set(key, transcriptKey);
    else next.delete(key);
    chatRestoreIntentsRef.current = next;
    setChatRestoreIntents(next);
  }, []);

  const onTerminalResidencyEnd: TerminalResidencyEnd = useCallback((target, reason) => {
    // Transcript residency is owned by its cache, independently of the renderer.
    if (reason === TerminalResidencyEndReason.Evicted) return;
    const terminalId = target.session.terminalId;
    const key = target.key;
    updateChatRestoreIntent(key);
    if (!chatViewsRef.current.has(key)) return;
    const next = new Map(chatViewsRef.current);
    next.delete(key);
    chatViewsRef.current = next;
    setChatViews(next);
    agentTranscriptService.closeTerminal(target.hostSessionId, terminalId, target.client.native);
  }, [updateChatRestoreIntent]);

  useEffect(() => {
    const next = new Map(chatViewsRef.current);
    for (const [key, view] of next) {
      if (key === activeChatKey || agentTranscriptService.getState(view.binding.bindingToken)) continue;
      if (chatPresentationRequested(view.presentation)) {
        updateChatRestoreIntent(key, view.binding.transcriptKey);
      }
      next.delete(key);
    }
    if (next.size !== chatViewsRef.current.size) {
      chatViewsRef.current = next;
      setChatViews(next);
    }
  }, [activeChatKey, transcriptResidency, updateChatRestoreIntent]);

  useEffect(() => {
    // Background cache eviction preserves selection without reopening its binding.
    const activeId = visible && appActive ? activeTarget?.key : null;
    const targets = new Map(chatTargets.map(target => [target.key, target]));
    const next = new Map(chatViewsRef.current);
    let changed = false;
    const hostState = hostStatesForPass();
    for (const key of chatRestoreIntentsRef.current.keys()) {
      const target = targets.get(key);
      const native = target?.client.activeNative;
      if (!target || (native && confirmedChatExit(hostState(native), target.session.terminalId)) ||
        next.get(key)?.presentation.phase === AgentChatPresentationPhase.Failed ||
        chatPresentationVisible(next.get(key)?.presentation)) {
        updateChatRestoreIntent(key);
      }
    }
    const activeView = activeId ? next.get(activeId) : undefined;
    // Priority preparation can recreate an evicted view before selection returns.
    // Its hidden viewport still needs the saved Chat intent applied.
    if (client && activeTarget && activeId &&
      (!activeView || !chatPresentationRequested(activeView.presentation)) &&
      chatRestoreIntentsRef.current.has(activeId)) {
      const transcriptKey = chatRestoreIntentsRef.current.get(activeId);
      try {
        const projection = activeView
          ? agentTranscriptService.reconcile(hostSessionId, activeTarget.session.terminalId, client.native)
          : agentTranscriptService.activate(hostSessionId, activeTarget.session.terminalId, client.native);
        if (projection.type === 'bound') {
          if (projection.binding.transcriptKey === transcriptKey) {
            next.set(activeId, {
              binding: projection.binding,
              presentation: activeView?.binding.bindingToken === projection.binding.bindingToken
                ? requestChatPresentation(
                    activeView.presentation,
                    agentTranscriptReadiness(projection.state),
                    nextChatPresentationGeneration(),
                  )
                : requestedChatPresentation(projection.state),
              state: projection.state,
            });
            changed = true;
          } else {
            updateChatRestoreIntent(activeId);
            agentTranscriptService.closeTerminal(hostSessionId, activeTarget.session.terminalId, client.native);
          }
        } else if (projection.reason !== 'host-state-unavailable') {
          updateChatRestoreIntent(activeId);
        }
      } catch (error) {
        // A reconnect can replace the native runtime between snapshots. Keep
        // the selection pending for the next host update, without its history.
        const failure = error instanceof Error ? error : new Error(String(error));
        reportBackgroundFailure(Promise.reject(failure), 'agent-chat-resume');
      }
    }
    if (changed) {
      chatViewsRef.current = next;
      setChatViews(next);
    }
  }, [visible, appActive, terminalState.activeTerminalId, terminalState.sessions, snapshot.panes,
    client, hostSessionId, requestedChatPresentation, nextChatPresentationGeneration,
    updateChatRestoreIntent, activeTarget, chatTargets, chatViews]);

  useEffect(() => {
    if (deferRefresh) return;
    const targets = new Map(chatTargets.map(target => [target.key, target]));
    const liveTerminalKeys = new Set(targets.keys());
    const projections = new Map<string, AgentChatProjection>();
    const reboundPresentations = new Map<string, AgentChatPresentation>();
    const exitedTerminalKeys = new Set<string>();
    const hostState = hostStatesForPass();
    for (const [key, view] of chatViewsRef.current) {
      const target = targets.get(key);
      if (!target) continue; // The residency callback owns cleanup of removed targets.
      const { client: targetClient, hostSessionId: targetHost, session } = target;
      const native = targetClient.activeNative;
      if (!native) continue;
      let projection: AgentChatProjection;
      try {
        projection = agentTranscriptService.reconcile(
          targetHost, session.terminalId, native,
        );
      } catch (error) {
        // Runtime replacement can race a snapshot/foreground notification.
        // Wait for the next authoritative projection; never fail Terminal.
        recordAgentChatDiagnostic('reconcile-unavailable', { error: String(error) });
        continue;
      }
      projections.set(key, projection);
      // A bound projection is already validated by Rust. Decode host metadata
      // only when a lost binding needs to be distinguished from an agent exit.
      if (projection.type === 'no-chat' && confirmedChatExit(hostState(native), session.terminalId)) {
        exitedTerminalKeys.add(key);
      }
      if (
        projection.type === 'bound' &&
        projection.binding.bindingToken !== view.binding.bindingToken &&
        chatPresentationRequested(view.presentation)
      ) {
        reboundPresentations.set(key, requestedChatPresentation(projection.state));
      }
    }
    // Reconcile selection independently of the additive priority preparation.
    const preloadTarget = visible && appActive && activeTarget &&
      activeTarget.session.kind !== 'ssh' && chatAgentForPane(activePane) &&
      !chatRestoreIntentsRef.current.has(activeTarget.key)
      ? activeTarget : null;
    const existing = preloadTarget && chatViewsRef.current.get(preloadTarget.key);
    const preloadNative = preloadTarget?.client.activeNative;
    const preload = preloadTarget && preloadNative &&
      projections.get(preloadTarget.key)?.type !== 'bound' &&
      (!existing || existing.presentation.phase === AgentChatPresentationPhase.Dormant ||
        existing.presentation.phase === AgentChatPresentationPhase.Warm)
      ? agentTranscriptService.preload(
          preloadTarget.hostSessionId, preloadTarget.session.terminalId, preloadNative,
        )
      : null;
    const selectedProjection = preload?.type === 'bound'
      ? preload
      : preloadTarget && projections.get(preloadTarget.key);
    const restoreSelection = preloadTarget?.session.chatSelected &&
      (!existing || existing.presentation.phase === AgentChatPresentationPhase.Dormant ||
        existing.presentation.phase === AgentChatPresentationPhase.Warm);
    const retainedPresentation = selectedProjection?.type === 'bound' &&
      existing?.binding.bindingToken === selectedProjection.binding.bindingToken
      ? existing.presentation : undefined;
    const selectedView = preloadTarget && selectedProjection?.type === 'bound' &&
      (preload?.type === 'bound' || restoreSelection)
      ? {
          binding: selectedProjection.binding,
          state: selectedProjection.state,
          presentation: restoreSelection
            ? requestChatPresentation(
                retainedPresentation ?? dormantChatPresentation(),
                agentTranscriptReadiness(selectedProjection.state),
                nextChatPresentationGeneration(),
              )
            : retainedPresentation ?? (priorityChatKeys.has(preloadTarget.key)
              ? { phase: AgentChatPresentationPhase.Warm, generation: nextChatPresentationGeneration() }
              : dormantChatPresentation()),
        }
      : null;
    setChatViews(current => {
      const next = reconcileAgentChatViews(
        current,
        liveTerminalKeys,
        projections,
        reboundPresentations,
        exitedTerminalKeys,
      );
      return preloadTarget && selectedView
        ? new Map(next).set(preloadTarget.key, selectedView)
        : next;
    });
  }, [
    // Native state may change while JS is paused without a new pane snapshot.
    deferRefresh,
    appActive,
    visible,
    activeTarget,
    activePane,
    client,
    hostSessionId,
    snapshot.panes,
    terminalState.sessions,
    chatTargets,
    priorityChatKeys,
    nextChatPresentationGeneration,
    requestedChatPresentation,
  ]);

  const backgroundChatIdentity = JSON.stringify([...backgroundChatKeys].sort());
  const prepareBackgroundChats = useEffectEvent(() => {
    if (!appActive || !backgroundChatKeys.size) return;
    const views = new Map<string, AgentChatViewState>();
    const hostState = hostStatesForPass();
    for (const target of chatTargets) {
      if (!backgroundChatKeys.has(target.key)) continue;
      try {
        const host = hostState(target.client.native);
        const projection = host.syncStatus === 'synced' && host.freshness === 'fresh'
          ? agentTranscriptService.preload(target.hostSessionId, target.session.terminalId, target.client.native)
          : agentTranscriptService.reconcile(target.hostSessionId, target.session.terminalId, target.client.native);
        if (projection?.type !== 'bound') continue;
        const previous = chatViewsRef.current.get(target.key);
        if (previous?.binding.bindingToken !== projection.binding.bindingToken ||
          previous.presentation.phase === AgentChatPresentationPhase.Dormant) {
          const generation = previous?.binding.bindingToken === projection.binding.bindingToken
            ? previous.presentation.generation : nextChatPresentationGeneration();
          views.set(target.key, {
            binding: projection.binding, state: projection.state,
            presentation: { phase: AgentChatPresentationPhase.Warm, generation },
          });
        }
      } catch (error) {
        recordAgentChatDiagnostic('priority-viewport-unavailable', { error: String(error) });
      }
    }
    if (views.size) setChatViews(current => {
      let next = current;
      for (const [key, candidate] of views) {
        const previous = current.get(key);
        // Selection may have committed earlier in this same effect flush.
        if (previous?.binding.bindingToken === candidate.binding.bindingToken &&
          previous.presentation.phase !== AgentChatPresentationPhase.Dormant) continue;
        const presentation = previous && chatPresentationRequested(previous.presentation)
          ? requestChatPresentation(dormantChatPresentation(), agentTranscriptReadiness(candidate.state), candidate.presentation.generation)
          : candidate.presentation;
        if (next === current) next = new Map(current);
        next.set(key, { ...candidate, presentation });
      }
      return next;
    });
  });
  useEffect(() => {
    prepareBackgroundChats();
  }, [appActive, backgroundChatIdentity, priorityTargets, attentionChatTargets, transcriptResidency]);

  const subscribeChatViews = useEffectEvent(() =>
    [...chatViewsRef.current.entries()].flatMap(
      ([key, view]) => {
        // Priority viewports prepare and stay current without becoming selected.
        if (key !== foregroundChatKey && !backgroundChatKeys.has(key)) return [];
        const terminalId = view.binding.terminalId;
        const target = chatTargets.find(item => item.key === key);
        if (!target) return [];
        return [
          agentTranscriptService.subscribe(view.binding.bindingToken, state => {
            const resetGeneration = nextChatPresentationGeneration();
            const project = () => setChatViews(current => {
              const active = current.get(key);
              if (
                active?.binding.bindingToken !== view.binding.bindingToken ||
                active.state === state
              )
                return current;
              if (state === null) {
                if (confirmedChatExit(target.client.native.hostState(), terminalId)) {
                  const next = new Map(current);
                  next.delete(key);
                  return next;
                }
                return new Map(current).set(key, chatBindingLost(active, false));
              }
              const readiness = agentTranscriptReadiness(state);
              const nextPresentation = backgroundChatKeys.has(key) && !chatPresentationRequested(active.presentation)
                ? active.presentation : updateChatTranscriptReadiness(
                active.presentation,
                readiness,
                resetGeneration,
              );
              recordAgentChatDiagnostic('transcript-update-projected', {
                bindingToken: agentChatDiagnosticToken(
                  view.binding.bindingToken,
                ),
                fromPhase: active.presentation.phase,
                readiness,
                state: state.status,
                stateRevision: state.revision,
                terminalId,
                toPhase: nextPresentation.phase,
              });
              const next = new Map(current);
              next.set(key, {
                ...active,
                presentation: nextPresentation,
                state,
              });
              return next;
            });
            // Hidden priority chats stay warm without competing with a tab tap
            // for synchronous rendering on the JavaScript thread.
            if (key === foregroundChatKey) project();
            else startTransition(project);
          }),
        ];
      },
    ),
  );
  useLayoutEffect(() => {
    const subscriptions = subscribeChatViews();
    return () => subscriptions.forEach(unsubscribe => unsubscribe());
  }, [
    foregroundChatKey,
    chatSubscriptionIdentity,
    nextChatPresentationGeneration,
    backgroundChatIdentity,
  ]);

  useEffect(() => {
    if (
      !visible || activeChatView?.presentation.phase !== AgentChatPresentationPhase.Failed
    )
      return;
    const generation = activeChatView.presentation.generation;
    if (reportedChatFailureGenerationsRef.current.has(generation)) return;
    reportedChatFailureGenerationsRef.current.add(generation);
    showAppAlert(
      `${
        chatAgentDisplayName(activeChatView.binding.agent)
      } history unavailable`,
      activeChatView.state.error ||
        'The transcript could not be loaded for this session.',
    );
  }, [
    activeTerminalSession?.terminalId,
    activeChatView,
    showAppAlert,
    visible,
  ]);

  useEffect(() => {
    const pending = pendingFocus.current;
    if (pending) {
      const previousStillPresent =
        snapshot.tabs.some(item => item.tab_id === pending.previousId) ||
        pendingCreatedSelection?.tab.tab_id === pending.previousId;
      const focusedServerWorkspace =
        snapshot.workspaces.find(item => item.focused) || workspace;
      const serverTabs = snapshot.tabs.filter(
        item => item.workspace_id === focusedServerWorkspace?.workspace_id,
      );
      const nextTab =
        serverTabs.find(item => item.focused) ||
        serverTabs.find(
          item => item.tab_id === focusedServerWorkspace?.active_tab_id,
        ) ||
        serverTabs[0];
      if (previousStillPresent) return;
      if (focusedServerWorkspace)
        setWorkspaceId(focusedServerWorkspace.workspace_id);
      setTabId(nextTab?.tab_id || '');
      pendingFocus.current = null;
      return;
    }
    if (workspace && workspace.workspace_id !== workspaceId)
      setWorkspaceId(workspace.workspace_id);
    if (selectedTab && selectedTab.tab_id !== tabId)
      setTabId(selectedTab.tab_id);
  }, [
    pendingCreatedSelection,
    selectedTab,
    snapshot.tabs,
    snapshot.workspaces,
    tabId,
    workspace,
    workspaceId,
  ]);

  // Follow server focus while hidden or before a usable local selection exists.
  // Once visible, keep the selected terminal stable while startup focus events settle.
  useEffect(() => {
    if (!followServerFocus || !serverWorkspaceId) return;
    if (!serverTabId) {
      if (pendingCreatedPaneId) return;
      pendingPaneFocus.current = null;
      setWorkspaceId(serverWorkspaceId);
      setTabId('');
      return;
    }
    if (
      !serverFocusMatchesPendingPane(
        serverPaneId,
        pendingCreatedPaneId || pendingPaneFocus.current,
      )
    )
      return;
    setWorkspaceId(serverWorkspaceId);
    setTabId(serverTabId);
  }, [
    followServerFocus,
    pendingCreatedPaneId,
    serverPaneId,
    serverTabId,
    serverWorkspaceId,
  ]);

  // Preserve an explicit terminal choice until Herdr confirms the same pane.
  useEffect(() => {
    if (!visible) {
      pendingPaneFocus.current = null;
      lastActivePaneId.current = null;
      return;
    }
    const activeSession = terminalState.sessions.find(
      item => item.terminalId === terminalState.activeTerminalId,
    );
    const activeSessionPane = snapshot.panes.find(
      item => item.pane_id === activeSession?.paneId,
    );
    if (
      !activeSessionPane ||
      activeSessionPane.pane_id === lastActivePaneId.current
    )
      return;
    lastActivePaneId.current = activeSessionPane.pane_id;
    pendingPaneFocus.current = activeSessionPane.pane_id;
    setWorkspaceId(activeSessionPane.workspace_id);
    setTabId(activeSessionPane.tab_id);
  }, [
    snapshot.panes,
    terminalState.activeTerminalId,
    terminalState.sessions,
    visible,
  ]);

  const activateServerPane = useEffectEvent((paneId: string) => {
    const pane = snapshot.panes.find(item => item.pane_id === paneId);
    if (pane) onActivateTerminal(pane);
  });

  // Keep a hidden or uninitialized terminal aligned with the server-focused pane.
  useEffect(() => {
    if (!followServerFocus || !serverPaneId) return;
    if (
      !serverFocusMatchesPendingPane(
        serverPaneId,
        pendingCreatedPaneId || pendingPaneFocus.current,
      )
    )
      return;
    pendingPaneFocus.current = null;
    activateServerPane(serverPaneId);
  }, [followServerFocus, pendingCreatedPaneId, serverPaneId]);

  const run = async (action: () => unknown): Promise<boolean> => {
    try {
      return await runWithInFlightGuard(mutationInFlight, async () => {
        setBusy(true);
        try {
          await action();
        } finally {
          setBusy(false);
        }
      });
    } catch (error) {
      showHerdrError(error);
      return false;
    }
  };

  const chooseTab = (item: TabInfo) => {
    const nextPanes = selectableResources.panes.filter(
      pane => pane.tab_id === item.tab_id,
    );
    const nextPane = nextPanes.find(pane => pane.focused) || nextPanes[0];
    if (nextPane) terminalTabSelectionStarted(nextPane.terminal_id);
    setWorkspaceId(item.workspace_id);
    setTabId(item.tab_id);
    if (nextPane) onActivateTerminal(nextPane);
    if (!client) return;
    reportBackgroundFailure(
      (async () => {
        if (item.workspace_id !== workspace?.workspace_id) {
          await client.native.requestHerdrApi({
            method: 'workspace.focus',
            params: { workspace_id: item.workspace_id },
          });
        }
        await client.native.requestHerdrApi({
          method: 'tab.focus',
          params: { tab_id: item.tab_id },
        });
      })().catch(showHerdrError),
      'session-tab-focus',
    );
  };

  const chooseVisibleTab = (item: TerminalTab) => {
    if (item.herdrTab) chooseTab(item.herdrTab);
    else {
      terminalTabSelectionStarted(item.id);
      onSelectSshShell(item.id);
    }
  };

  const tabNavigationContextRef = useRef({
    tabs: visibleTabs,
    selectedId: selectedVisibleTabId,
  });
  tabNavigationContextRef.current = {
    tabs: visibleTabs,
    selectedId: selectedVisibleTabId,
  };
  const chooseTabRef = useRef(chooseVisibleTab);
  chooseTabRef.current = chooseVisibleTab;

  const handleVolumeKey = (key: TerminalVolumeKey) => {
    if (!visible) return;
    const configured =
      key === 'up'
        ? terminalPreferences.volumeUpAction
        : terminalPreferences.volumeDownAction;
    const action = resolveTerminalVolumeKeyAction(configured, key);
    if (action?.type !== 'terminal-tab') return;
    const context = tabNavigationContextRef.current;
    const currentIndex = context.tabs.findIndex(
      item => item.id === context.selectedId,
    );
    const targetTab = context.tabs[currentIndex + action.direction];
    if (targetTab) chooseTabRef.current(targetTab);
  };
  const volumeKeyHandlerRef = useRef(handleVolumeKey);
  volumeKeyHandlerRef.current = handleVolumeKey;

  useEffect(() => {
    const subscription = addTerminalVolumeKeyListener(key => volumeKeyHandlerRef.current(key));
    return () => subscription.remove();
  }, []);

  const choosePane = (pane: PaneInfo) => {
    terminalTabSelectionStarted(pane.terminal_id);
    onActivateTerminal(pane);
    if (!client) return;
    reportBackgroundFailure(
      client.native.requestHerdrApi({
          method: 'pane.focus',
          params: { pane_id: pane.pane_id },
        }).catch(showHerdrError),
      'session-pane-focus',
    );
  };

  const create = async () => {
    if (!client || editor.mode === null) return;
    if (mutationInFlight.current) return;
    let succeeded = true;
    if (editorMode === 'ssh-tab') {
      succeeded = await run(() => onOpenSshShell(name));
    } else if (editor.mode === 'rename-ssh-tab') {
      succeeded = await run(() =>
        onRenameSshShell(editor.terminalId, name.trim() || t('terminal.sshShell')),
      );
    } else if (editorMode === 'rename-tab' && selectedTab) {
      succeeded = await run(() =>
        client.native.requestHerdrApi({
          method: 'tab.rename',
          params: { tab_id: selectedTab.tab_id, label: name },
        }),
      );
    } else if (editor.mode === 'rename-pane') {
      succeeded = await run(() =>
        client.native.requestHerdrApi({
          method: 'pane.rename',
          params: { pane_id: editor.paneId, label: name.trim() || null },
        }),
      );
    } else if (workspace) {
      pendingFocus.current = null;
      succeeded = await run(async () => {
        const created = await withAppPerformanceTrace('Whip Herdr tab create RPC', () => client.native.requestHerdrApi({
          method: 'tab.create',
          params: {
            workspace_id: workspace.workspace_id,
            label: name.trim() || null,
            focus: true,
          },
        }));
        if (created.type !== 'tab_created') {
          throw new Error(`Unexpected tab.create result: ${created.type}`);
        }
        setPendingCreatedSelection(created);
        pendingPaneFocus.current = created.root_pane.pane_id;
        activateCreatedTabLocally(created, {
          select: (selectedWorkspaceId, createdTabId) => {
            setWorkspaceId(selectedWorkspaceId);
            setTabId(createdTabId);
          },
          terminalSelectionStarted: terminalTabSelectionStarted,
          activateTerminal: onActivateTerminal,
        });
      });
    }
    if (!succeeded) pendingFocus.current = null;
    dispatchEditor({ type: 'closed' });
  };

  const openRenameTab = (item: TabInfo | undefined = selectedTab) => {
    if (!item) return;
    if (item.tab_id !== selectedTab?.tab_id) chooseTab(item);
    dispatchEditor({ type: 'opened', target: { mode: 'rename-tab' }, name: item.label });
  };

  const openRenameSshTab = (item: TerminalTab) => {
    chooseVisibleTab(item);
    dispatchEditor({ type: 'opened', target: { mode: 'rename-ssh-tab', terminalId: item.id }, name: item.label });
  };

  const closeTab = async (item: TabInfo | undefined = selectedTab) => {
    if (!client) return;
    if (!item) return;
    // Herdr focuses a surviving tab after closing the current one.
    pendingPaneFocus.current = null;
    pendingFocus.current = { previousId: item.tab_id };
    if (
      !(await run(() =>
        client.native.requestHerdrApi({
          method: 'tab.close',
          params: { tab_id: item.tab_id },
        }),
      ))
    ) {
      pendingFocus.current = null;
    } else if (pendingCreatedSelection?.tab.tab_id === item.tab_id) {
      setPendingCreatedSelection(null);
    }
  };

  const openRenamePane = (pane: PaneInfo) => {
    if (pane.pane_id !== selectedPane?.pane_id) choosePane(pane);
    dispatchEditor({ type: 'opened', target: { mode: 'rename-pane', paneId: pane.pane_id }, name: pane.label || '' });
  };

  const closePane = async (pane: PaneInfo) => {
    if (!client) return;
    if (editor.mode === 'rename-pane' && editor.paneId === pane.pane_id) {
      dispatchEditor({ type: 'closed' });
    }
    await run(() =>
      client.native.requestHerdrApi({
        method: 'pane.close',
        params: { pane_id: pane.pane_id },
      }),
    );
  };

  const closeEditor = () => {
    dispatchEditor({ type: 'closed' });
  };

  const openFileManager = () => {
    if (activeTerminalSession) onOpenFiles(activeTerminalSession.terminalId);
  };

  const openChatFile = (target: TranscriptFileLinkTarget) => {
    if (!activeTerminalSession || !activePane) return;
    const activeWorkspace = snapshot.workspaces.find(
      item => item.workspace_id === activePane.workspace_id,
    );
    const directory =
      activeChatView?.state.transcript.info?.directory ||
      activePane.foreground_cwd ||
      activePane.cwd ||
      activeWorkspace?.worktree?.checkout_path;
    onOpenFiles(activeTerminalSession.terminalId, {
      ...target,
      path: resolveTranscriptFilePath(target.path, directory || undefined),
    });
  };

  const openAttachments = (blurTarget?: RefObject<ViewInstance | null>) => {
    if (activeTarget?.session.status !== 'connected') return;
    setAttachmentTarget(activeTarget);
    setAttachmentBlurTarget(blurTarget);
    setAttachmentsOpen(true);
  };

  const beginAttachmentUpload = (target: TerminalRenderTarget, filename: string | undefined, cancel: () => void) => {
    const toComposer = composerStore.snapshot(target.key).composeOpen;
    const id = composerStore.beginImagePaste(target.key, cancel, filename);
    return {
      onProgress: (progress: RuntimeTransferProgress) => composerStore.updateUploadProgress(target.key, id, progress),
      finish: (attachment?: UploadedAttachment) => {
        if (toComposer || !composerStore.snapshot(target.key).imagePastes.has(id)) {
          composerStore.finishImagePaste(target.key, id, attachment);
          return;
        }
        composerStore.finishImagePaste(target.key, id);
        if (!attachment) return;
        const request = {
          id: ++pasteSequence.current, hostSessionId: target.hostSessionId,
          terminalId: target.session.terminalId, text: `${attachment.remotePath} `,
        };
        attachment.dispose('sent');
        setPendingPastes(current => [...current, request]);
      },
    };
  };

  const closeActiveChat = useCallback(() => {
    if (activeTerminalSession) onTerminalChatSelect(hostSessionId, activeTerminalSession.terminalId, false);
    if (savedChatOpen) {
      dispatchSavedChat({ type: 'closed' });
      savedChatGeneration.current += 1;
      liveChatResumeRef.current = null;
      cancelChatOpen();
      return;
    }
    const terminalId = activeTerminalSession?.terminalId;
    if (!terminalId) return;
    cancelChatOpen();
    if (!activeTarget) return;
    updateChatRestoreIntent(activeTarget.key);
    setChatViews(current => {
      const view = current.get(activeTarget.key);
      if (!view) return current;
      return new Map(current).set(activeTarget.key, {
        ...view, presentation: closeChatPresentation(view.presentation),
      });
    });
  }, [activeTerminalSession, activeTarget, cancelChatOpen, hostSessionId, onTerminalChatSelect, savedChatOpen, updateChatRestoreIntent]);

  const openAgentChat = () => {
    recordAgentChatDiagnostic('chat-open-pressed', {
      terminalId: activeTerminalSession?.terminalId,
      bindingToken: activeChatView?.binding.bindingToken,
    });
    if (!client) return openSavedChat();
    if (activeChatView && chatPresentationRequested(activeChatView.presentation)) return;
    if (activeTarget && activeChatView) {
      try {
        const projection = agentTranscriptService.reconcile(
          activeTarget.hostSessionId, activeTarget.session.terminalId, activeTarget.client.native,
        );
        if (projection.type === 'bound' && agentTranscriptReadiness(projection.state) !== 'failed') {
          const generation = nextChatPresentationGeneration();
          const presentation = requestChatPresentation(
            projection.binding.bindingToken === activeChatView.binding.bindingToken
              ? updateChatTranscriptReadiness(
                  activeChatView.presentation,
                  agentTranscriptReadiness(projection.state),
                  generation,
                )
              : dormantChatPresentation(),
            agentTranscriptReadiness(projection.state),
            generation,
          );
          setChatViews(current => new Map(current).set(activeTarget.key, {
            binding: projection.binding, state: projection.state, presentation,
          }));
          onTerminalChatSelect(hostSessionId, activeTarget.session.terminalId, true);
          return;
        }
      } catch (error) {
        recordAgentChatDiagnostic('warm-binding-unavailable', { error: String(error) });
      }
    }
    return chatOpen.open();
  };

  return (
    <SessionExitGesture
      enabled={visible && attentionVisible && appActive && !browserUrl &&
        !attachmentsOpen && !linksOpen && editorMode === null && !chatOpen.notice && !visibleAppAlert}
      onExit={onExit}
      accessibilityElementsHidden={!visible}
      importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}
      pointerEvents={visible ? 'auto' : 'none'}
      style={
        !visible && terminalPreferences.fullscreen && safeAreaInsets.top > 0
          ? { bottom: -safeAreaInsets.top }
          : undefined
      }
      className={cn(
        'flex-1 bg-terminal-canvas',
        !visible && 'absolute inset-0 opacity-0',
      )}
    >
      <TerminalBackground preferences={terminalPreferences} />
      <View
        pointerEvents="box-none"
        className="absolute inset-x-0 z-30"
        style={{ bottom: terminalControlBarHeight }}
      >
        <SessionChromeRow
          keyboardHeight={keyboardHeight}
          bottomSafeAreaInset={safeAreaInsets.bottom}
          className="h-[55px] flex-row border-b border-border bg-transparent"
        >
          <Button
            accessibilityLabel={t('session.backToHerd')}
            className={cn(
              'h-[55px] items-center justify-center rounded-none px-0 py-0',
              Platform.OS === 'ios' ? 'w-14' : 'w-[42px]',
            )}
            size="content"
            variant="ghost"
            onPress={hapticPress(onExit)}
          >
            <ChevronLeft
              size={Platform.OS === 'ios' ? 23 : 21}
              color={colors.text}
            />
          </Button>
          <ScreenUpdates active={visible} holdContent={deferRefresh}>{() => <TerminalTabRail
            tabs={visibleTabs}
            selectedTabId={selectedVisibleTabId}
            readOnly={!client}
            busy={busy}
            onSelect={chooseVisibleTab}
            onNew={() => dispatchEditor({ type: 'opened', target: { mode: sshTabsVisible ? 'ssh-tab' : 'tab' } })}
            onRenameTab={openRenameTab}
            onRenameSshTab={openRenameSshTab}
            onCloseTab={closeTab}
            onCloseTerminal={onCloseTerminal}
          />}</ScreenUpdates>
          {browserRuntimeIdRef.current && (
            <OpenBrowserButton
              disabled={!client}
              runtimeId={browserRuntimeIdRef.current}
              paneId={activePane?.pane_id}
            />
          )}
        </SessionChromeRow>

        <ResourceEditorSheet
          busy={busy}
          context={editorContext}
          icon={SquareTerminal}
          onClose={closeEditor}
          onSave={create}
          title={editorTitle}
          visible={editorMode !== null}
        >
          <ResourceEditorField
            label={
              editorMode === 'rename-pane' ? t('pane.label') : t('herd.tabName')
            }
          >
            <Input
              accessibilityLabel={
                editorMode === 'rename-pane'
                  ? t('pane.label')
                  : t('herd.tabName')
              }
              autoFocus
              autoCorrect={false}
              editable={!busy}
              returnKeyType="done"
              selectTextOnFocus={editorMode?.startsWith('rename')}
              value={name}
              onChangeText={value => dispatchEditor({ type: 'name-changed', name: value })}
              onSubmitEditing={() => {
                reportBackgroundFailure(create(), 'session-resource-create');
              }}
              placeholder={
                editorMode === 'ssh-tab'
                  ? t('terminal.sshShell')
                  : editorMode === 'tab'
                  ? t('herd.tabNamePlaceholder')
                  : t('herd.labelOptional')
              }
              placeholderTextColor={colors.textTertiary}
            />
          </ResourceEditorField>
        </ResourceEditorSheet>

        {!sshTabsVisible && selectedTab && panes.length > 1 && (
          <SessionChromeRow
            keyboardHeight={keyboardHeight}
            bottomSafeAreaInset={safeAreaInsets.bottom}
            className="h-11 flex-row border-b border-border bg-transparent">
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerClassName="items-center px-1.5 gap-[5px]"
            >
              {panes.map(pane => {
                const active = pane.terminal_id === selectedPane?.terminal_id;
                const label =
                  pane.label || pane.display_agent || pane.agent || 'shell';
                return (
                  <View
                    key={pane.pane_id}
                    className="h-11 max-w-[174px] flex-row items-center overflow-hidden rounded-full border"
                    style={sessionTabGlassStyle(active, colors)}
                  >
                    <Button
                      accessibilityLabel={t('session.openPane', {
                        pane: label,
                      })}
                      className="h-11 min-w-0 flex-shrink justify-start gap-1.5 rounded-none px-2 py-0"
                      variant="ghost"
                      onPress={hapticPress(() => choosePane(pane))}
                      onLongPress={client ? hapticPress(() => openRenamePane(pane)) : undefined}
                    >
                      <View
                        className="size-[5px] rounded-full"
                        style={{
                          backgroundColor: statusColor(
                            pane.agent_status,
                            colors,
                          ),
                        }}
                      />
                      <Text
                        numberOfLines={1}
                        className={cn(
                          'max-w-[112px] pb-0.5 text-[11px] font-semibold leading-[18px] text-muted-foreground',
                          active && 'text-primary-foreground',
                        )}
                      >
                        {label}
                      </Text>
                    </Button>
                    <Button
                      accessibilityLabel={t('session.closePane', {
                        pane: label,
                      })}
                      className="size-11 rounded-none px-0"
                      disabled={!client || busy}
                      variant="ghost"
                      onPress={hapticPress(() => closePane(pane))}
                    >
                      <X
                        size={13}
                        color={active ? colors.onPrimary : colors.textSecondary}
                      />
                    </Button>
                  </View>
                );
              })}
            </ScrollView>
          </SessionChromeRow>
        )}
      </View>

      <View
        className="relative flex-1 overflow-hidden bg-transparent"
        onTouchStart={() => registerInteraction()}
      >
        <View pointerEvents="box-none" className="absolute inset-0">
          <TerminalScreen
            onResidencyEnd={onTerminalResidencyEnd}
            activeTarget={activeTarget}
            targets={terminalTargets}
            compact
            sessionChromeInset={sessionChromeInset}
            onControlBarHeightChange={setTerminalControlBarHeight}
            latencyMs={latencyMs}
            latencyWarningActive={latencyWarningActive}
            visible={visible && (Boolean(activeTarget) || !client)}
            retainCanvas={retainCanvas}
            deferPrewarm={deferRefresh}
            preferences={terminalPreferences}
            controlUsage={terminalControlUsage}
            historyEntries={terminalHistory}
            composerStore={composerStore}
            composerDraftRequest={composerDraftRequest}
            onComposerDraftConsumed={onComposerDraftConsumed}
            linkScanRequest={linkScanRequest}
            pasteRequest={pendingPastes.find(request => request.hostSessionId === hostSessionId &&
              request.terminalId === activeTerminalSession?.terminalId)}
            onPasteConsumed={consumePaste}
            onRequestAttachment={openAttachments}
            onRequestFiles={openFileManager}
            onRequestGithub={github.repository ? () => {
              if (github.repository) {
                Linking.openURL(github.repository.url).catch(error => {
                  showAppAlert(t('terminal.linkOpenFailed'), error);
                });
              }
            } : undefined}
            onRequestLinks={scanTerminalLinks}
            chatControl={
              activeChatControl
                ? {
                    accessibilityLabel: activeChatControl.loading
                      ? chatOpen.installing
                        ? `Installing ${chatAgentDisplayName(activeChatControl.agent)} integration`
                        : `Preparing ${
                            chatAgentDisplayName(activeChatControl.agent)
                          } Chat`
                      : chatVisible
                      ? 'Open Terminal view'
                      : `Open ${
                          chatAgentDisplayName(activeChatControl.agent)
                        } Chat view`,
                    active: chatVisible,
                    disabled: activeChatControl.disabled,
                    loading: activeChatControl.loading,
                    onPress: hapticPress(
                      chatVisible ? closeActiveChat : openAgentChat,
                    ),
                  }
                : undefined
            }
            chatViewEnabled={chatVisible}
            composerAgent={savedChatOpen ? activeSavedChat?.agent : liveVoiceChatAgent}
            voiceChatTarget={!savedChatOpen && liveVoiceChatAgent && activePane && activeTarget && viewedNative && activeTarget.session.kind !== 'ssh' &&
              (!activeChatView || agentTranscriptReadiness(activeChatView.state) !== 'failed')
              ? {
                  agent: liveVoiceChatAgent,
                  bindingToken: activeChatView?.binding.bindingToken,
                  localSource: {
                    runtimeId: viewedNative.runtimeId,
                    incarnation: BigInt(viewedNative.runtimeIncarnation),
                    terminalId: activeTarget.session.terminalId,
                    paneId: activePane.pane_id,
                    agent: liveVoiceChatAgent,
                    queue: composerStore.voiceSubmissions,
                    targetKey: activeTarget.key,
                  },
                  hostId: hostSessionId,
                  paneId: activePane.pane_id,
                  tabId: activePane.tab_id,
                  label: chatAgentDisplayName(liveVoiceChatAgent),
                }
              : !savedChatOpen && !liveVoiceChatAgent && terminalVoiceAvailable && viewedNative && activeTarget?.session.status === 'connected'
                ? {
                    hostId: hostSessionId,
                    paneId: activePane?.pane_id ?? activeTarget.session.terminalId,
                    tabId: activePane?.tab_id ?? activeTarget.session.terminalId,
                    label: activeTarget.session.title || t('terminal.sshShell'),
                    terminal: {
                      runtimeId: viewedNative.runtimeId,
                      runtimeIncarnation: viewedNative.runtimeIncarnation,
                      connectionGeneration: viewedNative.hostState().connectionGeneration,
                      terminalId: activeTarget.session.terminalId,
                      paneId: activeTarget.session.kind === 'ssh' ? undefined : activePane?.pane_id,
                    },
                  }
                : undefined}
            voiceContext={chatVisible && voiceChatState && voiceChatKey
              ? {
                  key: `${savedChatOpen ? 'saved' : 'live'}:${voiceChatKey}`,
                  messages: voiceChatState.transcript.messages,
                }
              : undefined}
            renderViewportOverlay={
              savedChatOpen
                ? (insets, latestButtonBottom, search, animatedBottomInset) => (
                    <View className={cn('absolute inset-0', appGlassBackgroundClassName(appGlassEnabled))}>
                      {activeSavedChat ? (
                        <AgentChatView
                          state={activeSavedChat.state}
                          active={visible && appActive}
                          visible={visible}
                          savedSearchNamespace={hostSessionId}
                          readAloud={chatReadAloud}
                          imageClient={client ?? undefined}
                          agent={activeSavedChat.agent}
                          agentStatus="idle"
                          contentInsets={insets}
                          animatedBottomInset={animatedBottomInset}
                          latestButtonBottom={latestButtonBottom}
                          searchOpen={search.open}
                          onCloseSearch={search.onClose}
                          onOpenFile={() => dispatchSavedChat({ type: 'failed', error: t('savedChats.filesUnavailable') })}
                          onOpenWebLink={handleOpenWebLink}
                        />
                      ) : savedChatLoading ? (
                        <ActivityIndicator className="mt-10" />
                      ) : (
                        <Text className="px-5 py-5 text-sm text-muted-foreground">{savedChatError || t('cachedHost.empty')}</Text>
                      )}
                    </View>
                  )
                : mountedChatViews.length
                ? (insets, latestButtonBottom, search, animatedBottomInset) =>
                    mountedChatViews.map(
                      ({ key, view: chatView, identity }) => {
                        const selected = key === activeTarget?.key;
                        const active = key === activeChatKey;
                        const prewarm = appActive && attentionKeys.has(key);
                        const presented = selected && chatPresentationVisible(chatView.presentation);
                        const shown = visible && presented;
                        const terminalId = chatView.binding.terminalId;
                        const chatTarget = chatTargets.find(target => target.key === key);
                        const chatClient = chatTarget?.client;
                        return (
                          <View
                            key={identity}
                            // Visibility must update even while retained content is paused.
                            // Keep its native parent stable across show/hide transitions.
                            collapsable={false}
                            testID="agent-chat-layer"
                            className="absolute inset-0"
                            style={{ opacity: presented && (visible || retainCanvas) ? 1 : 0 }}
                            pointerEvents={shown ? 'auto' : 'none'}
                            accessibilityElementsHidden={!shown}
                            importantForAccessibility={shown ? 'auto' : 'no-hide-descendants'}
                          >
                            <ChatComposerSelectionScope enabled={visible && selected && chatPresentationRequested(chatView.presentation)}>
                              <ScreenUpdates active={active} holdContent={shown && revealRetainedChat} updateKey={prewarm ? chatView.state : undefined}>
                                {() => (
                                  <AgentChatView
                                    key={[
                                      chatView.binding.bindingToken,
                                      chatView.presentation.generation,
                                    ].join(':')}
                                    state={chatView.state}
                                    searchRuntime={chatClient?.activeNative ?? undefined}
                                    searchKey={chatView.binding.transcriptKey}
                                    readAloud={visible && selected ? chatReadAloud : undefined}
                                    imageClient={chatClient}
                                    active={active}
                                    prewarm={prewarm}
                                    retainContent={retainCanvas && presented}
                                    visible={visible && selected && chatPresentationRequested(chatView.presentation)}
                                    savedViewport={viewportRetention.snapshots.get(
                                      identity,
                                    )}
                                    onSaveViewport={state =>
                                      viewportRetention.snapshots.set(
                                        identity,
                                        state,
                                      )
                                    }
                                    agent={chatView.binding.agent}
                                    agentStatus={
                                      selected && activePane
                                        ? activePane.agent_status
                                        : chatTarget?.agentStatus ?? 'idle'
                                    }
                                    contentInsets={insets}
                                    animatedBottomInset={animatedBottomInset}
                                    latestButtonBottom={latestButtonBottom}
                                    searchOpen={search.open}
                                    onCloseSearch={search.onClose}
                                    onOpenFile={openChatFile}
                                    onOpenWebLink={handleOpenWebLink}
                                    onInitialViewportReady={() => {
                                      const generation =
                                        chatView.presentation.generation;
                                      recordAgentChatDiagnostic(
                                        'initial-viewport-callback-received',
                                        {
                                          activeTerminalId:
                                            activeTerminalIdRef.current,
                                          bindingToken: agentChatDiagnosticToken(
                                            chatView.binding.bindingToken,
                                          ),
                                          generation,
                                          terminalId,
                                        },
                                      );
                                      setChatViews(current => {
                                        const view = current.get(key);
                                        if (
                                          view?.binding.bindingToken !==
                                            chatView.binding.bindingToken ||
                                          agentTranscriptReadiness(view.state) !==
                                            'usable'
                                        ) {
                                          recordAgentChatDiagnostic(
                                            'initial-viewport-callback-rejected',
                                            {
                                              reason:
                                                'binding-or-readiness-changed',
                                              terminalId,
                                            },
                                          );
                                          return current;
                                        }
                                        const presentation = revealPreparedChat(
                                          view.presentation,
                                          generation,
                                        );
                                        if (presentation === view.presentation)
                                          return current;
                                        recordAgentChatDiagnostic(
                                          'chat-open-visible',
                                          {
                                            bindingToken:
                                              agentChatDiagnosticToken(
                                                view.binding.bindingToken,
                                              ),
                                            generation,
                                            terminalId,
                                          },
                                        );
                                        const next = new Map(current);
                                        next.set(key, { ...view, presentation });
                                        return next;
                                      });
                                    }}
                                  />
                                )}
                              </ScreenUpdates>
                            </ChatComposerSelectionScope>
                          </View>
                        );
                      },
                    )
                : undefined
            }
            viewportOverlayBackground={
              chatVisible && appGlassEnabled ? (
                savedChatOpen ? <FrostedAppBackground
                  uri={appBackgroundImageUri}
                  dimming={appBackgroundDimming}
                /> : <AppBackground
                  uri={appBackgroundImageUri}
                  dimming={appBackgroundDimming}
                />
              ) : undefined
            }
            onOpenLink={handleOpenWebLink}
            onLinksScanned={links => {
              setTerminalLinks(links);
              setLinksBusy(false);
            }}
            onControlUse={onTerminalControlUse}
            onHistoryEntry={onTerminalHistoryEntry}
            onInteraction={registerInteraction}
            onFontSizeChange={(target, fontSize) => {
              onTerminalFontSizeChange(
                target.hostSessionId,
                target.session.terminalId,
                fontSize,
              );
            }}
            onClose={() => {
              if (activeTerminalSession)
                onCloseTerminal(activeTerminalSession.terminalId);
            }}
            onStatus={(target, status, error, reconnectAttempt) => {
              onTerminalStatus(
                target.hostSessionId,
                target.session.terminalId,
                status,
                error,
                reconnectAttempt,
              );
            }}
          />
        </View>
        {!activeTarget && !snapshot.server.running && (
          <View className="flex-1 items-center justify-center p-[30px]">
            <Text className="font-black text-terminal-text">
              {t('session.serverUnavailable')}
            </Text>
            <Text className="mt-2 text-center text-terminal-muted">
              {t('session.serverUnavailableCopy')}
            </Text>
            <Button
              className="mt-5 rounded-full px-5"
              variant="secondary"
              onPress={hapticPress(onExit)}
            >
              <Text>{t('session.backToHerd')}</Text>
            </Button>
          </View>
        )}
        {!activeTarget && snapshot.server.running && !selectedTab && (
          <View className="flex-1 items-center justify-center p-[30px]">
            <Text className="font-black text-terminal-text">
              {workspace
                ? t('session.emptyWorkspace')
                : t('session.noWorkspaces')}
            </Text>
            <Text className="mt-2 text-center text-terminal-muted">
              {workspace
                ? t('session.createTab')
                : t('session.createWorkspace')}
            </Text>
          </View>
        )}
        {!activeTarget &&
          snapshot.server.running &&
          selectedTab &&
          panes.length === 0 && (
            <View className="flex-1 items-center justify-center p-[30px]">
              <Text className="font-black text-terminal-text">
                {t('session.emptyTab')}
              </Text>
              <Text className="mt-2 text-center text-terminal-muted">
                {t('session.emptyTabCopy')}
              </Text>
            </View>
          )}
        {clientRuntime && attachmentTarget && <AttachmentPasteSheet
          key={JSON.stringify([hostSessionId, clientRuntime.runtimeId, clientRuntime.runtimeIncarnation])}
          runtime={clientRuntime}
          visible={attachmentsOpen}
          blurTarget={attachmentBlurTarget}
          onClose={() => setAttachmentsOpen(false)}
          onUploadStart={(filename, cancel) => beginAttachmentUpload(attachmentTarget, filename, cancel)}
        />}
        <AgentIntegrationInstallSheet
          integration={chatOpen.notice?.type === 'integration' ? chatOpen.notice.integration : null}
          onCancel={chatOpen.dismissNotice}
          onInstall={chatOpen.install}
        />
        <AgentIdentityWarningSheet
          warning={chatOpen.notice?.type === 'identity' ? chatOpen.notice : null}
          onClose={chatOpen.dismissNotice}
        />
        <Modal
          {...appGlassModalPresentation(appGlassEnabled, Platform.OS)}
          animationType="slide"
          onRequestClose={browserUrl ? leaveBrowser : dismissLinks}
          statusBarTranslucent
          visible={linksOpen}
        >
          <EdgeBackGesture
            style={{ flex: 1 }}
            enabled={visible && attentionVisible && appActive && linksOpen}
            preferWebHistory
            onBack={browserUrl ? backFromBrowser : dismissLinks}
          >
          <GlassSurface
            {...APP_FROSTED_GLASS_SURFACE_PROPS}
            className="flex-1"
            fallbackClassName="bg-background"
            style={{
              paddingTop: safeAreaInsets.top,
              paddingBottom: safeAreaInsets.bottom,
            }}
          >
            {browserUrl ? (
              <>
                <View className={cn('h-12 flex-row items-center border-b border-border', appGlassBackgroundClassName(appGlassEnabled))}>
                  <Button
                    accessibilityLabel={t('terminal.browserBack')}
                    className="h-12 w-12 rounded-none px-0"
                    variant="ghost"
                    onPress={backFromBrowser}
                  >
                    <ChevronLeft size={21} color={colors.text} />
                  </Button>
                  <View className="min-w-0 flex-1 px-1">
                    <Text
                      numberOfLines={1}
                      className="text-[11px] font-semibold text-foreground"
                    >
                      {terminalWebLinkTarget(browserDisplayUrl).hostname}
                    </Text>
                    <Text
                      numberOfLines={1}
                      className="font-mono text-[8px] text-muted-foreground"
                    >
                      {browserDisplayUrl}
                    </Text>
                  </View>
                  <Button
                    accessibilityLabel={t('terminal.closeBrowser')}
                    className="h-12 w-12 rounded-none px-0"
                    variant="ghost"
                    onPress={dismissLinks}
                  >
                    <X size={19} color={colors.text} />
                  </Button>
                </View>
                <View className="relative flex-1 bg-white">
                  <WebView
                    ref={value => {
                      browserWebView.current = value;
                    }}
                    source={{ uri: browserUrl }}
                    allowsBackForwardNavigationGestures
                    javaScriptEnabled
                    onLoadStart={() => setBrowserLoading(true)}
                    onLoadEnd={() => setBrowserLoading(false)}
                    onNavigationStateChange={state =>
                      setBrowserCanGoBack(state.canGoBack)
                    }
                    style={BROWSER_WEBVIEW_STYLE}
                  />
                  {browserLoading && (
                    <View
                      pointerEvents="none"
                      className="absolute inset-x-0 top-0 items-center py-2"
                    >
                      <ActivityIndicator color={colors.primary} />
                    </View>
                  )}
                </View>
              </>
            ) : (
              <>
                <View className="h-14 flex-row items-center border-b border-border px-4">
                  <View className="min-w-0 flex-1">
                    <Text className="text-[17px] font-bold text-foreground">
                      {t('terminal.linksTitle')}
                    </Text>
                    <Text className="text-[8px] uppercase tracking-[1px] text-muted-foreground">
                      {t('terminal.linksLatestFirst')}
                    </Text>
                  </View>
                  <Button
                    accessibilityLabel={t('terminal.closeLinks')}
                    className="size-11 rounded-full px-0"
                    variant="ghost"
                    onPress={dismissLinks}
                  >
                    <X size={19} color={colors.text} />
                  </Button>
                </View>
                {clientRuntime && (
                  <View className="border-b border-border px-4 py-3">
                    <BrowserTunnelingSetting runtimeId={clientRuntime.runtimeId} />
                  </View>
                )}
                {client && supportsBrowserControl() && (
                  <View className="border-b border-border px-4 py-3">
                    <Button
                      accessibilityLabel={t('terminal.openBrowser')}
                      variant="secondary"
                      onPress={async () => {
                        try {
                          await openNativeBrowser();
                        } catch (reason) {
                          setLinksError(reason instanceof Error ? reason.message : 'Could not open browser.');
                        }
                      }}
                    >
                      <Text>{t('terminal.openBrowser')}</Text>
                    </Button>
                  </View>
                )}
                {linksBusy ? (
                  <View className="flex-1 items-center justify-center gap-3 p-8">
                    <ActivityIndicator color={colors.primary} />
                    <Text className="text-[12px] text-muted-foreground">
                      {t('terminal.scanningLinks')}
                    </Text>
                  </View>
                ) : linksError ? (
                  <View className="flex-1 items-center justify-center p-8">
                    <Text className="text-center text-[13px] font-semibold text-destructive">
                      {t('terminal.linkOpenFailed')}
                    </Text>
                    <Text className="mt-2 text-center text-[9px] text-muted-foreground">
                      {linksError}
                    </Text>
                  </View>
                ) : terminalLinks.length ? (
                  <ScrollView
                    className="flex-1"
                    contentContainerClassName="px-4 py-2"
                  >
                    {terminalLinks.map((link, index) => {
                      const target = terminalWebLinkTarget(link);
                      return (
                        <Button
                          key={`${link}-${index}`}
                          className="h-auto min-h-[66px] flex-row justify-start gap-3 rounded-none border-b border-border px-0 py-3"
                          variant="ghost"
                          onPress={() => handleOpenWebLink(link)}
                        >
                          <View className="size-9 items-center justify-center rounded-full bg-muted">
                            <Globe2 size={17} color={colors.text} />
                          </View>
                          <View className="min-w-0 flex-1 items-start">
                            <View className="flex-row items-center gap-2">
                              <Text
                                numberOfLines={1}
                                className="max-w-[220px] text-[12px] font-bold text-foreground"
                              >
                                {target.hostname}
                              </Text>
                            </View>
                            <Text
                              numberOfLines={2}
                              className="mt-1 text-left font-mono text-[9px] leading-[13px] text-muted-foreground"
                            >
                              {link}
                            </Text>
                          </View>
                        </Button>
                      );
                    })}
                  </ScrollView>
                ) : (
                  <View className="flex-1 items-center justify-center p-8">
                    <Globe2 size={28} color={colors.textSecondary} />
                    <Text className="mt-3 text-[14px] font-semibold text-foreground">
                      {t('terminal.noLinks')}
                    </Text>
                    <Text className="mt-1 text-center text-[11px] text-muted-foreground">
                      {t('terminal.noLinksCopy')}
                    </Text>
                  </View>
                )}
              </>
            )}
          </GlassSurface>
          </EdgeBackGesture>
        </Modal>
      </View>
      <AppAlertPopup
        message={visibleAppAlert?.message}
        title={visibleAppAlert?.title || ''}
        visible={visibleAppAlert !== null}
        onClose={() => { setAppAlert(null); chatOpen.dismissNotice(); }}
      />
    </SessionExitGesture>
  );
}

function SessionChromeRow({ keyboardHeight, bottomSafeAreaInset, className, children }: {
  keyboardHeight: SharedValue<number>;
  bottomSafeAreaInset: number;
  className: string;
  children: ReactNode;
}) {
  const hidden = useDerivedValue(() => terminalKeyboardOffset(keyboardHeight.value, bottomSafeAreaInset) > 0);
  const style = useAnimatedStyle(() => ({ opacity: hidden.value ? 0 : 1 }));
  const animatedProps = useAnimatedProps(() => {
    return {
      pointerEvents: hidden.value ? 'none' as const : 'auto' as const,
      accessibilityElementsHidden: hidden.value,
      importantForAccessibility: hidden.value ? 'no-hide-descendants' as const : 'auto' as const,
    };
  });
  return <Animated.View className={className} style={style} animatedProps={animatedProps}>{children}</Animated.View>;
}
