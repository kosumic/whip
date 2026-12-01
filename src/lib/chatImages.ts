import type { AgentTranscript } from '../agentChat';
import { markdownImageTargets } from './markdownRemoteLinks';
import { attachmentPreviewKind } from './chatAttachments';

export interface ChatImage {
  source: string;
  scope: string;
}

export function chatImageScope(messageId: string, partId?: string): string {
  return JSON.stringify([messageId, partId]);
}

/** Build the gallery only when opened, including images outside mounted rows. */
export function chatImages(transcript: AgentTranscript): ChatImage[] {
  const images: ChatImage[] = [];
  for (const message of transcript.messages) {
    for (const part of message.parts) {
      const scope = chatImageScope(message.id, message.role === 'user' ? undefined : part.id);
      const sources: string[] = [];
      if (part.type === 'image') sources.push(part.source);
      if (part.type === 'attachment' && part.source && attachmentPreviewKind(part) === 'image') sources.push(part.source);
      if (message.role !== 'user') {
        if (part.type === 'tool') {
          sources.push(...(part.state.viewedImages ?? []).flatMap(image => image.source ? [image.source] : []));
        }
        const markdown = part.type === 'tool' ? part.state.output
          : part.type === 'notice' ? part.summary
          : part.type === 'text' || part.type === 'reasoning' || part.type === 'plan' ? part.text : undefined;
        if (markdown) sources.push(...markdownImageTargets(markdown).map(image => image.target));
      }
      images.push(...[...new Set(sources)].map(source => ({ source, scope })));
    }
  }
  return images;
}
