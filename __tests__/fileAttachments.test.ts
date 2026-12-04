const mockPickFileAsync = jest.fn();
const mockFiles = new Map<string, string>();
const mockDirectories = new Set<string>();
const mockCopiedSources: string[] = [];
let mockCopyFailureUri: string | null = null;

jest.mock('react-native', () => ({ NativeModules: {}, Platform: { OS: 'ios' } }));
jest.mock('expo-image-picker', () => ({}));
jest.mock('../src/services/imageLibraryPicker', () => ({}));
jest.mock('../src/services/operationalDiagnostics', () => ({
  recordOperationalDiagnostic: jest.fn(),
  operationalErrorDetails: () => ({}),
}));
jest.mock('expo-file-system', () => ({
  Paths: { cache: 'file:///cache' },
  Directory: class {
    uri: string;

    constructor(parent: string, name: string) { this.uri = `${parent}/${name}`; }
    get exists() { return mockDirectories.has(this.uri); }
    create() { mockDirectories.add(this.uri); }
    delete() {
      mockDirectories.delete(this.uri);
      for (const uri of mockFiles.keys()) {
        if (uri.startsWith(`${this.uri}/`)) mockFiles.delete(uri);
      }
    }
  },
  File: class {
    uri: string;

    static pickFileAsync(options: unknown) { return mockPickFileAsync(options); }
    constructor(parent: string | { uri: string }, name?: string) {
      this.uri = typeof parent === 'string' ? parent : `${parent.uri}/${name}`;
    }
    get exists() { return mockFiles.has(this.uri); }
    copy(destination: { uri: string }) {
      mockCopiedSources.push(this.uri);
      mockFiles.set(destination.uri, mockFiles.get(this.uri)!);
      if (this.uri === mockCopyFailureUri) throw new Error('Storage is full');
    }
    delete() { mockFiles.delete(this.uri); }
  },
}));

import { pickLocalAttachments } from '../src/services/attachmentPaste';

const first = { uri: 'content://provider/first', name: 'same.txt', type: 'text/plain' };
const second = { uri: 'file:///documents/same.txt', name: 'same.txt', type: 'text/plain' };

beforeEach(() => {
  mockPickFileAsync.mockReset();
  mockFiles.clear();
  mockDirectories.clear();
  mockCopiedSources.length = 0;
  mockCopyFailureUri = null;
  mockFiles.set(first.uri, 'first document');
  mockFiles.set(second.uri, 'second document');
  mockPickFileAsync.mockResolvedValue({ canceled: false, result: [first, second] });
});

test('returns every selected file in order and stages only on demand', async () => {
  const picked = await pickLocalAttachments('file');

  expect(mockPickFileAsync).toHaveBeenCalledWith({ multipleFiles: true });
  expect(picked.map(file => file.name)).toEqual([first.name, second.name]);
  expect(mockCopiedSources).toEqual([]);
  expect(mockDirectories.size).toBe(0);

  const attachment = await picked[0].stage();
  expect(mockCopiedSources).toEqual([first.uri]);
  expect(mockFiles.get(`file://${attachment.nativePath}`)).toBe('first document');
  attachment.dispose();
  picked.forEach(file => file.dispose());
  expect(mockFiles.has(first.uri)).toBe(true);
  expect(mockFiles.has(second.uri)).toBe(true);
  expect(mockDirectories.size).toBe(0);
});

test('keeps duplicate filenames in separate cache directories', async () => {
  const picked = await pickLocalAttachments('file');
  const attachments = [];
  for (const file of picked) attachments.push(await file.stage());

  expect(attachments[0].nativePath).not.toBe(attachments[1].nativePath);
  expect(mockFiles.get(`file://${attachments[0].nativePath}`)).toBe('first document');
  expect(mockFiles.get(`file://${attachments[1].nativePath}`)).toBe('second document');
  expect(attachments.every(file => file.previewUri === null)).toBe(true);
  attachments.forEach(file => file.dispose());
  expect(mockFiles.size).toBe(2);
  expect(mockDirectories.size).toBe(0);
});

test('cancelling the picker returns an empty selection without staging', async () => {
  mockPickFileAsync.mockResolvedValue({ canceled: true, result: null });

  await expect(pickLocalAttachments('file')).resolves.toEqual([]);

  expect(mockCopiedSources).toEqual([]);
  expect(mockFiles.size).toBe(2);
  expect(mockDirectories.size).toBe(0);
});

test('discarding queued files preserves the provider originals', async () => {
  const picked = await pickLocalAttachments('file');
  for (const file of picked) {
    file.dispose();
    file.dispose();
  }

  expect(mockCopiedSources).toEqual([]);
  expect(mockFiles.get(first.uri)).toBe('first document');
  expect(mockFiles.get(second.uri)).toBe('second document');
});

test('a staging failure cleans its partial copy and leaves other selected files usable', async () => {
  const picked = await pickLocalAttachments('file');
  mockCopyFailureUri = first.uri;

  await expect(picked[0].stage()).rejects.toThrow('Storage is full');
  expect(mockDirectories.size).toBe(0);
  expect(mockFiles.size).toBe(2);
  const attachment = await picked[1].stage();
  expect(mockFiles.get(`file://${attachment.nativePath}`)).toBe('second document');

  attachment.dispose();
  picked.forEach(file => file.dispose());
  expect(mockDirectories.size).toBe(0);
  expect(mockFiles.size).toBe(2);
});

test('keeps image previews for image files selected alongside documents', async () => {
  const image = { uri: 'content://provider/photo', name: 'photo.png', type: 'image/png' };
  mockFiles.set(image.uri, 'image contents');
  mockPickFileAsync.mockResolvedValue({ canceled: false, result: [first, image] });

  const picked = await pickLocalAttachments('file');
  const attachment = await picked[1].stage();

  expect(attachment.previewUri).toBe(`file://${attachment.nativePath}`);
  attachment.dispose();
  expect(mockFiles.has(image.uri)).toBe(true);
});
