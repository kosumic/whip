jest.mock('expo-notifications', () => ({
  AndroidImportance: { NONE: 'none', DEFAULT: 'default', HIGH: 'high' },
  AndroidNotificationPriority: { DEFAULT: 'default', MAX: 'max' },
  dismissNotificationAsync: jest.fn(),
  requestPermissionsAsync: jest.fn(),
  scheduleNotificationAsync: jest.fn(),
  setNotificationChannelAsync: jest.fn(),
  getNotificationChannelAsync: jest.fn(),
  setNotificationHandler: jest.fn(),
}));
// Exercise the real generated enums/records; only the native coordinator is
// scripted here. Its actual lifecycle and race policy is tested in Rust.
jest.mock(
  '../packages/react-native-whip-ssh/src/generated/whip_ssh-ffi',
  () => ({
    __esModule: true,
    default: () => ({}),
  }),
);
const mockNative = {
  alert: jest.fn(),
  transition: jest.fn(),
  dismiss: jest.fn(),
  setRuntime: jest.fn(),
  setSuppression: jest.fn(),
  beginEffect: jest.fn(),
  completeEffect: jest.fn(),
  retainSpeech: jest.fn(),
  setSpeechEnabled: jest.fn(),
};
jest.mock('react-native-whip-ssh', () => ({
  ...jest.requireActual(
    '../packages/react-native-whip-ssh/src/generated/whip_ssh',
  ),
  LocalAlertCoordinator: jest.fn(() => mockNative),
}));
const mockPlayback = {
  speakStatusAnnouncement: jest.fn<Promise<SpeechEndReason>, [string]>(),
  stopAnnouncement: jest.fn<Promise<void>, [string]>(),
  refreshStatusAnnouncements: jest.fn<Promise<void>, []>(),
};
jest.mock('../src/services/speechPlayback', () => ({
  getSpeechPlayback: () => mockPlayback,
}));
jest.mock('../src/services/NativeTranscriptService', () => ({
  agentTranscriptService: {
    currentChatForPane: jest.fn(),
    titles:
      new (require('../src/lib/transcriptTabTitles').TranscriptTabTitles)(),
  },
}));
jest.mock('react-native', () => ({
  Platform: { OS: 'android' },
  Vibration: { vibrate: jest.fn() },
}));
jest.mock('../src/services/backgroundMonitoring', () => ({
  armPersistentAgentAlert: jest.fn(),
  dismissPersistentAgentAlert: jest.fn(),
  prepareSpokenAgentAlert: jest.fn(),
}));
jest.mock('../src/i18n', () => ({
  __esModule: true,
  default: {
    resolvedLanguage: 'en',
    t(key: string, options?: { name?: string; status?: string; lng?: string }) {
      if (key === 'alerts.needsAttention')
        return (options?.lng ?? this.resolvedLanguage) === 'zh-Hant'
          ? `${options?.name} 需要處理` : `${options?.name} needs attention`;
      if (key === 'alerts.finished') return `${options?.name} finished`;
      if (key === 'alerts.agentState') return `Agent is ${options?.status}`;
      return key;
    },
  },
}));

import * as Notifications from 'expo-notifications';
import { Platform, Vibration } from 'react-native';
import {
  HerdrAgentStatus,
  LocalAlertAction,
  LocalAlertDelivery,
  LocalAlertEffectAdmission,
  LocalAlertOutcome,
  LocalAlertSpeechEnd,
  type LocalAlertRequest,
  type LocalAlertEffect,
} from 'react-native-whip-ssh';
import type { SpeechEndReason } from '../src/services/speechPlayback';
import type { AgentChatState } from '../src/agentChat';
import type { AgentInfo } from '../src/types';
import {
  alertAgent,
  transitionAgentAlert,
  dismissAgentAlerts,
  dismissAgentAlertsForPane,
  dismissAgentAlertsForTab,
  prepareAlerts,
  suppressAgentAlertsForTab,
  retainAgentAlertSpeech,
  setAgentAlertSpeechEnabled,
} from '../src/services/alerts';
import {
  armPersistentAgentAlert,
  dismissPersistentAgentAlert,
  prepareSpokenAgentAlert,
} from '../src/services/backgroundMonitoring';
import { setChatSpeechFocus } from '../src/services/chatSpeechFocus';
import { agentTranscriptService } from '../src/services/NativeTranscriptService';
import {
  notificationDeliveryAvailable,
  setNotificationDeliveryAvailable,
} from '../src/services/notificationPipelineHealth';
import {
  bindNotificationRuntime,
  unbindNotificationRuntime,
  notificationRuntimes,
} from '../src/services/notificationRuntimeRegistry';
import i18n from '../src/i18n';

