import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Alert } from 'react-native';

import { AttachmentPasteSheet } from '../src/components/AttachmentPasteSheet';
import { hasClipboardAttachment, pickLocalAttachment } from '../src/services/attachmentPaste';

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
  pickLocalAttachment: jest.fn(),
}));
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
const runtime = { startAttachmentUpload, cancelTransfer: jest.fn() };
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

function clipboardAction() {
  return renderer.root.findAll(node => String(node.type) === 'Button'
    && node.findAll(child => String(child.type) === 'Text' && child.props.children === 'attachments.clipboard').length > 0);
}

beforeEach(() => {
  jest.clearAllMocks();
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
  jest.mocked(pickLocalAttachment).mockResolvedValue(null);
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
  jest.mocked(pickLocalAttachment).mockRejectedValue(new Error('Storage is full'));
  await mount();
  await act(async () => { await clipboardAction()[0].props.onPress(); });
  expect(Alert.alert).toHaveBeenCalledWith('attachments.failedTitle', 'Error: Storage is full');
  expect(startAttachmentUpload).not.toHaveBeenCalled();
});

async function startPendingUpload() {
  const local = { name: 'file', nativePath: '/cache/file', previewUri: null, dispose: jest.fn() };
  let finishStaging!: () => void;
  jest.mocked(pickLocalAttachment).mockImplementation(async (_source, onPicked) => {
    onPicked?.(local.name);
    await new Promise<void>(resolve => { finishStaging = resolve; });
    return local;
  });
  let complete!: (result: { remotePath: string }) => void;
  const result = new Promise(resolve => { complete = resolve; });
  startAttachmentUpload.mockReturnValue({ id: 'upload-1', result });
  await mount();
  onClose.mockImplementation(() => renderer.update(sheet(false)));
  await act(async () => { void clipboardAction()[0].props.onPress(); });
  expect(renderer.root.find(node => String(node.type) === 'Modal').props.visible).toBe(false);
  expect(startAttachmentUpload).not.toHaveBeenCalled();
  await act(async () => { finishStaging(); });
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
