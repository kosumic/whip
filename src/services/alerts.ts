import {
  HerdrAgentStatus,
  LocalAlertCoordinator,
  LocalAlertDelivery,
  LocalAlertEffectAdmission,
  LocalAlertScope,
  LocalAlertAction_Tags,
  LocalAlertOutcome,
  LocalAlertSpeechEnd,
  type LocalAlertEffect,
  type LocalAlertRequest,
  type LocalAlertRuntime,
} from 'react-native-whip-ssh';
import * as Notifications from 'expo-notifications';
import { Platform, Vibration } from 'react-native';

import type { AgentTranscript } from '../agentChat';
import type { AgentInfo, AgentStatus } from '../types';
import type { AgentNotificationTarget } from '../lib/notificationNavigation';
import { agentNotificationTitle } from '../lib/agentStatusEvents';
import { transcriptTitleKey } from '../lib/transcriptTabTitles';
import { notificationRegistrationProof } from '../lib/notificationRegistration';
import {
  AGENT_BANNER_CHANNEL_ID,
  AGENT_NOTIFICATION_THREAD_ID,
  AGENT_PUSH_CHANNEL_ID,
} from '../lib/notificationChannels';
import type { AgentAlertLevel } from './devicePreferences';
import { agentTranscriptService } from './NativeTranscriptService';
import {
  armPersistentAgentAlert,
  dismissPersistentAgentAlert,
  prepareSpokenAgentAlert,
} from './backgroundMonitoring';
import i18n from '../i18n';
import { getSpeechPlayback, type SpeechEndReason } from './speechPlayback';
import { setNotificationDeliveryAvailable } from './notificationPipelineHealth';
import {
  notificationRuntimes,
  subscribeNotificationRuntimeChanges,
} from './notificationRuntimeRegistry';
import { reportBackgroundFailure } from './backgroundOperations';
import {
  operationalErrorDetails,
  recordOperationalDiagnostic,
} from './operationalDiagnostics';

const PERSISTENT_CHANNEL_ID = 'agent-state-v3';
const BRIEF_CHANNEL_ID = 'agent-state-brief-v1';
const REGULAR_CHANNEL_ID = 'agent-state-regular-v1';
const SILENT_CHANNEL_ID = 'agent-state-silent-v1';
const MAX_CHAT_PREVIEW_LENGTH = 480;
const ALERT_LEVEL_DATA_KEY = 'agentAlertLevel';
const ALERT_VIBRATION_PATTERN = [
  300, 100, 300, 100, 300, 100, 300, 2000, 300, 100, 300, 100, 300, 100, 300,
  2000, 300, 100, 300, 100, 300, 100, 300, 2000,
];
const BRIEF_VIBRATION_PATTERN = [0, 200];
const NO_VIBRATION_PATTERN = [0];
const DEFAULT_PERSISTENT_ALERT_TIMEOUT_MS = 30_000;
const DELIVERY = {
  persistent: LocalAlertDelivery.Persistent,
  brief: LocalAlertDelivery.Brief,
  regular: LocalAlertDelivery.Regular,
};
const STATUS: Record<AgentStatus, HerdrAgentStatus> = {
  idle: HerdrAgentStatus.Idle,
  working: HerdrAgentStatus.Working,
  blocked: HerdrAgentStatus.Blocked,
  done: HerdrAgentStatus.Done,
  unknown: HerdrAgentStatus.Unknown,
};
const SPEECH_END: Record<SpeechEndReason, LocalAlertSpeechEnd> = {
  completed: LocalAlertSpeechEnd.Completed,
  stopped: LocalAlertSpeechEnd.Stopped,
  shake: LocalAlertSpeechEnd.Shake,
  replaced: LocalAlertSpeechEnd.Replaced,
  interrupted: LocalAlertSpeechEnd.Interrupted,
  busy: LocalAlertSpeechEnd.Busy,
};
function alertLabels(lng?: string) {
  return {
    needsAttention: (name: string) => i18n.t('alerts.needsAttention', { name, lng }),
    finished: (name: string) => i18n.t('alerts.finished', { name, lng }),
  };
}
const ALERT_LABELS = alertLabels();
const ENGLISH_ALERT_LABELS = alertLabels('en');

