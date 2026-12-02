import { useLayoutEffect, useRef } from 'react';
import { CHAT_VIEWPORT_CAPACITY, type ChatViewportState } from '../lib/chatViewportState';

export { CHAT_VIEWPORT_CAPACITY } from '../lib/chatViewportState';

/** Only bounds mounted UI. Native transcript/terminal residency is independent. */
export function useChatViewportRetention(
  keys: readonly string[],
  activeKey: string | null,
  attention: readonly { key: string; sequence: number }[] = [],
  checkpointKeys: readonly string[] = keys,
) {
  const history = useRef({ recent: new Set<string>(), activeKey: null as string | null, sequence: 0 });
  const snapshots = useRef(new Map<string, ChatViewportState>());
  const live = new Set(keys);
  const previous = history.current;
  const retained = new Set([...previous.recent].filter(key => live.has(key)));
  const touch = (key: string) => {
    retained.delete(key);
    retained.add(key);
  };
  let sequence = previous.sequence;
  for (const event of attention) {
    if (event.sequence <= sequence) continue;
    sequence = event.sequence;
    if (live.has(event.key)) touch(event.key);
  }
  if (activeKey && live.has(activeKey) && (activeKey !== previous.activeKey || !retained.has(activeKey))) {
    touch(activeKey);
  }
  for (const key of retained) {
    if (retained.size <= CHAT_VIEWPORT_CAPACITY) break;
    if (key !== activeKey) retained.delete(key);
  }

  useLayoutEffect(() => {
    history.current = { recent: retained, activeKey, sequence };
    const checkpoints = new Set(checkpointKeys);
    for (const key of snapshots.current.keys()) {
      if (!checkpoints.has(key)) snapshots.current.delete(key);
    }
  });

  return { retained, snapshots: snapshots.current };
}
