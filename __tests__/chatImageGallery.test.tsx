import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { AgentTranscript } from '../src/agentChat';
import { ChatImageGalleryProvider } from '../src/components/ChatImageGalleryProvider';
import { ChatPromptImage } from '../src/components/ChatPromptImage';
import { ChatImageScope } from '../src/hooks/useChatImageGallery';
import { chatImageScope } from '../src/lib/chatImages';
import { cacheRemoteFile, type CachedRemoteFile, type RemoteFileClient } from '../src/services/remoteFileTransfer';

jest.mock('react-native-whip-ssh', () => require('../__mocks__/preparedMarkdown'));

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => require('../src/locales/en').en[key] ?? key }) }));
jest.mock('react-native-css-interop/jsx-runtime', () => jest.requireActual('react/jsx-runtime'));
jest.mock('react-native', () => ({ Image: 'Image', Modal: 'Modal', ActivityIndicator: 'ActivityIndicator', Pressable: 'Pressable', View: 'View' }));
jest.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }));
jest.mock('../src/components/ZoomableImagePreview', () => ({ ZoomableImagePreview: 'ZoomableImagePreview' }));
jest.mock('../src/components/ui/text', () => ({ Text: 'Text' }));
jest.mock('../src/services/remoteFileTransfer', () => ({ cacheRemoteFile: jest.fn() }));

const FIRST = 'https://example.com/first.png';
const LAST = 'https://example.com/last.png';
const REMOTE = '/repo/tool.png';
const CACHED = 'file:///cache/tool.png';
const transcript: AgentTranscript = {
  sessionId: 'session', turns: [], messages: [
    { id: 'user', role: 'user', diffs: [], parts: [{ type: 'image', id: 'first', source: FIRST }] },
    { id: 'assistant', role: 'assistant', diffs: [], parts: [
      { type: 'tool', id: 'tool', callId: 'view', tool: 'view_image', state: {
        status: 'completed', input: {}, files: [], diagnostics: [], loaded: [], viewedImages: [{ label: 'Tool image', source: REMOTE }],
      } },
      { type: 'text', id: 'reply', text: `![Last](${LAST})` },
    ] },
  ],
};
const statRemotePath = jest.fn();
const client = { native: { runtimeId: 'gallery-host', runtimeIncarnation: 1, statRemotePath } } as unknown as RemoteFileClient;
const dispose = jest.fn();
let renderer: ReactTestRenderer;
const viewer = () => renderer.root.findByType('ZoomableImagePreview' as never);
const button = (accessibilityLabel: string) => renderer.root.findByProps({ accessibilityLabel });

function chat(visible = true, value = transcript) {
  return <ChatImageGalleryProvider transcript={value} client={client} visible={visible}>
    <ChatImageScope.Provider value={chatImageScope('user')}><ChatPromptImage source={FIRST} active visible /></ChatImageScope.Provider>
  </ChatImageGalleryProvider>;
}

beforeEach(() => {
  jest.clearAllMocks();
  statRemotePath.mockResolvedValue({ path: REMOTE, name: 'tool.png', kind: 'file', size: 100 });
  jest.mocked(cacheRemoteFile).mockResolvedValue({ uri: CACHED, dispose } as unknown as CachedRemoteFile);
});
afterEach(() => { act(() => renderer?.unmount()); });

async function open() {
  await act(async () => { renderer = create(chat()); });
  await act(async () => { button(`Expand image ${FIRST}`).props.onPress(); });
}

test('swipes through prompt, unmounted tool, and assistant images in conversation order without wrapping', async () => {
  await open();
  expect(viewer().props.uri).toBe(FIRST);
  expect(button('Previous image').props.disabled).toBe(true);
  expect(statRemotePath).not.toHaveBeenCalled();
  await act(async () => { viewer().props.onSwipe('next'); });
  expect(viewer().props.uri).toBe(CACHED);
  expect(statRemotePath).toHaveBeenCalledWith(REMOTE);
  await act(async () => { viewer().props.onSwipe('next'); });
  expect(viewer().props.uri).toBe(LAST);
  expect(button('Next image').props.disabled).toBe(true);
  await act(async () => { viewer().props.onSwipe('next'); });
  expect(viewer().props.uri).toBe(LAST);
  await act(async () => { viewer().props.onSwipe('previous'); });
  expect(viewer().props.uri).toBe(CACHED);
  expect(cacheRemoteFile).toHaveBeenCalledTimes(1);
  await act(async () => { button('Close image').props.onPress(); });
  expect(renderer.root.findAllByType('Modal' as never)).toHaveLength(0);
  expect(dispose).toHaveBeenCalledTimes(1);
});