export type AgentAlertDelivery = AgentAlertLevel | 'brief';
type AlertTarget = Pick<AgentNotificationTarget, 'hostId' | 'paneId'>;
interface AlertContext {
  hostName?: string;
  workspaceName?: string;
}
type AlertPresentation = AlertContext & { agent: AgentInfo };
let coordinator: LocalAlertCoordinator | undefined;

function runtimeFor(hostId: string): LocalAlertRuntime | undefined {
  const runtime = notificationRuntimes.get(hostId);
  return (
    runtime && {
      runtimeId: runtime.runtimeId,
      incarnation: BigInt(runtime.runtimeIncarnation),
    }
  );
}

function native(): LocalAlertCoordinator {
  if (!coordinator) {
    coordinator = new LocalAlertCoordinator();
    for (const hostId of notificationRuntimes.keys())
      reportBackgroundFailure(
        runEffects(
          coordinator,
          coordinator.setRuntime(hostId, runtimeFor(hostId)),
        ),
        'local-alert-runtime-attach',
      );
  }
  return coordinator;
}

subscribeNotificationRuntimeChanges(hostId => {
  if (coordinator)
    reportBackgroundFailure(
      runEffects(
        coordinator,
        coordinator.setRuntime(hostId, runtimeFor(hostId)),
      ),
      'local-alert-runtime-change',
    );
});

Notifications.setNotificationHandler({
  handleNotification: notification => {
    if (notificationRegistrationProof(notification.request.content.data)) {
      return Promise.resolve({
        shouldPlaySound: false,
        shouldSetBadge: false,
        shouldShowBanner: false,
        shouldShowList: false,
      });
    }
    const delivery = notification.request.content.data?.[ALERT_LEVEL_DATA_KEY];
    return Promise.resolve({
      // Local agent audio belongs to the native playback unit. Android still
      // needs channel presentation; iOS must suppress the system's second tone.
      shouldPlaySound: Platform.OS === 'android' || delivery === undefined,
      shouldSetBadge: false,
      shouldShowBanner: true,
      shouldShowList: true,
      priority: Notifications.AndroidNotificationPriority.MAX,
    });
  },
});

export async function prepareAlerts(): Promise<void> {
  setNotificationDeliveryAvailable(false);
  if (Platform.OS === 'android') {
    try {
      await Notifications.setNotificationChannelAsync(PERSISTENT_CHANNEL_ID, {
        name: i18n.t('alerts.channelName'),
        importance: Notifications.AndroidImportance.HIGH,
        bypassDnd: true,
        enableLights: true,
        enableVibrate: true,
        vibrationPattern: ALERT_VIBRATION_PATTERN,
      });
      await Notifications.setNotificationChannelAsync(BRIEF_CHANNEL_ID, {
        name: i18n.t('alerts.channelName'),
        importance: Notifications.AndroidImportance.HIGH,
        enableLights: true,
        enableVibrate: true,
        vibrationPattern: BRIEF_VIBRATION_PATTERN,
      });
      await Notifications.setNotificationChannelAsync(REGULAR_CHANNEL_ID, {
        name: i18n.t('alerts.regularChannelName'),
        importance: Notifications.AndroidImportance.DEFAULT,
      });
      await Notifications.setNotificationChannelAsync(SILENT_CHANNEL_ID, {
        name: i18n.t('alerts.channelName'),
        importance: Notifications.AndroidImportance.HIGH,
        sound: null,
        enableLights: true,
        enableVibrate: true,
        vibrationPattern: BRIEF_VIBRATION_PATTERN,
      });
      // The existing channels retain the user's ringtone/vibration settings
      // for native playback. Presentation must not trigger a second ringtone.
      await Notifications.setNotificationChannelAsync(AGENT_BANNER_CHANNEL_ID, {
        name: i18n.t('alerts.bannerChannelName'),
        importance: Notifications.AndroidImportance.HIGH,
        sound: null,
        enableVibrate: false,
      });
      const regularChannel = await Notifications.getNotificationChannelAsync(REGULAR_CHANNEL_ID);
      await Notifications.setNotificationChannelAsync(AGENT_PUSH_CHANNEL_ID, {
        name: i18n.t('alerts.regularChannelName'),
        importance: regularChannel?.importance === Notifications.AndroidImportance.NONE
          ? Notifications.AndroidImportance.NONE
          : Notifications.AndroidImportance.HIGH,
        sound: regularChannel?.sound === null ? null : 'default',
      });
    } catch (error) {
      recordNotificationFailure('error', 'notification-setup-failed', error, {
        stage: 'android-channels',
      });
      throw error;
    }
  }
  try {
    await Notifications.requestPermissionsAsync();
    setNotificationDeliveryAvailable(true);
  } catch (error) {
    recordNotificationFailure('error', 'notification-setup-failed', error, {
      stage: 'permissions',
    });
    throw error;
  }
}

