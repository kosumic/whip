import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Alert } from 'react-native';

import { AttachmentPasteSheet } from '../src/components/AttachmentPasteSheet';
import { hasClipboardAttachment, pickLocalAttachments } from '../src/services/attachmentPaste';

jest.mock('react-native-css-interop/jsx-runtime', () => jest.requireActual('react/jsx-runtime'));
jest.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: jest.fn() },
  Modal: 'Modal',
  Pressable: 'Pressable',
  View: 'View',
}));
jest.mock('lucide-react-native/icons/camera', () => ('Camera'));
jest.mock('lucide-react-native/icons/clipboard', () => ('Clipboard'));
jest.mock('lucide-react-native/icons/file-up', () => ('FileUp'));
jest.mock('lucide-react-native/icons/image', () => ('Image'));
jest.mock('lucide-react-native/icons/paperclip', () => ('Paperclip'));
jest.mock('lucide-react-native/icons/x', () => ('X'));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('../src/services/attachmentPaste', () => ({
  hasClipboardAttachment: jest.fn(),
  pickLocalAttachments: jest.fn(),
}));
jest.mock('../src/services/remoteFileTransfer', () => ({ cacheRemoteFile: jest.fn() }));
jest.mock('../src/theme', () => ({ useTheme: () => ({ colors: {} }) }));
jest.mock('../src/components/app-ui', () => ({ hapticPress: (callback: () => void) => callback }));
jest.mock('../src/components/ui/button', () => ({ Button: 'Button' }));
jest.mock('../src/components/ui/text', () => ({ Text: 'Text' }));
jest.mock('../src/components/GlassSurface', () => ({ GlassSurface: 'GlassSurface' }));
jest.mock('../src/services/operationalDiagnostics', () => ({
  recordOperationalDiagnostic: jest.fn(),
  operationalErrorDetails: () => ({}),
}));

const startAttachmentUpload = jest.fn();
const runtime = {
  runtimeId: 'host', runtimeIncarnation: 1,
  status: () => ({ state: 'connected' as const, generation: 1n, reconnectAttempt: 0 }),
  startAttachmentUpload, cancelTransfer: jest.fn(),
};
const finishUpload = jest.fn();
const onUploadStart = jest.fn((_name: string | undefined, _cancel: () => void) => ({ finish: finishUpload, onProgress: jest.fn() }));
const onClose = jest.fn();
let renderer: ReactTestRenderer;

function sheet(visible: boolean) {
  return <AttachmentPasteSheet runtime={runtime} visible={visible} onUploadStart={onUploadStart} onClose={onClose} />;
}

async function mount() {
  await act(async () => {
    renderer = create(sheet(true));
  });
}

function attachmentAction(source: string) {
  return renderer.root.findAll(node => String(node.type) === 'Button'
    && node.findAll(child => String(child.type) === 'Text' && child.props.children === `attachments.${source}`).length > 0);
}

function clipboardAction() {
  return attachmentAction('clipboard');
}

function selectedAttachment(name: string) {
  const local = { name, nativePath: `/cache/${name}`, preview: null, dispose: jest.fn() };
  return { local, picked: { name, stage: jest.fn(async () => local), dispose: jest.fn() } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  jest.clearAllMocks();
  onClose.mockReset();
  startAttachmentUpload.mockReset();
  onUploadStart.mockImplementation(() => ({ finish: finishUpload, onProgress: jest.fn() }));
  jest.mocked(pickLocalAttachments).mockReset();
  jest.mocked(hasClipboardAttachment).mockResolvedValue(true);
});
afterEach(() => act(() => renderer?.unmount()));

test('an empty clipboard has no attachment action', async () => {
  jest.mocked(hasClipboardAttachment).mockResolvedValue(false);
  await mount();
  expect(clipboardAction()).toHaveLength(0);
  expect(startAttachmentUpload).not.toHaveBeenCalled();
  expect(Alert.alert).not.toHaveBeenCalled();
});

