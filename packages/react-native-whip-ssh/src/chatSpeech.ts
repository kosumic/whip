import { transcriptKinds } from './transcriptKinds';
import {
  ChatSpeechPart,
  ChatSpeechQueue,
  chatSpeechResponseAvailable,
  type ChatSpeechMessage,
  AutomaticChatSpeechQueue,
  chatSpeechAnnouncement,
  chatSpeechHighlight,
  chatSpeechPresentation,
  speechCaptionSnapshot,
} from './generated-entry';
export { chatSpeechHighlight, chatSpeechPresentation, speechCaptionSnapshot };

export interface ChatSpeechChunk {
  messageId: string;
  partId: string;
  text: string;
  startUtf16: number;
}
import type { NativeAgentTranscriptMessage, NativeAgentTranscriptPart, RuntimeAgentKind } from './index';

function speechPart(part: NativeAgentTranscriptPart): ChatSpeechPart[] {
  switch (part.type) {
    case 'text': return [new ChatSpeechPart.Text({ id: part.id, text: part.text })];
    case 'tool': return [new ChatSpeechPart.Tool({
      // Codex replaces its temporary tool part when the persisted item arrives.
      id: part.callId || part.id,
      tool: part.tool,
      summary: String(part.state.input.question_summary ?? ''),
      questions: part.state.questions ?? [],
    })];
    case 'notice': return [new ChatSpeechPart.Notice({ id: part.id, questions: part.questions ?? [] })];
    case 'attachment':
    case 'image':
    case 'reasoning':
    case 'plan': return [];
  }
}

export function speechMessages(messages: readonly NativeAgentTranscriptMessage[]): ChatSpeechMessage[] {
  return messages.map(message => ({
    id: message.id,
    assistant: message.role === 'assistant',
    completed: message.completedAt !== undefined,
    prose: message.parts.flatMap(speechPart),
  }));
}

export function canReadChatResponse(kind: RuntimeAgentKind, messages: readonly NativeAgentTranscriptMessage[]): boolean {
  return chatSpeechResponseAvailable(transcriptKinds[kind], speechMessages(messages));
}

export function formatChatSpeech(tabName: string, text: string): string {
  return chatSpeechAnnouncement(tabName, text);
}

/** Transfer one immutable selection to the native Rust session owner. */
export function chatSpeechResponseRequest(kind: RuntimeAgentKind, messages: readonly NativeAgentTranscriptMessage[]) {
  const names = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', pi: 'Pi', agy: 'Agy' } as const;
  return { agent: names[kind], messages: speechMessages(messages).map(message => ({
    ...message, prose: message.prose.map(part => ({ [part.tag]: part.inner })),
  })) };
}

export class NativeAutomaticChatSpeechQueue {
  private readonly queue = new AutomaticChatSpeechQueue();

  update(key: string, kind: RuntimeAgentKind, tabName: string, live: boolean, baseline: boolean, messages: readonly NativeAgentTranscriptMessage[]): void {
    this.queue.update(key, transcriptKinds[kind], tabName, live, baseline, speechMessages(messages), BigInt(Date.now()));
  }

  next(): { key: string; text: string } | undefined { return this.queue.next(BigInt(Date.now())); }
  dismissCurrent(): void { this.queue.dismissCurrent(); }
  remove(key: string): void { this.queue.remove(key); }
  reset(): void { this.queue.reset(); }
  dispose(): void { this.queue.uniffiDestroy(); }
}

/** Rust owns content selection, history baselines, formatting and speech order. */
export class NativeChatSpeechQueue {
  private readonly queue = new ChatSpeechQueue();

  update(kind: RuntimeAgentKind, live: boolean, messages: readonly NativeAgentTranscriptMessage[]): void {
    this.queue.update(transcriptKinds[kind], live, speechMessages(messages));
  }

  readResponse(kind: RuntimeAgentKind, messages: readonly NativeAgentTranscriptMessage[]): boolean {
    return this.queue.readResponse(transcriptKinds[kind], speechMessages(messages));
  }

  next(): string | undefined {
    return this.queue.next();
  }

  nextWithSource(): ChatSpeechChunk | undefined {
    const json = this.queue.nextWithSource();
    return json ? JSON.parse(json) as ChatSpeechChunk : undefined;
  }

  dispose(): void {
    this.queue.uniffiDestroy();
  }
}