function alertRequest(
  agent: AgentInfo,
  speak: boolean,
  target: AlertTarget,
  tabName: string | undefined,
  delivery: AgentAlertDelivery,
  persistentAlertTimeoutMs: number,
  context: AlertContext = {},
): LocalAlertRequest {
  const title = agentNotificationTitle(agent, tabName, ALERT_LABELS);
  const sessionTitle = speak
    ? agentTranscriptService.titles.title(
        transcriptTitleKey(target.hostId, agent),
      )
    : undefined;
  return {
    ...target,
    tabId: agent.tab_id,
    runtime: runtimeFor(target.hostId),
    status: STATUS[agent.agent_status],
    sessionIdentity: JSON.stringify([
      agent.terminal_id,
      agent.agent_session
        ? [agent.agent_session.agent, agent.agent_session.source,
          agent.agent_session.kind, agent.agent_session.value]
        : null,
    ]),
    title,
    body: notificationBody(
      agent.title?.trim() || context.workspaceName?.trim() ||
        i18n.t('alerts.agentState', { status: agent.agent_status }),
      context.hostName,
    ),
    announcement: speak
      ? sessionTitle
        ? agentNotificationTitle(agent, undefined, ALERT_LABELS, sessionTitle)
        : title
      : undefined,
    englishAnnouncement: speak && i18n.resolvedLanguage !== 'en'
      ? agentNotificationTitle(agent, sessionTitle ? undefined : tabName, ENGLISH_ALERT_LABELS, sessionTitle)
      : undefined,
    language:
      {
        'zh-Hant': 'zh-TW',
        'zh-Hans': 'zh-CN',
        ja: 'ja-JP',
        es: 'es-ES',
        fr: 'fr-FR',
        en: 'en-US',
      }[i18n.resolvedLanguage || 'en'] || 'en-US',
    delivery: DELIVERY[delivery],
    persistentTimeoutMs: persistentAlertTimeoutMs,
    android: Platform.OS === 'android',
  };
}

export function alertAgent(
  agent: AgentInfo,
  speak: boolean,
  target: AlertTarget,
  tabName?: string,
  delivery: AgentAlertDelivery = 'persistent',
  persistentAlertTimeoutMs = DEFAULT_PERSISTENT_ALERT_TIMEOUT_MS,
  context: AlertContext = {},
): Promise<void> {
  const owner = native();
  return runEffects(
    owner,
    owner.alert(
      alertRequest(
        agent,
        speak,
        target,
        tabName,
        delivery,
        persistentAlertTimeoutMs,
        context,
      ),
    ),
    { agent, ...context },
  );
}

