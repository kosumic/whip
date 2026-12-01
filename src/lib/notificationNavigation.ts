import type { AppCoreProjection } from 'react-native-whip-ssh';
import { sessionSnapshot } from '../liveHostSessions';
import type { PaneInfo } from '../types';

interface NotificationResponseLike {
  actionIdentifier: string;
  notification: {
    request: {
      identifier: string;
      content: {
        data?: Record<string, unknown>;
      };
    };
  };
}

export interface AgentNotificationTarget {
  notificationId: string;
  hostId: string;
  paneId: string;
  remoteDeviceId?: string;
}

export const notificationNavigationErrors = {
  unavailable: 'Connect to the notification host to open this pane',
  connectionChanged: 'The notification connection changed; open this host again',
} as const;

export function parseAgentNotificationTarget(
  response: NotificationResponseLike,
  defaultActionIdentifier: string,
): AgentNotificationTarget | null {
  if (response.actionIdentifier !== defaultActionIdentifier) return null;
  const { identifier, content } = response.notification.request;
  const { hostId, paneId, remoteDeviceId } = content.data || {};
  if (typeof identifier !== 'string' || !identifier) return null;
  if (typeof hostId !== 'string' || !hostId) return null;
  if (typeof paneId !== 'string' || !paneId) return null;
  return { notificationId: identifier, hostId, paneId, ...(typeof remoteDeviceId === 'string' ? {remoteDeviceId} : {}) };
}

export function resolveAgentNotificationTarget(
  state: AppCoreProjection,
  target: Pick<AgentNotificationTarget, 'hostId' | 'paneId'>,
): { sessionId: string; pane: PaneInfo } | null {
  const session = state.sessions.find(item => item.hostId === target.hostId);
  const pane = session && sessionSnapshot(session).panes.find(item => item.pane_id === target.paneId);
  return session && pane ? { sessionId: session.id, pane } : null;
}

/** Resolve only synchronized state from the authenticated current runtime. */
export async function restoreAgentNotificationTarget({
  target, getState, ensureReady, refresh, checkCurrent,
}: {
  target: Pick<AgentNotificationTarget, 'hostId' | 'paneId'>;
  getState: () => AppCoreProjection;
  ensureReady: () => Promise<void>;
  refresh: (sessionId: string) => Promise<void>;
  checkCurrent: () => void;
}): Promise<{sessionId: string; pane: PaneInfo}> {
  await ensureReady();
  checkCurrent();
  let state = getState();
  const session = state.sessions.find(item => item.hostId === target.hostId);
  if (!session) throw new Error(notificationNavigationErrors.unavailable);
  const synchronized = () => {
    const current = state.sessions.find(item => item.id === session.id);
    const hostState = current?.hostState;
    return current?.connectionStatus === 'ready' && hostState?.freshness === 'fresh'
      && hostState.syncStatus === 'synced' && !hostState.needsResync && Boolean(hostState.snapshot);
  };
  if (!synchronized()) {
    await refresh(session.id);
    checkCurrent();
    state = getState();
  }
  if (!synchronized()) throw new Error('The notification host state is not synchronized');
  const resolved = resolveAgentNotificationTarget(state, target);
  if (!resolved) throw new Error('This notification pane is no longer available');
  return resolved;
}