const agent: AgentInfo = {
  terminal_id: 'terminal-1',
  agent: 'codex',
  agent_status: 'blocked',
  workspace_id: 'workspace-1',
  tab_id: 'tab-1',
  pane_id: 'pane-1',
  focused: false,
  revision: 1,
};
const target = { hostId: 'host-1', paneId: agent.pane_id };
const notificationHandler = jest.mocked(Notifications.setNotificationHandler)
  .mock.calls[0][0]!;
const effect = (
  id: string,
  action: LocalAlertEffect['action'],
): LocalAlertEffect => ({ id, action });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function speak(request: LocalAlertRequest): LocalAlertEffect[] {
  return [
    effect(
      'speech',
      new LocalAlertAction.Speak({
        token: 'native-token',
        text: request.announcement!,
        language: request.language,
      }),
    ),
  ];
}

beforeEach(() => {
  jest.clearAllMocks();
  Platform.OS = 'android';
  setChatSpeechFocus(null);
  setNotificationDeliveryAvailable(true);
  notificationRuntimes.clear();
  jest.mocked(agentTranscriptService.currentChatForPane).mockReset();
  agentTranscriptService.titles.clear();
  i18n.resolvedLanguage = 'en';
  mockNative.alert.mockImplementation((request: LocalAlertRequest) => [
    effect('schedule', new LocalAlertAction.Schedule({ request })),
  ]);
  mockNative.transition.mockReturnValue([]);
  mockNative.dismiss.mockReturnValue([]);
  mockNative.setRuntime.mockReturnValue([]);
  mockNative.setSuppression.mockReturnValue([]);
  mockNative.retainSpeech.mockReturnValue([]);
  mockNative.setSpeechEnabled.mockReturnValue([]);
  mockPlayback.refreshStatusAnnouncements.mockResolvedValue();
  mockNative.beginEffect.mockReturnValue(LocalAlertEffectAdmission.Run);
  mockNative.completeEffect.mockReturnValue([]);
  mockPlayback.speakStatusAnnouncement.mockResolvedValue('completed');
  mockPlayback.stopAnnouncement.mockResolvedValue();
  jest
    .mocked(Notifications.scheduleNotificationAsync)
    .mockResolvedValue('notification-1');
  jest.mocked(Notifications.dismissNotificationAsync).mockResolvedValue();
  jest.mocked(armPersistentAgentAlert).mockResolvedValue();
  jest.mocked(prepareSpokenAgentAlert).mockResolvedValue();
  jest.mocked(dismissPersistentAgentAlert).mockResolvedValue();
  jest.mocked(Notifications.getNotificationChannelAsync).mockResolvedValue(null);
});

test('registration proofs are silent and local notifications retain foreground presentation', async () => {
  const notification = {
    request: {
      content: {
        data: {
          whip_notify_registration: {
            device_id: 'device'.repeat(8),
            challenge: 'c'.repeat(43),
          },
        },
      },
    },
  } as unknown as Notifications.Notification;
  expect(
    await notificationHandler.handleNotification(notification),
  ).toMatchObject({ shouldPlaySound: false, shouldShowBanner: false });
  notification.request.content.data = { agentAlertLevel: 'regular' };
  expect(
    await notificationHandler.handleNotification(notification),
  ).toMatchObject({
    shouldPlaySound: true,
    shouldShowBanner: true,
    priority: Notifications.AndroidNotificationPriority.MAX,
  });
});

test('shows the real Herdr agent kind even when its managed name matches the tab', async () => {
  await alertAgent(
    { ...agent, name: 'rev', display_agent: 'rev', agent_status: 'done' },
    false,
    target,
    'rev',
  );
  expect(
    jest.mocked(Notifications.scheduleNotificationAsync).mock.calls[0][0]
      .content.title,
  ).toBe('rev · codex finished');
});

function chatState(): AgentChatState {
  return {
    status: 'live',
    sessionId: 'conversation-1',
    transcript: {
      sessionId: 'conversation-1',
      info: { id: 'conversation-1', title: 'Herdr Core Agent Integration' },
      messages: [{
        id: 'reply',
        role: 'assistant',
        diffs: [],
        parts: [
          { type: 'text', id: 'progress', text: 'I’ll check the Herdr APIs.' },
          { type: 'text', id: 'text', text: 'Herdr has agent status APIs.\n\nIt also has control APIs.' },
          { type: 'text', id: 'empty', text: ' \n' },
          { type: 'reasoning', id: 'reasoning', text: 'Internal reasoning' },
        ],
      }],
      turns: [],
    },
  };
}