/** Forward a native status transition; Rust decides admission, dismissal and mode. */
export function transitionAgentAlert(
  agent: AgentInfo | undefined,
  status: AgentStatus | null | undefined,
  target: AlertTarget,
  options: {
    enabled: boolean;
    afkMode?: boolean;
    previousStatus?: AgentStatus | null;
    speak: boolean;
    foreground: boolean;
    delivery: AgentAlertLevel;
    timeoutMs: number;
    tabName?: string;
    hostName?: string;
    workspaceName?: string;
  },
): Promise<void> {
  const owner = native();
  return runEffects(
    owner,
    owner.transition({
      ...target,
      runtime: runtimeFor(target.hostId),
      status: status ? STATUS[status] : undefined,
      enabled: options.enabled,
      afkMode: options.afkMode ?? false,
      previousStatus: options.previousStatus ? STATUS[options.previousStatus] : undefined,
      foreground: options.foreground,
      request: agent
        ? alertRequest(
            agent,
            options.speak,
            target,
            options.tabName,
            options.delivery,
            options.timeoutMs,
            options,
          )
        : undefined,
    }),
    agent && { agent, hostName: options.hostName },
  );
}

export function dismissAgentAlerts(): Promise<void> {
  const owner = native();
  return runEffects(owner, owner.dismiss(new LocalAlertScope.All()));
}

export async function dismissAgentNotification(notificationId: string): Promise<void> {
  await Promise.all([
    dismissPersistentAgentAlert(notificationId),
    Notifications.dismissNotificationAsync(notificationId),
  ]);
}

export function dismissAgentAlertsForTab(
  hostId: string,
  tabId: string,
): Promise<void> {
  const owner = native();
  return runEffects(
    owner,
    owner.dismiss(new LocalAlertScope.Tab({ hostId, tabId })),
  );
}

/** The call owns suppression independently of its screen presentation. */
export function suppressAgentAlertsForTab(
  token: string,
  hostId: string,
  tabId: string,
): () => void {
  const owner = native();
  reportBackgroundFailure(
    runEffects(
      owner,
      owner.setSuppression(token, new LocalAlertScope.Tab({ hostId, tabId })),
    ),
    'voice-chat-alert-suppression',
  );
  return () => {
    reportBackgroundFailure(
      runEffects(owner, owner.setSuppression(token, undefined)),
      'voice-chat-alert-suppression-release',
    );
  };
}

export function dismissAgentAlertsForPane(
  hostId: string,
  paneId: string,
): Promise<void> {
  const owner = native();
  return runEffects(
    owner,
    owner.dismiss(new LocalAlertScope.Pane({ hostId, paneId })),
  );
}

/** Snapshot identity and voice preferences also change without a status edge. */
export function retainAgentAlertSpeech(
  hostId: string,
  agents: AgentInfo[],
  speak: boolean,
): Promise<void> {
  const owner = native();
  return runEffects(
    owner,
    owner.retainSpeech(
      hostId,
      runtimeFor(hostId),
      agents.map(agent =>
        alertRequest(
          agent,
          speak,
          { hostId, paneId: agent.pane_id },
          undefined,
          'regular',
          DEFAULT_PERSISTENT_ALERT_TIMEOUT_MS,
        ),
      ),
    ),
  );
}

export function setAgentAlertSpeechEnabled(enabled: boolean): Promise<void> {
  const owner = native();
  return runEffects(owner, owner.setSpeechEnabled(enabled));
}

async function runEffects(
  owner: LocalAlertCoordinator,
  effects: LocalAlertEffect[],
  presentation?: AlertPresentation,
): Promise<void> {
  // Wake the native adapter after synchronous Rust invalidation, including
  // queued-only dismissals that produce no StopSpeech effect.
  reportBackgroundFailure(
    Promise.resolve().then(() =>
      getSpeechPlayback().refreshStatusAnnouncements(),
    ),
    'agent-speech-refresh',
  );
  await Promise.all(
    effects.map(async effect => {
      // Yield before native TTS admission so an immediate dismissal can fence it.
      if (effect.action.tag === LocalAlertAction_Tags.Speak)
        await Promise.resolve();
      const admission = owner.beginEffect(effect.id);
      if (admission === LocalAlertEffectAdmission.Duplicate) return;
      let outcome: LocalAlertOutcome;
      let scheduleFailure: { error: unknown } | undefined;
      if (admission === LocalAlertEffectAdmission.Skip)
        outcome = new LocalAlertOutcome.Skipped();
      else {
        try {
          outcome = await performEffect(effect, presentation);
        } catch (error) {
          outcome = new LocalAlertOutcome.Failed({
            message: error instanceof Error ? error.message : String(error),
          });
          recordEffectFailure(effect, error);
          if (effect.action.tag === LocalAlertAction_Tags.Schedule)
            scheduleFailure = { error };
        }
      }
      await runEffects(owner, owner.completeEffect(effect.id, outcome));
      if (scheduleFailure) throw scheduleFailure.error;
    }),
  );
}

