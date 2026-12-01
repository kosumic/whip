import {
  parseAgentNotificationTarget,
  resolveAgentNotificationTarget,
  restoreAgentNotificationTarget,
} from '../src/lib/notificationNavigation';
import type { AppSessionProjection, WhipHostSnapshot } from 'react-native-whip-ssh';
import type { PaneInfo } from '../src/types';

const DEFAULT_ACTION = 'expo.modules.notifications.actions.DEFAULT';

function response(data: Record<string, unknown>, actionIdentifier = DEFAULT_ACTION) {
  return {
    actionIdentifier,
    notification: {
      request: {
        identifier: 'notification-42',
        content: { data },
      },
    },
  };
}

function pane(paneId: string, terminalId: string): PaneInfo {
  return {
    pane_id: paneId,
    terminal_id: terminalId,
    workspace_id: 'w1',
    tab_id: 'w1:t1',
    focused: false,
    agent_status: 'done',
    revision: 1,
  };
}

function snapshot(panes: PaneInfo[]): WhipHostSnapshot {
  return {
    version: '1', protocol: 22,
    focused_workspace_id: undefined,
    focused_tab_id: undefined,
    focused_pane_id: undefined,
    agents: [],
    workspaces: [],
    tabs: [],
    panes,
    layouts: [],
  };
}

function session(id: string, hostId: string, panes: PaneInfo[]): AppSessionProjection {
  return { id, hostId, connectionStatus: 'ready', reconnectAttempt: 0, selection: {},
    agentControls: [],
    terminalRail: { terminals: [], resumeBlob: '' },
    hostState: { revision: 1, connectionGeneration: 1, syncGeneration: 1, syncStatus: 'synced', freshness: 'fresh', needsResync: false, focus: {}, snapshot: snapshot(panes) },
  };
}

describe('agent notification navigation', () => {
  test('parses a default notification tap with its host and pane', () => {
    expect(parseAgentNotificationTarget(
      response({ hostId: 'savior', paneId: 'w1:p4' }),
      DEFAULT_ACTION,
    )).toEqual({
      notificationId: 'notification-42',
      hostId: 'savior',
      paneId: 'w1:p4',
    });
  });

  test('ignores non-default actions and incomplete routing data', () => {
    expect(parseAgentNotificationTarget(
      response({ hostId: 'savior', paneId: 'w1:p4' }, 'dismiss'),
      DEFAULT_ACTION,
    )).toBeNull();
    expect(parseAgentNotificationTarget(response({ paneId: 'w1:p4' }), DEFAULT_ACTION)).toBeNull();
  });

  test('resolves the pane on the originating host even when pane ids overlap', () => {
    const saviorPane = pane('w1:p4', 'savior-terminal');
    const builderPane = pane('w1:p4', 'builder-terminal');
    const state = {
      revision: 1,
      sessions: [
        session('savior-live', 'savior', [saviorPane]),
        session('builder-live', 'builder', [builderPane]),
      ],
    };

    expect(resolveAgentNotificationTarget(state, { hostId: 'builder', paneId: 'w1:p4' })).toEqual({
      sessionId: 'builder-live',
      pane: builderPane,
    });
    expect(resolveAgentNotificationTarget(state, { hostId: 'missing', paneId: 'w1:p4' })).toBeNull();
  });
});

test.each(['disconnected', 'terminated', 'reconnecting', 'stale'])('restores a %s host before navigation', async initial => {
  const oldPane = pane('w1:p4', 'old-terminal');
  const newPane = pane('w1:p4', 'fresh-terminal');
  const oldSession = session('saved', 'origin', [oldPane]);
  oldSession.connectionStatus = initial === 'disconnected' || initial === 'reconnecting' ? initial : 'ready';
  oldSession.hostState!.freshness = 'stale';
  const state = {revision:1, sessions: initial === 'terminated' ? [] : [oldSession]};
  const order:string[]=[];
  const resolved = await restoreAgentNotificationTarget({
    target:{hostId:'origin',paneId:'w1:p4'}, getState:() => state,
    ensureReady:() => {order.push('ready'); state.sessions=[oldSession]; return Promise.resolve();},
    checkCurrent: () => {},
    refresh:sessionId => {order.push('refresh:'+sessionId); state.sessions=[session('saved','origin',[newPane])]; return Promise.resolve();},
  });
  expect(order).toEqual(['ready','refresh:saved']);
  expect(resolved).toEqual({sessionId:'saved',pane:newPane});
});
test('does not navigate to a closed pane after refreshing', async () => {
  const state = {revision:1,sessions:[session('saved','origin',[])]};
  await expect(restoreAgentNotificationTarget({target:{hostId:'origin',paneId:'closed'},getState:() => state,ensureReady:() => Promise.resolve(),checkCurrent: () => {},refresh:() => Promise.resolve()})).rejects.toThrow('no longer available');
});

test('a ready synchronized host resolves without a snapshot request', async () => {
  const targetPane = pane('target', 'terminal');
  const refresh = jest.fn();
  const result = await restoreAgentNotificationTarget({ target: { hostId: 'host', paneId: 'target' },
    getState: () => ({ revision: 1, sessions: [session('host', 'host', [targetPane])] }),
    ensureReady: async () => {}, checkCurrent: () => {}, refresh });
  expect(result).toEqual({ sessionId: 'host', pane: targetPane });
  expect(refresh).not.toHaveBeenCalled();
});

test('cached panes cannot be opened when synchronization fails', async () => {
  const cached = session('host', 'host', [pane('target', 'old-terminal')]);
  cached.hostState!.needsResync = true;
  await expect(restoreAgentNotificationTarget({ target: { hostId: 'host', paneId: 'target' },
    getState: () => ({ revision: 1, sessions: [cached] }), ensureReady: async () => {},
    checkCurrent: () => {}, refresh: async () => {} })).rejects.toThrow('not synchronized');
});

test('runtime replacement during refresh fences an otherwise available pane', async () => {
  const state = { revision: 1, sessions: [session('host', 'host', [pane('target', 'old')])] };
  state.sessions[0].hostState!.freshness = 'stale';
  let replaced = false;
  await expect(restoreAgentNotificationTarget({ target: { hostId: 'host', paneId: 'target' }, getState: () => state,
    ensureReady: async () => {}, checkCurrent: () => { if (replaced) throw new Error('runtime replaced'); },
    refresh: async () => { replaced = true; state.sessions = [session('host', 'host', [pane('target', 'new')])]; },
  })).rejects.toThrow('runtime replaced');
});
