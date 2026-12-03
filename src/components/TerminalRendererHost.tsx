import { parseTerminalSearchResult, type TerminalSearchResult } from '../lib/terminalSearch';
import {
  forwardRef,
  useCallback,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AppState,
  Platform,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Clipboard from '@react-native-clipboard/clipboard';
import WebView from 'react-native-webview';
import type { WebViewMessageEvent } from 'react-native-webview/lib/WebViewTypes';

import type { TerminalOutput, TerminalProtocolState } from '../lib/terminalBridge';
import { TerminalFrameSequence } from '../lib/terminalFrameSequence';
import type { RuntimeTerminalGeometry as TerminalDimensions, TerminalInputPermitLike } from 'react-native-whip-ssh';
import { arrayBufferToBase64 } from '../lib/base64';
import { agentStatusPriority } from '../lib/agentStatusPriority';
import {
  isOfflineTerminalNavigationInput,
  nativeTerminalInputWrites,
  TerminalRendererContentState,
  terminalScrollbackMode,
  type TerminalRenderTarget,
  type TerminalVisualViewport,
} from '../lib/terminalRenderer';
import { prepareTerminalPaste } from '../lib/terminalPaste';
import { parseTerminalSelection } from '../lib/terminalSelection';
import {
  resumedTerminalScrollOffset,
  type TerminalResumeViewport,
} from '../lib/terminalScroll';
import { terminalSubmissionWrites } from '../lib/terminalSubmission';
import type { TerminalSubmissionPermitLike } from 'react-native-whip-ssh/src/terminalSubmissions';
import { isUnknownRecord, stringArray } from '../lib/unknown';
import {
  terminalRendererEvictionKeys,
  terminalCacheCapacity,
  touchTerminalRendererEntry,
} from '../lib/terminalRendererLru';
import type { TerminalPreferences } from '../services/devicePreferences';
import { TerminalResidencyEndReason, type TerminalResidencyEnd } from '../lib/terminalResidency';
import { bestEffortCleanup, reportBackgroundFailure } from '../services/backgroundOperations';
import type { TerminalAttachmentId } from '../services/TerminalBridgeController';
import { networkErrorMessage, recordNetworkDiagnostic } from '../services/networkDiagnostics';
import { recordTerminalKeyboardDiagnostic } from '../services/terminalKeyboardDiagnostics';
import {
  abandonTerminalInboundTrace,
  abandonTerminalRendererReadinessTrace,
  abandonTerminalResizeTrace,
  beginAppPerformanceTrace,
  beginTerminalColdInputWait,
  beginTerminalInputTrace,
  beginTerminalRendererReadinessTrace,
  beginTerminalResizeTrace,
  endAppPerformanceTrace,
  endTerminalWriteTrace,
  terminalInboundBase64Ended,
  terminalInboundBase64Started,
  terminalInboundFrameVisible,
  terminalInboundRendererReceived,
  terminalInboundDecodeComplete,
  terminalInboundScriptBuildEnded,
  terminalInboundScriptBuildStarted,
  terminalInboundWebViewInjectionEnded,
  terminalInboundWebViewInjectionStarted,
  terminalInboundWebViewReceived,
  terminalInboundXtermWritten,
  terminalFrameReceived,
  terminalFrameRendered,
  terminalRendererBecameReady,
  terminalRendererEntryReached,
  terminalRendererSizeBecameReady,
  terminalResizeFrameReceived,
  terminalResizeFrameRendered,
  terminalResizeRequestHandled,
  terminalResizeRequestReady,
  withTerminalWriteTrace,
  type AppPerformanceTrace,
  type TerminalRendererReadinessTrace,
} from '../services/performanceTrace';
import { IOS_TERMINAL_ASSETS } from '../services/terminalAssets';
import type { TerminalSessionStatus } from '../terminalSessions';
import type { PaneScrollInfo } from '../types';
import {
  NativeTerminalInput,
  type NativeTerminalInputHandle,
  type NativeTerminalInputEvent,
} from './NativeTerminalInput';

const FRAME_CHUNK_SIZE = 16_384;
// Benchmark builds can exercise the existing transport with identical app/native code.
const TERMINAL_BATCH_DELIVERY_ENABLED = process.env.EXPO_PUBLIC_WHIP_TERMINAL_BRIDGE_LEGACY !== '1';
const TERMINAL_NATIVE_DELIVERY_ENABLED = process.env.EXPO_PUBLIC_WHIP_TERMINAL_BRIDGE_JS !== '1';
// Keep the counter across Fast Refresh so old callbacks cannot reuse an identity.
const rendererIdentityState = globalThis as typeof globalThis & { __whipTerminalRendererId?: number };
function createRendererIdentity(): string {
  const identity = (rendererIdentityState.__whipTerminalRendererId ?? 0) + 1;
  rendererIdentityState.__whipTerminalRendererId = identity;
  return `${Date.now().toString(36)}:${identity}`;
}
const TRANSCRIPT_CHUNK_SIZE = 16_384;
const usesNativeTerminalInput = Platform.OS === 'android' || Platform.OS === 'ios';

const DICTATION_CONTEXT_TIMEOUT_MS = 1_000;
const PASTE_ENCODING_TIMEOUT_MS = 5_000;
const WEBVIEW_CONTAINER_STYLE = { backgroundColor: 'transparent' } as const;
const TERMINAL_WEBVIEW_STYLE = { flex: 1, ...WEBVIEW_CONTAINER_STYLE } as const;
const IOS_TERMINAL_ASSET_DIRECTORY = IOS_TERMINAL_ASSETS?.directoryURL || '';
const runtimeProcess: unknown = process;
const TERMINAL_RENDER_DROP_ENABLED = __DEV__
  && isUnknownRecord(runtimeProcess)
  && isUnknownRecord(runtimeProcess.env)
  && runtimeProcess.env.EXPO_PUBLIC_WHIP_TERMINAL_RENDER_DROP === '1';
const TERMINAL_SOURCE = Platform.select({
  android: { uri: 'file:///android_asset/herdr-terminal.html' },
  ios: { uri: IOS_TERMINAL_ASSETS?.indexURL || 'about:blank' },
  default: { uri: 'about:blank' },
});
const DEFAULT_TERMINAL_VISUAL_VIEWPORT: TerminalVisualViewport = {
  insets: { top: 0, bottom: 0 },
  geometryBottomInset: 0,
};

interface TerminalWebMessage extends Record<string, unknown> {
  type: string;
}

function parseTerminalWebMessage(serialized: string): TerminalWebMessage | null {
  try {
    const value: unknown = JSON.parse(serialized);
    if (!isUnknownRecord(value) || typeof value.type !== 'string') return null;
    return { ...value, type: value.type };
  } catch {
    return null;
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function terminalFrameByteLength(frame: TerminalOutput): number {
  if (typeof frame.bytes !== 'string') return frame.bytes.byteLength;
  if (frame.type === 'terminal.frame' && frame.encoding !== 'ansi') return frame.bytes.length;
  const padding = frame.bytes.endsWith('==') ? 2 : frame.bytes.endsWith('=') ? 1 : 0;
  return Math.floor(frame.bytes.length * 3 / 4) - padding;
}

interface WebViewHandle {
  injectJavaScript: (script: string) => void;
  requestFocus: () => void;
}

interface RendererEntry {
  localScrollback?:boolean;
  identity: string;
  deliveryGeneration?: string;
  target: TerminalRenderTarget;
  rendererReady: boolean;
  sizeReady: boolean;
  pendingResize: TerminalDimensions | null;
  controllerAttached: boolean;
  controllerAttachment: Promise<TerminalAttachmentId> | null;
  connecting: boolean;
  pendingFrames: Array<{
    frame: TerminalOutput;
    inputTraceCookie: number | null;
    resizeTraceCookie: number | null;
  }>;
  resetOnNextFrame: boolean;
  contentState: TerminalRendererContentState;
  frameSequence: TerminalFrameSequence;
  repaintRequested: boolean;
  fontPreference: number;
  fontSize: number;
  protocolState: TerminalProtocolState;
  applicationMouseCapture: boolean;
  alternateScreen: boolean;
  applicationCursorKeys: boolean;
  dimensions: TerminalDimensions | null;
  readinessTrace: TerminalRendererReadinessTrace | null;
}

interface TerminalResumeScrollState {
  checkpoint: TerminalResumeViewport;
  connectionSettled: boolean;
  finalResizeSettled: boolean;
  restoring: boolean;
}

export interface TerminalRendererHandle {
  blur: () => void;
  cancelPendingResumeScroll: () => void;
  changeFontSize: (delta: -1 | 1) => void;
  clearSearch: () => void;
  fit: () => void;
  focus: () => void;
  input: (data: string) => boolean;
  paste: (data: string) => void;
  readContext: () => Promise<string>;
  retry: () => void;
  scanLinks: () => void;
  scroll: (direction: 'up' | 'down', lines: number) => void;
  scrollToVisualBottom: () => void;
  search: (query: string, caseSensitive: boolean, regex: boolean, direction: number, selected?: number) => void;
  setKeyboardEnabled: (enabled: boolean) => void;
  setInputModifiers: (active: boolean) => void;
  submitPastes: (
    target: TerminalRenderTarget,
    parts: readonly string[],
    newUserInput?: boolean,
    permit?: TerminalSubmissionPermitLike,
  ) => Promise<void>;
}

interface Props {
  onResidencyEnd?: TerminalResidencyEnd;
  activeTarget: TerminalRenderTarget | null;
  targets: readonly TerminalRenderTarget[];
  visible: boolean;
  /** Whether the terminal itself is exposed, rather than covered by chat. */
  renderingEnabled?: boolean;
  /** Keep the selected canvas painted behind Herd while input and focus are off. */
  retainCanvas?: boolean;
  deferPrewarm?: boolean;
  preferences: TerminalPreferences;
  visualViewport?: TerminalVisualViewport;
  offlineTranscript?: string;
  offlineScroll?: PaneScrollInfo;
  style?: StyleProp<ViewStyle>;
  onReady?: () => void;
  onInput: (target: TerminalRenderTarget, data: string, permit?: TerminalInputPermitLike) => void | Promise<void>;
  onScroll: (target: TerminalRenderTarget, direction: 'up' | 'down', lines: number) => void;
  onScrollActivity?: (target: TerminalRenderTarget, scrolling: boolean) => void;
  onOfflineScroll: (target: TerminalRenderTarget, scroll: PaneScrollInfo) => void;
  onOfflineSnapshot: (targetKey: string, transcript: string) => void;
  onSearchResult: (result: TerminalSearchResult) => void;
  onLinksScanned: (links: string[]) => void;
  onOpenLink: (link: string) => void;
  onPaste: (target: TerminalRenderTarget, text: string) => void;
  onAddToComposer?: (target: TerminalRenderTarget, text: string) => void;
  addToComposerLabel?: string;
  onBufferModeChange: (target: TerminalRenderTarget, alternate: boolean) => void;
  onVisualScrollState: (
    target: TerminalRenderTarget,
    atVisualBottom: boolean,
  ) => void;
  onCursorGeometry?: (
    target: TerminalRenderTarget,
    bottom: number | null,
    viewportHeight: number,
  ) => void;
  onProtocolStateChange: (target: TerminalRenderTarget, state: TerminalProtocolState) => void;
  onTitleChange: (target: TerminalRenderTarget, title: string) => void;
  onFontSizeChange: (target: TerminalRenderTarget, fontSize: number) => void;
  onStatus: (
    target: TerminalRenderTarget,
    status: TerminalSessionStatus,
    error?: string,
    reconnectAttempt?: number,
  ) => void;
  onError: (target: TerminalRenderTarget, error: string) => void;
}

export const TerminalRendererHost = forwardRef<TerminalRendererHandle, Props>(function TerminalRendererHostComponent({
  onResidencyEnd,
  activeTarget,
  targets,
  visible,
  renderingEnabled = visible,
  retainCanvas = false,
  deferPrewarm = false,
  preferences,
  visualViewport = DEFAULT_TERMINAL_VISUAL_VIEWPORT,
  offlineTranscript = '',
  offlineScroll,
  style,
  onReady,
  onInput,
  onScroll,
  onScrollActivity,
  onOfflineScroll,
  onOfflineSnapshot,
  onSearchResult,
  onLinksScanned,
  onOpenLink,
  onPaste,
  onAddToComposer,
  addToComposerLabel,
  onBufferModeChange,
  onVisualScrollState,
  onCursorGeometry,
  onProtocolStateChange,
  onTitleChange,
  onFontSizeChange,
  onStatus,
  onError,
}, forwardedRef) {
  const webView = useRef<WebViewHandle | null>(null);
  const [webViewGeneration, setWebViewGeneration] = useState(0);
  const currentWebViewGeneration = useRef(0);
  const nativeInput = useRef<NativeTerminalInputHandle | null>(null);
  const [rendererEpoch, setRendererEpoch] = useState(0);
  const nativeBinding = useMemo(createRendererIdentity, [activeTarget?.key, activeTarget?.client, activeTarget?.session.status, rendererEpoch]);
  const nativeBindingRef = useRef(nativeBinding);
  const nativeCommands = useRef(new Map<number, {
    binding: string;
    run: () => void;
    reject: (reason: Error) => void;
  }>());
  const nativeCommandSequence = useRef(0);
  const keyboardEnabled = useRef(false);
  const inputFocused = useRef(false);
  const inputPresentation = useRef({ key: activeTarget?.key, visible, renderingEnabled });
  const hostReady = useRef(false);
  const entries = useRef(new Map<string, RendererEntry>());
  const resumeScrolls = useRef(new Map<string, TerminalResumeScrollState>());
  const knownTargets = useRef(new Map<string, TerminalRenderTarget>());
  const activeKey = useRef<string | null>(null);
  const appState = useRef(AppState.currentState);
  const offlineTranscriptRef = useRef(offlineTranscript);
  const offlineScrollRef = useRef(offlineScroll);
  const visualViewportRef = useRef(visualViewport);
  const previousFontPreference = useRef(preferences.fontSize);
  const serializationTraces = useRef(new Map<string, AppPerformanceTrace>());
  const contextRequests = useRef(new Map<number, { key: string; complete: (text: string) => void }>());
  const contextSequence = useRef(0);
  const pasteRequests = useRef(new Map<number, {
    entry: RendererEntry;
    identity: string;
    complete: (parts: string[] | null) => void;
  }>());
  const pasteSequence = useRef(0);
  const nativeFrameTraces = useRef(new Map<string, { input: number | null; resize: number | null }>());
  activeKey.current = activeTarget?.key || null;
  nativeBindingRef.current = nativeBinding;
  offlineTranscriptRef.current = offlineTranscript;
  offlineScrollRef.current = offlineScroll;
  visualViewportRef.current = visualViewport;

  const reportReady = useEffectEvent(() => onReady?.());
  const reportResidencyEnd = useEffectEvent((...args: Parameters<TerminalResidencyEnd>) => onResidencyEnd?.(...args));
  const reportInput = useEffectEvent(onInput);
  const reportScroll = useEffectEvent(onScroll);
  const reportScrollActivity = useEffectEvent((...args: Parameters<NonNullable<Props['onScrollActivity']>>) =>
    onScrollActivity?.(...args));
  const reportOfflineScroll = useEffectEvent(onOfflineScroll);
  const reportOfflineSnapshot = useEffectEvent(onOfflineSnapshot);
  const reportSearch = useEffectEvent(onSearchResult);
  const reportLinks = useEffectEvent(onLinksScanned);
  const reportOpenLink = useEffectEvent(onOpenLink);
  const reportPaste = useEffectEvent(onPaste);
  const reportAddToComposer = useEffectEvent((target: TerminalRenderTarget, text: string) =>
    onAddToComposer?.(target, text));
  const reportBufferMode = useEffectEvent(onBufferModeChange);
  const reportVisualScrollState = useEffectEvent(onVisualScrollState);
  const reportCursorGeometry = useEffectEvent((...args: Parameters<NonNullable<Props['onCursorGeometry']>>) =>
    onCursorGeometry?.(...args));
  const reportProtocolState = useEffectEvent(onProtocolStateChange);
  const reportTitle = useEffectEvent(onTitleChange);
  const reportFontSize = useEffectEvent(onFontSizeChange);
  // Herdr terminal transport state is projected exclusively from HostRuntime
  // events in App. The plain SSH fallback has no Herdr terminal runtime.
  const reportStatus = useEffectEvent((
    target: TerminalRenderTarget,
    status: TerminalSessionStatus,
    error?: string,
    reconnectAttempt?: number,
  ) => {
    if (target.session.kind === 'ssh') {
      onStatus(target, status, error, reconnectAttempt);
    }
  });
  const reportError = useEffectEvent(onError);

  const inject = useCallback((script: string) => {
    if (currentWebViewGeneration.current > 0 && !hostReady.current) return;
    webView.current?.injectJavaScript(`${script} true;`);
  }, []);

  const bindNativeDelivery = useCallback((entry: RendererEntry) => {
    const generation = entry.deliveryGeneration;
    if (!TERMINAL_NATIVE_DELIVERY_ENABLED || !entry.rendererReady || generation === undefined) return;
    const reset = entry.resetOnNextFrame;
    entry.resetOnNextFrame = false;
    inject(`window.herdrBindNative(${JSON.stringify(entry.target.key)}, ${JSON.stringify(entry.identity)}, ${JSON.stringify(generation)}, ${reset});`);
  }, [inject]);

  const relinquishController = useCallback((
    entry: RendererEntry,
    releaseBridge: boolean,
  ) => {
    const attachment = entry.controllerAttachment;
    entry.controllerAttachment = null;
    entry.controllerAttached = false;
    entry.connecting = false;
    const { client, session } = entry.target;
    if (releaseBridge) {
      // Ineligible native opens can wait until foreground. Release by renderer
      // identity now, without waiting for the open to return an attachment ID.
      client.terminal.releaseTerminalRenderer(session.terminalId, entry.identity);
      return;
    }
    if (!attachment) return;
    bestEffortCleanup(
      attachment.then(attachmentId => client.terminal.detachTerminal(session.terminalId, attachmentId)),
    );
  }, []);

  const disposeEntry = useCallback((
    key: string,
    entry: RendererEntry,
    closeBridge: boolean,
  ) => {
    for (const request of pasteRequests.current.values()) {
      if (request.entry === entry) request.complete(null);
    }
    resumeScrolls.current.delete(key);
    abandonTerminalRendererReadinessTrace(entry.readinessTrace);
    entry.readinessTrace = null;
    entry.target.client.terminal.detachInputRenderer(entry.target.session.terminalId, entry.identity);
    entries.current.delete(key);
    reportResidencyEnd(entry.target, closeBridge ? TerminalResidencyEndReason.Closed : TerminalResidencyEndReason.Evicted);
    const terminalId = entry.target.session.terminalId;
    if (closeBridge) {
      entry.controllerAttachment = null;
      entry.controllerAttached = false;
      entry.connecting = false;
      entry.target.client.terminal.closeTerminalBridge(terminalId);
    } else {
      relinquishController(entry, false);
    }
    if (hostReady.current) {
      const serializedKey = JSON.stringify(key);
      const snapshot = !closeBridge
        && entry.target.session.kind !== 'ssh'
        && entry.contentState.hasRenderedState
        ? `window.herdrSnapshot(${serializedKey}, "eviction"); `
        : '';
      inject(`${snapshot}window.herdrRemove(${serializedKey});`);
    }
  }, [inject, relinquishController]);

  const pruneEntries = useCallback((protectedKeys: ReadonlySet<string>) => {
    // SSH shells have no server-side terminal history to reattach to. Evicting
    // their renderer closes the PTY, so retain it until its tab is closed.
    const retainedKeys = new Set(protectedKeys);
    for (const [key, entry] of entries.current) {
      if (entry.target.session.kind === 'ssh') retainedKeys.add(key);
    }
    const evictions = terminalRendererEvictionKeys(
      [...entries.current.keys()],
      preferences.xtermCacheCapacity,
      retainedKeys,
      key => agentStatusPriority(entries.current.get(key)?.target.agentStatus ?? 'unknown'),
    );
    for (const key of evictions) {
      const entry = entries.current.get(key);
      if (entry) disposeEntry(key, entry, false);
    }
  }, [disposeEntry, preferences.xtermCacheCapacity]);

  const configureEntry = useCallback((entry: RendererEntry) => {
    const scrollbackMode = terminalScrollbackMode(entry.target.session, entry.target.client.terminal.localScrollback);
    const currentVisualViewport = visualViewportRef.current;
    entry.localScrollback=scrollbackMode.localScrollback;
    const visualScroll = entry.target.key === activeKey.current
      ? currentVisualViewport.scroll
      : entry.target.scroll;
    inject(`window.herdrConfigure(${JSON.stringify(entry.target.key)}, ${JSON.stringify({
      ...preferences,
      selectionComposerLabel: addToComposerLabel,
      fontSize: entry.fontSize,
      backgroundImageUri: null,
      ...scrollbackMode,
      offlineCache: entry.target.session.kind !== 'ssh',
    })}); window.herdrSetVisualInsets(${JSON.stringify(entry.target.key)}, ${JSON.stringify({
      top: currentVisualViewport.insets.top,
      bottom: currentVisualViewport.insets.bottom,
      geometryBottomInset: currentVisualViewport.geometryBottomInset,
      debug: preferences.visualHints,
      alternateScreen: entry.target.key === activeKey.current
        ? currentVisualViewport.alternateScreen
        : undefined,
      scrollOffsetFromBottom: visualScroll?.offset_from_bottom,
      maxScrollOffsetFromBottom: visualScroll?.max_offset_from_bottom,
    })}); window.herdrSetApplicationMouseCapture(${JSON.stringify(entry.target.key)}, ${entry.applicationMouseCapture}); window.herdrSetRenderDrop(${JSON.stringify(entry.target.key)}, ${TERMINAL_RENDER_DROP_ENABLED});`);
  }, [addToComposerLabel, inject, preferences]);

  const syncOfflineTranscript = useCallback((
    entry: RendererEntry,
    transcript: string,
    scroll?: PaneScrollInfo,
  ) => {
    const key = JSON.stringify(entry.target.key);
    const action = entry.contentState.restoreAction(entry.target.session.kind, transcript);
    if (action === 'hide') {
      inject(`window.herdrHideOfflineTranscript(${key});`);
      return;
    }
    // A mounted renderer already contains the interpreted live xterm state.
    // Replaying a cache here would replace newer scrollback with a stale copy.
    if (action === 'preserve') return;
    inject(`window.herdrBeginOfflineTranscript(${key});`);
    for (let offset = 0; offset < transcript.length; offset += TRANSCRIPT_CHUNK_SIZE) {
      inject(`window.herdrAppendOfflineTranscript(${key}, ${JSON.stringify(
        transcript.slice(offset, offset + TRANSCRIPT_CHUNK_SIZE),
      )});`);
    }
    inject(`window.herdrCommitOfflineTranscript(${key}, ${scroll?.offset_from_bottom || 0});`);
    entry.contentState.restoredFromCache();
  }, [inject]);

  const requestFullFrame = useCallback((entry: RendererEntry) => {
    if (entry.repaintRequested) return;
    const dimensions = entry.dimensions;
    if (!dimensions) return;
    entry.repaintRequested = true;
    const trace = beginAppPerformanceTrace('Whip terminal sequence recovery');
    recordNetworkDiagnostic('warn', 'terminal-sequence-gap', {
      sessionId: entry.target.hostSessionId,
      terminalId: entry.target.session.terminalId,
    });
    entry.target.client.terminal.resizeTerminal(
      entry.target.session.terminalId,
      dimensions.columns,
      dimensions.rows,
      dimensions.cellWidthPx,
      dimensions.cellHeightPx,
      null,
      // Herdr marks every terminal-ANSI resize as repaint_pending. The next
      // frame is therefore a full visible baseline without a pane.read.
      true,
    ).catch(reason => {
      entry.repaintRequested = false;
      reportError(entry.target, String(reason));
    }).finally(() => endAppPerformanceTrace(trace));
  }, []);

  const cancelResumeScroll = useCallback((entry: RendererEntry) => {
    resumeScrolls.current.delete(entry.target.key);
  }, []);

  const maybeRestoreResumeScroll = useCallback((
    entry: RendererEntry,
    state: TerminalResumeScrollState,
  ) => {
    if (
      state.restoring
      || !state.connectionSettled
      || !state.finalResizeSettled
      || resumeScrolls.current.get(entry.target.key) !== state
    ) return;
    if (
      appState.current !== 'active'
      || entry.target.session.kind === 'ssh'
      || entry.target.session.status !== 'connected'
      || entry.alternateScreen
    ) {
      resumeScrolls.current.delete(entry.target.key);
      return;
    }

    state.restoring = true;
    const { client, session } = entry.target;
    client.snapshot().then(async snapshot => {
      if (
        resumeScrolls.current.get(entry.target.key) !== state
        || entries.current.get(entry.target.key) !== entry
        || appState.current !== 'active'
        || entry.alternateScreen
      ) return;
      const current = snapshot.panes.find(
        pane => pane.terminal_id === session.terminalId,
      )?.scroll;
      if (!current) {
        resumeScrolls.current.delete(entry.target.key);
        return;
      }
      const desiredOffset = resumedTerminalScrollOffset(
        state.checkpoint,
        current.max_offset_from_bottom,
      );
      const delta = desiredOffset - current.offset_from_bottom;
      if (delta !== 0) {
        await client.terminal.scrollTerminal(
          session.terminalId,
          delta > 0 ? 'up' : 'down',
          Math.abs(delta),
        );
      }
      if (resumeScrolls.current.get(entry.target.key) === state) {
        resumeScrolls.current.delete(entry.target.key);
      }
    }).catch(reason => {
      if (resumeScrolls.current.get(entry.target.key) === state) {
        resumeScrolls.current.delete(entry.target.key);
      }
      recordNetworkDiagnostic('warn', 'terminal-resume-scroll-restore-failed', {
        sessionId: entry.target.hostSessionId,
        terminalId: session.terminalId,
        reason: networkErrorMessage(reason),
      });
    });
  }, []);

  const settleResumeConnection = useCallback((entry: RendererEntry) => {
    const state = resumeScrolls.current.get(entry.target.key);
    if (!state) return;
    state.connectionSettled = true;
    maybeRestoreResumeScroll(entry, state);
  }, [maybeRestoreResumeScroll]);

  const settleResumeResize = useCallback((
    entry: RendererEntry,
    state: TerminalResumeScrollState | undefined,
  ) => {
    if (!state || resumeScrolls.current.get(entry.target.key) !== state) return;
    state.finalResizeSettled = true;
    maybeRestoreResumeScroll(entry, state);
  }, [maybeRestoreResumeScroll]);

  const injectFrame = useCallback((
    entry: RendererEntry,
    frame: TerminalOutput,
    inputTraceCookie: number | null = terminalFrameReceived(entry.target.key),
    resizeTraceCookie: number | null = terminalResizeFrameReceived(entry.target.key),
  ) => {
    if (entries.current.get(entry.target.key) !== entry) return;
    const textFrame = frame.type === 'terminal.frame' ? frame : null;
    const inboundTraceCookie = textFrame?.inboundTraceCookie ?? null;
    terminalInboundRendererReceived(inboundTraceCookie, terminalFrameByteLength(frame));
    if (!hostReady.current || !entry.rendererReady) {
      entry.pendingFrames.push({ frame, inputTraceCookie, resizeTraceCookie });
      return;
    }
    if (entry.target.session.kind !== 'ssh' && textFrame?.encoding === 'ansi') {
      const sequence = entry.frameSequence.observe(textFrame);
      if (sequence.requestFull) requestFullFrame(entry);
      if (!sequence.render) {
        abandonTerminalInboundTrace(inboundTraceCookie);
        return;
      }
      if (sequence.reset) entry.resetOnNextFrame = true;
      if (textFrame.full) entry.repaintRequested = false;
    }
    const key = JSON.stringify(entry.target.key);
    const serializedInputTraceCookie = inputTraceCookie === null
      ? 'null'
      : String(inputTraceCookie);
    const serializedResizeTraceCookie = resizeTraceCookie === null
      ? 'null'
      : String(resizeTraceCookie);
    const reset = entry.resetOnNextFrame;
    if (reset) entry.resetOnNextFrame = false;
    entry.contentState.receivedLiveFrame();
    const resetScript = reset ? `window.herdrReset(${key}); ` : '';
    const serializedInboundTraceCookie = inboundTraceCookie === null
      ? 'null'
      : String(inboundTraceCookie);
    const injectTracedFrame = (script: string) => {
      terminalInboundWebViewInjectionStarted(inboundTraceCookie);
      try {
        inject(script);
      } finally {
        terminalInboundWebViewInjectionEnded(inboundTraceCookie);
      }
    };
    if (textFrame?.encoding === 'utf8' && typeof frame.bytes === 'string') {
      injectTracedFrame(`${resetScript}window.herdrWrite(${key}, ${JSON.stringify(frame.bytes)}, ${serializedInputTraceCookie}, ${serializedResizeTraceCookie}, ${serializedInboundTraceCookie});`);
      return;
    }
    if (textFrame && typeof frame.bytes === 'string' && typeof textFrame.final === 'boolean') {
      injectTracedFrame(`${resetScript}window.herdrWriteBase64Chunk(${key}, ${textFrame.seq}, ${JSON.stringify(frame.bytes)}, ${textFrame.final}, ${serializedInputTraceCookie}, ${serializedResizeTraceCookie}, ${serializedInboundTraceCookie});`);
      return;
    }
    terminalInboundBase64Started(inboundTraceCookie);
    const encoded = typeof frame.bytes === 'string'
      ? frame.bytes
      : arrayBufferToBase64(frame.bytes);
    terminalInboundBase64Ended(inboundTraceCookie);
    terminalInboundScriptBuildStarted(inboundTraceCookie);
    const writes: string[] = [];
    // Graphics messages have no server sequence. Zero keeps their chunks apart
    // from any pending, positive-sequence terminal repaint.
    const sequence = textFrame?.seq ?? 0;
    if (encoded.length === 0) {
      writes.push(`window.herdrWriteBase64Chunk(${key}, ${sequence}, "", true, ${serializedInputTraceCookie}, ${serializedResizeTraceCookie}, ${serializedInboundTraceCookie});`);
    } else {
      for (let offset = 0; offset < encoded.length; offset += FRAME_CHUNK_SIZE) {
        const chunk = encoded.slice(offset, offset + FRAME_CHUNK_SIZE);
        const final = offset + FRAME_CHUNK_SIZE >= encoded.length;
        const finalTraceCookie = final
          ? `, ${serializedInputTraceCookie}, ${serializedResizeTraceCookie}, ${serializedInboundTraceCookie}`
          : '';
        writes.push(`window.herdrWriteBase64Chunk(${key}, ${sequence}, ${JSON.stringify(chunk)}, ${final}${finalTraceCookie});`);
      }
    }
    // A frame can require multiple chunks, but it crosses into the WebView once.
    const script = `${resetScript}${writes.join('')}`;
    terminalInboundScriptBuildEnded(inboundTraceCookie);
    injectTracedFrame(script);
  }, [inject, requestFullFrame]);

  const updateInputFacts = useCallback((entry: RendererEntry) => {
    entry.target.client.terminal.updateInputRenderer(entry.target.session.terminalId, entry.identity,
      entry.rendererReady && entry.sizeReady,
      appState.current === 'active' || preferences.afkMode || entry.target.session.kind === 'ssh',
      entry.dimensions ?? { columns: 80, rows: 24, cellWidthPx: 0, cellHeightPx: 0 });
  }, [preferences.afkMode]);

  const connectEntry = useCallback((entry: RendererEntry, showConnecting = true) => {
    if (entries.current.get(entry.target.key) !== entry) return;
    entry.target.client.terminal.registerInputRenderer(entry.target.session.terminalId, entry.identity);
    updateInputFacts(entry);
    // Herdr's direct attachment holds the pane's resize lock until released.
    if (
      !preferences.afkMode
      && entry.target.session.kind !== 'ssh'
      && appState.current !== 'active'
    ) return;
    // Opening the remote terminal before xterm has measured the WebView starts
    // it at HerdrClient's 80x24 fallback and immediately sends a second resize.
    // Wait for the configured renderer's first measured size instead.
    if (!entry.rendererReady || !entry.sizeReady) return;
    if (entry.connecting || entry.controllerAttached) return;
    entry.connecting = true;
    entry.controllerAttached = true;
    const { client, session } = entry.target;
    const terminalId = session.terminalId;
    const retained = client.terminal.isTerminalBridgeRetained(terminalId);
    if (!retained) {
      entry.resetOnNextFrame = true;
      entry.pendingFrames = [];
      entry.frameSequence.reset();
      entry.repaintRequested = false;
      if (showConnecting) {
        reportStatus(entry.target, 'connecting', undefined, 0);
      }
    }
    const scheduleReconnect = (reason: string) => {
      if (entries.current.get(entry.target.key) !== entry) return;
      entry.connecting = false;
      entry.controllerAttached = false;
      reportStatus(entry.target, 'error', reason, 0);
    };
    const attachment = client.terminal.openTerminal(
      terminalId,
      frame => injectFrame(entry, frame),
      reason => scheduleReconnect(reason || 'Remote terminal closed'),
      event => {
        if (entries.current.get(entry.target.key) !== entry) return;
        if (event.type === 'protocol-state') {
          entry.protocolState = event.state;
          if (entry.target.key === activeKey.current) {
            nativeInput.current?.kittyKeyboard(event.state.kittyKeyboardReportAll);
          }
          reportProtocolState(entry.target, event.state);
        } else if (event.type === 'mouse-capture') {
          entry.applicationMouseCapture = event.enabled;
          inject(`window.herdrSetApplicationMouseCapture(${JSON.stringify(entry.target.key)}, ${event.enabled});`);
        } else if (event.type === 'clipboard-write') {
          if (hostReady.current && entry.rendererReady && appState.current === 'active') {
            inject(`window.herdrClipboardWrite(${JSON.stringify(entry.target.key)}, ${JSON.stringify(event.text)});`);
          } else {
            Clipboard.setString(event.text);
          }
        } else if (event.type === 'title') {
          reportTitle(entry.target, event.title);
        }
      },
      entry.dimensions ?? undefined,
      TERMINAL_BATCH_DELIVERY_ENABLED ? {
        key: entry.target.key,
        identity: entry.identity,
        native: TERMINAL_NATIVE_DELIVERY_ENABLED,
        onAttached: generation => {
          if (entries.current.get(entry.target.key) !== entry) return;
          entry.deliveryGeneration = generation;
          bindNativeDelivery(entry);
        },
        canDeliver: () => entries.current.get(entry.target.key) === entry
          && hostReady.current && entry.rendererReady,
        onBatch: (batch, generation, inboundCookie) => {
          if (entries.current.get(entry.target.key) !== entry) return;
          terminalInboundDecodeComplete(inboundCookie);
          terminalInboundRendererReceived(inboundCookie, batch.payloadBytes);
          const inputCookie = terminalFrameReceived(entry.target.key);
          const resizeCookie = terminalResizeFrameReceived(entry.target.key);
          const reset = entry.resetOnNextFrame;
          entry.resetOnNextFrame = false;
          entry.contentState.receivedLiveFrame();
          entry.deliveryGeneration = generation;
          terminalInboundScriptBuildStarted(inboundCookie);
          const script = `window.herdrDeliverBatch(${batch.json}, ${reset}, ${inputCookie}, ${resizeCookie}, ${inboundCookie});`;
          terminalInboundScriptBuildEnded(inboundCookie);
          terminalInboundWebViewInjectionStarted(inboundCookie);
          try { inject(script); } finally { terminalInboundWebViewInjectionEnded(inboundCookie); }
        },
      } : undefined,
    );
    entry.controllerAttachment = attachment;
    attachment.then(() => {
      if (entries.current.get(entry.target.key) !== entry) return;
      if (entry.controllerAttachment !== attachment) return;
      if (!entry.controllerAttached) return;
      entry.connecting = false;
      settleResumeConnection(entry);
      reportStatus(entry.target, 'connected', undefined, 0);
      if (
        retained
        && !entry.contentState.hasLiveState
        && entry.target.session.kind !== 'ssh'
      ) {
        entry.frameSequence.reset();
        requestFullFrame(entry);
      }
    }).catch(reason => {
      if (entries.current.get(entry.target.key) !== entry) return;
      if (entry.controllerAttachment !== attachment) return;
      const message = String(reason);
      entry.controllerAttachment = null;
      entry.connecting = false;
      entry.controllerAttached = false;
      reportError(entry.target, message);
      scheduleReconnect(message);
    });
  }, [
    bindNativeDelivery,
    inject,
    injectFrame,
    preferences.afkMode,
    updateInputFacts,
    requestFullFrame,
    settleResumeConnection,
  ]);

  const ensureEntry = useCallback((target: TerminalRenderTarget | null | undefined): RendererEntry | null => {
    if (!target) return null;
    let entry = touchTerminalRendererEntry(entries.current, target.key);
    if (entry && (entry.target.client !== target.client || entry.target.session.terminalId !== target.session.terminalId)) {
      disposeEntry(target.key, entry, true);
      entry = undefined;
    }
    if (!entry) {
      const readinessTrace = beginTerminalRendererReadinessTrace();
      entry = {
        identity: createRendererIdentity(),
        target,
        rendererReady: false,
        sizeReady: false,
        pendingResize: null,
        controllerAttached: false,
        controllerAttachment: null,
        connecting: false,
        pendingFrames: [],
        resetOnNextFrame: true,
        contentState: new TerminalRendererContentState(),
        frameSequence: new TerminalFrameSequence(),
        repaintRequested: false,
        fontPreference: preferences.fontSize,
        fontSize: target.session.fontSize ?? preferences.fontSize,
        protocolState: {
          kittyKeyboardReportAll: false,
        },
        applicationMouseCapture: false,
        alternateScreen: false,
        applicationCursorKeys: false,
        dimensions: null,
        readinessTrace,
      };
      entries.current.set(target.key, entry);
      target.client.terminal.registerInputRenderer(target.session.terminalId, entry.identity);
      if (hostReady.current) {
        inject(`window.herdrCreate(${JSON.stringify(target.key)}, ${JSON.stringify(entry.identity)});`);
        configureEntry(entry);
      }
    } else {
      entry.target = target;
    }
    terminalRendererEntryReached(target.session.terminalId);
    connectEntry(entry);
    return entry;
  }, [configureEntry, connectEntry, disposeEntry, inject, preferences.fontSize]);

  const activeCall = useCallback((method: string, args: unknown[] = []) => {
    const key = activeKey.current;
    if (!key) return;
    inject(`window.${method}(${[JSON.stringify(key), ...args.map(value => JSON.stringify(value))].join(', ')});`);
  }, [inject]);

  const enqueueInput = useCallback(async (
    entry: RendererEntry,
    operation: (permit: TerminalInputPermitLike) => void | Promise<void>,
    newUserInput = true,
  ): Promise<void> => {
    if (entries.current.get(entry.target.key) !== entry) return Promise.reject(new Error('Terminal renderer was disposed'));
    if (newUserInput) cancelResumeScroll(entry);
    updateInputFacts(entry);
    const identity = entry.identity;
    const permit = entry.target.client.terminal.reserveInput(entry.target.session.terminalId, identity, newUserInput);
    const coldWaitTrace = beginTerminalColdInputWait();
    try {
      connectEntry(entry);
      await permit.prepare();
      endAppPerformanceTrace(coldWaitTrace);
      if (entries.current.get(entry.target.key) !== entry || entry.identity !== identity) throw new Error('Terminal renderer was replaced');
      permit.checkActive();
      await operation(permit);
    } finally {
      permit.finish();
      endAppPerformanceTrace(coldWaitTrace);
    }
  }, [cancelResumeScroll, connectEntry, updateInputFacts]);

  const reportQueuedInput = useCallback((entry: RendererEntry, data: string, permit: TerminalInputPermitLike) => {
    const target = entry.target.session.status === 'connected'
      ? entry.target
      : {
          ...entry.target,
          session: { ...entry.target.session, status: 'connected' as const },
        };
    return reportInput(target, data, permit);
  }, []);

  // Every external edit crosses a UI-thread barrier before entering the same
  // arbitration queue as native IME events. This retires stale connections and
  // preserves native-key / rail / paste ordering without a WebView round trip.
  const afterNativeInput = useCallback((operation: () => void | Promise<void>): Promise<void> => {
    if (!usesNativeTerminalInput) return Promise.resolve(operation());
    if (!nativeInput.current) return Promise.reject(new Error('Terminal input view is unavailable'));
    const entry = activeKey.current ? entries.current.get(activeKey.current) : undefined;
    const identity = entry?.identity;
    return new Promise<void>((resolve, reject) => {
      const commandId = ++nativeCommandSequence.current;
      nativeCommands.current.set(commandId, {
        binding: nativeBinding,
        run: () => {
          if (nativeBindingRef.current !== nativeBinding || (entry && (entries.current.get(entry.target.key) !== entry || entry.identity !== identity))) {
            reject(new Error('Terminal input target changed or closed'));
            return;
          }
          try { Promise.resolve(operation()).then(resolve, reject); }
          catch (reason) { reject(reason instanceof Error ? reason : new Error(String(reason))); }
        },
        reject,
      });
      nativeInput.current?.barrier(nativeBinding, commandId);
    });
  }, [nativeBinding]);

  const encodeSshPastes = useCallback((entry: RendererEntry, parts: readonly string[]): Promise<string[]> => {
    const requestId = ++pasteSequence.current;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => complete(null), PASTE_ENCODING_TIMEOUT_MS);
      const complete = (values: string[] | null) => {
        clearTimeout(timeout);
        pasteRequests.current.delete(requestId);
        if (values) resolve(values);
        else reject(new Error('Terminal paste encoding was interrupted'));
      };
      pasteRequests.current.set(requestId, { entry, identity: entry.identity, complete });
      inject(`window.herdrEncodePastes(${JSON.stringify(entry.target.key)}, ${requestId}, ${JSON.stringify(parts)});`);
    });
  }, [inject]);

  const pasteToSsh = useCallback((entry: RendererEntry, data: string) => afterNativeInput(() => {
    if (!usesNativeTerminalInput) {
      inject(`window.herdrPaste(${JSON.stringify(entry.target.key)}, ${JSON.stringify(data)});`);
      return;
    }
    // Reserve the queue position before xterm encodes bracketed paste, so
    // native typing cannot overtake the asynchronous WebView response.
    return enqueueInput(entry, async inputPermit => {
      for (const value of await encodeSshPastes(entry, [data])) await reportQueuedInput(entry, value, inputPermit);
    });
  }), [afterNativeInput, encodeSshPastes, enqueueInput, inject, reportQueuedInput]);

  const focusInput = useCallback(() => {
    if (usesNativeTerminalInput) {
      if (keyboardEnabled.current && visible && renderingEnabled && appState.current === 'active') {
        inputFocused.current = true;
        nativeInput.current?.setEnabled(true);
        nativeInput.current?.focus();
        activeCall('herdrFocus');
      }
    } else {
      webView.current?.requestFocus();
      activeCall('herdrFocus');
    }
  }, [activeCall, renderingEnabled, visible]);

  const handleNativeInput = ({ binding, data, commandId }: NativeTerminalInputEvent) => {
    if (binding !== nativeBinding) return;
    if (typeof commandId === 'number') {
      const command = nativeCommands.current.get(commandId);
      nativeCommands.current.delete(commandId);
      if (command?.binding === binding) command.run();
      return;
    }
    if (!visible || !renderingEnabled || !keyboardEnabled.current || appState.current !== 'active') return;
    const entry = activeKey.current ? entries.current.get(activeKey.current) : null;
    if (!entry || typeof data !== 'string' || !data) return;
    enqueueInput(entry, async inputPermit => {
      for (const write of nativeTerminalInputWrites(data)) await reportQueuedInput(entry, write, inputPermit);
    }).catch(
      reason => reportError(entry.target, String(reason)),
    );
  };

  useImperativeHandle(forwardedRef, () => ({
    blur: () => {
      inputFocused.current = false;
      nativeInput.current?.blur();
      activeCall('herdrBlur');
    },
    cancelPendingResumeScroll: () => {
      const key = activeKey.current;
      const entry = key ? entries.current.get(key) : null;
      if (entry) cancelResumeScroll(entry);
    },
    changeFontSize: delta => activeCall('herdrChangeFontSize', [delta]),
    clearSearch: () => activeCall('herdrClearSearch'),
    readContext: () => {
      const key = activeKey.current;
      if (!key || !hostReady.current) return Promise.resolve('');
      const id = ++contextSequence.current;
      return new Promise(resolve => {
        const timeout = setTimeout(() => complete(''), DICTATION_CONTEXT_TIMEOUT_MS);
        const complete = (text: string) => {
          clearTimeout(timeout);
          contextRequests.current.delete(id);
          resolve(text);
        };
        contextRequests.current.set(id, { key, complete });
        activeCall('herdrReadContext', [id]);
      });
    },
    fit: () => activeCall('herdrFit'),
    focus: focusInput,
    input: data => {
      const key = activeKey.current;
      const entry = key ? entries.current.get(key) : null;
      if (!entry) return false;
      if (
        entry.target.session.status !== 'connected'
        && entry.target.client.terminal.admission(entry.target.session.terminalId)?.state !== 'yielded'
        && !entry.target.client.terminal.admission(entry.target.session.terminalId)?.consecutiveDisplacements
        && isOfflineTerminalNavigationInput(data)
      ) {
        activeCall('herdrOfflineInput', [data]);
        return true;
      }
      afterNativeInput(() => enqueueInput(entry, inputPermit => reportQueuedInput(entry, data, inputPermit))).catch(
        reason => reportError(entry.target, String(reason)),
      );
      return true;
    },
    paste: data => {
      const key = activeKey.current;
      const entry = key ? entries.current.get(key) : null;
      if (!entry) return;
      if (
        entry.target.session.status !== 'connected'
        && entry.target.session.kind === 'ssh'
      ) return;
      if (entry.target.session.kind === 'ssh') {
        pasteToSsh(entry, data)
          .catch(reason => reportError(entry.target, String(reason)));
        return;
      }
      afterNativeInput(() => enqueueInput(entry, inputPermit => inputPermit.paste([prepareTerminalPaste(data)], false))).catch(
        reason => reportError(entry.target, String(reason)),
      );
    },
    retry: () => {
      const key = activeKey.current;
      const entry = key ? entries.current.get(key) : null;
      if (!entry) return;
      entry.controllerAttached = false;
      entry.controllerAttachment = null;
      entry.connecting = false;
      entry.target.client.terminal.resumeTerminal(entry.target.session.terminalId, entry.identity);
      recordNetworkDiagnostic('info', 'terminal-manual-retry', {
        sessionId: entry.target.hostSessionId,
        terminalId: entry.target.session.terminalId,
      });
      reportStatus(entry.target, 'connecting', undefined, 0);
      connectEntry(entry);
    },
    scanLinks: () => activeCall('herdrScanLinks'),
    scroll: (direction, lines) => activeCall('herdrScroll', [direction, lines]),
    scrollToVisualBottom: () => {
      const key = activeKey.current;
      const entry = key ? entries.current.get(key) : null;
      if (!entry) return;
      cancelResumeScroll(entry);
      const currentViewport = visualViewportRef.current;
      const alternateScreen = currentViewport.alternateScreen === true
        || entry.alternateScreen;
      const currentScroll = currentViewport.scroll || entry.target.scroll;
      if (
        !alternateScreen
        && entry.target.session.kind !== 'ssh'
        && entry.target.session.status === 'connected'
        && currentScroll
        && currentScroll.offset_from_bottom > 0
      ) {
        const lines = Math.max(0, Math.round(currentScroll.offset_from_bottom));
        if (lines > 0) {
          reportScroll(entry.target, 'down', lines);
          entry.target.client.terminal.scrollTerminal(
            entry.target.session.terminalId,
            'down',
            lines,
          ).catch(reason => reportError(entry.target, String(reason)));
        }
      }
      activeCall('herdrScrollToVisualBottom');
    },
    search: (query, caseSensitive, regex, direction, selected) => activeCall(
      'herdrSearch',
      [query, caseSensitive, regex, direction, selected],
    ),
    setKeyboardEnabled: enabled => {
      keyboardEnabled.current = enabled;
      if (!enabled) inputFocused.current = false;
      nativeInput.current?.setEnabled(enabled && visible && renderingEnabled && inputFocused.current);
      activeCall('herdrSetKeyboardEnabled', [enabled]);
    },
    setInputModifiers: active => nativeInput.current?.modifiedInput(active),
    submitPastes: (target, parts, newUserInput = true, permit) => {
      const entry = ensureEntry(target);
      if (!entry) return Promise.reject(new Error('Terminal is not available'));
      if (
        entry.target.session.status !== 'connected'
        && entry.target.session.kind === 'ssh'
      ) {
        return Promise.reject(new Error('Terminal is offline and read-only'));
      }
      if (permit) {
        return afterNativeInput(() => enqueueInput(entry, async inputPermit => {
          inputPermit.bindSubmission(permit);
          permit.checkActive();
          const prepared = entry.target.session.kind === 'ssh'
            ? await encodeSshPastes(entry, parts) : parts.map(prepareTerminalPaste);
          await inputPermit.prepare();
          inputPermit.checkActive();
          permit.checkActive();
          await permit.dispatch(prepared);
        }, newUserInput));
      }
      if (entry.target.session.kind === 'ssh') {
        if (usesNativeTerminalInput) return afterNativeInput(() => enqueueInput(entry, async inputPermit => {
          const encoded = await encodeSshPastes(entry, parts);
          for (const value of terminalSubmissionWrites(encoded)) {
            await inputPermit.write(value);
          }
        }, newUserInput));
        return afterNativeInput(() => inject(`window.herdrSubmitPastes(${JSON.stringify(target.key)}, ${JSON.stringify(parts)});`));
      }
      const prepared = parts.map(prepareTerminalPaste);
      const inputTrace = beginTerminalInputTrace(entry.target.key, 'submit');
      if (inputTrace && TERMINAL_NATIVE_DELIVERY_ENABLED) inject(`window.herdrTraceNextNative(${JSON.stringify(entry.target.key)});`);
      return afterNativeInput(() => enqueueInput(entry, inputPermit => withTerminalWriteTrace(
        inputTrace,
        () => inputPermit.paste([...prepared], true),
      ), newUserInput)).catch(reason => {
        endTerminalWriteTrace(inputTrace, false);
        reportError(entry.target, String(reason));
        throw reason;
      });
    },
  }), [activeCall, afterNativeInput, cancelResumeScroll, connectEntry, encodeSshPastes, enqueueInput, ensureEntry, focusInput, inject, pasteToSsh, renderingEnabled, reportQueuedInput, visible]);

  useEffect(() => {
    const previous = inputPresentation.current;
    if (previous.key !== activeTarget?.key || previous.visible !== visible || previous.renderingEnabled !== renderingEnabled)
      inputFocused.current = false;
    inputPresentation.current = { key: activeTarget?.key, visible, renderingEnabled };
    nativeInput.current?.setEnabled(keyboardEnabled.current && visible && renderingEnabled && inputFocused.current);
    nativeInput.current?.cursorKeys(activeKey.current
      ? entries.current.get(activeKey.current)?.applicationCursorKeys === true : false);
    nativeInput.current?.kittyKeyboard(activeKey.current
      ? entries.current.get(activeKey.current)?.protocolState.kittyKeyboardReportAll === true : false);
    const pending = nativeCommands.current;
    return () => {
      for (const [id, command] of pending) {
        if (command.binding === nativeBinding) {
          pending.delete(id);
          command.reject(new Error('Terminal input target changed or closed'));
        }
      }
    };
  }, [activeTarget?.key, nativeBinding, renderingEnabled, visible]);

  useEffect(() => {
    const valid = new Map(targets.map(target => [target.key, target]));
    for (const [key, target] of knownTargets.current) {
      if (valid.has(key)) continue;
      const entry = entries.current.get(key);
      if (entry) disposeEntry(key, entry, true);
      else {
        reportResidencyEnd(target, TerminalResidencyEndReason.Closed);
        target.client.terminal.closeTerminalBridge(target.session.terminalId);
      }
    }
    knownTargets.current = valid;
    for (const [key, entry] of entries.current) {
      const target = valid.get(key);
      if (target) {
        if (entry.target.client !== target.client || entry.target.session.terminalId !== target.session.terminalId) {
          disposeEntry(key, entry, true);
          continue;
        }
        const previousScrollbackMode = terminalScrollbackMode(entry.target.session, entry.target.client.terminal.localScrollback);
        const nextScrollbackMode = terminalScrollbackMode(target.session, target.client.terminal.localScrollback);
        entry.target = target;
        if (target.session.status !== 'connected') {
          resumeScrolls.current.delete(key);
        }
        if (
          hostReady.current
          && (previousScrollbackMode.offlineScrollback !== nextScrollbackMode.offlineScrollback || entry.localScrollback!==nextScrollbackMode.localScrollback)
        ) {
          configureEntry(entry);
        }
        continue;
      }
      disposeEntry(key, entry, true);
    }
    ensureEntry(activeTarget);
    if (deferPrewarm) return;
    const protectedKeys = new Set(activeTarget?.key ? [activeTarget.key] : []);
    if (activeTarget?.session.kind === 'herdr' && visible && appState.current === 'active') {
      const eligible = (target: TerminalRenderTarget) => target.prewarm
        && target.hostSessionId === activeTarget.hostSessionId;
      const shells = [...entries.current.values()].filter(entry => entry.target.session.kind === 'ssh').length;
      const budget = Math.max(1, terminalCacheCapacity(preferences.xtermCacheCapacity) - shells);
      // Within each status, keep recently used renderers ahead of unvisited candidates.
      const candidates = new Map([
        ...[...entries.current.keys()].reverse().flatMap(key => {
          const target = valid.get(key);
          return target && eligible(target) ? [[key, target] as const] : [];
        }),
        ...targets.filter(eligible).map(target => [target.key, target] as const),
      ]);
      const rankedCandidates = [...candidates].sort(([, left], [, right]) =>
        agentStatusPriority(left.agentStatus ?? 'unknown') - agentStatusPriority(right.agentStatus ?? 'unknown'));
      for (const [key, target] of rankedCandidates) {
        if (protectedKeys.size >= budget) break;
        if (protectedKeys.has(key)) continue;
        if (!entries.current.has(key)) ensureEntry(target);
        protectedKeys.add(key);
      }
    }
    pruneEntries(protectedKeys);
  }, [activeTarget, configureEntry, deferPrewarm, disposeEntry, ensureEntry, preferences.xtermCacheCapacity, pruneEntries, targets, visible]);

  const syncPresentation = useCallback(() => {
    if (!hostReady.current) return;
    const key = visible && renderingEnabled && appState.current === 'active'
      ? activeKey.current
      : null;
    const retainedKey = !visible && retainCanvas && appState.current === 'active' ? activeKey.current : null;
    inject(`window.herdrActivate(${JSON.stringify(key)}${retainedKey ? ', ' + JSON.stringify(retainedKey) : ''});`);
    for (const [entryKey,entry] of entries.current) {
      reportBackgroundFailure(Promise.resolve().then(() => entry.target.client.terminal.focusTerminal(entry.target.session.terminalId,entryKey===key)), 'terminal-focus');
    }
  }, [inject, renderingEnabled, retainCanvas, visible]);

  const activeTargetKey = activeTarget?.key || '';
  useEffect(() => {
    if (!hostReady.current || !activeTargetKey) return;
    const entry = entries.current.get(activeTargetKey);
    if (!entry) return;
    syncOfflineTranscript(
      entry,
      offlineTranscript,
      offlineScrollRef.current,
    );
  }, [
    activeTargetKey,
    offlineTranscript,
    syncOfflineTranscript,
  ]);

  useEffect(() => {
    const fontPreferenceChanged = previousFontPreference.current !== preferences.fontSize;
    previousFontPreference.current = preferences.fontSize;
    const fontOverrideKeys = new Set<string>();
    for (const [key, entry] of entries.current) {
      if (
        entry.target.session.fontSize !== undefined
        || entry.fontSize !== entry.fontPreference
      ) {
        fontOverrideKeys.add(key);
      }
      if (
        fontPreferenceChanged
        || entry.fontPreference !== preferences.fontSize
      ) {
        entry.fontPreference = preferences.fontSize;
        entry.fontSize = preferences.fontSize;
      }
      if (hostReady.current) configureEntry(entry);
    }
    if (fontPreferenceChanged) {
      for (const [key, target] of knownTargets.current) {
        if (
          target.session.fontSize !== undefined
          || fontOverrideKeys.has(key)
        ) {
          reportFontSize(target, preferences.fontSize);
        }
      }
    }
  }, [configureEntry, preferences]);

  const visualTopInset = visualViewport.insets.top;
  const visualBottomInset = visualViewport.insets.bottom;
  const visualGeometryBottomInset = visualViewport.geometryBottomInset;
  const visualAlternateScreen = visualViewport.alternateScreen;
  const visualScrollOffset = visualViewport.scroll?.offset_from_bottom;
  const visualMaxScrollOffset = visualViewport.scroll?.max_offset_from_bottom;
  useEffect(() => {
    if (!hostReady.current || !activeTarget) return;
    inject(`window.herdrSetVisualInsets(${JSON.stringify(activeTarget.key)}, ${JSON.stringify({
      top: visualTopInset,
      bottom: visualBottomInset,
      geometryBottomInset: visualGeometryBottomInset,
      debug: preferences.visualHints,
      alternateScreen: visualAlternateScreen,
      scrollOffsetFromBottom: visualScrollOffset,
      maxScrollOffsetFromBottom: visualMaxScrollOffset,
    })});`);
  }, [
    activeTarget,
    inject,
    visualBottomInset,
    visualAlternateScreen,
    visualGeometryBottomInset,
    visualMaxScrollOffset,
    visualScrollOffset,
    visualTopInset,
    preferences.visualHints,
  ]);

  useEffect(() => {
    syncPresentation();
  }, [activeTargetKey, syncPresentation]);

  useEffect(() => {
    let previous = AppState.currentState;
    const subscription = AppState.addEventListener('change', state => {
      const wasActive = previous === 'active';
      previous = state;
      appState.current = state;
      if (state === 'active') setWebViewGeneration(currentWebViewGeneration.current);
      for (const entry of entries.current.values()) updateInputFacts(entry);
      syncPresentation();
      if (state !== 'active') {
        nativeInput.current?.blur();
        if (usesNativeTerminalInput) activeCall('herdrBlur');
        if (wasActive && hostReady.current) {
          for (const entry of entries.current.values()) {
            if (
              entry.target.session.kind !== 'ssh'
              && entry.contentState.hasRenderedState
            ) {
              inject(`window.herdrSnapshot(${JSON.stringify(entry.target.key)}, "background");`);
            }
          }
        }
        if (wasActive && !preferences.afkMode) {
          // Release Herdr's resize lock, preserving Chat and the host connection.
          resumeScrolls.current.clear();
          for (const entry of entries.current.values()) {
            const activeViewport = entry.target.key === activeKey.current
              ? visualViewportRef.current
              : undefined;
            const scroll = activeViewport?.scroll || entry.target.scroll;
            const alternateScreen =
              activeViewport?.alternateScreen === true || entry.alternateScreen;
            if (
              entry.target.session.kind !== 'ssh'
              && entry.target.session.status === 'connected'
              && scroll
              && !alternateScreen
            ) {
              resumeScrolls.current.set(entry.target.key, {
                checkpoint: {
                  offsetFromBottom: scroll.offset_from_bottom,
                  maxOffsetFromBottom: scroll.max_offset_from_bottom,
                },
                connectionSettled: false,
                finalResizeSettled: false,
                restoring: false,
              });
            }
            if (entry.target.session.kind !== 'ssh') {
              relinquishController(entry, true);
            }
          }
          // Evicted renderers can still have warm native bridges holding locks.
          for (const [key, target] of knownTargets.current) {
            if (
              !entries.current.has(key)
              && target.session.kind !== 'ssh'
              && (
                target.client.terminal.isTerminalBridgeRetained(target.session.terminalId)
                || target.client.terminal.isTerminalBridgeOpening(target.session.terminalId)
              )
            ) {
              target.client.terminal.closeTerminalBridge(target.session.terminalId);
            }
          }
        }
        return;
      }
      if (wasActive) return;
      for (const [key, resume] of resumeScrolls.current) {
        const entry = entries.current.get(key);
        if (
          !entry
          || entry.target.session.kind === 'ssh'
          || entry.target.session.status !== 'connected'
          || entry.alternateScreen
        ) {
          resumeScrolls.current.delete(key);
          continue;
        }
        resume.connectionSettled = false;
        resume.finalResizeSettled = !(
          hostReady.current
          && visible
          && key === activeKey.current
        );
        resume.restoring = false;
      }
      for (const entry of entries.current.values()) {
        if (entry.connecting) continue;
        if (
          !entry.controllerAttached
          || !entry.target.client.terminal.isTerminalBridgeRetained(entry.target.session.terminalId)
        ) {
          relinquishController(entry, false);
          connectEntry(entry);
        } else {
          settleResumeConnection(entry);
        }
      }
      const activeEntry = activeKey.current ? entries.current.get(activeKey.current) : null;
      if (
        visible && activeEntry
        && (!preferences.afkMode || activeEntry.target.session.kind !== 'ssh')
      ) {
        inject(`window.herdrFit(${JSON.stringify(activeKey.current)});`);
      }
    });
    return () => subscription.remove();
  }, [
    activeCall,
    connectEntry,
    inject,
    preferences.afkMode,
    relinquishController,
    settleResumeConnection,
    syncPresentation,
    updateInputFacts,
    visible,
  ]);

  useEffect(() => () => {
    resumeScrolls.current.clear();
    for (const request of contextRequests.current.values()) request.complete('');
    for (const request of pasteRequests.current.values()) request.complete(null);
    for (const entry of entries.current.values()) {
      entry.target.client.terminal.detachInputRenderer(entry.target.session.terminalId, entry.identity);
      reportResidencyEnd(entry.target, TerminalResidencyEndReason.Evicted);
      if (
        hostReady.current
        && entry.target.session.kind !== 'ssh'
        && entry.contentState.hasRenderedState
      ) {
        inject(`window.herdrSnapshot(${JSON.stringify(entry.target.key)}, "detach");`);
      }
      relinquishController(entry, false);
    }
    for (const trace of serializationTraces.current.values()) {
      endAppPerformanceTrace(trace);
    }
    serializationTraces.current.clear();
    nativeFrameTraces.current.clear();
    entries.current.clear();
  }, [inject, relinquishController]);

  const resetPageInput = () => {
    setRendererEpoch(epoch => epoch + 1);
    nativeInput.current?.reset();
    for (const request of pasteRequests.current.values()) request.complete(null);
    for (const request of contextRequests.current.values()) request.complete('');
  };

  const handleContentProcessTermination = () => {
    if (webViewGeneration !== currentWebViewGeneration.current) return;
    // Retire this page immediately, even when remounting must wait for foreground.
    currentWebViewGeneration.current += 1;
    hostReady.current = false;
    resetPageInput();
    for (const entry of entries.current.values()) {
      entry.rendererReady = false;
      entry.sizeReady = false;
      updateInputFacts(entry);
    }
    if (appState.current === 'active') setWebViewGeneration(currentWebViewGeneration.current);
  };

  const handleMessage = async (event: WebViewMessageEvent) => {
    if (webViewGeneration !== currentWebViewGeneration.current) return;
    const message = parseTerminalWebMessage(event.nativeEvent.data);
    if (!message) return;
    if (message.type === 'encoded-paste' && isInteger(message.requestId)) {
      const request = pasteRequests.current.get(message.requestId);
      if (request && request.entry.target.key === message.key
        && message.identity === request.identity
        && request.entry.identity === request.identity
        && entries.current.get(request.entry.target.key) === request.entry) {
        request.complete(stringArray(message.parts));
      }
      return;
    }
    if (message.type === 'dictation-context' && typeof message.requestId === 'number') {
      const request = contextRequests.current.get(message.requestId);
      if (request && request.key === message.key) {
        request.complete(request.key === activeKey.current && typeof message.text === 'string' ? message.text : '');
      }
      return;
    }
    if (message.type === 'ready') {
      const reloaded = hostReady.current || webViewGeneration > 0;
      if (hostReady.current) resetPageInput();
      hostReady.current = true;
      for (const entry of entries.current.values()) {
        if (reloaded) {
          const previousIdentity = entry.identity;
          entry.identity = createRendererIdentity();
          entry.target.client.terminal.registerInputRenderer(entry.target.session.terminalId, entry.identity);
          entry.deliveryGeneration = undefined;
          entry.rendererReady = false;
          entry.sizeReady = false;
          entry.pendingResize = null;
          entry.resetOnNextFrame = true;
          entry.contentState = new TerminalRendererContentState();
          entry.frameSequence.reset();
          entry.repaintRequested = false;
          updateInputFacts(entry);
          entry.target.client.terminal.restartTerminalDelivery?.(
            entry.target.session.terminalId, previousIdentity, entry.identity,
          );
        }
        inject(`window.herdrCreate(${JSON.stringify(entry.target.key)}, ${JSON.stringify(entry.identity)});`);
        configureEntry(entry);
      }
      syncPresentation();
      const entry = activeKey.current ? entries.current.get(activeKey.current) : null;
      if (entry) syncOfflineTranscript(
        entry,
        offlineTranscriptRef.current,
        offlineScrollRef.current,
      );
      reportReady();
      return;
    }
    if (message.type === 'cache-snapshot-start' && typeof message.key === 'string') {
      endAppPerformanceTrace(serializationTraces.current.get(message.key) || null);
      const trace = beginAppPerformanceTrace('Whip terminal offline cache serialize');
      if (trace) serializationTraces.current.set(message.key, trace);
      else serializationTraces.current.delete(message.key);
      return;
    }
    if (message.type === 'cache-snapshot' && typeof message.key === 'string') {
      endAppPerformanceTrace(serializationTraces.current.get(message.key) || null);
      serializationTraces.current.delete(message.key);
      if (typeof message.transcript === 'string') {
        reportOfflineSnapshot(message.key, message.transcript);
      }
      return;
    }
    if (message.type === 'trace-write-received') {
      if (isInteger(message.inboundCookie)) {
        terminalInboundWebViewReceived(message.inboundCookie, isFiniteNumber(message.sentAt) ? message.sentAt : undefined);
      }
      return;
    }
    if (message.type === 'trace-xterm-written') {
      if (isInteger(message.inboundCookie)) {
        terminalInboundXtermWritten(message.inboundCookie,
          isFiniteNumber(message.sentAt) ? message.sentAt : undefined,
          isFiniteNumber(message.localMs) ? message.localMs : undefined,
          isFiniteNumber(message.base64Ms) ? message.base64Ms : undefined);
      }
      return;
    }
    if (message.type === 'trace-rendered') {
      if (isInteger(message.inputCookie)) terminalFrameRendered(message.inputCookie);
      else if (isInteger(message.cookie)) terminalFrameRendered(message.cookie);
      if (isInteger(message.resizeCookie)) {
        terminalResizeFrameRendered(message.resizeCookie);
      }
      if (isInteger(message.inboundCookie)) {
        terminalInboundFrameVisible(message.inboundCookie,
          isFiniteNumber(message.sentAt) ? message.sentAt : undefined,
          isFiniteNumber(message.visibleMs) ? message.visibleMs : undefined);
      }
      return;
    }
    const entry = typeof message.key === 'string' ? entries.current.get(message.key) : null;
    if (!entry) return;
    if (message.identity !== entry.identity) return;
    if (message.type === 'terminal-native-unavailable') {
      if (typeof message.generation === 'string' && message.identity === entry.identity && message.generation === entry.deliveryGeneration) {
        if (message.reset === true) entry.resetOnNextFrame = true;
        entry.target.client.terminal.useJavascriptTerminalDelivery?.(entry.target.session.terminalId, entry.identity, message.generation);
      }
      return;
    }
    if (message.type === 'terminal-native-frame' || message.type === 'terminal-native-visible') {
      if (typeof message.generation !== 'string' || message.identity !== entry.identity || message.generation !== entry.deliveryGeneration || typeof message.batchId !== 'string') return;
      const key = `${entry.target.key}:${message.generation}:${message.batchId}`;
      if (message.type === 'terminal-native-frame') {
        const oldest = nativeFrameTraces.current.keys().next().value;
        if (nativeFrameTraces.current.size >= 128 && oldest !== undefined) nativeFrameTraces.current.delete(oldest);
        nativeFrameTraces.current.set(key, { input: terminalFrameReceived(entry.target.key), resize: terminalResizeFrameReceived(entry.target.key) });
      } else {
        const trace = nativeFrameTraces.current.get(key);
        nativeFrameTraces.current.delete(key);
        if (trace?.input !== null && trace?.input !== undefined) terminalFrameRendered(trace.input);
        if (trace?.resize !== null && trace?.resize !== undefined) terminalResizeFrameRendered(trace.resize);
      }
      return;
    }
    if (message.type === 'terminal-native-baseline') {
      if (message.identity === entry.identity && message.generation === entry.deliveryGeneration) {
        if (message.fullFrame === true) entry.repaintRequested = false;
        entry.contentState.receivedLiveFrame();
      }
      return;
    }
    if (message.type === 'terminal-batch-written') {
      if (message.identity !== entry.identity || message.generation !== entry.deliveryGeneration
          || typeof message.generation !== 'string' || typeof message.batchId !== 'string') return;
      if (isInteger(message.inboundCookie)) {
        terminalInboundXtermWritten(message.inboundCookie,
          isFiniteNumber(message.sentAt) ? message.sentAt : undefined,
          isFiniteNumber(message.localMs) ? message.localMs : undefined,
          isFiniteNumber(message.base64Ms) ? message.base64Ms : undefined);
      }
      if (message.fullFrame === true) entry.repaintRequested = false;
      entry.target.client.terminal.acknowledgeTerminalBatch(
        entry.target.session.terminalId, entry.identity, message.generation, message.batchId,
      );
      return;
    }
    if (message.type === 'terminal-sequence-gap') {
      if (message.identity === entry.identity && message.generation === entry.deliveryGeneration) requestFullFrame(entry);
      return;
    }
    if (message.type === 'fit-complete') {
      if (
        (appState.current !== 'active' && !preferences.afkMode)
        || (entry.target.client.terminal.admission(entry.target.session.terminalId)?.state === 'yielded')
      ) return;
      const resume = resumeScrolls.current.get(entry.target.key);
      const pending = entry.pendingResize;
      if (pending) {
        // A fit can be unchanged locally while its last resize was deferred
        // in the background or failed to reach the native bridge.
        await entry.target.client.terminal.resizeTerminal(
          entry.target.session.terminalId,
          pending.columns,
          pending.rows,
          pending.cellWidthPx,
          pending.cellHeightPx,
        );
        if (entry.pendingResize === pending) entry.pendingResize = null;
        connectEntry(entry);
      }
      settleResumeResize(entry, resume);
      return;
    }
    if (message.type === 'terminal-ready') {
      if (!entry.rendererReady) {
        entry.rendererReady = true;
        // A retained attachment can publish its generation before xterm exists.
        bindNativeDelivery(entry);
      }
      entry.target.client.terminal.flushTerminalDelivery?.(entry.target.session.terminalId, entry.identity);
      if (entry.controllerAttached && entry.target.session.kind !== 'ssh' && !entry.contentState.hasLiveState) {
        requestFullFrame(entry);
      }
      terminalRendererBecameReady(entry.readinessTrace);
      const frames = entry.pendingFrames;
      entry.pendingFrames = [];
      for (const pending of frames) injectFrame(
        entry,
        pending.frame,
        pending.inputTraceCookie,
        pending.resizeTraceCookie,
      );
      if (entry.target.key === activeKey.current) {
        syncOfflineTranscript(
          entry,
          offlineTranscriptRef.current,
          offlineScrollRef.current,
        );
      }
      if (
        entry.controllerAttached
        && !entry.contentState.hasLiveState
        && entry.target.session.kind !== 'ssh'
      ) {
        requestFullFrame(entry);
      }
      connectEntry(entry);
      return;
    }
    if (message.type === 'input') {
      const data = message.data;
      if (typeof data !== 'string') return;
      await afterNativeInput(() => enqueueInput(entry, inputPermit => reportQueuedInput(entry, data, inputPermit)));
    } else if (message.type === 'keyboard-modes') {
      entry.applicationCursorKeys = message.applicationCursorKeys === true;
      if (entry.target.key === activeKey.current) {
        nativeInput.current?.cursorKeys(entry.applicationCursorKeys);
      }
    } else if (message.type === 'buffered-submit') {
      const inputTrace = beginTerminalInputTrace(entry.target.key, 'submit');
      if (inputTrace && TERMINAL_NATIVE_DELIVERY_ENABLED) inject(`window.herdrTraceNextNative(${JSON.stringify(entry.target.key)});`);
      try {
        const pastedParts = stringArray(message.parts);
        await enqueueInput(entry, async inputPermit => {
          for (const [index, data] of terminalSubmissionWrites(pastedParts).entries()) {
            if (index === 0) {
              await withTerminalWriteTrace(
                inputTrace,
                () => inputTrace
                  ? entry.target.client.terminal.writeToTerminal(
                    entry.target.session.terminalId,
                    data,
                    inputTrace,
                    inputPermit,
                  )
                  : entry.target.client.terminal.writeToTerminal(entry.target.session.terminalId, data, null, inputPermit),
              );
            } else {
              await entry.target.client.terminal.writeToTerminal(
                entry.target.session.terminalId,
                data,
                null,
                inputPermit,
              );
            }
          }
        });
      } catch (reason) {
        endTerminalWriteTrace(inputTrace, false);
        reportError(entry.target, String(reason));
      }
    } else if (message.type === 'resize') {
      if (
        !isFiniteNumber(message.cols)
        || !isFiniteNumber(message.rows)
        || !isFiniteNumber(message.cellWidthPx)
        || !isFiniteNumber(message.cellHeightPx)
      ) return;
      const source = message.source === 'fit' ? 'fit' : 'xterm';
      recordTerminalKeyboardDiagnostic('resize', {
        key: entry.target.key, source, cols: message.cols, rows: message.rows,
        cellWidthPx: message.cellWidthPx, cellHeightPx: message.cellHeightPx,
        keyboardEnabled: keyboardEnabled.current,
      });
      const resume = source === 'fit'
        ? resumeScrolls.current.get(entry.target.key)
        : undefined;
      const resizeTrace = beginTerminalResizeTrace(
        entry.target.key,
        source,
        message.cols,
        message.rows,
        message.cellWidthPx,
        message.cellHeightPx,
        isFiniteNumber(message.localFitMs) ? message.localFitMs : undefined,
        isFiniteNumber(message.requestedAtEpochMs)
          ? Date.now() - message.requestedAtEpochMs
          : undefined,
      );
      if (resizeTrace && TERMINAL_NATIVE_DELIVERY_ENABLED) inject(`window.herdrTraceNextNative(${JSON.stringify(entry.target.key)});`);
      try {
        const dimensions = {
          columns: message.cols,
          rows: message.rows,
          cellWidthPx: message.cellWidthPx,
          cellHeightPx: message.cellHeightPx,
        };
        entry.dimensions = dimensions;
        updateInputFacts(entry);
        entry.pendingResize = dimensions;
        entry.sizeReady = true;
        terminalRendererSizeBecameReady(entry.readinessTrace);
        if ((entry.target.client.terminal.admission(entry.target.session.terminalId)?.state === 'yielded')) {
          terminalResizeRequestReady(resizeTrace);
          abandonTerminalResizeTrace(resizeTrace);
          return;
        }
        if (
          appState.current !== 'active'
          && !preferences.afkMode
        ) {
          terminalResizeRequestReady(resizeTrace);
          abandonTerminalResizeTrace(resizeTrace);
          return;
        }
        terminalResizeRequestReady(resizeTrace);
        await entry.target.client.terminal.resizeTerminal(
          entry.target.session.terminalId,
          dimensions.columns,
          dimensions.rows,
          dimensions.cellWidthPx,
          dimensions.cellHeightPx,
          resizeTrace,
        );
        if (entry.pendingResize === dimensions) entry.pendingResize = null;
        settleResumeResize(entry, resume);
        connectEntry(entry);
      } finally {
        terminalResizeRequestReady(resizeTrace);
        terminalResizeRequestHandled(resizeTrace);
      }
    } else if (message.type === 'scroll') {
      if (
        (message.direction !== 'up' && message.direction !== 'down')
        || !isFiniteNumber(message.lines)
      ) return;
      if (
        entry.target.session.status !== 'connected'
        || (entry.target.client.terminal.admission(entry.target.session.terminalId)?.state === 'yielded')
      ) return;
      cancelResumeScroll(entry);
      reportScroll(entry.target, message.direction, message.lines);
      try {
        await entry.target.client.terminal.scrollTerminal(
          entry.target.session.terminalId,
          message.direction,
          message.lines,
          isFiniteNumber(message.column) ? message.column : undefined,
          isFiniteNumber(message.row) ? message.row : undefined,
        );
      } catch (reason) {
        reportError(entry.target, String(reason));
      }
    } else if (message.type === 'scroll-activity') {
      if (typeof message.scrolling !== 'boolean') return;
      reportScrollActivity(entry.target, message.scrolling);
    } else if (message.type === 'offline-scroll') {
      if (
        !isFiniteNumber(message.offsetFromBottom)
        || !isFiniteNumber(message.maxOffsetFromBottom)
        || !isFiniteNumber(message.viewportRows)
      ) return;
      if (
        entry.target.session.kind === 'ssh'
        || !terminalScrollbackMode(entry.target.session, entry.target.client.terminal.localScrollback).offlineScrollback
      ) return;
      reportOfflineScroll(entry.target, {
        offset_from_bottom: message.offsetFromBottom,
        max_offset_from_bottom: message.maxOffsetFromBottom,
        viewport_rows: message.viewportRows,
      });
    } else if (message.type === 'font-size-change') {
      const fontSize = Number(message.fontSize);
      if (Number.isFinite(fontSize)) {
        entry.fontSize = Math.max(8, Math.min(24, Math.round(fontSize)));
        reportFontSize(entry.target, entry.fontSize);
      }
    } else if (message.type === 'buffer-mode') {
      entry.alternateScreen = message.alternate === true;
      if (entry.alternateScreen) cancelResumeScroll(entry);
      reportBufferMode(entry.target, entry.alternateScreen);
    } else if (message.type === 'visual-scroll-state') {
      if (typeof message.atVisualBottom !== 'boolean') return;
      reportVisualScrollState(entry.target, message.atVisualBottom);
    } else if (message.type === 'cursor-geometry') {
      if ((message.bottom !== null && !isFiniteNumber(message.bottom))
        || !isFiniteNumber(message.viewportHeight)) return;
      if (entry.target.key === activeKey.current) {
        reportCursorGeometry(entry.target, message.bottom, message.viewportHeight);
      }
    } else if (message.type === 'visual-insets-debug') {
      if (!preferences.visualHints) return;
      console.info('[WHIP_TERMINAL_VISUAL]', JSON.stringify({
        key: entry.target.key,
        alternateScreen: message.alternateScreen,
        top: message.top,
        bottom: message.bottom,
        geometryBottom: message.geometryBottom,
        offset: message.offset,
        maximum: message.maximum,
        visualOffset: message.visualOffset,
        boundary: message.boundary,
        boundaryRevealPx: message.boundaryRevealPx,
        remoteScroll: message.remoteScroll,
        inputOffset: message.inputOffset,
        pendingDelta: message.pendingDelta,
      }));
    } else if (message.type === 'selection-copy') {
      if (!isInteger(message.requestId)) return;
      const target = entry.target;
      const requestId = message.requestId;
      const isCurrent = () => entries.current.get(target.key) === entry
        && entry.target.client === target.client
        && entry.target.session.paneId === target.session.paneId;
      const complete = (text: string | null) => {
        if (!isCurrent()) return;
        inject(`window.herdrSelectionCopied(${JSON.stringify(target.key)}, ${requestId}, ${JSON.stringify(text)});`);
      };
      const selection = parseTerminalSelection(message.selection);
      if (!selection) {
        complete(null);
        return;
      }
      if (target.session.kind !== 'herdr' || target.session.status !== 'connected') {
        complete(null);
        return;
      }
      try {
        const text = await target.client.native.readTerminalSelection(
          target.session.terminalId, target.session.paneId, selection,
        );
        if (entry.target.session.status !== 'connected') return;
        complete(text);
      } catch (reason) {
        complete(null);
        console.warn('[WhipTerminalCopy] Server selection unavailable:', String(reason));
      }
    } else if (message.type === 'composer-add') {
      if (entry.target.key !== activeKey.current || !visible || !renderingEnabled) return;
      if (typeof message.text === 'string' && message.text) {
        reportAddToComposer(entry.target, message.text);
      }
    } else if (message.type === 'clipboard-write') {
      Clipboard.setString(typeof message.text === 'string' ? message.text : '');
    } else if (message.type === 'clipboard-read') {
      if (
        entry.target.session.status !== 'connected'
        && entry.target.session.kind === 'ssh'
      ) return;
      await afterNativeInput(() => enqueueInput(entry, async inputPermit => {
        const value = await Clipboard.getString();
        await inputPermit.prepare();
        if (!value) return;
        if (entry.target.session.kind === 'ssh') {
          for (const encoded of await encodeSshPastes(entry, [value])) await reportQueuedInput(entry, encoded, inputPermit);
        } else {
          await inputPermit.paste([prepareTerminalPaste(value)], false);
        }
        reportPaste(entry.target, value);
      }));
    } else if (entry.target.key === activeKey.current && message.type === 'search-result') {
      const result = parseTerminalSearchResult(message);
      if (result) reportSearch(result);
    } else if (entry.target.key === activeKey.current && message.type === 'link-scan-result') {
      reportLinks(stringArray(message.links));
    } else if (
      entry.target.key === activeKey.current
      && message.type === 'open-link'
      && typeof message.link === 'string'
    ) {
      reportOpenLink(message.link);
    }
  };

  const terminalWebView = (
    <WebView
      key={webViewGeneration}
      ref={value => {
        webView.current = value;
      }}
      source={TERMINAL_SOURCE}
      // Isolate the transparent terminal from speech and blur overlay redraws.
      androidLayerType="hardware"
      originWhitelist={['file://*', 'about:blank', 'data:*']}
      allowFileAccess
      allowingReadAccessToURL={Platform.OS === 'ios'
        ? IOS_TERMINAL_ASSET_DIRECTORY
        : undefined}
      javaScriptEnabled
      focusable={!usesNativeTerminalInput}
      textZoom={100}
      onMessage={handleMessage}
      onContentProcessDidTerminate={handleContentProcessTermination}
      onLayout={event => {
        const { width, height } = event.nativeEvent.layout;
        recordTerminalKeyboardDiagnostic('webview-layout', {
          width, height, keyboardEnabled: keyboardEnabled.current,
        });
      }}
      onTouchStart={() => {
        if (!visible || !activeKey.current) return;
        const entry = entries.current.get(activeKey.current);
        if (entry) cancelResumeScroll(entry);
        // Scroll gestures must not take native focus from the composer.
        if (keyboardEnabled.current) {
          focusInput();
        }
      }}
      style={usesNativeTerminalInput ? TERMINAL_WEBVIEW_STYLE : style}
      containerStyle={WEBVIEW_CONTAINER_STYLE}
    />
  );
  return usesNativeTerminalInput ? (
    <View style={style}>
      {terminalWebView}
      <NativeTerminalInput ref={nativeInput} binding={nativeBinding}
        onCommandError={error => {
          if (nativeBindingRef.current !== nativeBinding) return;
          const commands = [...nativeCommands.current.values()];
          nativeCommands.current.clear();
          for (const command of commands) command.reject(error);
          const entry = activeKey.current ? entries.current.get(activeKey.current) : null;
          // View setup/teardown failures are local UI errors. Pending edits
          // still reject, but this must not put a healthy SSH session in recovery.
          recordNetworkDiagnostic('warn', 'terminal-native-input-command-failed', {
            key: entry?.target.key,
            reason: String(error),
          });
        }}
        onTerminalInput={event => handleNativeInput(event.nativeEvent)} />
    </View>
  ) : terminalWebView;
});
