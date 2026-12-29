import type { RuntimeRemoteFileEntry } from 'react-native-whip-ssh';
import { MAX_REMOTE_IMAGE_PREVIEW_BYTES } from '../src/lib/remoteFiles';
import { acquireRemoteImage, retainRemoteImage, shareUploadedImage, type CachedRemoteImage } from '../src/services/remoteImageCache';
import { cacheRemoteFile, type CachedRemoteFile, type RemoteFileClient } from '../src/services/remoteFileTransfer';

jest.mock('../src/services/remoteFileTransfer', () => ({ cacheRemoteFile: jest.fn() }));

const PATH = '/repo/image.png';
const CHAT = { preferUpload: true };
const ENTRY: RuntimeRemoteFileEntry = { name: 'image.png', path: PATH, kind: 'file', size: 100, modifiedAt: 1 };
const download = jest.mocked(cacheRemoteFile);
const owned: CachedRemoteImage[] = [];
let sequence = 0;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function file(): CachedRemoteFile {
  const uri = `file:///cache/image-${++sequence}.png`;
  return { uri, nativePath: uri.slice(7), dispose: jest.fn() } as unknown as CachedRemoteFile;
}

function upload(client: RemoteFileClient, path = PATH, size = 100) {
  const local = { exists: true, size };
  const staged = { ...file(), file: local as CachedRemoteFile['file'] };
  const finish = shareUploadedImage(client.native, client.native.status().generation, path, staged);
  return { local, staged, finish };
}

function setup(runtimeId = 'host', runtimeIncarnation = 1, generation = 1n) {
  const native = {
    runtimeId,
    runtimeIncarnation,
    status: jest.fn(() => ({ state: 'connected', generation })),
    statRemotePath: jest.fn().mockResolvedValue(ENTRY),
  };
  const client = { native } as unknown as RemoteFileClient;
  return { native, client };
}

async function acquire(client: RemoteFileClient, path = PATH, options?: Parameters<typeof acquireRemoteImage>[2]) {
  const image = await acquireRemoteImage(client, path, options);
  owned.push(image);
  return image;
}

beforeEach(() => {
  jest.clearAllMocks();
  download.mockImplementation(async () => file());
});
afterEach(() => { owned.splice(0).forEach(image => image.dispose()); });

test('chat shares an upload on its original connection while a file browser still checks for remote edits', async () => {
  const { client, native } = setup();
  const { staged, finish } = upload(client);
  const chat = await acquire(setup().client, PATH, CHAT);
  expect(chat.uri).toBe(staged.uri);
  expect(download).not.toHaveBeenCalled();

  const browser = await acquire(client);
  expect(native.statRemotePath).toHaveBeenCalledWith(PATH);
  expect(browser.uri).not.toBe(staged.uri);
  for (const other of [setup('other'), setup('host', 2), setup('host', 1, 2n)]) {
    const image = await acquire(other.client, PATH, CHAT);
    expect(other.native.statRemotePath).toHaveBeenCalledWith(PATH);
    expect(image.uri).not.toBe(staged.uri);
  }
  finish();
  expect(staged.dispose).not.toHaveBeenCalled();
  chat.dispose();
  expect(staged.dispose).toHaveBeenCalledTimes(1);
});

test('discarding a draft drops its local image instead of keeping it for a later chat', async () => {
  const { client, native } = setup();
  const { staged, finish } = upload(client);
  finish();
  expect(staged.dispose).toHaveBeenCalledTimes(1);
  expect((await acquire(client, PATH, CHAT)).uri).not.toBe(staged.uri);
  expect(native.statRemotePath).toHaveBeenCalledWith(PATH);
});

test('a chat image budget and cancellation apply to local uploads without remote work', async () => {
  const { client, native } = setup();
  const { finish, staged } = upload(client);
  const controller = new AbortController();
  controller.abort();
  await expect(acquire(client, PATH, { ...CHAT, signal: controller.signal })).rejects.toThrow('cancelled');
  await expect(acquire(client, PATH, { ...CHAT, maxBytes: 99 })).rejects.toThrow('Image unavailable');
  expect((await acquire(client, PATH, { ...CHAT, maxBytes: 100 })).uri).toBe(staged.uri);
  expect(native.statRemotePath).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
  finish();
});

