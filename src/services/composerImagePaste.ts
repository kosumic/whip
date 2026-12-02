import {
  DeviceEventEmitter,
  NativeEventEmitter,
  NativeModules,
  Platform,
} from 'react-native';
import type { RuntimeTransferProgress } from 'react-native-whip-ssh';

import {
  discardClipboardAttachment,
  stageClipboardAttachment,
  type ClipboardAttachmentResult,
} from './attachmentPaste';
import { uploadLocalAttachment, type AttachmentUploadRuntime } from './attachmentUpload';
import { reportBackgroundFailure } from './backgroundOperations';

const COMPOSER_IMAGE_PASTE_EVENT = 'WhipComposerImagePaste';
let bindingSequence = 0;

interface ComposerPasteNativeModule {
  attachInput(tag: number, token: string): Promise<void>;
  detachInput(token: string): Promise<void>;
  takePasteAttachment(token: string, uri: string): Promise<boolean>;
  addListener(event: string): void;
  removeListeners(count: number): void;
}

interface ComposerImagePasteEvent {
  token: string;
  attachment?: ClipboardAttachmentResult;
  error?: string;
}

type ComposerPasteEvents = {
  [COMPOSER_IMAGE_PASTE_EVENT]: [event: ComposerImagePasteEvent];
};

export function watchComposerImagePaste(
  tag: number,
  onPaste: (attachment: ClipboardAttachmentResult) => void,
  onError: (error: Error) => void,
): () => void {
  const native = NativeModules.ClipboardAttachment as
    ComposerPasteNativeModule | undefined;
  if (
    (Platform.OS !== 'ios' && Platform.OS !== 'android') ||
    !native?.attachInput
  )
    return () => {};
  const token = `${tag}:${++bindingSequence}`;
  let live = true;
  const emitter: Pick<NativeEventEmitter<ComposerPasteEvents>, 'addListener'> =
    Platform.OS === 'ios' ? new NativeEventEmitter<ComposerPasteEvents>(native) : DeviceEventEmitter;
  const subscription = emitter.addListener(
    COMPOSER_IMAGE_PASTE_EVENT,
    (event: ComposerImagePasteEvent) => {
      if (event.token !== token) return;
      if (event.error) {
        if (live) onError(new Error(event.error));
        return;
      }
      const attachment = event.attachment;
      if (!attachment) return;
      reportBackgroundFailure(
        (async () => {
          // Acknowledging ownership prevents native teardown from deleting a file
          // while its upload is being staged. Unclaimed events are cleaned natively.
          if (!(await native.takePasteAttachment(token, attachment.uri)))
            return;
          if (!live) {
            discardClipboardAttachment(attachment);
            return;
          }
          try {
            onPaste(attachment);
          } catch (error) {
            discardClipboardAttachment(attachment);
            onError(error instanceof Error ? error : new Error(String(error)));
          }
        })().catch(error => {
          if (live)
            onError(error instanceof Error ? error : new Error(String(error)));
          throw error;
        }),
        'composer-image-paste',
      );
    },
  );
  reportBackgroundFailure(
    native.attachInput(tag, token).catch(error => {
      if (live)
        onError(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }),
    'composer-image-paste-attach',
  );
  return () => {
    live = false;
    subscription.remove();
    reportBackgroundFailure(
      native.detachInput(token),
      'composer-image-paste-detach',
    );
  };
}

export function uploadPastedComposerImage(
  runtime: AttachmentUploadRuntime,
  picked: ClipboardAttachmentResult,
  onProgress?: (progress: RuntimeTransferProgress) => void,
) {
  const controller = new AbortController();
  return {
    result: uploadLocalAttachment(runtime, stageClipboardAttachment(picked), controller.signal, onProgress),
    cancel: () => controller.abort(),
  };
}