test.each(['android', 'ios'] as const)(
  '%s presents chat previews in the notification shade and floating banner',
  async platform => {
    Platform.OS = platform;
    jest.mocked(agentTranscriptService.currentChatForPane).mockReturnValue(chatState());
    await alertAgent({ ...agent, agent_status: 'done' }, false, target, 'work', 'persistent', 30_000, { hostName: 'thinker' });
    const { content, trigger } = jest.mocked(Notifications.scheduleNotificationAsync).mock.calls[0][0];
    expect(content).toMatchObject({
      title: 'work · codex finished',
      body: 'thinker · Herdr has agent status APIs. It also has control APIs.',
      threadIdentifier: 'whip-agent-chats',
      data: { ...target, agentAlertLevel: 'persistent' },
    });
    if (platform === 'android') {
      expect(trigger).toEqual({ channelId: 'agent-state-banner-v1' });
    }
    const behavior = await notificationHandler.handleNotification({
      request: { content },
    } as unknown as Notifications.Notification);
    expect(behavior).toMatchObject({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: platform === 'android',
    });
  },
);

test('uses the conversation title for a chat that is blocked or awaiting its latest reply', async () => {
  const state = chatState();
  jest.mocked(agentTranscriptService.currentChatForPane).mockReturnValue(state);
  await alertAgent(agent, false, target, 'work');
  state.transcript.messages.push({ id: 'new-prompt', role: 'user', diffs: [], parts: [] });
  await alertAgent({ ...agent, agent_status: 'done' }, false, target, 'work');
  const bodies = jest.mocked(Notifications.scheduleNotificationAsync).mock.calls.map(([request]) => request.content.body);
  expect(bodies).toEqual(['Herdr Core Agent Integration', 'Herdr Core Agent Integration']);
});

test.each([
  ['Fix notification previews', 'thinker · Fix notification previews'],
  [' \n ', 'thinker · Whip'],
])('identifies the host and task or workspace in local alerts', async (title, body) => {
  await alertAgent({ ...agent, title }, false, target, 'debug', 'regular', 30_000, {
    hostName: 'thinker', workspaceName: 'Whip',
  });
  const { content } = jest.mocked(Notifications.scheduleNotificationAsync).mock.calls[0][0];
  expect(content).toMatchObject({
    title: 'debug · codex needs attention', body,
    data: { ...target, agentAlertLevel: 'regular' },
  });
});

test('iOS groups agent alerts even when a chat transcript is unavailable', async () => {
  Platform.OS = 'ios';
  await alertAgent(agent, false, target, 'work');
  const { content } = jest.mocked(Notifications.scheduleNotificationAsync).mock.calls[0][0];
  expect(content).toMatchObject({
    title: 'work · codex needs attention',
    body: 'Agent is blocked',
    threadIdentifier: 'whip-agent-chats',
  });
});

test('voice chat dismisses existing tab alerts and releases only its own suppression', async () => {
  mockNative.setSuppression.mockReturnValueOnce([
    effect(
      'dismiss',
      new LocalAlertAction.DismissNotification({ notificationId: 'existing' }),
    ),
  ]);
  const release = suppressAgentAlertsForTab(
    'call',
    target.hostId,
    agent.tab_id,
  );
  expect(mockNative.setSuppression).toHaveBeenCalledWith(
    'call',
    expect.objectContaining({
      tag: 'Tab',
      inner: { hostId: target.hostId, tabId: agent.tab_id },
    }),
  );
  expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith(
    'existing',
  );
  release();
  expect(mockNative.setSuppression).toHaveBeenLastCalledWith('call', undefined);
});

test.each(['persistent', 'brief', 'regular'] as const)(
  'Android %s alerts without announcements delegate sound and vibration to native playback',
  async delivery => {
    await alertAgent(agent, false, target, 'work', delivery, 45_000);
    const request = jest.mocked(Notifications.scheduleNotificationAsync).mock
      .calls[0][0];
    expect(request.content).toMatchObject({
      title: 'work · codex needs attention',
      body: 'Agent is blocked',
      data: { ...target, agentAlertLevel: delivery },
    });
    expect(request.content.threadIdentifier).toBe('whip-agent-chats');
    expect(request.trigger).toEqual({ channelId: 'agent-state-banner-v1' });
    expect(request.content.sound).toBe(false);
    expect(request.content.vibrate).toEqual([0]);
    expect(request.content.priority).toBe(Notifications.AndroidNotificationPriority.MAX);
    expect(prepareSpokenAgentAlert).toHaveBeenCalledWith(
      'notification-1',
      delivery === 'persistent' ? 'agent-state-v3' : `agent-state-${delivery}-v1`,
      delivery === 'persistent',
      delivery === 'regular' ? [] : delivery === 'brief' ? [0, 200] : expect.arrayContaining([300, 100, 2000]),
      'schedule',
    );
    expect(mockNative.alert).toHaveBeenCalledWith(
      expect.objectContaining({ persistentTimeoutMs: 45_000 }),
    );
    expect(mockNative.completeEffect).toHaveBeenCalledWith(
      'schedule',
      new LocalAlertOutcome.Scheduled({ notificationId: 'notification-1' }),
    );
    // Arming is a separate Rust decision, never inferred from scheduling in JS.
    expect(armPersistentAgentAlert).not.toHaveBeenCalled();
  },
);