test('sending an oversized image releases the local copy and preserves the preview limit', async () => {
  const { client, native } = setup();
  const size = MAX_REMOTE_IMAGE_PREVIEW_BYTES + 1;
  const { staged, finish } = upload(client, PATH, size);
  finish('sent');
  expect(staged.dispose).toHaveBeenCalledTimes(1);
  native.statRemotePath.mockResolvedValue({ ...ENTRY, size });
  await expect(acquire(client, PATH, CHAT)).rejects.toThrow('Image unavailable');
  expect(download).not.toHaveBeenCalled();
});

test.each(['missing', 'truncated'])('a %s local upload falls back to a fresh remote download', async failure => {
  const { client, native } = setup();
  const { staged, local, finish } = upload(client);
  finish('sent');
  if (failure === 'missing') local.exists = false;
  else local.size -= 1;
  const chat = await acquire(client, PATH, CHAT);
  expect(chat.uri).not.toBe(staged.uri);
  expect(native.statRemotePath).toHaveBeenCalledWith(PATH);
  expect(download).toHaveBeenCalledTimes(1);
  expect(staged.dispose).toHaveBeenCalledTimes(1);
});

test('eviction frees older uploads only after the last gallery viewer closes', async () => {
  const { client, native } = setup();
  const { staged, finish } = upload(client, PATH, MAX_REMOTE_IMAGE_PREVIEW_BYTES);
  finish('sent');
  const chat = await acquire(client, PATH, CHAT);
  const gallery = retainRemoteImage(chat.uri)!;
  chat.dispose();
  for (let i = 0; i < 4; i++) {
    upload(client, `/repo/large-${i}.png`, MAX_REMOTE_IMAGE_PREVIEW_BYTES).finish('sent');
  }
  expect(native.statRemotePath).not.toHaveBeenCalled();
  expect(gallery.uri).toBe(staged.uri);
  expect(staged.dispose).not.toHaveBeenCalled();
  gallery.dispose();
  expect(staged.dispose).toHaveBeenCalledTimes(1);
  expect((await acquire(client, PATH, CHAT)).uri).not.toBe(staged.uri);
  expect(download).toHaveBeenCalledTimes(1);
});

test('reopening a sent image keeps it among the 32 most recent small uploads', async () => {
  const { client, native } = setup();
  const paths = Array.from({ length: 32 }, (_, index) => `/repo/small-${index}.png`);
  const images = paths.map(path => {
    const { staged, finish } = upload(client, path);
    finish('sent');
    return staged;
  });
  (await acquire(client, paths[0], CHAT)).dispose();
  upload(client, '/repo/next.png').finish('sent');
  expect(images[1].dispose).toHaveBeenCalledTimes(1);
  expect((await acquire(client, paths[0], CHAT)).uri).toBe(images[0].uri);
  expect(native.statRemotePath).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
});

test('shares concurrent metadata and downloads while every viewer owns an independent lease', async () => {
  const { client, native } = setup();
  const started = deferred<undefined>();
  const pending = deferred<CachedRemoteFile>();
  const cached = file();
  download.mockImplementationOnce(() => { started.resolve(undefined); return pending.promise; });
  const first = acquire(client);
  const second = acquire(client);
  await started.promise;
  expect(native.statRemotePath).toHaveBeenCalledTimes(1);
  expect(download).toHaveBeenCalledTimes(1);
  pending.resolve(cached);
  const [inline, gallery] = await Promise.all([first, second]);
  expect(inline.uri).toBe(gallery.uri);
  expect(inline).not.toBe(gallery);
  expect(inline.size).toBe(ENTRY.size);
  inline.dispose();
  inline.dispose();
  expect(cached.dispose).not.toHaveBeenCalled();
  gallery.dispose();
  gallery.dispose();
  expect(cached.dispose).toHaveBeenCalledTimes(1);
  expect(retainRemoteImage(cached.uri)).toBeUndefined();
});

test('reuses a loaded file across client wrappers for the same native runtime', async () => {
  const first = setup();
  const second = setup();
  const inline = await acquire(first.client);
  const preview = await acquire(second.client);
  expect(second.native.statRemotePath).toHaveBeenCalledTimes(1);
  expect(preview.uri).toBe(inline.uri);
  expect(download).toHaveBeenCalledTimes(1);
});

