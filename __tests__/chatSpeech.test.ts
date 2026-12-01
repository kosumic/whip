import { readChatResponse, suspendChatSpeechForInput, isChatResponsePlaying, type ChatSpeechTarget } from '../src/services/chatSpeech';
import { setSpeechInputActive } from '../src/services/speechInputFocus';
import { isChatSpeechTarget } from '../src/services/chatSpeechFocus';
import { Platform } from 'react-native';

let mockRevision = 0;
let mockRequest = 0;
const mockNative = {
  manualSpeechCommand: jest.fn(async (json: string) => {
    const command = JSON.parse(json);
    return JSON.stringify({ revision: ++mockRevision, state: command.action === 'manual-start'
      ? { token: command.token, hostId: command.hostId, paneId: command.paneId, phase: 'starting' } : null });
  }),
  startChatSpeech: jest.fn(), speakAnnouncement: jest.fn(),
  stopSpeech: jest.fn(async () => {}),
};
const mockEvents = new Set<(event: { token: string; error?: string; reason?: string }) => void>();
const mockProjections = new Set<(json: string) => void>();
const mockPrepare = jest.fn((..._args: unknown[]) => ({ agent: 'Codex', messages: [{ id: 'selected' }] }));
jest.mock('react-native', () => ({
  Platform: { OS: 'android' },
  NativeModules: { get HerdrBackground() { return mockNative; } },
  NativeEventEmitter: jest.fn().mockImplementation(() => ({ addListener: mockAddListener })),
  DeviceEventEmitter: { addListener: mockAddListener },
}));
function mockAddListener(name: string, callback: (event: { token: string; error?: string }) => void) {
  if (name === 'WhipManualSpeechState') {
    const projectionCallback = callback as unknown as (json: string) => void;
    mockProjections.add(projectionCallback);
    return { remove: () => mockProjections.delete(projectionCallback) };
  }
  mockEvents.add(callback);
  return { remove: () => mockEvents.delete(callback) };
}
jest.mock('react-native-whip-ssh', () => ({
  chatSpeechResponseRequest: (...args: unknown[]) => mockPrepare(...args),
  createSecureId: (prefix: string) => `${prefix}-${++mockRequest}`,
}));
jest.mock('../src/services/backgroundOperations', () => ({
  reportBackgroundFailure: (promise: Promise<unknown>) => { void promise.catch(jest.fn()); },
}));
const target: ChatSpeechTarget = { agent: 'codex', bindingToken: 'binding', hostId: 'host', paneId: 'pane', label: 'Codex' };
const flush = async () => { for (let index = 0; index < 5; index++) await Promise.resolve(); };
function commands() { return mockNative.manualSpeechCommand.mock.calls.map(([command]) => JSON.parse(command)); }
function emit(token: string, error?: string) { for (const listener of [...mockEvents]) listener({ token, error }); }
beforeEach(() => { jest.clearAllMocks(); Platform.OS = 'android'; });
afterEach(() => {
  for (const command of commands()) {
    if (command.action === 'manual-start') emit(command.token);
  }
  mockEvents.clear();
  mockProjections.clear();
  setSpeechInputActive(false);
});

test.each(['android', 'ios'] as const)('transfers one selected response to %s and displays its native final event', async platform => {
  Platform.OS = platform;
  const stopped = jest.fn();
  const error = jest.fn();
  readChatResponse(target, [], stopped, error);
  await flush();
  expect(commands()).toEqual([expect.objectContaining({ action: 'manual-start', bindingToken: 'binding', agent: 'Codex', messages: [{ id: 'selected' }] })]);
  expect(mockPrepare).toHaveBeenCalledWith('codex', []);
  expect(isChatResponsePlaying()).toBe(true);
  expect(isChatSpeechTarget('host', 'pane')).toBe(true);
  emit(commands()[0].token);
  expect(stopped).toHaveBeenCalledTimes(1);
  expect(error).not.toHaveBeenCalled();
  expect(isChatResponsePlaying()).toBe(false);
});

test('stop sends only its own request identity and waits for the native outcome', async () => {
  const stopped = jest.fn();
  const stop = readChatResponse(target, [], stopped, jest.fn());
  const token = commands()[0].token;
  await flush();
  stop();
  expect(commands()[1]).toEqual({ action: 'manual-stop', token });
  expect(stopped).not.toHaveBeenCalled();
  emit(token);
  emit(token);
  expect(stopped).toHaveBeenCalledTimes(1);
});

test('an old final event cannot clear a newer request presentation', async () => {
  const firstStopped = jest.fn();
  const secondStopped = jest.fn();
  readChatResponse(target, [], firstStopped, jest.fn());
  const first = commands()[0].token;
  readChatResponse({ ...target, hostId: 'new' }, [], secondStopped, jest.fn());
  const second = commands()[1].token;
  await flush();
  emit(first);
  expect(firstStopped).toHaveBeenCalledTimes(1);
  expect(secondStopped).not.toHaveBeenCalled();
  expect(isChatSpeechTarget('new', 'pane')).toBe(true);
  emit(second, 'TTS unavailable');
  expect(secondStopped).toHaveBeenCalledTimes(1);
  expect(isChatResponsePlaying()).toBe(false);
});

test('input takeover waits for Rust cancellation and native audio release before recording', async () => {
  let release!: (value: string) => void;
  // The first command updates presentation's input state; the awaited command
  // provides the explicit resource-release barrier used by capture startup.
  mockNative.manualSpeechCommand.mockImplementationOnce(async () => '{}')
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const suspended = suspendChatSpeechForInput();
  await flush();
  expect(commands().every(command => command.action === 'input' && command.active)).toBe(true);
  expect(mockNative.stopSpeech).not.toHaveBeenCalled();
  release('{}');
  await suspended;
  expect(mockNative.stopSpeech).toHaveBeenCalledTimes(1);
  setSpeechInputActive(false);
  expect(commands().at(-1)).toEqual({ action: 'input', active: false });
});

test.each(['reject', 'throw'])('bridge failures that %s settle UI callbacks once', async mode => {
  const error = new Error('Native failure');
  if (mode === 'reject') mockNative.manualSpeechCommand.mockRejectedValueOnce(error);
  else mockNative.manualSpeechCommand.mockImplementationOnce(() => { throw error; });
  const stopped = jest.fn();
  const onError = jest.fn();
  readChatResponse(target, [], stopped, onError);
  await flush();
  emit(commands()[0].token);
  expect(stopped).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledWith(error);
  expect(mockEvents.size).toBe(0);
  expect(mockProjections.size).toBe(0);
});

test('stale native projections cannot restore a cancelled reader', async () => {
  readChatResponse(target, [], jest.fn(), jest.fn());
  await flush();
  const oldRevision = mockRevision;
  for (const listener of mockProjections) listener(JSON.stringify({ revision: ++mockRevision, state: null }));
  for (const listener of mockProjections) listener(JSON.stringify({ revision: oldRevision, state: {
    token: commands()[0].token, hostId: target.hostId, paneId: target.paneId, phase: 'reading',
  } }));
  expect(isChatResponsePlaying()).toBe(false);
  expect(isChatSpeechTarget('host', 'pane')).toBe(false);
});