function latestAssistantReply({ messages }: AgentTranscript): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === 'user') return;
    for (let partIndex = message.parts.length - 1; partIndex >= 0; partIndex--) {
      const part = message.parts[partIndex];
      if (part.type !== 'text') continue;
      const text = part.text.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (text.length <= MAX_CHAT_PREVIEW_LENGTH) return text;
      const prefix = text.slice(0, MAX_CHAT_PREVIEW_LENGTH - 1)
        .replace(/[\uD800-\uDBFF]$/, '');
      return `${prefix.trimEnd()}…`;
    }
  }
}

function notificationBody(text: string, hostName?: string): string {
  return [hostName?.trim(), text.trim()].filter(Boolean).join(' · ');
}

function chatAlertContent(
  request: LocalAlertRequest,
  { agent, hostName }: AlertPresentation,
) {
  const state = agentTranscriptService.currentChatForPane(
    request.hostId,
    agent,
    request.runtime && Number(request.runtime.incarnation),
  );
  if (!state) return;
  const info = state.transcript.info;
  const chatTitle = info?.id === state.sessionId ? info.title?.trim() : undefined;
  const reply = state.status === 'live' && request.status !== HerdrAgentStatus.Blocked
    ? latestAssistantReply(state.transcript)
    : undefined;
  const text = reply || agent.title?.trim() || chatTitle;
  return { body: text ? notificationBody(text, hostName) : request.body };
}

async function performEffect(
  { action, id }: LocalAlertEffect,
  presentation?: AlertPresentation,
): Promise<LocalAlertOutcome> {
  switch (action.tag) {
    case LocalAlertAction_Tags.Speak: {
      const reason = await getSpeechPlayback().speakStatusAnnouncement(
        action.inner.token,
      );
      return new LocalAlertOutcome.SpeechEnded({ reason: SPEECH_END[reason] });
    }
    case LocalAlertAction_Tags.StopSpeech:
      await getSpeechPlayback().stopAnnouncement(action.inner.token);
      break;
    case LocalAlertAction_Tags.Schedule: {
      const request = action.inner.request;
      const regular = request.delivery === LocalAlertDelivery.Regular;
      const persistent = request.delivery === LocalAlertDelivery.Persistent;
      const silent = request.delivery === LocalAlertDelivery.Silent;
      const channelId = silent
        ? SILENT_CHANNEL_ID
        : regular
          ? REGULAR_CHANNEL_ID
          : persistent
            ? PERSISTENT_CHANNEL_ID
            : BRIEF_CHANNEL_ID;
      if (Platform.OS === 'android') {
        const channel = await Notifications.getNotificationChannelAsync(channelId);
        if (channel?.importance === Notifications.AndroidImportance.NONE)
          return new LocalAlertOutcome.Skipped();
      }
      if (Platform.OS !== 'android' && !regular) Vibration.vibrate();
      const delivery: AgentAlertDelivery | 'silent' = silent
        ? 'silent'
        : regular
          ? 'regular'
          : persistent
            ? 'persistent'
            : 'brief';
      const content: Notifications.NotificationContentInput = {
        title: request.title,
        body: request.body,
        ...(presentation && chatAlertContent(request, presentation)),
        threadIdentifier: AGENT_NOTIFICATION_THREAD_ID,
        priority: Notifications.AndroidNotificationPriority.MAX,
        data: {
          hostId: request.hostId,
          paneId: request.paneId,
          [ALERT_LEVEL_DATA_KEY]: delivery,
        },
      };
      content.sound = false;
      if (silent) content.vibrate = BRIEF_VIBRATION_PATTERN;
      else if (Platform.OS === 'android') {
        // Expo marks notifications with neither sound nor a vibration pattern
        // SILENT, which also suppresses heads-up banners. A zero-length pulse
        // avoids that flag without producing vibration, including before O.
        // The channel mutes system audio; native playback owns sound/vibration.
        content.vibrate = NO_VIBRATION_PATTERN;
      }
      const notificationId = await Notifications.scheduleNotificationAsync({
        content,
        trigger: {
          channelId: Platform.OS === 'android' && !silent ? AGENT_BANNER_CHANNEL_ID : channelId,
        },
      });
      if (Platform.OS === 'android' || Platform.OS === 'ios') {
        await prepareSpokenAgentAlert(
          notificationId,
          channelId,
          persistent,
          silent || regular ? [] : persistent ? ALERT_VIBRATION_PATTERN : BRIEF_VIBRATION_PATTERN,
          id,
        );
      }
      setNotificationDeliveryAvailable(true);
      return new LocalAlertOutcome.Scheduled({ notificationId });
    }
    case LocalAlertAction_Tags.DismissNotification:
      await dismissAgentNotification(action.inner.notificationId);
      break;
    case LocalAlertAction_Tags.ArmPersistent:
      await armPersistentAgentAlert(
        action.inner.notificationId,
        PERSISTENT_CHANNEL_ID,
        action.inner.timeoutMs,
      );
      break;
    case LocalAlertAction_Tags.DismissPersistent:
      await dismissPersistentAgentAlert(action.inner.notificationId);
      break;
  }
  return new LocalAlertOutcome.Done();
}

