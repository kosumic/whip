import type { HostRuntimeConnection, RuntimeTransferProgress } from 'react-native-whip-ssh';
import type { LocalAttachment } from './attachmentPaste';
import { shareUploadedImage } from './remoteImageCache';

export type AttachmentUploadRuntime = Pick<HostRuntimeConnection,
  'startAttachmentUpload' | 'cancelTransfer' | 'runtimeId' | 'runtimeIncarnation' | 'status'>;

export interface UploadedAttachment {
  remotePath: string;
  previewUri: string | null;
  /** Passing 'sent' transfers an eligible preview to chat. Discarded drafts release it immediately. */
  dispose: (reason?: 'sent') => void;
}

export async function uploadLocalAttachment(
  runtime: AttachmentUploadRuntime,
  staged: Promise<LocalAttachment | null>,
  signal: AbortSignal,
  onProgress?: (progress: RuntimeTransferProgress) => void,
): Promise<UploadedAttachment | null> {
  let local: LocalAttachment | null = null;
  try {
    local = await staged;
    if (!local || signal.aborted) return null;
    const generation = local.preview ? runtime.status().generation : undefined;
    const transfer = runtime.startAttachmentUpload(local.nativePath, onProgress);
    const cancel = () => runtime.cancelTransfer(transfer.id);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const { remotePath } = await transfer.result;
      if (signal.aborted) return null;
      if (!remotePath) throw new Error('Native attachment upload returned no remote path');
      const { preview, nativePath, dispose } = local;
      const attachment: UploadedAttachment = {
        remotePath,
        previewUri: preview?.uri ?? null,
        dispose: preview && generation !== undefined
          ? shareUploadedImage(runtime, generation, remotePath, {
              file: preview, uri: preview.uri, nativePath, runtimeId: runtime.runtimeId, dispose,
            })
          : dispose,
      };
      local = null;
      return attachment;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  } catch (error) {
    if (signal.aborted) return null;
    throw error;
  } finally {
    local?.dispose();
  }
}
