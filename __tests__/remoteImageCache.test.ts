import type { RuntimeRemoteFileEntry } from 'react-native-whip-ssh';
import { MAX_REMOTE_IMAGE_PREVIEW_BYTES } from '../src/lib/remoteFiles';
import { acquireRemoteImage, retainRemoteImage, type CachedRemoteImage } from '../src/services/remoteImageCache';
import { cacheRemoteFile, type CachedRemoteFile, type RemoteFileClient } from '../src/services/remoteFileTransfer';

jest.mock('../src/services/remoteFileTransfer', () => ({ cacheRemoteFile: jest.fn() }));

const PATH = '/repo/image.png';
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
