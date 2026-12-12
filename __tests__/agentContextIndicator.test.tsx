import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { NativeAgentContextUsage } from 'react-native-whip-ssh';
import { AgentContextIndicator } from '../src/components/AgentContextIndicator';
import { agentChatStateFromNative, applyNativeAgentTranscriptUpdate } from '../src/lib/nativeAgentTranscript';

jest.mock('react-native-css-interop/jsx-runtime', () => jest.requireActual('react/jsx-runtime'));
jest.mock('../src/components/ui/text', () => ({ Text: 'Text' }));
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, values: Record<string, string> = {}) => {
    const en = jest.requireActual('../src/locales/en').en as Record<string, string>;
    return Object.entries(values).reduce((text, [name, value]) => text.replace(`{{${name}}}`, value), en[key] ?? key);
  } }),
}));

const snapshot: NativeAgentContextUsage = {
  sessionId: 'session', source: 'codex', usedTokens: 50_000, contextWindow: 100_000,
  usedPercent: 43, accuracy: 'native', stale: false,
};
let renderer: ReactTestRenderer;
afterEach(() => { if (renderer) act(() => renderer.unmount()); });

function label(usage: NativeAgentContextUsage | undefined, status: 'live' | 'stale' = 'live') {
  act(() => { renderer = create(<AgentContextIndicator usage={usage} sessionId="session" status={status} />); });
  return renderer.root.findByProps({ testID: 'agent-context-usage' }).props.accessibilityLabel as string;
}

test('shows native count, effective limit and the Rust percentage', () => {
  expect(label(snapshot)).toMatch(/50K.*100K.*43%/);
});

test('shows unavailable for missing usage and for another session', () => {
  expect(label(undefined)).toContain('Unavailable');
  act(() => renderer.unmount());
  expect(label({ ...snapshot, sessionId: 'another-session' })).toContain('Unavailable');
});

test('shows unknown denominator without inventing a percentage and marks estimates', () => {
  const value = label({ ...snapshot, contextWindow: undefined, usedPercent: undefined, accuracy: 'estimated' });
  expect(value).toContain('50K tokens');
  expect(value).toContain('Estimated');
  expect(value).not.toContain('%');
});

test.each(['adapter', 'connection'] as const)('marks stale %s evidence', origin => {
  expect(label({ ...snapshot, stale: origin === 'adapter' }, origin === 'connection' ? 'stale' : 'live')).toContain('Stale');
});

test('metadata-only native updates refresh context without rebuilding transcript messages', () => {
  const state = agentChatStateFromNative({
    sessionId: 'session', agent: 'codex', revision: 1, status: 'live',
    info: { id: 'session' }, messages: [], turns: [],
  });
  const next = applyNativeAgentTranscriptUpdate(state, {
    runtimeIncarnation: 1, key: 'session', revision: 2,
    deltas: [{ type: 'info-changed', info: { id: 'session', contextUsage: snapshot } }],
  });
  expect(next?.transcript.info?.contextUsage).toEqual(snapshot);
  expect(next?.transcript.messages).toBe(state.transcript.messages);
  expect(next?.transcript.turns).toBe(state.transcript.turns);
});
