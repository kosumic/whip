import { NativeModules } from 'react-native';
import { reportBackgroundFailure } from './backgroundOperations';
import type { NativeSpeechPlayback } from './speechPlayback';

let active = false;
const listeners = new Set<() => void>();

export const isSpeechInputActive = (): boolean => active;
export const subscribeSpeechInput = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function setSpeechInputActive(value: boolean): void {
  if (active === value) return;
  active = value;
  const native = NativeModules?.HerdrBackground as NativeSpeechPlayback | undefined;
  if (native?.manualSpeechCommand) reportBackgroundFailure(native.manualSpeechCommand(JSON.stringify({ action: 'input', active: value })), 'speech-input-focus');
  for (const listener of listeners) listener();
}
