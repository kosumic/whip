import type { HostRuntimeConnection, RuntimeRemoteFileEntry } from 'react-native-whip-ssh';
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

// Keep the original files on disk between sending a prompt and mounting its rows.
const MAX_RECENT_UPLOADS = 32;
const MAX_RECENT_UPLOAD_BYTES = 64 * 1024 * 1024;
const recentUploads = new Set<SharedImage>();
let recentUploadBytes = 0;

type ImageRuntime = Pick<HostRuntimeConnection, 'runtimeId' | 'runtimeIncarnation'>;

function imageIdentity(native: ImageRuntime, generation: bigint) {
  return [native.runtimeId, native.runtimeIncarnation, String(generation)];
}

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

function forgetUpload(image: SharedImage) {
  if (!recentUploads.delete(image)) return;
  recentUploadBytes -= image.size;
  release(image);
}

function localSize({ file }: CachedRemoteFile) {
  try {
    return file.exists ? file.size : undefined;
  } catch {
    // The system can reclaim cache files at any time.
    return undefined;
  }
}

/** Share a unique attachment path immediately. Only sent drafts transfer their ownership to the cache. */
export function shareUploadedImage(
  native: ImageRuntime,
  generation: bigint,
  remotePath: string,
  file: CachedRemoteFile,
): (reason?: 'sent') => void {
  const size = localSize(file);
  if (!size || remotePreviewKind(remotePath, size) !== 'image') return file.dispose;
  const key = JSON.stringify([...imageIdentity(native, generation), remotePath]);
  const previous = images.get(key);
  if (previous) forgetUpload(previous);
  const image: SharedImage = { key, size, references: 1, file, download: Promise.resolve(file) };
  images.set(key, image);
  imagesByUri.set(file.uri, image);
  let disposed = false;
  return reason => {
    if (disposed) return;
    disposed = true;
    if (reason !== 'sent' || images.get(key) !== image) {
      release(image);
      return;
    }
    recentUploads.add(image);
    recentUploadBytes += size;
    while (recentUploads.size > MAX_RECENT_UPLOADS || recentUploadBytes > MAX_RECENT_UPLOAD_BYTES) {
      const oldest = recentUploads.values().next().value;
      if (!oldest) break;
      forgetUpload(oldest);
    }
  };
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

/** Chat can show the original upload. File browsers always check the current remote contents. */
export async function acquireRemoteImage(
  client: RemoteFileClient,
  remotePath: string,
  options: { maxBytes?: number; signal?: AbortSignal; preferUpload?: boolean } = {},
): Promise<CachedRemoteImage> {
  assertNotAborted(options.signal);
  const native = client.native;
  const status = native.status?.();
  const identity = imageIdentity(native, status?.generation);
  const assertCurrent = () => {
    assertNotAborted(options.signal);
    const current = 'activeNative' in client ? client.activeNative : client.native;
    const currentStatus = native.status?.();
    if (current !== native || (status && (currentStatus?.generation !== status.generation || currentStatus.state !== 'connected'))) {
      throw new Error('Host connection changed during image read');
    }
  };
  assertCurrent();

  const metadataKey = JSON.stringify([...identity, remotePath]);
  const upload = options.preferUpload && images.get(metadataKey);
  if (upload && upload.file) {
    if (localSize(upload.file) === upload.size) {
      if (options.maxBytes !== undefined && upload.size > options.maxBytes) throw new Error('Image unavailable');
      if (recentUploads.delete(upload)) recentUploads.add(upload);
      upload.references += 1;
      return lease(upload, upload.file);
    }
    images.delete(metadataKey);
    forgetUpload(upload);
  }

  // Only concurrent metadata reads are shared: a later opener checks freshness.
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
