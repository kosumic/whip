import { NativeVoiceChat, type LocalVoiceSource, type VoiceEffect } from '../packages/react-native-whip-ssh/src/voiceChat';
import { VoiceChatPhase, type VoiceChatView } from '../packages/react-native-whip-ssh/src/generated-entry';

const EFFECT_VERSION = 3;
const mockCapture = { warning: null, listening: true };
const mockNativeView: VoiceChatView = {
  phase: VoiceChatPhase.Listening, inputId: 1n, muted: false, smartTurn: false,
  text: '', level: 0, silenceMs: 0, analyze: false,
  downloadedBytes: 0n, totalBytes: 0n, transcriptJson: JSON.stringify({ version: 1, revision: '0', messages: [] }),
  coordinationJson: JSON.stringify({ capture: mockCapture }),
};
const mockView = jest.fn(() => mockNativeView);
const mockConnect = jest.fn();
const mockEffects = jest.fn(() => '[]');
const mockAck = jest.fn();
const mockCaptureCommand = jest.fn(() => true);
jest.mock('../packages/react-native-whip-ssh/src/generated-entry', () => ({
  VoiceChat: jest.fn(() => ({ view: mockView, connect: mockConnect, takeEffects: mockEffects, acknowledgeSpeech: mockAck, captureCommand: mockCaptureCommand })),
  AgentTranscriptKind: { Claude: 0, Codex: 1, OpenCode: 2, Pi: 3 },
  VoiceChatPhase: { Setup: 0, Preparing: 1, Listening: 2, Finishing: 3, Waiting: 4, Speaking: 5, Muted: 6, Closed: 7 },
}));
beforeEach(() => jest.clearAllMocks());

test('voice chat without a model reports zero download progress', () => {
  expect(new NativeVoiceChat('/model-cache').view()).toEqual(expect.objectContaining({ phase: 'listening', progress: 0, capture: mockCapture }));
});

test('optional model downloads retain their progress', () => {
  const capture = { ...mockCapture, listening: false };
  mockView.mockReturnValueOnce({ ...mockNativeView, phase: VoiceChatPhase.Preparing, downloadedBytes: 50n, totalBytes: 100n, coordinationJson: JSON.stringify({ capture }) });
  expect(new NativeVoiceChat('/model-cache').view()).toEqual(expect.objectContaining({ phase: 'preparing', progress: 0.5, capture }));
});

test('connects native owners and returns token-scoped playback acknowledgements', () => {
  const call = new NativeVoiceChat('/cache');
  const changed = jest.fn();
  const source: LocalVoiceSource = { runtimeId: 'runtime', incarnation: 7n, terminalId: 'terminal', paneId: 'pane', agent: 'codex' as const, queue: {} as LocalVoiceSource['queue'], targetKey: 'target' };
  call.connect(source, changed, 2);
  expect(mockConnect).toHaveBeenCalledWith('runtime', 7n, 'terminal', 'pane', source.queue, 'target', { changed }, 2, 1);
  const effect: VoiceEffect & { version: number } = { version: EFFECT_VERSION, type: 'speak', token: 'call-lease', chunk: '12', text: 'Hello.', filler: false, messageId: 'message', partId: 'part', startUtf16: 0, captionId: 'assistant:call-lease', captionStartUtf16: 0 };
  mockEffects.mockReturnValueOnce(JSON.stringify([effect]));
  expect(call.takeEffects()).toEqual([effect]);
  call.acknowledgeSpeech('call-lease', '12', 'played');
  expect(mockAck).toHaveBeenCalledWith('call-lease', 12n, 'played');
});


test('forwards capture effects and native token admission results', () => {
  const call = new NativeVoiceChat('/cache');
  const effect: VoiceEffect & { version: number } = { version: EFFECT_VERSION, type: 'captureStart', token: 'capture-lease', input: '9007199254740993', monitor: true };
  mockEffects.mockReturnValueOnce(JSON.stringify([effect]));
  expect(call.takeEffects()).toEqual([effect]);
  const command = { kind: 'execute', token: effect.token, action: 'start' } as const;
  expect(call.captureCommand(command)).toBe(true);
  expect(mockCaptureCommand).toHaveBeenCalledWith(JSON.stringify(command));
  mockCaptureCommand.mockReturnValueOnce(false);
  expect(call.captureCommand({ kind: 'current', token: 'retired-capture' })).toBe(false);
  expect(mockCaptureCommand).toHaveBeenLastCalledWith(JSON.stringify({ kind: 'current', token: 'retired-capture' }));
});

test.each([EFFECT_VERSION - 1, EFFECT_VERSION + 1])('rejects incompatible effect protocol v%i before executing platform speech', version => {
  const call = new NativeVoiceChat('/cache');
  mockEffects.mockReturnValueOnce(JSON.stringify([{ version, type: 'start', token: 'unknown', filler: false }]));
  expect(() => call.takeEffects()).toThrow('Unsupported Local voice effect version');
});
