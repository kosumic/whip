import { DeviceEventEmitter, NativeEventEmitter, Platform } from 'react-native';
import { chatSpeechResponseRequest, createSecureId } from 'react-native-whip-ssh';

import type { ChatAgent } from '../lib/agentChatSession';
import type { TranscriptMessage } from '../agentChat';
import { reportBackgroundFailure } from './backgroundOperations';
import { setChatSpeechFocus } from './chatSpeechFocus';
import { setSpeechInputActive } from './speechInputFocus';
import { getSpeechPlayback, type NativeSpeechPlayback, type SpeechEndReason } from './speechPlayback';

export interface ChatSpeechTarget {
  agent: ChatAgent;
  bindingToken: string;
  hostId: string;
  paneId: string;
  label: string;
  tabName?: string;
}

export const CHAT_SPEECH_STOPPED = 'WhipChatSpeechStopped';
export interface ChatSpeechStoppedEvent { token: string; reason?: SpeechEndReason | 'failed'; error?: string }
const MANUAL_STATE = 'WhipManualSpeechState';
type ChatSpeechEvents = {
  [CHAT_SPEECH_STOPPED]: [event: ChatSpeechStoppedEvent];
  [MANUAL_STATE]: [projection: string];
};
interface ManualProjection {
  revision: number;
  state: { token: string; hostId: string; paneId: string; phase: string } | null;
}
// UI request correlation only. Rust owns playback generations and retirement.
let displayedRequest: string | null = null;
let displayedRevision = -1;
export const isChatResponsePlaying = (): boolean => displayedRequest !== null;

function displayProjection(json: string): void {
  const projection = JSON.parse(json) as ManualProjection;
  if (projection.revision <= displayedRevision) return;
  displayedRevision = projection.revision;
  if (projection.state) {
    displayedRequest = projection.state.token;
    setChatSpeechFocus(projection.state);
  } else {
    if (displayedRequest !== null) setChatSpeechFocus(null);
    displayedRequest = null;
  }
}

/** Invoke immediately to preserve command order and capture bridge failures. */
async function sendManualCommand(native: NativeSpeechPlayback, command: string): Promise<void> {
  displayProjection(await native.manualSpeechCommand(command));
}

/** Set the input blocker and wait for native audio resources before recording. */
export async function suspendChatSpeechForInput(): Promise<void> {
  setSpeechInputActive(true);
  const native = getSpeechPlayback();
  await native.manualSpeechCommand(JSON.stringify({ action: 'input', active: true }));
  await native.stopSpeech();
}

/** Send one immutable selected response; native completion advances it in Rust. */
export function readChatResponse(
  target: ChatSpeechTarget,
  messages: readonly TranscriptMessage[],
  onStopped: () => void,
  onError: (error: unknown) => void,
): () => void {
  const native = getSpeechPlayback();
  const token = createSecureId('manual-read');
  const command = JSON.stringify({
    action: 'manual-start', token, label: target.label, hostId: target.hostId,
    paneId: target.paneId, bindingToken: target.bindingToken,
    ...chatSpeechResponseRequest(target.agent, messages),
  });
  const emitter: Pick<NativeEventEmitter<ChatSpeechEvents>, 'addListener'> =
    Platform.OS === 'ios' ? new NativeEventEmitter<ChatSpeechEvents>(native) : DeviceEventEmitter;
  let finished = false;
  const finish = (error?: unknown) => {
    if (finished) return;
    finished = true;
    subscription.remove();
    projectionSubscription.remove();
    if (displayedRequest === token) {
      displayedRequest = null;
      setChatSpeechFocus(null);
    }
    onStopped();
    if (error) onError(error);
  };
  const subscription = emitter.addListener(CHAT_SPEECH_STOPPED, event => {
    if (event.token === token) finish(event.error ? new Error(event.error) : undefined);
  });
  const projectionSubscription = emitter.addListener(MANUAL_STATE, displayProjection);
  void sendManualCommand(native, command).catch(finish);
  return () => {
    reportBackgroundFailure(sendManualCommand(native, JSON.stringify({ action: 'manual-stop', token })), 'chat-speech-stop');
  };
}
