import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { ChatAttachment } from '../src/components/ChatAttachment';
import { ChatAttachmentPreview } from '../src/components/ChatAttachmentPreview';
import type { RemoteFileClient, CachedRemoteFile } from '../src/services/remoteFileTransfer';
import { cacheRemoteFile } from '../src/services/remoteFileTransfer';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, args?: { name?: string }) => {
  const value = require('../src/locales/en').en[key] ?? key;
  return args?.name ? value.replace('{{name}}', args.name) : value;
} }) }));
jest.mock('react-native-css-interop/jsx-runtime', () => jest.requireActual('react/jsx-runtime'));
jest.mock('react-native', () => ({ ActivityIndicator: 'ActivityIndicator', Pressable: 'Pressable', View: 'View' }));
jest.mock('../src/components/ui/text', () => ({ Text: 'Text' }));
jest.mock('../src/components/SearchText', () => ({ SearchText: 'SearchText' }));
jest.mock('../src/components/ChatPromptImage', () => ({ ChatPromptImage: 'ChatPromptImage' }));
jest.mock('../src/components/RemoteVideoPreview', () => ({ RemoteVideoPreview: 'RemoteVideoPreview' }));
jest.mock('../src/components/RemoteAudioPreview', () => ({ RemoteAudioPreview: 'RemoteAudioPreview' }));
jest.mock('../src/services/remoteFileTransfer', () => ({ cacheRemoteFile: jest.fn() }));
jest.mock('../src/services/backgroundOperations', () => ({ bestEffortCleanup: jest.fn() }));

const SOURCE = '/home/me/.whip/uploads/recording.mp4';
const STREAM = { id: 'preview', url: 'http://127.0.0.1:1234/recording.mp4' };
const statRemotePath = jest.fn();
const startRemoteFilePreview = jest.fn();
const stopPreview = jest.fn();
const onOpen = jest.fn();
const client = { native: { runtimeId: 'host', statRemotePath, startRemoteFilePreview, stopPreview } } as unknown as RemoteFileClient;
let renderer: ReactTestRenderer;

beforeEach(() => {
  jest.clearAllMocks();
  statRemotePath.mockResolvedValue({ path: SOURCE, name: 'recording.mp4', kind: 'file', size: 1_000 });
  startRemoteFilePreview.mockResolvedValue(STREAM);
  stopPreview.mockResolvedValue(undefined);
});
afterEach(() => { act(() => renderer?.unmount()); });

function attachment(name = 'recording.mp4', source: string | undefined = SOURCE, active = true, visible = true) {
  return <ChatAttachment part={{ id: 'file', type: 'attachment', name, source }} client={client} directory="/repo" active={active} visible={visible} onOpen={onOpen} />;
}

test('streams a video inside its attachment and opens the original file from the filename', async () => {
  await act(async () => { renderer = create(attachment()); });
  expect(startRemoteFilePreview).toHaveBeenCalledWith(SOURCE);
  expect(renderer.root.findByType('RemoteVideoPreview' as never).props.uri).toBe(STREAM.url);
  expect(cacheRemoteFile).not.toHaveBeenCalled();
  act(() => { renderer.root.findByType('Pressable' as never).props.onPress(); });
  expect(onOpen).toHaveBeenCalledWith(SOURCE);
  act(() => renderer.unmount());
  expect(stopPreview).toHaveBeenCalledWith(STREAM.id);
});

test('uses a compact audio player for audio attachments', async () => {
  await act(async () => { renderer = create(attachment('recording.m4a')); });
  expect(renderer.root.findByType('RemoteAudioPreview' as never).props).toMatchObject({ compact: true, uri: STREAM.url });
});

test('uses the zoomable chat image preview for image file attachments', async () => {
  await act(async () => { renderer = create(attachment('photo.png')); });
  expect(renderer.root.findByType('ChatPromptImage' as never).props).toMatchObject({ source: SOURCE, active: true, visible: true });
  expect(startRemoteFilePreview).not.toHaveBeenCalled();
});

