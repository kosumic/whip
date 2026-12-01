import type { TranscriptPart } from '../agentChat';
import { remotePreviewKind, type RemotePreviewKind } from './remoteFiles';

export type ChatAttachmentPart = Extract<TranscriptPart, { type: 'attachment' }>;

export function attachmentText(part: ChatAttachmentPart): string {
  return [part.name, part.mimeType, part.source === part.name ? undefined : part.source].filter(Boolean).join('\n');
}

export function attachmentPreviewKind(part: ChatAttachmentPart): RemotePreviewKind {
  const mime = part.mimeType?.toLowerCase().split(';', 1)[0];
  if (mime?.startsWith('video/')) return 'video';
  if (mime?.startsWith('audio/')) return 'audio';
  if (mime?.startsWith('image/') && mime !== 'image/svg+xml') return 'image';
  return remotePreviewKind(part.name, 0);
}