test('clearing the clipboard after opening the menu returns to idle without an error', async () => {
  jest.mocked(pickLocalAttachments).mockResolvedValue([]);
  await mount();
  expect(clipboardAction()).toHaveLength(1);
  await act(async () => { await clipboardAction()[0].props.onPress(); });
  expect(startAttachmentUpload).not.toHaveBeenCalled();
  expect(finishUpload).not.toHaveBeenCalled();
  expect(Alert.alert).not.toHaveBeenCalled();
  expect(clipboardAction()).toHaveLength(0);
  expect(renderer.root.findAll(node => String(node.type) === 'ActivityIndicator')).toHaveLength(0);
});

test('genuine attachment failures remain visible', async () => {
  jest.mocked(pickLocalAttachments).mockRejectedValue(new Error('Storage is full'));
  await mount();
  await act(async () => { await clipboardAction()[0].props.onPress(); });
  expect(Alert.alert).toHaveBeenCalledWith('attachments.failedTitle', 'Error: Storage is full');
  expect(startAttachmentUpload).not.toHaveBeenCalled();
});

async function startPendingUpload() {
  const { local, picked } = selectedAttachment('file');
  const staging = deferred<typeof local>();
  picked.stage.mockReturnValue(staging.promise);
  jest.mocked(pickLocalAttachments).mockResolvedValue([picked]);
  let complete!: (result: { remotePath: string }) => void;
  const result = new Promise(resolve => { complete = resolve; });
  startAttachmentUpload.mockReturnValue({ id: 'upload-1', result });
  await mount();
  onClose.mockImplementation(() => renderer.update(sheet(false)));
  await act(async () => { void clipboardAction()[0].props.onPress(); });
  expect(renderer.root.find(node => String(node.type) === 'Modal').props.visible).toBe(false);
  expect(startAttachmentUpload).not.toHaveBeenCalled();
  await act(async () => { staging.resolve(local); });
  expect(startAttachmentUpload).toHaveBeenCalledWith(local.nativePath, expect.any(Function));
  expect(onUploadStart).toHaveBeenCalledWith(local.name, expect.any(Function));
  expect(runtime.cancelTransfer).not.toHaveBeenCalled();
  expect(finishUpload).not.toHaveBeenCalled();
  return { local, complete };
}

test('the sheet dismisses during upload and delivers the path when the transfer finishes', async () => {
  const { local, complete } = await startPendingUpload();
  await act(async () => { renderer.update(sheet(true)); });
  await act(async () => { renderer.root.find(node => String(node.type) === 'Modal').props.onRequestClose(); });
  await act(async () => { complete({ remotePath: '/uploads/file' }); });
  expect(runtime.cancelTransfer).not.toHaveBeenCalled();
  expect(finishUpload).toHaveBeenCalledTimes(1);
  expect(finishUpload).toHaveBeenCalledWith({ remotePath: '/uploads/file', previewUri: null, dispose: local.dispose });
  expect(local.dispose).not.toHaveBeenCalled();
});

test('the composer can cancel without reopening the sheet or pasting a late result', async () => {
  const { local, complete } = await startPendingUpload();
  act(() => { onUploadStart.mock.calls[0][1](); });
  expect(runtime.cancelTransfer).toHaveBeenCalledWith('upload-1');
  await act(async () => { complete({ remotePath: '/uploads/file' }); });
  expect(finishUpload).toHaveBeenCalledTimes(1);
  expect(finishUpload).toHaveBeenCalledWith(undefined);
  expect(local.dispose).toHaveBeenCalledTimes(1);
  expect(Alert.alert).not.toHaveBeenCalled();
});