test('isolates hosts, runtime incarnations, and SSH generations with the same remote path', async () => {
  const clients = [setup(), setup('another-host'), setup('host', 2), setup('host', 1, 2n)];
  const images = await Promise.all(clients.map(({ client }) => acquire(client)));
  expect(new Set(images.map(image => image.uri)).size).toBe(4);
  expect(download).toHaveBeenCalledTimes(4);
});

test('shares the normalized path returned by stat for different lexical paths', async () => {
  const { client, native } = setup();
  const images = await Promise.all([acquire(client, './image.png'), acquire(client, '/repo/./image.png')]);
  expect(native.statRemotePath).toHaveBeenCalledWith('./image.png');
  expect(native.statRemotePath).toHaveBeenCalledWith('/repo/./image.png');
  expect(images[0].uri).toBe(images[1].uri);
  expect(download).toHaveBeenCalledTimes(1);
  expect(download).toHaveBeenCalledWith({ native }, PATH);
});

test('checks metadata for each new opener and preserves old leases when a file changes', async () => {
  const { client, native } = setup();
  const cached = [file(), file(), file()];
  cached.forEach(value => { download.mockResolvedValueOnce(value); });
  native.statRemotePath.mockResolvedValueOnce(ENTRY)
    .mockResolvedValueOnce({ ...ENTRY, modifiedAt: 2 })
    .mockResolvedValueOnce({ ...ENTRY, modifiedAt: 2, size: 101 });
  const first = await acquire(client);
  const second = await acquire(client);
  const third = await acquire(client);
  expect(native.statRemotePath).toHaveBeenCalledTimes(3);
  expect(download).toHaveBeenCalledTimes(3);
  expect([first.uri, second.uri, third.uri]).toEqual(cached.map(value => value.uri));
  second.dispose();
  expect(cached[0].dispose).not.toHaveBeenCalled();
  expect(cached[1].dispose).toHaveBeenCalledTimes(1);
  expect(cached[2].dispose).not.toHaveBeenCalled();
});

test('retains the exact displayed file after disconnect without reading the client', async () => {
  const { client } = setup();
  const cached = file();
  download.mockResolvedValueOnce(cached);
  const inline = await acquire(client);
  Object.defineProperty(client, 'native', { get() { throw new Error('Disconnected'); } });
  const gallery = retainRemoteImage(inline.uri)!;
  owned.push(gallery);
  expect(gallery.uri).toBe(inline.uri);
  inline.dispose();
  expect(cached.dispose).not.toHaveBeenCalled();
  gallery.dispose();
  expect(cached.dispose).toHaveBeenCalledTimes(1);
  expect(retainRemoteImage(inline.uri)).toBeUndefined();
});

test('discards the file after the last release and downloads again on a later acquisition', async () => {
  const { client } = setup();
  const first = await acquire(client);
  first.dispose();
  const second = await acquire(client);
  expect(second.uri).not.toBe(first.uri);
  expect(download).toHaveBeenCalledTimes(2);
});

test('failed metadata and shared downloads remain retryable', async () => {
  const { client, native } = setup();
  native.statRemotePath.mockRejectedValueOnce(new Error('Stat failed'));
  await expect(acquire(client)).rejects.toThrow('Stat failed');
  expect(download).not.toHaveBeenCalled();
  download.mockRejectedValueOnce(new Error('Download failed'));
  const failures = await Promise.allSettled([acquire(client), acquire(client)]);
  expect(failures).toEqual([
    { status: 'rejected', reason: new Error('Download failed') },
    { status: 'rejected', reason: new Error('Download failed') },
  ]);
  expect(download).toHaveBeenCalledTimes(1);
  await expect(acquire(client)).resolves.toMatchObject({ size: ENTRY.size });
  expect(download).toHaveBeenCalledTimes(2);
});