function recordEffectFailure(effect: LocalAlertEffect, error: unknown): void {
  switch (effect.action.tag) {
    case LocalAlertAction_Tags.Schedule:
      setNotificationDeliveryAvailable(false);
      recordNotificationFailure(
        'error',
        'agent-notification-schedule-failed',
        error,
        { stage: 'schedule' },
      );
      break;
    case LocalAlertAction_Tags.ArmPersistent:
      setNotificationDeliveryAvailable(false);
      recordNotificationFailure(
        'error',
        'persistent-agent-alert-arm-failed',
        error,
        { stage: 'background-monitoring' },
      );
      break;
    case LocalAlertAction_Tags.Speak:
      recordNotificationFailure('warn', 'agent-alert-speech-failed', error, {
        stage: 'speech-playback',
      });
      break;
    case LocalAlertAction_Tags.StopSpeech:
      recordNotificationFailure(
        'warn',
        'agent-alert-speech-stop-failed',
        error,
        { stage: 'speech-playback' },
      );
      break;
    case LocalAlertAction_Tags.DismissNotification:
      if (!isExpectedDismissalRace(error))
        recordNotificationFailure(
          'warn',
          'notification-dismiss-failed',
          error,
          { stage: 'dismiss' },
        );
      break;
    case LocalAlertAction_Tags.DismissPersistent:
      if (!isExpectedDismissalRace(error))
        recordNotificationFailure(
          'warn',
          'persistent-agent-alert-dismiss-failed',
          error,
          { stage: 'dismiss' },
        );
      break;
  }
}

function isExpectedDismissalRace(error: unknown): boolean {
  const candidate =
    error && typeof error === 'object'
      ? (error as { code?: unknown; message?: unknown })
      : null;
  if (
    candidate?.code === 'ERR_NOTIFICATION_NOT_FOUND' ||
    candidate?.code === 'E_NOTIFICATION_NOT_FOUND'
  )
    return true;
  return (
    typeof candidate?.message === 'string' &&
    /already (?:dismissed|removed)|not found|does not exist/i.test(
      candidate.message,
    )
  );
}

function recordNotificationFailure(
  level: 'warn' | 'error',
  event: string,
  error: unknown,
  details: Readonly<Record<string, string>>,
): void {
  recordOperationalDiagnostic(level, 'Notification', event, {
    ...details,
    ...operationalErrorDetails(error),
  });
}