test('all selected files appear immediately and upload in selection order with separate progress', async () => {
  const files = ['photo.png', 'notes.pdf', 'a.txt', 'b.txt', 'c.txt'].map(selectedAttachment);
  const transfers = files.map(() => deferred<{ remotePath: string }>());
  const uploads = files.map(() => ({ finish: jest.fn(), onProgress: jest.fn() }));
  jest.mocked(pickLocalAttachments).mockResolvedValue(files.map(file => file.picked));
  let started = 0;
  startAttachmentUpload.mockImplementation(() => ({ id: `upload-${started}`, result: transfers[started++].promise }));
  let registered = 0;
  onUploadStart.mockImplementation(() => uploads[registered++]);
  await mount();
  await act(async () => { await attachmentAction('file')[0].props.onPress(); });

  expect(pickLocalAttachments).toHaveBeenCalledWith('file');
  expect(onUploadStart.mock.calls.map(([name]) => name)).toEqual(files.map(file => file.local.name));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(startAttachmentUpload).toHaveBeenCalledTimes(1);
  for (const file of files.slice(1)) expect(file.picked.stage).not.toHaveBeenCalled();

  for (let index = 0; index < files.length; index += 1) {
    const progress = { bytesTransferred: 10, totalBytes: 20 };
    startAttachmentUpload.mock.calls[index][1](progress);
    expect(uploads[index].onProgress).toHaveBeenCalledWith(progress);
    await act(async () => { transfers[index].resolve({ remotePath: `/uploads/${files[index].local.name}` }); });
    expect(uploads[index].finish).toHaveBeenCalledWith({
      remotePath: `/uploads/${files[index].local.name}`,
      previewUri: null,
      dispose: files[index].local.dispose,
    });
    expect(startAttachmentUpload).toHaveBeenCalledTimes(Math.min(index + 2, files.length));
  }
  for (const file of files) {
    expect(file.picked.dispose).toHaveBeenCalledTimes(1);
    expect(file.local.dispose).not.toHaveBeenCalled();
  }
});

test('cancelling a queued file skips staging and does not cancel other uploads', async () => {
  const files = ['first', 'cancelled', 'last'].map(selectedAttachment);
  const first = deferred<{ remotePath: string }>();
  const uploads = files.map(() => ({ finish: jest.fn(), onProgress: jest.fn() }));
  let registered = 0;
  onUploadStart.mockImplementation(() => uploads[registered++]);
  jest.mocked(pickLocalAttachments).mockResolvedValue(files.map(file => file.picked));
  startAttachmentUpload.mockReturnValueOnce({ id: 'first', result: first.promise });
  startAttachmentUpload.mockReturnValueOnce({ id: 'last', result: Promise.resolve({ remotePath: '/uploads/last' }) });
  await mount();
  await act(async () => { await attachmentAction('file')[0].props.onPress(); });
  act(() => { onUploadStart.mock.calls[1][1](); });
  await act(async () => { first.resolve({ remotePath: '/uploads/first' }); });

  expect(files[1].picked.stage).not.toHaveBeenCalled();
  expect(files[1].picked.dispose).toHaveBeenCalledTimes(1);
  expect(uploads[1].finish).toHaveBeenCalledWith(undefined);
  expect(uploads[0].finish).toHaveBeenCalledWith(expect.objectContaining({ remotePath: '/uploads/first' }));
  expect(uploads[2].finish).toHaveBeenCalledWith(expect.objectContaining({ remotePath: '/uploads/last' }));
  expect(startAttachmentUpload).toHaveBeenCalledTimes(2);
  expect(runtime.cancelTransfer).not.toHaveBeenCalled();
  expect(Alert.alert).not.toHaveBeenCalled();
});

test.each(['staging', 'transfer'])('a %s failure preserves successful files and continues the batch', async phase => {
  const files = ['first', 'failed', 'last'].map(selectedAttachment);
  const uploads = files.map(() => ({ finish: jest.fn(), onProgress: jest.fn() }));
  let registered = 0;
  onUploadStart.mockImplementation(() => uploads[registered++]);
  jest.mocked(pickLocalAttachments).mockResolvedValue(files.map(file => file.picked));
  startAttachmentUpload.mockImplementation((path: string) => ({
    id: path,
    result: path === '/cache/failed'
      ? Promise.reject(new Error('disk full'))
      : Promise.resolve({ remotePath: path.replace('/cache/', '/uploads/') }),
  }));
  if (phase === 'staging') files[1].picked.stage.mockRejectedValue(new Error('disk full'));
  await mount();
  await act(async () => { await attachmentAction('file')[0].props.onPress(); });

  expect(uploads[0].finish).toHaveBeenCalledWith(expect.objectContaining({ remotePath: '/uploads/first' }));
  expect(uploads[1].finish).toHaveBeenCalledWith(undefined);
  expect(uploads[2].finish).toHaveBeenCalledWith(expect.objectContaining({ remotePath: '/uploads/last' }));
  expect(Alert.alert).toHaveBeenCalledWith('attachments.failedTitle', 'failed: Error: disk full');
  expect(files[0].local.dispose).not.toHaveBeenCalled();
  expect(files[2].local.dispose).not.toHaveBeenCalled();
  if (phase === 'transfer') expect(files[1].local.dispose).toHaveBeenCalledTimes(1);
});

