import { File } from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import { NativeModules, Platform } from 'react-native';

import { attachmentUploadName } from '../lib/attachmentPaste';
import { remotePreviewKind } from '../lib/remoteFiles';
import { pickImagesFromLibrary } from './imageLibraryPicker';
import { createAttachmentDirectory } from './remoteFileTransfer';
import {
  operationalErrorDetails,
  recordOperationalDiagnostic,
} from './operationalDiagnostics';

export type AttachmentSource = 'camera' | 'photo' | 'file' | 'clipboard';

export interface LocalAttachment {
  name: string;
  nativePath: string;
  preview: File | null;
  dispose: () => void;
}

export interface PickedAttachment {
  name?: string;
  stage: () => Promise<LocalAttachment>;
  dispose: () => void;
}

export interface ClipboardAttachmentResult {
  uri: string;
  name?: string;
  mimeType?: string;
}

interface ClipboardAttachmentNativeModule {
  hasAttachment(): Promise<boolean>;
  copyAttachment(): Promise<ClipboardAttachmentResult | null>;
}

const clipboardAttachment = Platform.OS === 'android' || Platform.OS === 'ios'
  ? NativeModules.ClipboardAttachment as ClipboardAttachmentNativeModule | undefined
  : undefined;

export async function hasClipboardAttachment(): Promise<boolean> {
  if (!clipboardAttachment) return false;
  try {
    return await clipboardAttachment.hasAttachment();
  } catch (error) {
    recordOperationalDiagnostic('warn', 'Application', 'clipboard-attachment-inspection-failed', {
      operation: 'hasAttachment',
      fallbackUsed: 'no-clipboard-attachment',
      ...operationalErrorDetails(error),
    });
    return false;
  }
}

export async function pickLocalAttachments(source: AttachmentSource): Promise<PickedAttachment[]> {
  if (source === 'photo') {
    const images = await pickImagesFromLibrary();
    return images.map(image => pickedAttachment(image, image.dispose));
  }

  if (source === 'file') {
    const result = await File.pickFileAsync({ multipleFiles: true });
    return result.canceled ? [] : result.result.map(file => pickedAttachment({
      uri: file.uri, name: file.name, mimeType: file.type,
    }));
  }

  let picked: ClipboardAttachmentResult | null = null;
  let disposePicked: (() => void) | undefined;

  if (source === 'camera') {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) throw new Error('Camera permission was not granted');
    const result = await ImagePicker.launchCameraAsync({
      allowsEditing: false,
      mediaTypes: ['images'],
      quality: 1,
    });
    const asset = result.canceled ? null : result.assets[0];
    if (asset) picked = { uri: asset.uri, name: asset.fileName || undefined, mimeType: asset.mimeType };
  } else {
    if (!clipboardAttachment) throw new Error('Clipboard attachments are unavailable in this build');
    const clipboard = await clipboardAttachment.copyAttachment();
    if (clipboard) {
      picked = clipboard;
      disposePicked = () => discardClipboardAttachment(clipboard);
    }
  }

  return picked ? [pickedAttachment(picked, disposePicked)] : [];
}

function pickedAttachment(picked: ClipboardAttachmentResult, disposePicked?: () => void): PickedAttachment {
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    disposePicked?.();
  };
  return {
    name: picked.name,
    stage: async () => {
      try {
        return await stageAttachment(picked);
      } finally {
        dispose();
      }
    },
    dispose,
  };
}

/** The native clipboard adapter owns this temporary file until staging. */
export function discardClipboardAttachment(picked: ClipboardAttachmentResult): void {
  const file = new File(picked.uri);
  if (file.exists) file.delete();
}

export async function stageClipboardAttachment(picked: ClipboardAttachmentResult): Promise<LocalAttachment> {
  try {
    return await stageAttachment(picked);
  } finally {
    discardClipboardAttachment(picked);
  }
}

async function stageAttachment(picked: ClipboardAttachmentResult): Promise<LocalAttachment> {
  const { directory, dispose } = createAttachmentDirectory();
  try {
    const name = attachmentUploadName(picked.name, picked.mimeType);
    const file = new File(directory, name);
    await new File(picked.uri).copy(file, { overwrite: true });
    return {
      name,
      nativePath: decodeURIComponent(file.uri.replace(/^file:\/\//, '')),
      preview: picked.mimeType?.startsWith('image/') || remotePreviewKind(name, 0) === 'image' ? file : null,
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
