import type { HostRuntimeConnection, RuntimeTransferProgress } from 'react-native-whip-ssh';
import type { LocalAttachment } from './attachmentPaste';

export type AttachmentUploadRuntime = Pick<HostRuntimeConnection, 'startAttachmentUpload' | 'cancelTransfer'>;
export interface UploadedAttachment {
  remotePath: string;
  previewUri: string | null;
  dispose: () => void;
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
    const transfer = runtime.startAttachmentUpload(local.nativePath, onProgress);
    const cancel = () => runtime.cancelTransfer(transfer.id);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const { remotePath } = await transfer.result;
      if (signal.aborted) return null;
      if (!remotePath) throw new Error('Native attachment upload returned no remote path');
      const attachment = { remotePath, previewUri: local.previewUri, dispose: local.dispose };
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