test('reopening the picker shares the queue and keeps each upload bound to its original target', async () => {
  const first = selectedAttachment('first');
  const second = selectedAttachment('second');
  const transfer = deferred<{ remotePath: string }>();
  const originalUpload = { finish: jest.fn(), onProgress: jest.fn() };
  const nextUpload = { finish: jest.fn(), onProgress: jest.fn() };
  const nextTarget = jest.fn(() => nextUpload);
  onUploadStart.mockReturnValue(originalUpload);
  jest.mocked(pickLocalAttachments).mockResolvedValueOnce([first.picked]).mockResolvedValueOnce([second.picked]);
  startAttachmentUpload.mockReturnValueOnce({ id: 'first', result: transfer.promise });
  startAttachmentUpload.mockReturnValueOnce({ id: 'second', result: Promise.resolve({ remotePath: '/uploads/second' }) });
  await mount();
  onClose.mockImplementation(() => renderer.update(sheet(false)));
  await act(async () => { await attachmentAction('file')[0].props.onPress(); });
  await act(async () => {
    renderer.update(<AttachmentPasteSheet runtime={runtime} visible onUploadStart={nextTarget} onClose={onClose} />);
  });
  await act(async () => { await attachmentAction('file')[0].props.onPress(); });

  expect(nextTarget).toHaveBeenCalledWith('second', expect.any(Function));
  expect(startAttachmentUpload).toHaveBeenCalledTimes(1);
  expect(second.picked.stage).not.toHaveBeenCalled();
  await act(async () => { transfer.resolve({ remotePath: '/uploads/first' }); });
  expect(originalUpload.finish).toHaveBeenCalledTimes(1);
  expect(originalUpload.finish).toHaveBeenCalledWith(expect.objectContaining({ remotePath: '/uploads/first' }));
  expect(nextUpload.finish).toHaveBeenCalledTimes(1);
  expect(nextUpload.finish).toHaveBeenCalledWith(expect.objectContaining({ remotePath: '/uploads/second' }));
});

test('unmounting cancels the active transfer and skips the remaining selected files', async () => {
  const files = ['first', 'second'].map(selectedAttachment);
  const transfer = deferred<{ remotePath: string }>();
  jest.mocked(pickLocalAttachments).mockResolvedValue(files.map(file => file.picked));
  startAttachmentUpload.mockReturnValue({ id: 'first', result: transfer.promise });
  await mount();
  await act(async () => { await attachmentAction('file')[0].props.onPress(); });
  act(() => renderer.unmount());
  expect(runtime.cancelTransfer).toHaveBeenCalledWith('first');
  await act(async () => { transfer.resolve({ remotePath: '/uploads/first' }); });

  expect(files[0].local.dispose).toHaveBeenCalledTimes(1);
  expect(files[1].picked.stage).not.toHaveBeenCalled();
  expect(startAttachmentUpload).toHaveBeenCalledTimes(1);
  expect(finishUpload).toHaveBeenCalledTimes(2);
  expect(finishUpload.mock.calls).toEqual([[undefined], [undefined]]);
  for (const file of files) expect(file.picked.dispose).toHaveBeenCalledTimes(1);
  expect(Alert.alert).not.toHaveBeenCalled();
});

test('a selection returning after dismissal is discarded without staging or uploading', async () => {
  const file = selectedAttachment('late');
  const selection = deferred<(typeof file.picked)[]>();
  jest.mocked(pickLocalAttachments).mockReturnValue(selection.promise);
  await mount();
  await act(async () => { void attachmentAction('file')[0].props.onPress(); });
  act(() => { renderer.root.find(node => String(node.type) === 'Modal').props.onRequestClose(); });
  await act(async () => { selection.resolve([file.picked]); });

  expect(file.picked.dispose).toHaveBeenCalledTimes(1);
  expect(file.picked.stage).not.toHaveBeenCalled();
  expect(onUploadStart).not.toHaveBeenCalled();
  expect(startAttachmentUpload).not.toHaveBeenCalled();
});