test('shows a bounded text preview and releases the cached file', async () => {
  const dispose = jest.fn();
  jest.mocked(cacheRemoteFile).mockResolvedValue({ file: { text: async () => 'hello\nworld' }, dispose } as unknown as CachedRemoteFile);
  await act(async () => { renderer = create(attachment('report.txt')); });
  expect(JSON.stringify(renderer.toJSON())).toContain('hello\\nworld');
  expect(renderer.root.findByProps({ numberOfLines: 8 })).toBeDefined();
  act(() => renderer.unmount());
  expect(dispose).toHaveBeenCalledTimes(1);
});

test('leaves large text files available to open without downloading them inline', async () => {
  statRemotePath.mockResolvedValue({ path: SOURCE, kind: 'file', size: 1_000_000 });
  await act(async () => { renderer = create(attachment('report.txt')); });
  expect(cacheRemoteFile).not.toHaveBeenCalled();
  expect(JSON.stringify(renderer.toJSON())).toContain('Preview unavailable');
});

test('keeps a missing attachment openable when preview loading fails', async () => {
  statRemotePath.mockRejectedValue(new Error('Missing file'));
  await act(async () => { renderer = create(attachment()); });
  expect(JSON.stringify(renderer.toJSON())).toContain('Preview unavailable');
  act(() => { renderer.root.findByType('Pressable' as never).props.onPress(); });
  expect(onOpen).toHaveBeenCalledWith(SOURCE);
});

test('opens PDFs through the file viewer without fetching an inline preview', async () => {
  await act(async () => { renderer = create(attachment('report.pdf')); });
  expect(statRemotePath).not.toHaveBeenCalled();
  act(() => { renderer.root.findByType('Pressable' as never).props.onPress(); });
  expect(onOpen).toHaveBeenCalledWith(SOURCE);
});

test('does not fetch previews for a hidden or inactive chat and stops playback when hidden', async () => {
  await act(async () => { renderer = create(attachment('recording.mp4', SOURCE, false)); });
  expect(statRemotePath).not.toHaveBeenCalled();
  await act(async () => { renderer.update(attachment()); });
  expect(renderer.root.findAllByType('RemoteVideoPreview' as never)).toHaveLength(1);
  await act(async () => { renderer.update(attachment('recording.mp4', SOURCE, true, false)); });
  expect(renderer.root.findAllByType('RemoteVideoPreview' as never)).toHaveLength(0);
  expect(stopPreview).toHaveBeenCalledWith(STREAM.id);
});

test('stops a stream that finishes opening after the attachment is removed', async () => {
  let complete!: (stream: typeof STREAM) => void;
  startRemoteFilePreview.mockReturnValue(new Promise(resolve => { complete = resolve; }));
  await act(async () => { renderer = create(attachment()); });
  act(() => renderer.unmount());
  await act(async () => { complete(STREAM); });
  expect(stopPreview).toHaveBeenCalledTimes(1);
});

test('keeps the same stream across Android fullscreen playback while the chat is inactive', async () => {
  await act(async () => { renderer = create(attachment()); });
  const player = renderer.root.findByType('RemoteVideoPreview' as never);
  act(() => { player.props.onFullscreenChange(true); });
  await act(async () => { renderer.update(attachment('recording.mp4', SOURCE, false)); });
  expect(renderer.root.findByType('RemoteVideoPreview' as never)).toBe(player);
  expect(stopPreview).not.toHaveBeenCalled();
  expect(startRemoteFilePreview).toHaveBeenCalledTimes(1);
  act(() => { player.props.onFullscreenChange(false); });
  expect(stopPreview).toHaveBeenCalledWith(STREAM.id);
});

test('resolves relative attachment paths against the conversation directory', async () => {
  await act(async () => { renderer = create(<ChatAttachmentPreview active source="clips/demo.mp4" filename="demo.mp4" kind="video" client={client} directory="/repo" />); });
  expect(statRemotePath).toHaveBeenCalledWith('/repo/clips/demo.mp4');
});