test('shares inline downloads and retains displayed images after their chat rows unmount', async () => {
  const first = '/repo/first.png';
  const second = '/repo/second.png';
  const firstDispose = jest.fn();
  const secondDispose = jest.fn();
  const images: AgentTranscript = { sessionId: 'shared', turns: [], messages: [
    { id: 'user', role: 'user', diffs: [], parts: [
      { type: 'image', id: 'first', source: first },
      { type: 'image', id: 'second', source: second },
    ] },
  ] };
  statRemotePath.mockImplementation((path: string) => Promise.resolve({ path, name: path.split('/').pop(), kind: 'file', size: 100, modifiedAt: 1 }));
  jest.mocked(cacheRemoteFile).mockImplementation((_client, path) => Promise.resolve({
    uri: `file:///cache${path}`, dispose: path === first ? firstDispose : secondDispose,
  } as unknown as CachedRemoteFile));
  const render = (showFirst: boolean, showSecond: boolean) => (
    <ChatImageGalleryProvider transcript={images} client={client} visible>
      {showFirst && <ChatPromptImage key="first" source={first} client={client} active visible />}
      {showSecond && <ChatPromptImage key="second" source={second} client={client} active visible />}
    </ChatImageGalleryProvider>
  );
  await act(async () => { renderer = create(render(true, true)); });
  expect(cacheRemoteFile).toHaveBeenCalledTimes(2);
  await act(async () => { button(`Expand image ${first}`).props.onPress(); });
  expect(viewer().props.uri).toBe(`file:///cache${first}`);
  await act(async () => { renderer.update(render(false, true)); });
  expect(firstDispose).not.toHaveBeenCalled();
  await act(async () => { viewer().props.onSwipe('next'); });
  expect(viewer().props.uri).toBe(`file:///cache${second}`);
  expect(cacheRemoteFile).toHaveBeenCalledTimes(2);
  await act(async () => { renderer.update(render(false, false)); });
  expect(secondDispose).not.toHaveBeenCalled();
  await act(async () => { button('Close image').props.onPress(); });
  expect(firstDispose).toHaveBeenCalledTimes(1);
  expect(secondDispose).toHaveBeenCalledTimes(1);
});

test('releases older gallery downloads after visiting more than three other images', async () => {
  const sources = Array.from({ length: 4 }, (_, index) => `/repo/image-${index}.png`);
  const disposals = sources.map(() => jest.fn());
  const images: AgentTranscript = { sessionId: 'bounded', turns: [], messages: [
    { id: 'user', role: 'user', diffs: [], parts: [FIRST, ...sources].map((source, index) => ({ type: 'image', id: String(index), source })) },
  ] };
  statRemotePath.mockImplementation((path: string) => Promise.resolve({ path, name: path.split('/').pop(), kind: 'file', size: 100 }));
  jest.mocked(cacheRemoteFile).mockImplementation((_client, path) => Promise.resolve({
    uri: `file:///cache${path}`, dispose: disposals[sources.indexOf(path)],
  } as unknown as CachedRemoteFile));
  await act(async () => { renderer = create(chat(true, images)); });
  await act(async () => { button(`Expand image ${FIRST}`).props.onPress(); });
  for (const source of sources) {
    await act(async () => { viewer().props.onSwipe('next'); });
    expect(viewer().props.uri).toBe(`file:///cache${source}`);
  }
  expect(disposals[0]).toHaveBeenCalledTimes(1);
  for (const release of disposals.slice(1)) expect(release).not.toHaveBeenCalled();
  await act(async () => { button('Close image').props.onPress(); });
  for (const release of disposals) expect(release).toHaveBeenCalledTimes(1);
});

test('a missing image keeps navigation available', async () => {
  statRemotePath.mockRejectedValue(new Error('Missing'));
  await open();
  await act(async () => { viewer().props.onSwipe('next'); });
  expect(JSON.stringify(renderer.toJSON())).toContain('Image unavailable');
  await act(async () => { button('Next image').props.onPress(); });
  expect(viewer().props.uri).toBe(LAST);
  statRemotePath.mockResolvedValue({ path: REMOTE, name: 'tool.png', kind: 'file', size: 100 });
  await act(async () => { viewer().props.onSwipe('previous'); });
  expect(viewer().props.uri).toBe(CACHED);
});

test('includes image file attachments when swiping through the conversation', async () => {
  const attachedImage = 'https://example.com/attachment.png';
  const withAttachment = { ...transcript, messages: [...transcript.messages, {
    id: 'attachment', role: 'user' as const, diffs: [], parts: [
      { id: 'file', type: 'attachment' as const, name: 'attachment.png', source: attachedImage },
    ],
  }] };
  await act(async () => { renderer = create(chat(true, withAttachment)); });
  await act(async () => { button(`Expand image ${FIRST}`).props.onPress(); });
  for (let index = 0; index < 3; index++) {
    await act(async () => { viewer().props.onSwipe('next'); });
  }
  expect(viewer().props.uri).toBe(attachedImage);
  expect(button('Next image').props.disabled).toBe(true);
});

test('opens the selected occurrence when the same image appears in multiple messages', async () => {
  const repeated = { ...transcript, messages: [...transcript.messages,
    { ...transcript.messages[0], id: 'followup' },
  ] };
  await act(async () => {
    renderer = create(<ChatImageGalleryProvider transcript={repeated} client={client} visible>
      <ChatImageScope.Provider value={chatImageScope('followup')}><ChatPromptImage source={FIRST} active visible /></ChatImageScope.Provider>
    </ChatImageGalleryProvider>);
  });
  await act(async () => { button(`Expand image ${FIRST}`).props.onPress(); });
  expect(button('Next image').props.disabled).toBe(true);
  await act(async () => { viewer().props.onSwipe('previous'); });
  expect(viewer().props.uri).toBe(LAST);
});

test.each(['hidden', 'session changed'])('closes the gallery when the chat is %s', async reason => {
  await open();
  await act(async () => { renderer.update(chat(reason !== 'hidden', reason === 'hidden' ? transcript : { ...transcript, sessionId: 'other' })); });
  expect(renderer.root.findAllByType('Modal' as never)).toHaveLength(0);
});

test('disposes an image that finishes downloading after the gallery closes', async () => {
  let complete!: (file: CachedRemoteFile) => void;
  jest.mocked(cacheRemoteFile).mockReturnValue(new Promise(resolve => { complete = resolve; }));
  await open();
  await act(async () => { viewer().props.onSwipe('next'); });
  expect(button('Loading image')).toBeDefined();
  await act(async () => { button('Close image').props.onPress(); });
  await act(async () => { complete({ uri: CACHED, dispose } as unknown as CachedRemoteFile); });
  expect(dispose).toHaveBeenCalledTimes(1);
});
