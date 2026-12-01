import { NativePreparedMarkdown } from '../packages/react-native-whip-ssh/src/preparedMarkdown';
import type { SpeechCaption } from '../src/services/speechCaptions';

const mockNative = {
  prepare: jest.fn(), rewriteImages: jest.fn(), bindSpeech: jest.fn(), project: jest.fn(),
  dispose: jest.fn(), uniffiDestroy: jest.fn(),
};
jest.mock('../packages/react-native-whip-ssh/src/generated-entry', () => ({
  PreparedMarkdown: jest.fn(() => mockNative),
}));
const caption: SpeechCaption = { id: 1, lease: 1, local: null, sessionId: 'reader', hostId: 'host', paneId: 'pane', bindingTokens: ['binding'],
  messageId: 'reply', partId: 'text', text: 'spoken words', startUtf16: 0, spokenEndUtf16: 0,
  currentWordRangeUtf16: null, phase: 'speaking', playedFrames: 10, endReason: null };
const view = { revision: 1, rewriteRevision: 0, parts: [{ type: 'markdown', content: 'spoken words', source: '', start: 0 }], imageTargets: [] };

beforeEach(() => {
  Object.values(mockNative).forEach(mock => mock.mockReset());
  mockNative.prepare.mockReturnValue(JSON.stringify(view));
  mockNative.project.mockReturnValue(JSON.stringify([{ phase: 'speaking', spokenEnd: 0, currentWord: null }]));
});

test('caption updates bind immutable evidence once and send only compact playback fields', () => {
  const owner = new NativePreparedMarkdown();
  const prepared = owner.prepare('spoken words', true, 'null');
  for (let cursor = 0; cursor < 200; cursor += 1) {
    owner.project(prepared, { ...caption, bindingTokens: ['binding'], spokenEndUtf16: cursor, currentWordRangeUtf16: { start: cursor, end: cursor + 1 } });
  }
  expect(mockNative.prepare).toHaveBeenCalledTimes(1);
  expect(mockNative.bindSpeech).toHaveBeenCalledTimes(1);
  expect(mockNative.project).toHaveBeenCalledTimes(200);
  expect(mockNative.project).toHaveBeenLastCalledWith(1, 0, JSON.stringify({
    id: 1, lease: 1, phase: 'speaking', spokenEndUtf16: 199, currentWordRangeUtf16: { start: 199, end: 200 },
  }));
  owner.project(prepared, { ...caption, lease: 2 });
  expect(mockNative.bindSpeech).toHaveBeenCalledTimes(2);
  owner.dispose();
  expect(mockNative.dispose).toHaveBeenCalledTimes(1);
  expect(mockNative.uniffiDestroy).toHaveBeenCalledTimes(1);
});

test('URI replacements reuse preparation and evidence, and removing a replacement restores the original view', () => {
  const owner = new NativePreparedMarkdown();
  const prepared = owner.prepare('spoken words', true, 'null');
  owner.project(prepared, caption);
  mockNative.rewriteImages.mockReturnValueOnce(JSON.stringify({ ...view, rewriteRevision: 1 }));
  const rewritten = owner.rewrite(prepared, { 'image.png': 'file:///image.png' });
  expect(owner.rewrite(prepared, { 'image.png': 'file:///image.png' })).toBe(rewritten);
  owner.project(rewritten, { ...caption, spokenEndUtf16: 5 });
  expect(mockNative.prepare).toHaveBeenCalledTimes(1);
  expect(mockNative.bindSpeech).toHaveBeenCalledTimes(1);
  expect(mockNative.rewriteImages).toHaveBeenCalledTimes(1);
  mockNative.rewriteImages.mockReturnValueOnce(JSON.stringify({ ...view, rewriteRevision: 2 }));
  owner.rewrite(prepared, {});
  expect(mockNative.rewriteImages).toHaveBeenLastCalledWith(1, 2, '{}');
});

test('evicted preparations stay conservative on ticks and reacquire only when rewrite inputs change', () => {
  const owner = new NativePreparedMarkdown();
  const prepared = owner.prepare('spoken words', true, 'null');
  mockNative.project.mockReturnValue('null');
  expect(owner.project(prepared, caption)).toEqual([{ phase: 'speaking', spokenEnd: 0, currentWord: null }]);
  expect(mockNative.prepare).toHaveBeenCalledTimes(1);
  mockNative.rewriteImages.mockReturnValueOnce('null').mockReturnValueOnce(JSON.stringify({ ...view, revision: 2, rewriteRevision: 1 }));
  mockNative.prepare.mockReturnValueOnce(JSON.stringify({ ...view, revision: 2 }));
  const rewritten = owner.rewrite(prepared, { 'image.png': 'file:///image.png' });
  expect(rewritten.revision).toBe(2);
  expect(mockNative.prepare).toHaveBeenCalledTimes(2);
  owner.project(rewritten, caption);
  expect(mockNative.bindSpeech).toHaveBeenCalledTimes(2);
});
