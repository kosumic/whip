import type { RuntimeRemoteFileEntry } from 'react-native-whip-ssh';
import { remoteEntryName, remotePreviewKind } from '../lib/remoteFiles';
import { cacheRemoteFile, type CachedRemoteFile, type RemoteFileClient } from './remoteFileTransfer';

export interface CachedRemoteImage extends CachedRemoteFile {
  size: number;
}

interface SharedImage {
  key: string;
  size: number;
  references: number;
  download: Promise<CachedRemoteFile>;
  file?: CachedRemoteFile;
}

const metadataRequests = new Map<string, Promise<RuntimeRemoteFileEntry>>();
const images = new Map<string, SharedImage>();
const imagesByUri = new Map<string, SharedImage>();

function assertNotAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('Image acquisition cancelled');
}

function release(image: SharedImage) {
  if (--image.references !== 0) return;
  if (images.get(image.key) === image) images.delete(image.key);
  const file = image.file;
  if (file) {
    if (imagesByUri.get(file.uri) === image) imagesByUri.delete(file.uri);
    image.file = undefined;
    file.dispose();
  }
}

function lease(image: SharedImage, file: CachedRemoteFile): CachedRemoteImage {
  let disposed = false;
  return {
    ...file,
    size: image.size,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      release(image);
    },
  };
}

/** Retain the exact displayed bytes without touching a possibly offline host. */
export function retainRemoteImage(uri: string): CachedRemoteImage | undefined {
  const image = imagesByUri.get(uri);
  if (!image?.file) return undefined;
  image.references += 1;
  return lease(image, image.file);
}

/** Share image transfers and files for as long as at least one viewer owns them. */
export async function acquireRemoteImage(
  client: RemoteFileClient,
  remotePath: string,
  options: { maxBytes?: number; signal?: AbortSignal } = {},
): Promise<CachedRemoteImage> {
  assertNotAborted(options.signal);
  const native = client.native;
  const status = native.status?.();
  const identity = [native.runtimeId, native.runtimeIncarnation, String(status?.generation)];
  const assertCurrent = () => {
    assertNotAborted(options.signal);
    const current = 'activeNative' in client ? client.activeNative : client.native;
    const currentStatus = native.status?.();
    if (current !== native || (status && (currentStatus?.generation !== status.generation || currentStatus.state !== 'connected'))) {
      throw new Error('Host connection changed during image read');
    }
  };
  assertCurrent();

  // Only concurrent metadata reads are shared: a later opener checks freshness.
  const metadataKey = JSON.stringify([...identity, remotePath]);
  let metadata = metadataRequests.get(metadataKey);
  if (!metadata) {
    metadata = Promise.resolve().then(() => native.statRemotePath(remotePath));
    metadataRequests.set(metadataKey, metadata);
    const request = metadata;
    const clear = () => { if (metadataRequests.get(metadataKey) === request) metadataRequests.delete(metadataKey); };
    void request.then(clear, clear);
  }
  const entry = await metadata;
  assertCurrent();
  if (entry.kind === 'directory' || entry.size === undefined
    || remotePreviewKind(remoteEntryName(entry), entry.size) !== 'image'
    || (options.maxBytes !== undefined && entry.size > options.maxBytes)) {
    throw new Error('Image unavailable');
  }

  const key = JSON.stringify([...identity, entry.path, entry.size, entry.modifiedAt]);
  let image = images.get(key);
  if (!image) {
    const created: SharedImage = {
      key,
      size: entry.size,
      references: 0,
      // Pin every low-level read to this native runtime, even if the client changes.
      download: Promise.resolve().then(() => cacheRemoteFile({ native }, entry.path)).then(file => {
        created.file = file;
        imagesByUri.set(file.uri, created);
        return file;
      }, error => {
        if (images.get(key) === created) images.delete(key);
        throw error;
      }),
    };
    images.set(key, created);
    image = created;
  }
  image.references += 1;
  try {
    const file = await image.download;
    assertCurrent();
    return lease(image, file);
  } catch (error) {
    release(image);
    throw error;
  }
}