test.each(['persistent', 'brief', 'regular'] as const)(
  'spoken Android %s alerts use coordinated native audio without a second system ringtone',
  async delivery => {
    await alertAgent(agent, true, target, 'work', delivery, 45_000);
    const scheduled = jest.mocked(Notifications.scheduleNotificationAsync).mock.calls[0][0];
    expect(scheduled.content.sound).toBe(false);
    expect(scheduled.content.vibrate).toEqual([0]);
    expect(scheduled.trigger).toEqual({ channelId: 'agent-state-banner-v1' });
    expect(prepareSpokenAgentAlert).toHaveBeenCalledWith(
      'notification-1',
      delivery === 'persistent' ? 'agent-state-v3' : `agent-state-${delivery}-v1`,
      delivery === 'persistent',
      expect.any(Array),
      'schedule',
    );
  },
);

test('a disabled Android alert channel stays disabled after the banner channel migration', async () => {
  jest.mocked(Notifications.getNotificationChannelAsync).mockResolvedValue({
    importance: Notifications.AndroidImportance.NONE,
  } as Notifications.NotificationChannel);
  await alertAgent(agent, true, target, 'work', 'persistent');
  expect(Notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
  expect(prepareSpokenAgentAlert).not.toHaveBeenCalled();
  expect(mockNative.completeEffect).toHaveBeenCalledWith(
    'schedule', new LocalAlertOutcome.Skipped(),
  );
});

test('migrating the Android push channel preserves an existing block and muted sound', async () => {
  jest.mocked(Notifications.getNotificationChannelAsync).mockResolvedValue({
    importance: Notifications.AndroidImportance.NONE,
    sound: null,
  } as Notifications.NotificationChannel);
  await prepareAlerts();
  expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledWith(
    'agent-state-regular-v2',
    { name: 'alerts.regularChannelName', importance: 'none', sound: null },
  );
});

test('spoken iOS alerts use native atomic playback and suppress system notification audio', async () => {
  Platform.OS = 'ios';
  await alertAgent(agent, true, target, 'work', 'brief');
  const scheduled = jest.mocked(Notifications.scheduleNotificationAsync).mock.calls[0][0];
  expect(scheduled.content.sound).toBe(false);
  expect(prepareSpokenAgentAlert).toHaveBeenCalledWith('notification-1', 'agent-state-brief-v1', false, [0, 200], 'schedule');
  const behavior = await notificationHandler.handleNotification({ request: { content: scheduled.content } } as unknown as Notifications.Notification);
  expect(behavior?.shouldPlaySound).toBe(false);
});

test.each(['android', 'ios'] as const)(
  'AFK-off idle alerts on %s keep notification, vibration and speech without a ringtone',
  async platform => {
    Platform.OS = platform;
    mockNative.transition.mockImplementation(({ request }: { request: LocalAlertRequest }) => {
      request.delivery = LocalAlertDelivery.Silent;
      return [
        effect('schedule', new LocalAlertAction.Schedule({ request })),
        ...speak(request),
      ];
    });
    await transitionAgentAlert({ ...agent, agent_status: 'idle' }, 'idle', target, {
      enabled: true,
      afkMode: false,
      previousStatus: 'working',
      speak: true,
      foreground: false,
      delivery: 'persistent',
      timeoutMs: 30_000,
    });
    const scheduled = jest.mocked(Notifications.scheduleNotificationAsync).mock.calls[0][0];
    expect(scheduled.content).toMatchObject({
      title: 'codex finished',
      sound: false,
      vibrate: [0, 200],
      data: { ...target, agentAlertLevel: 'silent' },
    });
    expect(scheduled.trigger).toEqual({ channelId: 'agent-state-silent-v1' });
    const behavior = await notificationHandler.handleNotification({
      request: { content: scheduled.content },
    } as unknown as Notifications.Notification);
    expect(behavior).toMatchObject({
      shouldPlaySound: platform === 'android',
      shouldShowBanner: true,
      shouldShowList: true,
    });
    expect(mockPlayback.speakStatusAnnouncement).toHaveBeenCalledWith('native-token');
    expect(prepareSpokenAgentAlert).toHaveBeenCalledWith(
      'notification-1', 'agent-state-silent-v1', false, [], 'schedule',
    );
    expect(armPersistentAgentAlert).not.toHaveBeenCalled();
  },
);

test.each(['brief', 'regular'] as const)(
  'iOS %s mode preserves platform vibration',
  async delivery => {
    Platform.OS = 'ios';
    await alertAgent(agent, false, target, undefined, delivery);
    expect(Vibration.vibrate).toHaveBeenCalledTimes(
      delivery === 'brief' ? 1 : 0,
    );
    expect(mockNative.alert).toHaveBeenCalledWith(
      expect.objectContaining({ android: false }),
    );
  },
);

test.each([false, true])('forwards working to idle with AFK mode %s for Rust admission', async afkMode => {
  await transitionAgentAlert({ ...agent, agent_status: 'idle' }, 'idle', target, {
    enabled: true,
    afkMode,
    previousStatus: 'working',
    speak: false,
    foreground: false,
    delivery: 'persistent',
    timeoutMs: 30_000,
  });
  expect(mockNative.transition).toHaveBeenCalledWith(expect.objectContaining({
    afkMode,
    previousStatus: HerdrAgentStatus.Working,
    status: HerdrAgentStatus.Idle,
    request: expect.objectContaining({ status: HerdrAgentStatus.Idle }),
  }));
});

test('dispatches status, preferences and foreground state for Rust admission', async () => {
  await transitionAgentAlert(agent, 'blocked', target, {
    enabled: true,
    speak: true,
    foreground: true,
    delivery: 'persistent',
    timeoutMs: 60_000,
    tabName: 'work',
    hostName: 'thinker',
    workspaceName: 'Whip',
  });
  expect(mockNative.transition).toHaveBeenCalledWith(
    expect.objectContaining({
      ...target,
      status: HerdrAgentStatus.Blocked,
      foreground: true,
      enabled: true,
      request: expect.objectContaining({
        delivery: LocalAlertDelivery.Persistent,
        persistentTimeoutMs: 60_000,
        announcement: 'work · codex needs attention',
        body: 'thinker · Whip',
      }),
    }),
  );
  await transitionAgentAlert(undefined, null, target, {
    enabled: false,
    speak: false,
    foreground: false,
    delivery: 'regular',
    timeoutMs: 30_000,
  });
  expect(mockNative.transition).toHaveBeenLastCalledWith(
    expect.objectContaining({
      ...target,
      status: undefined,
      request: undefined,
      enabled: false,
    }),
  );
});

test.each([
  ['completed', LocalAlertSpeechEnd.Completed],
  ['stopped', LocalAlertSpeechEnd.Stopped],
  ['shake', LocalAlertSpeechEnd.Shake],
  ['replaced', LocalAlertSpeechEnd.Replaced],
  ['interrupted', LocalAlertSpeechEnd.Interrupted],
  ['busy', LocalAlertSpeechEnd.Busy],
] as const)(
  'acknowledges %s speech without inventing lifecycle decisions',
  async (reason, nativeReason) => {
    mockNative.alert.mockImplementation(speak);
    mockPlayback.speakStatusAnnouncement.mockResolvedValue(reason);
    await alertAgent(agent, true, target, 'work');
    expect(mockPlayback.speakStatusAnnouncement).toHaveBeenCalledWith(
      'native-token',
    );
    expect(mockNative.completeEffect).toHaveBeenCalledWith(
      'speech',
      new LocalAlertOutcome.SpeechEnded({ reason: nativeReason }),
    );
    expect(mockNative.dismiss).not.toHaveBeenCalled();
    expect(Notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
  },
);

test('chat activity still forwards the status token for Rust/native deferred admission', async () => {
  mockNative.alert.mockImplementation(speak);
  const pending = alertAgent(agent, true, target);
  setChatSpeechFocus(target);
  await pending;
  expect(mockPlayback.speakStatusAnnouncement).toHaveBeenCalledWith(
    'native-token',
  );
  expect(mockNative.completeEffect).toHaveBeenCalledWith(
    'speech',
    new LocalAlertOutcome.SpeechEnded({
      reason: LocalAlertSpeechEnd.Completed,
    }),
  );
});

test('preserves conversation title and language and rejects the prior session title', async () => {
  mockNative.alert.mockImplementation(speak);
  i18n.resolvedLanguage = 'zh-Hant';
  agentTranscriptService.titles.observeBinding(
    'host-1',
    {
      paneId: agent.pane_id,
      terminalId: agent.terminal_id,
      agent: 'codex',
      sessionId: 'conversation',
    },
    {
      sessionId: 'conversation',
      status: 'live',
      transcript: {
        sessionId: 'conversation',
        info: { id: 'conversation', title: 'Fix keyboard latency' },
        messages: [],
        turns: [],
      },
    },
  );
  await alertAgent(
    {
      ...agent,
      agent_session: {
        agent: 'codex',
        source: 'herdr',
        kind: 'id',
        value: 'conversation',
      },
    },
    true,
    target,
    'work',
  );
  expect(mockNative.alert).toHaveBeenLastCalledWith(
    expect.objectContaining({
      announcement: 'Fix keyboard latency 需要處理',
      englishAnnouncement: 'Fix keyboard latency needs attention',
      language: 'zh-TW',
      status: HerdrAgentStatus.Blocked,
      sessionIdentity: JSON.stringify([
        agent.terminal_id,
        ['codex', 'herdr', 'id', 'conversation'],
      ]),
    }),
  );
  await alertAgent(
    {
      ...agent,
      agent_session: {
        agent: 'codex',
        source: 'herdr',
        kind: 'id',
        value: 'resumed',
      },
    },
    true,
    target,
    'work',
  );
  expect(mockNative.alert).toHaveBeenLastCalledWith(
    expect.objectContaining({
      announcement: 'work · codex 需要處理',
      language: 'zh-TW',
      englishAnnouncement: 'work · codex needs attention',
    }),
  );
});

test.each(['android', 'ios'] as const)(
  'delivers %s notification and vibration while native speech is waiting',
  async platform => {
    Platform.OS = platform;
    const playback = deferred<SpeechEndReason>();
    const scheduled = deferred<boolean>();
    mockNative.completeEffect.mockImplementation(id => {
      if (id === 'schedule') scheduled.resolve(true);
      return [];
    });
    mockNative.alert.mockImplementation(request => [
      effect('schedule', new LocalAlertAction.Schedule({ request })),
      ...speak(request),
    ]);
    mockPlayback.speakStatusAnnouncement.mockReturnValue(playback.promise);
    const pending = alertAgent(agent, true, target);
    await scheduled.promise;
    expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
    expect(Vibration.vibrate).toHaveBeenCalledTimes(platform === 'ios' ? 1 : 0);
    expect(mockPlayback.speakStatusAnnouncement).toHaveBeenCalledWith(
      'native-token',
    );
    expect(mockNative.completeEffect).toHaveBeenCalledWith(
      'schedule',
      new LocalAlertOutcome.Scheduled({ notificationId: 'notification-1' }),
    );
    playback.resolve('completed');
    await pending;
  },
);

test('revalidates snapshot session identity and current preferences without admitting another notification', async () => {
  await retainAgentAlertSpeech(target.hostId, [agent], false);
  expect(mockNative.retainSpeech).toHaveBeenCalledWith(
    target.hostId,
    undefined,
    [
      expect.objectContaining({
        paneId: agent.pane_id,
        tabId: agent.tab_id,
        status: HerdrAgentStatus.Blocked,
        sessionIdentity: JSON.stringify([agent.terminal_id, null]),
        announcement: undefined,
      }),
    ],
  );
  await setAgentAlertSpeechEnabled(false);
  expect(mockNative.setSpeechEnabled).toHaveBeenCalledWith(false);
  expect(mockPlayback.refreshStatusAnnouncements).toHaveBeenCalled();
  expect(Notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
});

test.each(['all', 'pane', 'tab'] as const)(
  '%s dismissal forwards a late scheduling result for Rust cleanup',
  async scope => {
    const scheduled = deferred<string>();
    jest
      .mocked(Notifications.scheduleNotificationAsync)
      .mockReturnValue(scheduled.promise);
    mockNative.completeEffect.mockImplementation(id =>
      id === 'schedule'
        ? [
            effect(
              'cleanup',
              new LocalAlertAction.DismissNotification({
                notificationId: 'late',
              }),
            ),
          ]
        : [],
    );
    const pending = alertAgent(agent, false, target);
    if (scope === 'all') await dismissAgentAlerts();
    else if (scope === 'pane')
      await dismissAgentAlertsForPane(target.hostId, target.paneId);
    else await dismissAgentAlertsForTab(target.hostId, agent.tab_id);
    scheduled.resolve('late');
    await pending;
    expect(mockNative.dismiss).toHaveBeenCalledWith(
      expect.objectContaining({
        tag: scope === 'all' ? 'All' : scope === 'pane' ? 'Pane' : 'Tab',
      }),
    );
    expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith('late');
    expect(armPersistentAgentAlert).not.toHaveBeenCalled();
  },
);

test.each(['all', 'pane', 'tab'] as const)(
  '%s dismissal stops a pending announcement by its Rust token',
  async scope => {
    const playback = deferred<SpeechEndReason>();
    mockNative.alert.mockImplementation(speak);
    mockPlayback.speakStatusAnnouncement.mockReturnValue(playback.promise);
    mockPlayback.stopAnnouncement.mockImplementation(async () => {
      playback.resolve('stopped');
    });
    mockNative.dismiss.mockReturnValue([
      effect(
        'stop',
        new LocalAlertAction.StopSpeech({ token: 'native-token' }),
      ),
    ]);
    const pending = alertAgent(agent, true, target);
    await Promise.resolve();
    if (scope === 'all') await dismissAgentAlerts();
    else if (scope === 'pane')
      await dismissAgentAlertsForPane(target.hostId, target.paneId);
    else await dismissAgentAlertsForTab(target.hostId, agent.tab_id);
    await pending;
    expect(mockPlayback.stopAnnouncement).toHaveBeenCalledWith('native-token');
    expect(Notifications.scheduleNotificationAsync).not.toHaveBeenCalled();
  },
);

test('honors cancelled admission before starting TTS and ignores duplicate effects', async () => {
  mockNative.alert.mockImplementation(speak);
  mockNative.beginEffect.mockReturnValueOnce(LocalAlertEffectAdmission.Skip);
  await alertAgent(agent, true, target);
  expect(mockPlayback.speakStatusAnnouncement).not.toHaveBeenCalled();
  expect(mockNative.completeEffect).toHaveBeenCalledWith(
    'speech',
    new LocalAlertOutcome.Skipped(),
  );
  mockNative.completeEffect.mockClear();
  mockNative.beginEffect.mockReturnValueOnce(
    LocalAlertEffectAdmission.Duplicate,
  );
  await alertAgent(agent, true, target);
  expect(mockNative.completeEffect).not.toHaveBeenCalled();
});

test('out-of-order schedules retain their effect and host identities', async () => {
  const first = deferred<string>();
  const second = deferred<string>();
  mockNative.alert.mockImplementation(request => [
    effect(request.hostId, new LocalAlertAction.Schedule({ request })),
  ]);
  jest
    .mocked(Notifications.scheduleNotificationAsync)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const pendingFirst = alertAgent(agent, false, target);
  const pendingSecond = alertAgent(agent, false, {
    ...target,
    hostId: 'other',
  });
  second.resolve('second');
  await pendingSecond;
  first.resolve('first');
  await pendingFirst;
  expect(mockNative.completeEffect).toHaveBeenNthCalledWith(
    1,
    'other',
    new LocalAlertOutcome.Scheduled({ notificationId: 'second' }),
  );
  expect(mockNative.completeEffect).toHaveBeenNthCalledWith(
    2,
    'host-1',
    new LocalAlertOutcome.Scheduled({ notificationId: 'first' }),
  );
});

test('acknowledges persistent arming and executes targeted cleanup from a late completion', async () => {
  const armed = deferred<undefined>();
  jest.mocked(armPersistentAgentAlert).mockReturnValue(armed.promise);
  mockNative.alert.mockReturnValue([
    effect(
      'arm',
      new LocalAlertAction.ArmPersistent({
        notificationId: 'old',
        timeoutMs: 45_000,
      }),
    ),
  ]);
  mockNative.completeEffect.mockImplementation(id =>
    id === 'arm'
      ? [
          effect(
            'dismiss-persistent',
            new LocalAlertAction.DismissPersistent({ notificationId: 'old' }),
          ),
        ]
      : [],
  );
  const pending = alertAgent(agent, false, target);
  await dismissAgentAlerts();
  armed.resolve(undefined);
  await pending;
  expect(armPersistentAgentAlert).toHaveBeenCalledWith(
    'old',
    'agent-state-v3',
    45_000,
  );
  expect(dismissPersistentAgentAlert).toHaveBeenCalledWith('old');
});

test('runtime replacement and detachment reach Rust with incarnation identity', async () => {
  await dismissAgentAlerts(); // Initialize the application coordinator.
  const old = { runtimeId: 'runtime', runtimeIncarnation: 1 };
  const next = { runtimeId: 'runtime', runtimeIncarnation: 2 };
  bindNotificationRuntime(target.hostId, old);
  bindNotificationRuntime(target.hostId, next);
  unbindNotificationRuntime(target.hostId, old);
  await alertAgent(agent, false, target);
  expect(mockNative.alert).toHaveBeenCalledWith(
    expect.objectContaining({
      runtime: { runtimeId: 'runtime', incarnation: 2n },
    }),
  );
  unbindNotificationRuntime(target.hostId, next);
  expect(mockNative.setRuntime.mock.calls).toEqual([
    [target.hostId, { runtimeId: 'runtime', incarnation: 1n }],
    [target.hostId, { runtimeId: 'runtime', incarnation: 2n }],
    [target.hostId, undefined],
  ]);
});

test.each(['schedule', 'speech', 'arm'] as const)(
  '%s failures are acknowledged and preserve backend readiness semantics',
  async stage => {
    const error = new Error('backend unavailable');
    const log = jest
      .spyOn(console, stage === 'speech' ? 'warn' : 'error')
      .mockImplementation();
    if (stage === 'schedule')
      jest
        .mocked(Notifications.scheduleNotificationAsync)
        .mockRejectedValue(error);
    else if (stage === 'speech') {
      mockNative.alert.mockImplementation(speak);
      mockPlayback.speakStatusAnnouncement.mockRejectedValue(error);
    } else {
      mockNative.alert.mockReturnValue([
        effect(
          'arm',
          new LocalAlertAction.ArmPersistent({
            notificationId: 'id',
            timeoutMs: 30_000,
          }),
        ),
      ]);
      jest.mocked(armPersistentAgentAlert).mockRejectedValue(error);
    }
    const pending = alertAgent(agent, stage === 'speech', target);
    if (stage === 'schedule') await expect(pending).rejects.toThrow(error);
    else await pending;
    expect(mockNative.completeEffect).toHaveBeenCalledWith(
      stage,
      new LocalAlertOutcome.Failed({ message: error.message }),
    );
    expect(notificationDeliveryAvailable()).toBe(stage === 'speech');
    log.mockRestore();
  },
);

test('expected platform dismissal races stay quiet and still complete their effects', async () => {
  mockNative.dismiss.mockReturnValue([
    effect(
      'dismiss',
      new LocalAlertAction.DismissNotification({ notificationId: 'removed' }),
    ),
  ]);
  jest.mocked(Notifications.dismissNotificationAsync).mockRejectedValue(
    Object.assign(new Error('already dismissed'), {
      code: 'ERR_NOTIFICATION_NOT_FOUND',
    }),
  );
  const log = jest.spyOn(console, 'warn').mockImplementation();
  await dismissAgentAlerts();
  expect(log).not.toHaveBeenCalled();
  expect(mockNative.completeEffect).toHaveBeenCalledWith(
    'dismiss',
    new LocalAlertOutcome.Failed({ message: 'already dismissed' }),
  );
  log.mockRestore();
});

test('prepares Android channels and permissions and keeps iOS channel setup platform-specific', async () => {
  await prepareAlerts();
  expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledWith(
    'agent-state-regular-v1',
    { name: 'alerts.regularChannelName', importance: 'default' },
  );
  expect(Notifications.requestPermissionsAsync).toHaveBeenCalled();
  expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledWith(
    'agent-state-banner-v1',
    {
      name: 'alerts.bannerChannelName',
      importance: 'high',
      sound: null,
      enableVibrate: false,
    },
  );
  expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledWith(
    'agent-state-regular-v2',
    { name: 'alerts.regularChannelName', importance: 'high', sound: 'default' },
  );
  expect(Notifications.setNotificationChannelAsync).toHaveBeenCalledWith(
    'agent-state-silent-v1',
    expect.objectContaining({
      importance: 'high',
      sound: null,
      enableVibrate: true,
      vibrationPattern: [0, 200],
    }),
  );
  jest.mocked(Notifications.setNotificationChannelAsync).mockClear();
  Platform.OS = 'ios';
  await prepareAlerts();
  expect(Notifications.setNotificationChannelAsync).not.toHaveBeenCalled();
});

test('initialization rejection is diagnosed and disables delivery', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation();
  jest
    .mocked(Notifications.setNotificationChannelAsync)
    .mockRejectedValueOnce(new Error('unavailable'));
  await expect(prepareAlerts()).rejects.toThrow('unavailable');
  expect(notificationDeliveryAvailable()).toBe(false);
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining('notification-setup-failed'),
  );
  log.mockRestore();
});

test('a failed speech stop does not block unrelated notification cleanup', async () => {
  mockNative.dismiss.mockReturnValue([
    effect('stop', new LocalAlertAction.StopSpeech({ token: 'old-token' })),
    effect(
      'cleanup',
      new LocalAlertAction.DismissNotification({
        notificationId: 'old-notification',
      }),
    ),
  ]);
  mockPlayback.stopAnnouncement.mockRejectedValueOnce(
    new Error('player stopped responding'),
  );
  const log = jest.spyOn(console, 'warn').mockImplementation();
  await dismissAgentAlerts();
  expect(mockNative.completeEffect).toHaveBeenCalledWith(
    'stop',
    new LocalAlertOutcome.Failed({ message: 'player stopped responding' }),
  );
  expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith(
    'old-notification',
  );
  expect(mockNative.completeEffect).toHaveBeenCalledWith(
    'cleanup',
    new LocalAlertOutcome.Done(),
  );
  log.mockRestore();
});

test('a native speech wake failure cannot prevent notification delivery', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation();
  mockPlayback.refreshStatusAnnouncements.mockRejectedValueOnce(
    new Error('speech unavailable'),
  );
  await alertAgent(agent, false, target);
  expect(Notifications.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
  expect(notificationDeliveryAvailable()).toBe(true);
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining('background-operation-failed'),
  );
  log.mockRestore();
});
