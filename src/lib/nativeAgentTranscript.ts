import type {
  NativeAgentTranscriptState,
  NativeAgentTranscriptTurn,
  NativeAgentTranscriptUpdate,
} from 'react-native-whip-ssh';

import type {
  AgentChatState,
  AgentTranscript,
  TranscriptMessage,
  TranscriptTurn,
} from '../agentChat';

const nativeMessageIndexes = new WeakMap<AgentChatState, Map<string, TranscriptMessage>>();
const nativeTurnIndexes = new WeakMap<AgentChatState, Map<string, TranscriptTurn>>();
const userMessageVersions = new WeakMap<AgentChatState, number>();

export function nativeTranscriptLookup(state: AgentChatState) {
  let messages = nativeMessageIndexes.get(state);
  let turns = nativeTurnIndexes.get(state);
  if (!messages) {
    messages = new Map(state.transcript.messages.map(message => [message.id, message]));
    nativeMessageIndexes.set(state, messages);
  }
  if (!turns) {
    turns = new Map(state.transcript.turns.map(value => [value.id, value]));
    nativeTurnIndexes.set(state, turns);
  }
  return { messages, turns, userRevision: userMessageVersions.get(state) ?? 0 };
}

function turn(value: NativeAgentTranscriptTurn, byId: ReadonlyMap<string, TranscriptMessage>): TranscriptTurn {
  return {
    id: value.id,
    user: value.userMessageId ? byId.get(value.userMessageId) : undefined,
    assistants: value.assistantMessageIds.flatMap(id => {
      const current = byId.get(id);
      return current ? [current] : [];
    }),
    messages: value.messageIds?.length ? value.messageIds.flatMap(id => {
      const current = byId.get(id);
      return current ? [current] : [];
    }) : undefined,
    status: value.status,
    startedAt: value.startedAt,
    completedAt: value.completedAt,
    diffs: value.diffs,
    details: value.details,
  };
}

/** Mechanical typed-FFI projection into the existing presentation model. */
export function agentChatStateFromNative(value: NativeAgentTranscriptState): AgentChatState {
  const messages = value.messages;
  const byId = new Map(messages.map(current => [current.id, current]));
  const turns = value.turns.map(nativeTurn => turn(nativeTurn, byId));
  const transcript: AgentTranscript = {
    sessionId: value.sessionId,
    info: value.info,
    messages,
    turns,
  };
  const state: AgentChatState = {
    sessionId: value.sessionId,
    transcript,
    revision: value.revision,
    status: value.status,
    error: value.error,
  };
  nativeMessageIndexes.set(state, byId);
  nativeTurnIndexes.set(state, new Map(turns.map(current => [current.id, current])));
  return state;
}

/** Applies a contiguous batch while retaining all untouched objects. */
export function applyNativeAgentTranscriptUpdate(
  previous: AgentChatState,
  update: NativeAgentTranscriptUpdate,
): AgentChatState | null {
  const revision = previous.revision;
  if (revision !== undefined && update.revision <= revision) return previous;
  let current = previous;
  let deltas = update.deltas;
  for (let index = deltas.length - 1; index >= 0; index--) {
    const delta = deltas[index];
    if (delta.type !== 'reset') continue;
    current = agentChatStateFromNative(delta.state);
    current.revision = update.revision;
    deltas = deltas.slice(index + 1);
    if (!deltas.length) return current;
    break;
  }
  if (current === previous && (revision === undefined || revision !== (update.baseRevision ?? update.revision - 1))) return null;

  let messages = current.transcript.messages;
  let turns = current.transcript.turns;
  let transcriptInfo = current.transcript.info;
  let status = current.status;
  let error = current.error;
  const byId = nativeMessageIndexes.get(current)
    || new Map(messages.map(value => [value.id, value]));
  const turnsById = nativeTranscriptLookup(current).turns;
  let userRevision = userMessageVersions.get(current) ?? 0;
  let messagesChanged = false;
  let turnsChanged = false;
  const mutableMessages = () => {
    if (!messagesChanged) {
      messages = [...messages];
      messagesChanged = true;
    }
    return messages;
  };
  const mutableTurns = () => {
    if (!turnsChanged) {
      turns = [...turns];
      turnsChanged = true;
    }
    return turns;
  };

  for (const delta of deltas) {
    switch (delta.type) {
      case 'reset': break;
      case 'info-changed':
        transcriptInfo = delta.info;
        break;
      case 'message-upserted': {
        const values = mutableMessages();
        if (delta.index > values.length) return null;
        if (delta.index < values.length && values[delta.index].id !== delta.message.id) return null;
        const next = delta.message;
        if (next.role === 'user' || byId.get(next.id)?.role === 'user') userRevision += 1;
        if (delta.index === values.length) values.push(next);
        else values[delta.index] = next;
        byId.set(next.id, next);
        break;
      }
      case 'message-removed': {
        const values = mutableMessages();
        if (values[delta.index]?.id !== delta.messageId) return null;
        values.splice(delta.index, 1);
        if (byId.get(delta.messageId)?.role === 'user') userRevision += 1;
        byId.delete(delta.messageId);
        break;
      }
      case 'messages-truncated': {
        const values = mutableMessages();
        if (delta.length > values.length) return null;
        for (const removed of values.slice(delta.length)) {
          if (removed.role === 'user') userRevision += 1;
          byId.delete(removed.id);
        }
        values.length = delta.length;
        break;
      }
      case 'turn-upserted': {
        const values = mutableTurns();
        if (delta.index > values.length) return null;
        if (delta.index < values.length && values[delta.index].id !== delta.turn.id) return null;
        const next = turn(delta.turn, byId);
        if (delta.index === values.length) values.push(next);
        else values[delta.index] = next;
        turnsById.set(next.id, next);
        break;
      }
      case 'turns-truncated': {
        const values = mutableTurns();
        if (delta.length > values.length) return null;
        for (const removed of values.slice(delta.length)) turnsById.delete(removed.id);
        values.length = delta.length;
        break;
      }
      case 'status-changed':
        status = delta.status;
        error = delta.error;
        break;
    }
  }

  const next: AgentChatState = {
    sessionId: current.sessionId,
    revision: update.revision,
    status,
    error,
    transcript: {
      sessionId: current.transcript.sessionId,
      info: transcriptInfo,
      messages,
      turns,
    },
  };
  nativeMessageIndexes.set(next, byId);
  nativeTurnIndexes.set(next, turnsById);
  userMessageVersions.set(next, userRevision);
  return next;
}
