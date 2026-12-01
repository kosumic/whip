import cases from '../__tests__/fixtures/chatCapabilities.json';
import { decodeChatCapabilities } from 'react-native-whip-ssh/src/chatCapabilities';

/** Consume the same serialized contract checked by Rust; no policy in the mock. */
export function chatCapability(name: string, terminalId = 'terminal') {
  const fixture = cases.find(item => item.name === name);
  if (!fixture) throw new Error(`Missing chat capability fixture: ${name}`);
  return decodeChatCapabilities(JSON.stringify({ version: 1, authoritative: true, panes: [fixture.chat] })).panes.map(chat => ({ ...chat, terminalId }))[0];
}
