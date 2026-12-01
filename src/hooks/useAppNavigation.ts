import {
  startTransition,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { BackHandler } from 'react-native';

import {
  handleMobileBack,
  initialMobileNavigation,
  selectMobileTab,
  type MobileNavigationState,
} from '../mobileNavigation';
import {
  beginAppPerformanceTrace,
  endAppPerformanceTrace,
  type AppPerformanceTrace,
} from '../services/performanceTrace';
import type { AppTab } from '../types';
import type { AgentNotificationTarget } from '../lib/notificationNavigation';
import { cancelPendingNotificationNavigation, notificationDestinationCommitted, notificationTerminalDestinationCommitted } from '../services/notificationNavigationDiagnostics';

interface NotificationDestination extends AgentNotificationTarget {
  error?: string;
}

interface AppNavigationOptions {
  appReady: boolean;
  firstScreenLaidOut?: boolean;
  preferencesLoaded: boolean;
  preferredTab: AppTab;
  recordLastTab: (tab: AppTab) => void;
  dismissTopOverlay: () => boolean;
  onFirstTabMounted?: () => void;
}

interface NavigationViewState {
  state: MobileNavigationState;
  herdHostFilterId: string | null;
  herdWorkspaceFilterIds: Record<string, string | null>;
  selectedPaneId: string | null;
  licensesOpen: boolean;
}

type NavigationAction =
  | { type: 'tab-selected'; tab: AppTab }
  | { type: 'pane-selected'; paneId: string | null }
  | { type: 'herd-host-selected'; sessionId: string | null }
  | { type: 'workspace-selected'; sessionId: string; workspaceId: string | null }
  | { type: 'terminal-shown' }
  | { type: 'herd-shown'; sessionId?: string; workspaceId?: string | null }
  | { type: 'session-cleared'; sessionId: string }
  | { type: 'licenses-changed'; open: boolean }
  | { type: 'back' };

const INITIAL_NAVIGATION: NavigationViewState = {
  state: initialMobileNavigation,
  herdHostFilterId: null,
  herdWorkspaceFilterIds: {},
  selectedPaneId: null,
  licensesOpen: false,
};

function mountedTabsReducer(current: ReadonlySet<AppTab>, tab: AppTab): ReadonlySet<AppTab> {
  return current.has(tab) ? current : new Set([...current, tab]);
}

function navigationReducer(current: NavigationViewState, action: NavigationAction): NavigationViewState {
  switch (action.type) {
    case 'tab-selected':
      return { ...current, state: selectMobileTab(current.state, action.tab) };
    case 'pane-selected':
      return { ...current, selectedPaneId: action.paneId };
    case 'herd-host-selected':
      return { ...current, herdHostFilterId: action.sessionId };
    case 'workspace-selected':
      return current.herdWorkspaceFilterIds[action.sessionId] === action.workspaceId ? current : {
        ...current,
        herdWorkspaceFilterIds: { ...current.herdWorkspaceFilterIds, [action.sessionId]: action.workspaceId },
      };
    case 'terminal-shown':
      return { ...current, state: selectMobileTab(current.state, 'terminal'), selectedPaneId: null };
    case 'herd-shown':
      return {
        ...current,
        state: selectMobileTab(current.state, 'herd'),
        herdHostFilterId: action.sessionId || current.herdHostFilterId,
        herdWorkspaceFilterIds: action.sessionId && action.workspaceId &&
          current.herdWorkspaceFilterIds[action.sessionId] !== action.workspaceId
          ? { ...current.herdWorkspaceFilterIds, [action.sessionId]: action.workspaceId }
          : current.herdWorkspaceFilterIds,
      };
    case 'session-cleared': {
      const filters = { ...current.herdWorkspaceFilterIds };
      delete filters[action.sessionId];
      return {
        ...current,
        selectedPaneId: null,
        herdHostFilterId: current.herdHostFilterId === action.sessionId ? null : current.herdHostFilterId,
        herdWorkspaceFilterIds: filters,
      };
    }
    case 'licenses-changed':
      return { ...current, licensesOpen: action.open };
    case 'back':
      if (current.licensesOpen) return { ...current, licensesOpen: false };
      if (current.selectedPaneId) return { ...current, selectedPaneId: null };
      return { ...current, state: handleMobileBack(current.state).state };
  }
}

export interface AppNavigationController {
  notificationDestination: NotificationDestination | null;
  beginNotification: (target: AgentNotificationTarget) => number;
  notificationCurrent: (revision: number) => boolean;
  failNotification: (revision: number, error: string) => void;
  notificationPending: () => boolean;
  revision: () => number;
  state: MobileNavigationState;
  mountedTabs: ReadonlySet<AppTab>;
  herdHostFilterId: string | null;
  herdWorkspaceFilterIds: Readonly<Record<string, string | null>>;
  selectedPaneId: string | null;
  licensesOpen: boolean;
  selectTab: (tab: AppTab) => void;
  selectPane: (paneId: string | null) => void;
  selectHerdHost: (sessionId: string | null) => void;
  setHerdWorkspaceFilter: (
    sessionId: string,
    workspaceId: string | null,
  ) => void;
  showTerminal: (sessionId?: string) => void;
  showHerd: (sessionId?: string, workspaceId?: string | null) => void;
  clearSessionView: (sessionId: string) => void;
  openLicenses: () => void;
  closeLicenses: () => void;
}

/** Owns application tab policy, mounted-tab retention, view filters, and Android back. */
export function useAppNavigation({
  appReady,
  firstScreenLaidOut = false,
  preferencesLoaded,
  preferredTab,
  recordLastTab,
  dismissTopOverlay,
  onFirstTabMounted,
}: AppNavigationOptions): AppNavigationController {
  const [{ state, herdHostFilterId, herdWorkspaceFilterIds, selectedPaneId, licensesOpen }, dispatch] =
    useReducer(navigationReducer, INITIAL_NAVIGATION);
  const [mountedTabs, mountTab] = useReducer(mountedTabsReducer, undefined, () => new Set<AppTab>());
  const hydratedRef = useRef(false);
  const revisionRef = useRef(0);
  const notificationRef = useRef<number | null>(null);
  const [notificationDestination, setNotificationDestination] = useState<NotificationDestination | null>(null);
  const revision = useCallback(() => revisionRef.current, []);
  const notificationPending = useCallback(() => notificationRef.current !== null, []);
  const invalidateDestination = useCallback(() => {
    if (notificationRef.current !== null) cancelPendingNotificationNavigation();
    revisionRef.current += 1;
    notificationRef.current = null;
    setNotificationDestination(null);
  }, []);
  const beginNotification = useCallback((target: AgentNotificationTarget) => {
    const token = ++revisionRef.current;
    notificationRef.current = token;
    setNotificationDestination(target);
    dispatch({ type: 'terminal-shown' });
    return token;
  }, []);
  const notificationCurrent = useCallback((token: number) => notificationRef.current === token && revisionRef.current === token, []);
  const failNotification = useCallback((token: number, error: string) => {
    if (notificationRef.current === token && revisionRef.current === token) {
      setNotificationDestination(current => current ? { ...current, error } : current);
    }
  }, []);
  const firstTabMountedNotifiedRef = useRef(false);
  const startupTraceRef = useRef<AppPerformanceTrace | null>(null);
  const tabMountTracesRef = useRef(new Map<AppTab, AppPerformanceTrace>());
  const selectionTraceRef = useRef<{ tab: AppTab; trace: AppPerformanceTrace } | null>(null);
  const workspaceTraceRef = useRef<{ sessionId: string; workspaceId: string | null; trace: AppPerformanceTrace } | null>(null);
  useLayoutEffect(() => {
    if (notificationDestination) notificationDestinationCommitted(notificationDestination.notificationId);
    else if (state.tab === 'terminal') notificationTerminalDestinationCommitted();
  }, [notificationDestination, state.tab]);
  const dismissOverlay = useEffectEvent(dismissTopOverlay);
  const notifyFirstTabMounted = useEffectEvent(() => onFirstTabMounted?.());

  useEffect(() => {
    const tabMountTraces = tabMountTracesRef.current;
    startupTraceRef.current = beginAppPerformanceTrace(
      'Whip startup to first tab',
    );
    return () => {
      endAppPerformanceTrace(startupTraceRef.current);
      endAppPerformanceTrace(selectionTraceRef.current?.trace ?? null);
      endAppPerformanceTrace(workspaceTraceRef.current?.trace ?? null);
      for (const trace of tabMountTraces.values()) {
        endAppPerformanceTrace(trace);
      }
      tabMountTraces.clear();
    };
  }, []);

  useEffect(() => {
    if (!preferencesLoaded || hydratedRef.current) return;
    hydratedRef.current = true;
    if (revisionRef.current === 0) dispatch({ type: 'tab-selected', tab: preferredTab === 'terminal' ? 'hosts' : preferredTab });
  }, [preferencesLoaded, preferredTab]);

  useEffect(() => {
    if (!appReady || mountedTabs.has(state.tab)) return;
    const tab = state.tab;
    const trace = beginAppPerformanceTrace(`Whip first tab mount: ${tab}`);
    if (trace) tabMountTracesRef.current.set(tab, trace);
    mountTab(tab);
  }, [appReady, mountedTabs, state.tab]);

  useEffect(() => {
    if (!appReady || !firstScreenLaidOut || mountedTabs.has('more')) return;
    // Prepare the retained settings screen after the launch screen is released.
    // A transition lets navigation take priority over this hidden render.
    const idle = requestIdleCallback(() => {
      startTransition(() => mountTab('more'));
    });
    return () => cancelIdleCallback(idle);
  }, [appReady, firstScreenLaidOut, mountedTabs]);

  useEffect(() => {
    for (const [tab, trace] of tabMountTracesRef.current) {
      if (!mountedTabs.has(tab)) continue;
      endAppPerformanceTrace(trace);
      tabMountTracesRef.current.delete(tab);
    }
    if (mountedTabs.size === 0 || firstTabMountedNotifiedRef.current) return;
    firstTabMountedNotifiedRef.current = true;
    endAppPerformanceTrace(startupTraceRef.current);
    startupTraceRef.current = null;
    notifyFirstTabMounted();
  }, [mountedTabs]);

  useEffect(() => {
    const selection = selectionTraceRef.current;
    if (selection?.tab !== state.tab || !mountedTabs.has(state.tab)) return;
    endAppPerformanceTrace(selection.trace);
    selectionTraceRef.current = null;
  }, [mountedTabs, state]);

  useLayoutEffect(() => {
    const selection = workspaceTraceRef.current;
    if (!selection) return;
    if (herdWorkspaceFilterIds[selection.sessionId] !== selection.workspaceId) return;
    endAppPerformanceTrace(selection.trace);
    workspaceTraceRef.current = null;
  }, [herdWorkspaceFilterIds]);

  useEffect(() => {
    if (!hydratedRef.current) return;
    recordLastTab(state.tab);
  }, [recordLastTab, state.tab]);

  useEffect(() => {
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        if (notificationRef.current !== null) {
          invalidateDestination();
          dispatch({ type: 'tab-selected', tab: 'hosts' });
          return true;
        }
        if (licensesOpen) {
          dispatch({ type: 'back' });
          return true;
        }
        if (dismissOverlay()) return true;
        if (selectedPaneId) {
          dispatch({ type: 'back' });
          return true;
        }
        const result = handleMobileBack(state);
        if (result.handled) dispatch({ type: 'back' });
        return result.handled;
      },
    );
    return () => subscription.remove();
  }, [invalidateDestination, licensesOpen, selectedPaneId, state]);

  const selectTab = useCallback((tab: AppTab) => {
    invalidateDestination();
    endAppPerformanceTrace(selectionTraceRef.current?.trace ?? null);
    const trace = beginAppPerformanceTrace(`Whip navigation selection to commit: ${tab}`);
    selectionTraceRef.current = trace ? { tab, trace } : null;
    // Selecting before idle preparation finishes must also mount the screen in
    // this update, so hiding the old tab never exposes an empty destination.
    if (appReady) mountTab(tab);
    dispatch({ type: 'tab-selected', tab });
  }, [appReady, invalidateDestination]);

  const setHerdWorkspaceFilter = useCallback(
    (sessionId: string, workspaceId: string | null) => {
      if (herdWorkspaceFilterIds[sessionId] !== workspaceId) {
        endAppPerformanceTrace(workspaceTraceRef.current?.trace ?? null);
        const trace = beginAppPerformanceTrace('Whip workspace selection to commit');
        workspaceTraceRef.current = trace ? { sessionId, workspaceId, trace } : null;
      }
      dispatch({ type: 'workspace-selected', sessionId, workspaceId });
    },
    [herdWorkspaceFilterIds],
  );

  const showTerminal = useCallback((_sessionId?: string) => {
    invalidateDestination();
    dispatch({ type: 'terminal-shown' });
  }, [invalidateDestination]);

  const showHerd = useCallback(
    (sessionId?: string, workspaceId?: string | null) => {
      invalidateDestination();
      dispatch({ type: 'herd-shown', sessionId, workspaceId });
    },
    [invalidateDestination],
  );

  const clearSessionView = useCallback((sessionId: string) => {
    dispatch({ type: 'session-cleared', sessionId });
  }, []);
  const selectPane = useCallback((paneId: string | null) => { invalidateDestination(); dispatch({ type: 'pane-selected', paneId }); }, [invalidateDestination]);
  const selectHerdHost = useCallback((sessionId: string | null) => { invalidateDestination(); dispatch({ type: 'herd-host-selected', sessionId }); }, [invalidateDestination]);
  const openLicenses = useCallback(() => { invalidateDestination(); dispatch({ type: 'licenses-changed', open: true }); }, [invalidateDestination]);
  const closeLicenses = useCallback(() => dispatch({ type: 'licenses-changed', open: false }), []);

  return useMemo(
    () => ({
      notificationDestination, beginNotification, notificationCurrent, failNotification, notificationPending, revision,
      state,
      mountedTabs,
      herdHostFilterId,
      herdWorkspaceFilterIds,
      selectedPaneId,
      licensesOpen,
      selectTab,
      selectPane,
      selectHerdHost,
      setHerdWorkspaceFilter,
      showTerminal,
      showHerd,
      clearSessionView,
      openLicenses,
      closeLicenses,
    }),
    [
      notificationDestination, beginNotification, notificationCurrent, failNotification, notificationPending, revision,
      clearSessionView,
      closeLicenses,
      herdHostFilterId,
      herdWorkspaceFilterIds,
      licensesOpen,
      mountedTabs,
      openLicenses,
      selectTab,
      selectPane,
      selectHerdHost,
      selectedPaneId,
      setHerdWorkspaceFilter,
      showHerd,
      showTerminal,
      state,
    ],
  );
}