test.each([
  { entry: { ...ENTRY, kind: 'directory' as const } },
  { entry: { ...ENTRY, size: undefined } },
  { entry: { ...ENTRY, size: Number.NaN } },
  { entry: { ...ENTRY, size: -1 } },
  { entry: { ...ENTRY, size: MAX_REMOTE_IMAGE_PREVIEW_BYTES + 1 } },
  { entry: { ...ENTRY, name: 'file.txt' } },
  { entry: ENTRY, maxBytes: 99 },
])('rejects unavailable images or a caller byte limit before downloading: %p', async ({ entry, maxBytes }) => {
  const { client, native } = setup();
  native.statRemotePath.mockResolvedValue(entry);
  await expect(acquire(client, PATH, { maxBytes })).rejects.toThrow('Image unavailable');
  expect(download).not.toHaveBeenCalled();
});

test('rejects metadata from a previous SSH generation before starting a transfer', async () => {
  const { client, native } = setup();
  const metadata = deferred<RuntimeRemoteFileEntry>();
  native.statRemotePath.mockReturnValueOnce(metadata.promise);
  const pending = acquire(client);
  native.status.mockReturnValue({ state: 'connected', generation: 2n });
  metadata.resolve(ENTRY);
  await expect(pending).rejects.toThrow('Host connection changed');
  expect(download).not.toHaveBeenCalled();
});

test('a replaced client releases only its own pending lease and cannot redirect the download', async () => {
  const { client, native } = setup();
  const otherClient = { native } as unknown as RemoteFileClient;
  const started = deferred<undefined>();
  const pending = deferred<CachedRemoteFile>();
  const cached = file();
  download.mockImplementationOnce(() => { started.resolve(undefined); return pending.promise; });
  const obsolete = acquire(client);
  const surviving = acquire(otherClient);
  await started.promise;
  Object.assign(client, { native: setup('replacement').native });
  pending.resolve(cached);
  await expect(obsolete).rejects.toThrow('Host connection changed');
  const image = await surviving;
  expect(download).toHaveBeenCalledWith({ native }, PATH);
  expect(cached.dispose).not.toHaveBeenCalled();
  image.dispose();
  expect(cached.dispose).toHaveBeenCalledTimes(1);
});

test('disposes a completed download when its only requester has disconnected', async () => {
  const { client, native } = setup();
  const started = deferred<undefined>();
  const pending = deferred<CachedRemoteFile>();
  const cached = file();
  download.mockImplementationOnce(() => { started.resolve(undefined); return pending.promise; });
  const obsolete = acquire(client);
  await started.promise;
  native.status.mockReturnValue({ state: 'disconnected', generation: 1n });
  pending.resolve(cached);
  await expect(obsolete).rejects.toThrow('Host connection changed');
  expect(cached.dispose).toHaveBeenCalledTimes(1);
  expect(retainRemoteImage(cached.uri)).toBeUndefined();
});

test('does not admit metadata or download work for a cancelled acquisition', async () => {
  const { client, native } = setup();
  const controller = new AbortController();
  controller.abort();
  await expect(acquire(client, PATH, { signal: controller.signal })).rejects.toThrow('cancelled');
  expect(native.statRemotePath).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
});

test('does not start a download when its requester unmounts during stat', async () => {
  const { client, native } = setup();
  const metadata = deferred<RuntimeRemoteFileEntry>();
  native.statRemotePath.mockReturnValueOnce(metadata.promise);
  const controller = new AbortController();
  const pending = acquire(client, PATH, { signal: controller.signal });
  await Promise.resolve();
  expect(native.statRemotePath).toHaveBeenCalledTimes(1);
  controller.abort();
  metadata.resolve(ENTRY);
  await expect(pending).rejects.toThrow('cancelled');
  expect(download).not.toHaveBeenCalled();
});

test('aborting an in-flight acquisition preserves another viewer of the shared download', async () => {
  const { client } = setup();
  const started = deferred<undefined>();
  const pending = deferred<CachedRemoteFile>();
  const cached = file();
  download.mockImplementationOnce(() => { started.resolve(undefined); return pending.promise; });
  const controller = new AbortController();
  const cancelled = acquire(client, PATH, { signal: controller.signal });
  const surviving = acquire(client);
  await started.promise;
  controller.abort();
  pending.resolve(cached);
  await expect(cancelled).rejects.toThrow('cancelled');
  const image = await surviving;
  expect(download).toHaveBeenCalledTimes(1);
  expect(image.uri).toBe(cached.uri);
  expect(cached.dispose).not.toHaveBeenCalled();
  image.dispose();
  expect(cached.dispose).toHaveBeenCalledTimes(1);
});
