import type { RuntimeAgentStatusTransition } from 'react-native-whip-ssh';
import type { PaneInfo } from '../types';

export const CHAT_VIEWPORT_CAPACITY = 3;
export const PRIORITY_CHAT_VIEWPORT_CAPACITY = 3;

export interface ChatAttentionEvent {
  hostSessionId: string;
  terminalId: string;
  paneId: string;
  runtimeIncarnation: number;
  sequence: number;
}

/** Coalesced native transitions can arrive in pane order. Keep the newest events
 * in revision order within each batch and assign a device-wide sequence. */
export function recordChatAttention(
  recent: ChatAttentionEvent[],
  hostSessionId: string,
  runtimeIncarnation: number,
  panes: readonly PaneInfo[],
  transitions: readonly RuntimeAgentStatusTransition[],
): ChatAttentionEvent[] {
  let next = recent;
  let sequence = recent.at(-1)?.sequence ?? 0;
  for (const { paneId, previous, current } of [...transitions].sort((a, b) => a.revision - b.revision)) {
    if (!previous || previous === current || (current !== 'done' && current !== 'blocked')) continue;
    const pane = panes.find(item => item.pane_id === paneId);
    if (!pane?.chat?.canPrewarm) continue;
    const terminalId = pane.terminal_id;
    next = next.filter(event => event.hostSessionId !== hostSessionId || event.terminalId !== terminalId);
    next.push({ hostSessionId, terminalId, paneId, runtimeIncarnation, sequence: ++sequence });
    if (next.length > CHAT_VIEWPORT_CAPACITY) next.shift();
  }
  return next;
}

/** Small UI checkpoint; never holds transcript contents or native resources. */
export interface ChatViewportState {
  offset: number;
  followEnd: boolean;
  expandedBlocks: ReadonlySet<string>;
  anchor?: { blockId: string; offset: number };
}
