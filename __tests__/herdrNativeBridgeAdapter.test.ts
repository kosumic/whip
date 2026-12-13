jest.mock('../packages/react-native-whip-ssh/src/generated-entry', () => ({
  ...require('../test-support/nativeGithubEnums').nativeGithubEnums,
  closeHerdrEventSubscription: jest.fn(),
  HostHerdrBackend:{Auto:0,Legacy:1,Core:2},
  closeAllHerdrTerminalBridges: jest.fn(),
  closeHerdrTerminalBridge: jest.fn(),
  herdrTerminalInput: jest.fn(),
  herdrTerminalResize: jest.fn(),
  herdrTerminalScroll: jest.fn(),
  herdrControlRequest: jest.fn().mockResolvedValue({ tag: 'Ok' }),
  createHostRuntime: jest.fn(),
  listSavedAgentTranscripts: jest.fn(),
  readSavedAgentTranscript: jest.fn(),
  voiceHandoffRequest: jest.fn(),
  deleteAgentTranscriptsForHost: jest.fn(),
  clearAgentTranscriptCache: jest.fn(),
  agentTranscriptCacheSize: jest.fn(),
  AppCore: jest.fn(),
  AppConnectionStatus: { Connecting: 0, Connected: 1, Ready: 2, Reconnecting: 3, Disconnected: 4, Error: 5 },
  ReverseControlState: { Off: 0, RestartRequired: 1, Recovering: 2, Connected: 3 },
  GitDiffContext: { Compact: 0, Expanded: 1, Full: 2 },
  GitDiffRowKind: {
    Header: 0,
    Hunk: 1,
    Context: 2,
    Addition: 3,
    Deletion: 4,
    Meta: 5,
  },
  AgentIntegrationStatus: {
    NotInstalled: 0,
    Current: 1,
    Outdated: 2,
    NeedsRepair: 3,
    Unknown: 4,
  },
  HerdrInstallationStatus: { Installed: 0, Missing: 1, CustomCommandMissing: 2 },
  HerdrInstallOutcome: { Succeeded: 0, Cancelled: 1 },
  AgentTranscriptKind: { Claude: 0, Codex: 1, OpenCode: 2, Pi: 3 },
  AgentChatOpenResult_Tags: { Bound: 'Bound', NoChat: 'NoChat' },
  AgentChatStartResult_Tags: {
    Started: 'Started',
    StaleBinding: 'StaleBinding',
  },
  AgentChatUnavailableReason: {
    HostStateUnavailable: 0,
    TerminalNotFound: 1,
    UnsupportedPane: 2,
  },
  AgentTranscriptStatus: {
    Loading: 0,
    Live: 1,
    Stale: 2,
    Unavailable: 3,
    Error: 4,
    Closed: 5,
  },
  AgentMessageRole: { User: 0, Assistant: 1 },
  AgentToolStatus: { Pending: 0, Running: 1, Completed: 2, Error: 3 },
  AgentDiagnosticSeverity: { Error: 0, Warning: 1, Info: 2, Hint: 3 },
  AgentNoticeLevel: { Info: 0, Warning: 1, Error: 2 },
  AgentTurnStatus: { Idle: 0, Working: 1, Interrupted: 2, Error: 3 },
  AgentScalarValue_Tags: {
    String: 'String',
    Number: 'Number',
    Boolean: 'Boolean',
  },
  AgentTranscriptPart_Tags: {
    Attachment: 'Attachment',
    Text: 'Text',
    Reasoning: 'Reasoning',
    Tool: 'Tool',
    Plan: 'Plan',
    Notice: 'Notice',
  },
  AgentTranscriptDelta_Tags: {
    Reset: 'Reset',
    InfoChanged: 'InfoChanged',
    MessageUpserted: 'MessageUpserted',
    MessageRemoved: 'MessageRemoved',
    MessagesTruncated: 'MessagesTruncated',
    TurnUpserted: 'TurnUpserted',
    TurnsTruncated: 'TurnsTruncated',
    StatusChanged: 'StatusChanged',
  },
  HostSshCredential: {
    Password: { new: jest.fn(inner => ({ tag: 'Password', inner })) },
    Key: { new: jest.fn(inner => ({ tag: 'Key', inner })) },
  },
  HostRuntimeEvent_Tags: {
    SshShellDirectoryChanged: 'SshShellDirectoryChanged',
    ConnectionStateChanged: 'ConnectionStateChanged',
    ReconnectScheduled: 'ReconnectScheduled',
    Reconnected: 'Reconnected',
    TerminalStateChanged: 'TerminalStateChanged',
    HostStateChanged: 'HostStateChanged',
    Herdr: 'Herdr',
    EventSubscriptionClosed: 'EventSubscriptionClosed',
    EventSubscriptionRestored: 'EventSubscriptionRestored',
    Diagnostic: 'Diagnostic',
    FatalError: 'FatalError',
  },
  RuntimeDiagnosticOperation: {
    SshConnect: 0,
    SshReconnect: 1,
    SshReconnectFast: 2,
    SshReconnectPersistent: 3,
    HostLatencyProbe: 4,
    HerdrRequest: 5,
    HerdrRecovery: 6,
    TerminalAttach: 7,
    TerminalRecovery: 8,
    SshShellRecovery: 9,
    EventStreamRecovery: 10,
  },
  RuntimeDiagnosticOutcome: { Succeeded: 0, Failed: 1, Started: 2 },
  HerdrControlRequest: {
    IntegrationList: { new: jest.fn(() => ({ tag: 'IntegrationList' })) },
    PaneGet: { new: jest.fn(inner => ({ tag: 'PaneGet', inner })) },
    WorkspaceFocus: {
      new: jest.fn(inner => ({ tag: 'WorkspaceFocus', inner })),
    },
    AgentFocus: { new: jest.fn(inner => ({ tag: 'AgentFocus', inner })) },
  },
  HerdrControlResult_Tags: {
    Pong: 'Pong',
    SessionSnapshot: 'SessionSnapshot',
    WorkspaceCreated: 'WorkspaceCreated',
    WorkspaceInfo: 'WorkspaceInfo',
    TabCreated: 'TabCreated',
    TabInfo: 'TabInfo',
    PaneInfo: 'PaneInfo',
    PaneRead: 'PaneRead',
    AgentStarted: 'AgentStarted',
    AgentInfo: 'AgentInfo',
    AgentPrompted: 'AgentPrompted',
    IntegrationInstalled: 'IntegrationInstalled',
    IntegrationList: 'IntegrationList',
    PaneZoom: 'PaneZoom',
    Ok: 'Ok',
  },
  HerdrAgentKind: { Claude: 0, Codex: 1, OpenCode: 2 },
  HerdrIntegrationState: {
    NotInstalled: 0,
    Current: 1,
    Outdated: 2,
    NeedsRepair: 3,
  },
  HerdrAgentSessionKind: { Id: 0, Path: 1 },
  HerdrAgentStatus: { Idle: 0, Working: 1, Blocked: 2, Done: 3, Unknown: 4 },
  HostSyncStatus: { Idle: 0, Syncing: 1, Synced: 2, Error: 3 },
  HostFreshness: { Loading: 0, Fresh: 1, Stale: 2, Unavailable: 3 },
  HostConnectionState: {
    Disconnected: 0,
    Connecting: 1,
    Connected: 2,
    Reconnecting: 3,
    Disconnecting: 4,
    Failed: 5,
  },
  HostTerminalState: {
    Opening: 0,
    Attached: 1,
    Restoring: 2,
    Closed: 3,
    Failed: 4,
  },
  SshErrorCode: {
    AuthenticationFailed: 0,
    HostKeyUnknown: 1,
    HostKeyChanged: 2,
    UnsupportedHostCertificate: 3,
    ConnectionRefused: 4,
    ConnectionTimeout: 5,
    HostUnreachable: 6,
    ChannelUnavailable: 7,
    SessionClosed: 8,
    InvalidPrivateKey: 9,
    SftpFailure: 10,
    InvalidRequest: 11,
    Unknown: 12,
  },
  HerdrSplitDirection: { Right: 0, Down: 1 },
  HerdrTabLaunch: {
    Shell: { new: jest.fn(() => ({ tag: 'Shell' })) },
    Agent: { new: jest.fn(inner => ({ tag: 'Agent', inner })) },
    Command: { new: jest.fn(inner => ({ tag: 'Command', inner })) },
  },
  HerdrTabLaunchResult_Tags: {
    Created: 'Created',
    LaunchFailed: 'LaunchFailed',
  },
  HerdrTabLaunchStage: { AgentStart: 0, CommandInput: 1 },
  HerdrTerminalAttachLaunchMode: { LegacyTerminalAttach: 0, TerminalAttach: 1 },
  HerdrTerminalNotificationKind: { Sound: 0, Toast: 1, SystemToast: 2 },
  HerdrTerminalControlEvent_Tags: {
    Closed: 'Closed',
    Notify: 'Notify',
    Clipboard: 'Clipboard',
    Title: 'Title',
    ReloadSoundConfig: 'ReloadSoundConfig',
    MouseCapture: 'MouseCapture',
    KittyKeyboardReportAll: 'KittyKeyboardReportAll',
    PrefixInputSource: 'PrefixInputSource',
    TerminalBell: 'TerminalBell',
    Ignored: 'Ignored',
  },
  HerdrEvent_Tags: {
    WorkspaceCreated: 'WorkspaceCreated',
    WorkspaceUpdated: 'WorkspaceUpdated',
    WorkspaceMetadataUpdated: 'WorkspaceMetadataUpdated',
    WorkspaceClosed: 'WorkspaceClosed',
    WorkspaceRenamed: 'WorkspaceRenamed',
    WorkspaceMoved: 'WorkspaceMoved',
    WorkspaceReordered: 'WorkspaceReordered',
    WorkspaceFocused: 'WorkspaceFocused',
    WorktreeCreated: 'WorktreeCreated',
    WorktreeOpened: 'WorktreeOpened',
    WorktreeRemoved: 'WorktreeRemoved',
    TabCreated: 'TabCreated',
    TabClosed: 'TabClosed',
    TabFocused: 'TabFocused',
    TabRenamed: 'TabRenamed',
    TabMoved: 'TabMoved',
    PaneCreated: 'PaneCreated',
    PaneUpdated: 'PaneUpdated',
    PaneClosed: 'PaneClosed',
    PaneFocused: 'PaneFocused',
    PaneExited: 'PaneExited',
    PaneMoved: 'PaneMoved',
    PaneOutputChanged: 'PaneOutputChanged',
    PaneAgentDetected: 'PaneAgentDetected',
    PaneAgentStatusChanged: 'PaneAgentStatusChanged',
    LayoutUpdated: 'LayoutUpdated',
    ProtocolUnknown: 'ProtocolUnknown',
    ProtocolInvalid: 'ProtocolInvalid',
  },
  pairHost: jest.fn(),
  prepareHerdrTerminalBridge: jest.fn().mockResolvedValue(undefined),
  setHerdrEventSink: jest.fn(),
  setAgentTranscriptEventSink: jest.fn(),
  setHerdrTerminalEventSink: jest.fn(),
  setHostRuntimeEventSink: jest.fn(),
  setTrustedHostKeys: jest.fn(),
  startHerdrEventSubscription: jest.fn().mockResolvedValue(undefined),
  startHerdrTerminalBridge: jest.fn().mockResolvedValue(undefined),
}));

import { createHostRuntime, NativeAppCore, HerdrAgentKind, ReverseControlState, pairHost, listSavedAgentTranscripts, readSavedAgentTranscript, deleteAgentTranscriptsForHost, getAgentTranscriptCacheSize, clearAgentTranscriptCache } from '../packages/react-native-whip-ssh/src';
import {
  AgentTurnStatus,
  type AgentTranscriptTurn,
} from '../packages/react-native-whip-ssh/src/generated-entry';

const EMPTY_CHAT_CAPABILITIES = { version: 1, authoritative: false, panes: [] };
const EMPTY_CHAT_CAPABILITIES_JSON = JSON.stringify(EMPTY_CHAT_CAPABILITIES);
const mockGenerated = jest.requireMock(
  '../packages/react-native-whip-ssh/src/generated-entry',
);

test('cache controls expose native file size without truncating large caches', async () => {
  const bytes = 5n * 1024n ** 3n;
  mockGenerated.agentTranscriptCacheSize.mockResolvedValueOnce(bytes);
  expect(await getAgentTranscriptCacheSize()).toBe(Number(bytes));
  mockGenerated.clearAgentTranscriptCache.mockResolvedValueOnce(undefined);
  await clearAgentTranscriptCache();
  expect(mockGenerated.clearAgentTranscriptCache).toHaveBeenCalledTimes(1);
});

test('saved conversations expose typed metadata and offline projections directly from Rust', async () => {
  mockGenerated.listSavedAgentTranscripts.mockResolvedValueOnce([{
    key: 'opaque-key', namespace: 'host', agent: 1, sessionId: 'session',
    updatedAt: 123n, cacheBytes: 456n,
  }]);
  expect(await listSavedAgentTranscripts()).toEqual([{
    key: 'opaque-key', namespace: 'host', agent: 'codex', sessionId: 'session',
    updatedAt: 123, cacheBytes: 456,
  }]);
  mockGenerated.readSavedAgentTranscript.mockResolvedValueOnce({
    sessionId: 'session', agent: 1, revision: 2n, status: 2, turns: [],
    messages: [{ id: 'audio', role: 0, diffs: [], parts: [
      { tag: 'Attachment', inner: { id: 'clip', name: 'audio.wav', mimeType: 'audio/wav', timestampMs: 123n } },
    ], details: { contextWindow: { used: 1234n, capacity: 8192n } } }],
  });
  expect(await readSavedAgentTranscript('host', 'codex', 'session')).toMatchObject({
    agent: 'codex', sessionId: 'session', revision: 2, status: 'stale',
    messages: [{ parts: [{ type: 'attachment', name: 'audio.wav', mimeType: 'audio/wav', timestamp: 123 }], details: { contextWindow: { used: 1234, capacity: 8192 } } }],
  });
  expect(mockGenerated.readSavedAgentTranscript).toHaveBeenCalledWith('host', 1, 'session');
  mockGenerated.readSavedAgentTranscript.mockResolvedValueOnce(undefined);
  expect(await readSavedAgentTranscript('host', 'codex', 'missing')).toBeUndefined();
  mockGenerated.deleteAgentTranscriptsForHost.mockResolvedValueOnce(undefined);
  await deleteAgentTranscriptsForHost('host');
  expect(mockGenerated.deleteAgentTranscriptsForHost).toHaveBeenCalledWith('host');
});
const mockRuntimeEventSink =
  mockGenerated.setHostRuntimeEventSink.mock.calls[0][0];
const mockAgentEventSink =
  mockGenerated.setAgentTranscriptEventSink.mock.calls[0][0];

test.each([[0, 'claude'], [1, 'codex'], [2, 'opencode'], [3, 'pi']] as const)(
  'saved %s (%s) handoffs retain source text and attach native presentation only to user messages', async (nativeAgent, agent) => {
    const source = '[Whip voice handoff 27862c16-5d20-4564-97b8-56cdc592125c; tracking metadata]\nFit3D context and presentation metadata';
    const request = 'like how many exercises does it have';
    mockGenerated.voiceHandoffRequest.mockImplementation((text: string) => text === source ? request : undefined);
    const message = (id: string, role: number, text: string) => ({
      id, role, parts: [{ tag: 'Text', inner: { id: `${id}:text`, text } }], diffs: [],
    });
    const nativeState = {
      sessionId: 'voice-session', agent: nativeAgent, revision: 2n, status: 2, turns: [],
      messages: [message('voice', 0, source), message('ordinary', 0, 'ordinary prompt'), message('assistant', 1, source)],
    };
    mockGenerated.readSavedAgentTranscript.mockResolvedValueOnce(nativeState);
    const state = await readSavedAgentTranscript('host', agent, 'voice-session');
    expect(state?.messages[0].parts[0]).toMatchObject({ type: 'text', text: source, voiceRequest: request });
    expect(state?.messages[1].parts[0]).toMatchObject({ type: 'text', text: 'ordinary prompt' });
    expect(state?.messages[1].parts[0]).not.toHaveProperty('voiceRequest');
    expect(state?.messages[2].parts[0]).toMatchObject({ type: 'text', text: source });
    expect(state?.messages[2].parts[0]).not.toHaveProperty('voiceRequest');
    expect(nativeState.messages[0].parts[0].inner.text).toBe(source);
    mockGenerated.voiceHandoffRequest.mockReset();
  },
);

describe('native HostRuntime adapter', () => {
  it.each([
    ['discoverGithubRepository', ['/repo']],
    ['githubRepositoryDetails', [{}]],
    ['githubRepositoryCounts', [{}]],
    ['githubPage', [{}, 'commits', 1]],
    ['githubEntry', [{}, 'commits', 'abc']],
    ['githubFiles', [{}, 'abc', false, 1]],
    ['githubResource', [{}, 'commitChecks', 'abc', 1]],
    ['githubComments', [{}, 7, 1]],
    ['githubPrepareAsset', [{}, '1', 'app.apk']],
    ['githubPostComment', [{}, 7, 'reply']],
    ['githubMutate', [{}, 'createIssue', '', 'title', 'body']],
  ] as const)('preserves SSH diagnostics for %s without replaying the call', async (operation, args) => {
    const call = jest.fn().mockRejectedValue({
      tag: 'SshConnectionFailure',
      inner: { code: mockGenerated.SshErrorCode.ChannelUnavailable, message: 'server refused session channel' },
    });
    const native = {
      runtimeId: () => 'github-errors',
      status: () => ({ generation: 4n }),
      [operation]: call,
    };
    mockGenerated.createHostRuntime.mockReturnValueOnce(native);
    const runtime = createHostRuntime({
      runtimeId: 'github-errors',
      ssh: { host: 'host.test', port: 22, username: 'me', authMode: 'password', secret: 'secret' },
      jumpHosts: [], sessionName: 'main', herdrCommand: 'herdr',
    });
    const invoke = runtime[operation] as (...values: readonly unknown[]) => Promise<unknown>;
    await expect(invoke.apply(runtime, [...args])).rejects.toMatchObject({
      name: 'HostRuntimeError',
      nativeTag: 'SshConnectionFailure',
      code: 'CHANNEL_UNAVAILABLE',
      message: `${operation} [CHANNEL_UNAVAILABLE]: server refused session channel`,
      operation, runtimeId: 'github-errors', generation: 4n,
    });
    expect(call).toHaveBeenCalledTimes(1);
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([undefined, 'tc-secret-address'])('passes the Tailcat transport to Rust while preserving SSH identity: %s', address => {
    const rustRuntime = {
      runtimeId: () => `tailcat-mode-${Boolean(address)}`,
      runtimeIncarnation: () => 1n,
      tailcatEnabled: () => address !== undefined,
    };
    mockGenerated.createHostRuntime.mockReturnValueOnce(rustRuntime);
    const runtime = createHostRuntime({
      runtimeId: rustRuntime.runtimeId(),
      ssh: { host: 'host.test', port: 2222, username: 'me', authMode: 'password', secret: 'secret', tailcatAddress: address },
      jumpHosts: [], sessionName: '', herdrCommand: 'herdr',
    });
    expect(mockGenerated.createHostRuntime).toHaveBeenCalledWith(expect.objectContaining({
      ssh: expect.objectContaining({ host: 'host.test', port: 2222, username: 'me', tailcatAddress: address }),
    }));
    expect(runtime.tailcatEnabled).toBe(address !== undefined);
  });

  it.each([undefined, true, false])('passes the Herdr mode to Rust with an enabled default: %s', enabled => {
    const rustRuntime = {
      runtimeId: () => `herdr-mode-${enabled}`,
      runtimeIncarnation: () => 1n,
      herdrEnabled: () => enabled !== false,
    };
    mockGenerated.createHostRuntime.mockReturnValueOnce(rustRuntime);
    const runtime = createHostRuntime({
      runtimeId: rustRuntime.runtimeId(),
      ssh: { host: 'host.test', port: 22, username: 'me', authMode: 'password', secret: 'secret' },
      jumpHosts: [], sessionName: '', herdrCommand: 'herdr', herdrEnabled: enabled,
    });
    expect(mockGenerated.createHostRuntime).toHaveBeenCalledWith(expect.objectContaining({ herdrEnabled: enabled !== false }));
    expect(runtime.herdrEnabled).toBe(enabled !== false);
  });

  it('preserves the reviewed command and prepares the chosen terminal before waiting for completion', async () => {
    const command = 'download installer\nrun installer';
    const rustRuntime = {
      runtimeId: () => 'installer-host',
      runtimeIncarnation: () => 1n,
      herdrSetup: jest.fn(async () => ({ status: mockGenerated.HerdrInstallationStatus.Missing, installCommand: command })),
      prepareHerdrInstallation: jest.fn(),
      installHerdr: jest.fn(async () => mockGenerated.HerdrInstallOutcome.Succeeded),
    };
    mockGenerated.createHostRuntime.mockReturnValueOnce(rustRuntime);
    const runtime = createHostRuntime({ runtimeId: 'installer-host', ssh: { host: 'host', port: 22, username: 'me', authMode: 'password', secret: 'test' }, jumpHosts: [], sessionName: 'main', herdrCommand: 'herdr' });
    await expect(runtime.herdrSetup()).resolves.toEqual({ status: 'missing', installCommand: command });
    expect(rustRuntime.installHerdr).not.toHaveBeenCalled();
    runtime.prepareHerdrInstallation('install-one');
    expect(rustRuntime.prepareHerdrInstallation).toHaveBeenCalledWith('install-one');
    await expect(runtime.installHerdr('install-one')).resolves.toBe('succeeded');
    expect(rustRuntime.installHerdr).toHaveBeenCalledWith('install-one');
    expect(rustRuntime.installHerdr).toHaveBeenCalledTimes(1);
  });
  it('passes pairing jump credentials through the typed bridge and preserves host trust challenges', async () => {
    const challenge = { host: 'jump.test', port: 22, keyType: 'ssh-ed25519', publicKey: 'ssh-ed25519 AAAA', fingerprint: 'SHA256:test' };
    mockGenerated.pairHost.mockRejectedValueOnce({ tag: 'HostKeyUnknown', inner: [challenge] });
    await expect(pairHost('code', 'key', 'phone', [{ host: 'jump.test', port: 22, username: 'alice', authMode: 'password', secret: 'password' }])).rejects.toMatchObject({ code: 'HOST_KEY_UNKNOWN', details: challenge });
    expect(mockGenerated.pairHost).toHaveBeenCalledWith('code', 'key', 'phone', [{ host: 'jump.test', port: 22, username: 'alice', credential: { tag: 'Password', inner: { password: 'password' } }, forwardAgent: false, tailcatSshServer: false }]);
  });

  it('preserves the underlying Git failure when opening a changed file', async () => {
    const detail = 'git diff failed: fish: Missing end to balance this if statement';
    const rustRuntime = {
      runtimeId: () => 'git-error-runtime',
      runtimeIncarnation: () => 1n,
      gitDiffReview: jest.fn().mockRejectedValue(Object.assign(
        new Error('HostRuntimeError.GitFailure'),
        { tag: 'GitFailure', inner: Object.freeze([detail]) },
      )),
    };
    mockGenerated.createHostRuntime.mockReturnValueOnce(rustRuntime);
    const runtime = createHostRuntime({
      runtimeId: 'git-error-runtime',
      ssh: { host: 'host.test', port: 22, username: 'me', authMode: 'password', secret: 'secret' },
      jumpHosts: [], sessionName: 'main', herdrCommand: 'herdr',
    });
    try {
      await expect(runtime.gitDiff(
        { root: '/repo', hasHead: true },
        { path: 'src/file.tsx', absolutePath: '/repo/src/file.tsx', originalPath: null, indexStatus: ' ', worktreeStatus: 'M' },
        'compact',
      )).rejects.toMatchObject({
        name: 'HostRuntimeError', message: detail, nativeTag: 'GitFailure',
      });
    } finally {
      runtime.detach();
    }
  });

  it.each(['agentIntegrationStatus', 'installAgentIntegration'] as const)(
    '%s preserves the host integration error message and code',
    async operation => {
      const rustRuntime = {
        runtimeId: () => 'integration-error-runtime',
        runtimeIncarnation: () => 1n,
        [operation]: jest.fn().mockRejectedValue(Object.assign(
          new Error('HerdrControlError.ProtocolError'),
          {
            tag: 'ProtocolError',
            inner: Object.freeze([
              'integration_install_failed',
              'Could not update OpenCode config: permission denied',
            ]),
          },
        )),
      };
      mockGenerated.createHostRuntime.mockReturnValueOnce(rustRuntime);
      const runtime = createHostRuntime({
        runtimeId: 'integration-error-runtime',
        ssh: { host: 'host.test', port: 22, username: 'me', authMode: 'password', secret: 'secret' },
        jumpHosts: [], sessionName: 'main', herdrCommand: 'herdr',
      });
      try {
        await expect(runtime[operation]('opencode')).rejects.toMatchObject({
          name: 'HerdrControlError',
          code: 'integration_install_failed',
          message: 'Could not update OpenCode config: permission denied',
        });
        expect(rustRuntime[operation]).toHaveBeenCalledWith(HerdrAgentKind.OpenCode);
      } finally {
        runtime.detach();
      }
    },
  );

  it('preserves repair status in integration lists and agent status lookups', async () => {
    const rustRuntime = {
      runtimeId: () => 'integration-repair-runtime',
      runtimeIncarnation: () => 1n,
      agentIntegrationStatus: jest.fn().mockResolvedValue(
        mockGenerated.AgentIntegrationStatus.NeedsRepair,
      ),
      controlRequest: jest.fn().mockResolvedValue({
        tag: 'IntegrationList',
        inner: {
          integrations: [{
            target: 'codex', label: 'Codex', command: 'codex', available: true,
            state: mockGenerated.HerdrIntegrationState.NeedsRepair,
          }],
        },
      }),
    };
    mockGenerated.createHostRuntime.mockReturnValueOnce(rustRuntime);
    const runtime = createHostRuntime({
      runtimeId: 'integration-repair-runtime',
      ssh: { host: 'host.test', port: 22, username: 'me', authMode: 'password', secret: 'secret' },
      jumpHosts: [], sessionName: 'main', herdrCommand: 'herdr',
    });
    try {
      await expect(runtime.agentIntegrationStatus('codex')).resolves.toBe('needs-repair');
      expect(rustRuntime.agentIntegrationStatus).toHaveBeenCalledWith(HerdrAgentKind.Codex);
      await expect(runtime.requestHerdrApi({ method: 'integration.list', params: {} })).resolves.toEqual({
        type: 'integration_list',
        integrations: [{
          target: 'codex', label: 'Codex', command: 'codex', available: true,
          state: 'needs_repair',
        }],
      });
      expect(rustRuntime.controlRequest).toHaveBeenCalledWith({ tag: 'IntegrationList' });
    } finally {
      runtime.detach();
    }
  });

  it('gets one pane and its scroll metadata without refreshing host state', async () => {
    const rustRuntime = {
      runtimeId: () => 'pane-get-runtime',
      runtimeIncarnation: () => 1n,
      controlRequest: jest.fn().mockResolvedValue({
        tag: 'PaneInfo',
        inner: { pane: {
          paneId: 'p1', terminalId: 'term1', workspaceId: 'w1', tabId: 't1',
          focused: true, agentStatus: mockGenerated.HerdrAgentStatus.Working, revision: 1,
          scroll: { offsetFromBottom: 3, maxOffsetFromBottom: 100, viewportRows: 30 },
        } },
      }),
      refreshState: jest.fn(),
    };
    mockGenerated.createHostRuntime.mockReturnValueOnce(rustRuntime);
    const runtime = createHostRuntime({
      runtimeId: 'pane-get-runtime',
      ssh: { host: 'host.test', port: 22, username: 'me', authMode: 'password', secret: 'secret' },
      jumpHosts: [], sessionName: 'main', herdrCommand: 'herdr',
    });
    try {
      await expect(runtime.requestHerdrApi({ method: 'pane.get', params: { pane_id: 'p1' } })).resolves.toMatchObject({
        type: 'pane_info', pane: {
          pane_id: 'p1', scroll: { offset_from_bottom: 3, max_offset_from_bottom: 100, viewport_rows: 30 },
        },
      });
      expect(rustRuntime.controlRequest).toHaveBeenCalledWith({ tag: 'PaneGet', inner: { paneId: 'p1' } });
      expect(rustRuntime.refreshState).not.toHaveBeenCalled();
    } finally {
      runtime.detach();
    }
  });

  it('preserves the native reason when runtime creation rejects a duplicate host', () => {
    mockGenerated.createHostRuntime.mockImplementationOnce(() => {
      throw { tag: 'InvalidConfiguration', inner: ['host runtime thinker already exists'] };
    });
    expect(() => createHostRuntime({
      runtimeId: 'thinker',
      ssh: { host: 'thinker', port: 22, username: 'test', authMode: 'password', secret: 'test' },
      jumpHosts: [], sessionName: 'main', herdrCommand: 'herdr',
    })).toThrow('host runtime thinker already exists');
  });

  it('exposes semantic HostRuntime operations and typed lifecycle events', async () => {
    const nativeState = {
      chatCapabilitiesJson: EMPTY_CHAT_CAPABILITIES_JSON,
      revision: 7n,
      connectionGeneration: 3n,
      syncGeneration: 2n,
      syncStatus: 2,
      freshness: 1,
      lastSyncedAtMs: 1234n,
      needsResync: false,
      focus: { workspaceId: 'w1', tabId: 't1', paneId: 'p1' },
    };
    const rustRuntime = {
      runtimeId: jest.fn(() => 'runtime-1'),
      runtimeIncarnation: jest.fn(() => 1n),
      connect: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn().mockResolvedValue(undefined),
      controlRequest: jest.fn().mockResolvedValue({ tag: 'Ok' }),
      resolveControlSocket: jest.fn().mockResolvedValue('/tmp/herdr.sock'),
      hostState: jest.fn(() => nativeState),
      refreshState: jest.fn().mockResolvedValue(nativeState),
    };
    mockGenerated.createHostRuntime.mockReturnValueOnce(rustRuntime);
    const handler = jest.fn();
    const runtime = createHostRuntime(
      {
        runtimeId: 'runtime-1',
        ssh: {
          host: 'host.test',
          port: 22,
          username: 'me',
          authMode: 'password',
          secret: 'secret',
        },
        jumpHosts: [],
        sessionName: 'main',
        herdrCommand: 'herdr',
      },
      handler,
    );

    await runtime.connect();
    await expect(runtime.resolveHerdrSocketPath()).resolves.toBe(
      '/tmp/herdr.sock',
    );
    await expect(
      runtime.requestHerdrApi({
        method: 'workspace.focus',
        params: { workspace_id: 'w1' },
      }),
    ).resolves.toEqual({ type: 'ok' });
    mockRuntimeEventSink.event({
      tag: 'ConnectionStateChanged',
      inner: {
        runtimeId: 'runtime-1',
        status: {
          state: mockGenerated.HostConnectionState.Connected,
          generation: 3n,
          reconnectAttempt: 0,
        },
      },
    });
    mockRuntimeEventSink.event({
      tag: 'TerminalStateChanged',
      inner: {
        runtimeId: 'runtime-1',
        terminalId: 'terminal-1',
        state: mockGenerated.HostTerminalState.Restoring,
        reconnectAttempt: 2n,
        retrying: true,
        error: 'channel closed',
      },
    });
    mockRuntimeEventSink.event({
      tag: 'HostStateChanged',
      inner: {
        runtimeId: 'runtime-1',
        state: nativeState,
        transcriptRetention: {
          namespace: 'runtime-1', runtimeIncarnation: 1n, revision: 7n, retainedKeys: ['opaque-key'],
        },
        agentStatusTransitions: [
          {
            paneId: 'p1',
            previous: mockGenerated.HerdrAgentStatus.Working,
            current: mockGenerated.HerdrAgentStatus.Blocked,
            revision: 7n,
          },
        ],
      },
    });
    mockRuntimeEventSink.event({
      tag: 'Diagnostic',
      inner: {
        runtimeId: 'runtime-1',
        diagnostic: {
          operation: mockGenerated.RuntimeDiagnosticOperation.HostLatencyProbe,
          durationMs: 43,
          transportDurationMs: 42,
          outcome: mockGenerated.RuntimeDiagnosticOutcome.Succeeded,
        },
      },
    });

    expect(rustRuntime.connect).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenNthCalledWith(1, {
      type: 'connection-state',
      state: 'connected',
      generation: 3,
      reconnectAttempt: 0,
      error: undefined,
    });
    expect(handler).toHaveBeenNthCalledWith(2, {
      type: 'terminal-state',
      terminalId: 'terminal-1',
      state: 'restoring',
      reconnectAttempt: 2,
      retrying: true,
      error: 'channel closed',
    });
    expect(runtime.hostState()).toEqual({
      chatCapabilities: EMPTY_CHAT_CAPABILITIES,
      revision: 7,
      connectionGeneration: 3,
      syncGeneration: 2,
      syncStatus: 'synced',
      freshness: 'fresh',
      error: undefined,
      lastSyncedAtMs: 1234,
      lastEventAtMs: undefined,
      needsResync: false,
      focus: { workspaceId: 'w1', tabId: 't1', paneId: 'p1' },
      snapshot: undefined,
    });
    expect(handler).toHaveBeenNthCalledWith(3, {
      type: 'host-state',
      state: runtime.hostState(),
      transcriptRetention: {
        namespace: 'runtime-1', runtimeIncarnation: 1, revision: 7, retainedKeys: ['opaque-key'],
      },
      agentStatusTransitions: [
        {
          paneId: 'p1',
          previous: 'working',
          current: 'blocked',
          revision: 7,
        },
      ],
    });
    expect(handler).toHaveBeenNthCalledWith(4, {
      type: 'diagnostic',
      diagnostic: {
        operation: 'host-latency-probe',
        durationMs: 43,
        transportDurationMs: 42,
        outcome: 'succeeded',
        terminalId: undefined,
        error: undefined,
      },
    });

    for (const [state, expected] of [
      [mockGenerated.HostConnectionState.Disconnected, 'disconnected'],
      [mockGenerated.HostConnectionState.Connecting, 'connecting'],
      [mockGenerated.HostConnectionState.Connected, 'connected'],
      [mockGenerated.HostConnectionState.Reconnecting, 'reconnecting'],
      [mockGenerated.HostConnectionState.Disconnecting, 'disconnecting'],
      [mockGenerated.HostConnectionState.Failed, 'failed'],
    ] as const) {
      mockRuntimeEventSink.event({
        tag: 'ConnectionStateChanged',
        inner: {
          runtimeId: 'runtime-1',
          status: { state, generation: 4n, reconnectAttempt: 1 },
        },
      });
      expect(handler).toHaveBeenLastCalledWith({
        type: 'connection-state',
        state: expected,
        generation: 4,
        reconnectAttempt: 1,
        error: undefined,
      });
    }

    for (const [state, expected] of [
      [mockGenerated.HostTerminalState.Opening, 'opening'],
      [mockGenerated.HostTerminalState.Attached, 'attached'],
      [mockGenerated.HostTerminalState.Restoring, 'restoring'],
      [mockGenerated.HostTerminalState.Closed, 'closed'],
      [mockGenerated.HostTerminalState.Failed, 'failed'],
    ] as const) {
      mockRuntimeEventSink.event({
        tag: 'TerminalStateChanged',
        inner: {
          runtimeId: 'runtime-1',
          terminalId: 'terminal-1',
          state,
          reconnectAttempt: 1n,
          retrying: true,
        },
      });
      expect(handler).toHaveBeenLastCalledWith({
        type: 'terminal-state',
        terminalId: 'terminal-1',
        state: expected,
        reconnectAttempt: 1,
        retrying: true,
        error: undefined,
      });
    }
  });

  it.each(['Working', 'Done', 'Idle'] as const)(
    'delivers a newer %s status after blocked without requiring a pane revision change',
    finalStatus => {
      mockGenerated.createHostRuntime.mockReturnValueOnce({
        runtimeId: () => 'status-runtime', runtimeIncarnation: () => 1n,
      });
      const handler = jest.fn();
      const runtime = createHostRuntime({
        runtimeId: 'status-runtime',
        ssh: { host: 'host.test', port: 22, username: 'me', authMode: 'password', secret: 'test' },
        jumpHosts: [], sessionName: 'main', herdrCommand: 'herdr',
      }, handler);
      for (const [index, status] of ['Working', 'Blocked', finalStatus].entries()) {
        const pane = {
          paneId: 'p1', terminalId: 'term-1', workspaceId: 'w1', tabId: 't1',
          agent: 'codex', focused: true, revision: 1,
          agentStatus: mockGenerated.HerdrAgentStatus[status],
        };
        mockRuntimeEventSink.event({
          tag: 'HostStateChanged',
          inner: {
            runtimeId: 'status-runtime', agentStatusTransitions: [],
            state: {
              chatCapabilitiesJson: EMPTY_CHAT_CAPABILITIES_JSON,
              revision: BigInt(index + 1), connectionGeneration: 1n, syncGeneration: 1n,
              syncStatus: 2, freshness: 1, needsResync: false, focus: {},
              snapshot: { version: 'test', protocol: 22, agents: [pane], panes: [pane],
                tabs: [], workspaces: [], layouts: [] },
            },
          },
        });
        const event = handler.mock.calls.at(-1)?.[0];
        expect(event.state.snapshot.agents[0].agent_status).toBe(status.toLowerCase());
        expect(event.state.snapshot.panes[0].agent_status).toBe(status.toLowerCase());
      }
      runtime.detach();
    },
  );

  it('logs and unwraps typed HostRuntime connection failures', async () => {
    const nativeError = {
      tag: 'SshTransportFailure',
      inner: ['SSH key exchange failed'],
    };
    const rustRuntime = {
      runtimeId: jest.fn(() => 'runtime-failing'),
      connect: jest.fn().mockRejectedValue(nativeError),
    };
    mockGenerated.createHostRuntime.mockReturnValueOnce(rustRuntime);
    const runtime = createHostRuntime({
      runtimeId: 'runtime-failing',
      ssh: {
        host: 'host.test',
        port: 22,
        username: 'me',
        authMode: 'password',
        secret: 'secret',
      },
      jumpHosts: [],
      sessionName: 'main',
      herdrCommand: 'herdr',
    });
    const consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    await expect(runtime.connect()).rejects.toMatchObject({
      name: 'HostRuntimeError',
      message: 'SSH key exchange failed',
      nativeTag: 'SshTransportFailure',
    });
    expect(consoleError).toHaveBeenCalledWith(
      '[WhipSsh] host runtime connect failed',
      {
        runtimeId: 'runtime-failing',
        tag: 'SshTransportFailure',
        message: 'SSH key exchange failed',
      },
    );
    consoleError.mockRestore();
  });

  it.each([
    [
      'AuthenticationFailure',
      ['permission denied'],
      'AUTHENTICATION_FAILED',
      'permission denied',
    ],
    [
      'SshConnectionFailure',
      {
        code: mockGenerated.SshErrorCode.ConnectionRefused,
        message: 'connection refused',
      },
      'CONNECTION_REFUSED',
      'connection refused',
    ],
    [
      'HerdrUnavailable',
      ['Herdr socket unavailable'],
      'HERDR_UNAVAILABLE',
      'Herdr socket unavailable',
    ],
    [
      'TransferCancelled',
      ['transfer cancelled'],
      'TRANSFER_CANCELLED',
      'transfer cancelled',
    ],
  ] as const)(
    'projects %s to a stable code',
    async (tag, inner, code, message) => {
      const rustRuntime = {
        runtimeId: jest.fn(() => `runtime-${tag}`),
        connect: jest.fn().mockRejectedValue({ tag, inner }),
      };
      mockGenerated.createHostRuntime.mockReturnValueOnce(rustRuntime);
      const runtime = createHostRuntime({
        runtimeId: `runtime-${tag}`,
        ssh: {
          host: 'host.test',
          port: 22,
          username: 'me',
          authMode: 'password',
          secret: 'secret',
        },
        jumpHosts: [],
        sessionName: 'main',
        herdrCommand: 'herdr',
      });
      const consoleError = jest
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);

      await expect(runtime.connect()).rejects.toMatchObject({
        code,
        message,
        nativeTag: tag,
      });
      consoleError.mockRestore();
    },
  );

  it('projects a typed native partial tab-launch outcome without string parsing', async () => {
    const tab = {
      tabId: 'tab-1',
      workspaceId: 'workspace-1',
      number: 1,
      label: 'Codex',
      focused: true,
      paneCount: 1,
      agentStatus: mockGenerated.HerdrAgentStatus.Idle,
    };
    const rootPane = {
      paneId: 'pane-1',
      terminalId: 'terminal-1',
      workspaceId: 'workspace-1',
      tabId: 'tab-1',
      focused: true,
      agentStatus: mockGenerated.HerdrAgentStatus.Idle,
      revision: 1n,
    };
    const rustRuntime = {
      runtimeId: jest.fn(() => 'runtime-launch'),
      createTabWithLaunch: jest.fn().mockResolvedValue({
        tag: mockGenerated.HerdrTabLaunchResult_Tags.LaunchFailed,
        inner: {
          tab,
          rootPane,
          stage: mockGenerated.HerdrTabLaunchStage.AgentStart,
          failure: {
            kind: 2,
            code: 'AGENT_START_FAILED',
            message: 'agent startup failed',
          },
        },
      }),
    };
    mockGenerated.createHostRuntime.mockReturnValueOnce(rustRuntime);
    const runtime = createHostRuntime({
      runtimeId: 'runtime-launch',
      ssh: {
        host: 'host.test',
        port: 22,
        username: 'me',
        authMode: 'password',
        secret: 'secret',
      },
      jumpHosts: [],
      sessionName: 'main',
      herdrCommand: 'herdr',
    });

    await expect(
      runtime.createTabWithLaunch('workspace-1', 'Codex', {
        type: 'agent',
        kind: 'codex',
      }),
    ).rejects.toMatchObject({
      code: 'TAB_LAUNCH_FAILED',
      launchType: 'agent',
      created: { type: 'tab_created', root_pane: { pane_id: 'pane-1' } },
      nativeFailure: {
        code: 'AGENT_START_FAILED',
        message: 'agent startup failed',
      },
    });
    expect(rustRuntime.createTabWithLaunch).toHaveBeenCalledWith(
      'workspace-1',
      'Codex',
      {
        tag: 'Agent',
        inner: { kind: mockGenerated.HerdrAgentKind.Codex, args: [] },
      },
    );
  });

  it.each([
    ['HostKeyUnknown', 'HOST_KEY_UNKNOWN'],
    ['HostKeyChanged', 'HOST_KEY_CHANGED'],
  ] as const)(
    'projects %s as a structured host-key challenge',
    async (tag, code) => {
      const challenge = {
        host: 'example.com',
        port: 2222,
        keyType: 'ssh-ed25519',
        publicKey: 'ssh-ed25519 AAAA',
        fingerprint: 'SHA256:key',
      };
      const rustRuntime = {
        runtimeId: jest.fn(() => `runtime-${tag}`),
        connect: jest.fn().mockRejectedValue({ tag, inner: [challenge] }),
      };
      mockGenerated.createHostRuntime.mockReturnValueOnce(rustRuntime);
      const runtime = createHostRuntime({
        runtimeId: `runtime-${tag}`,
        ssh: {
          host: 'host.test',
          port: 22,
          username: 'me',
          authMode: 'password',
          secret: 'secret',
        },
        jumpHosts: [],
        sessionName: 'main',
        herdrCommand: 'herdr',
      });
      const consoleError = jest
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);

      await expect(runtime.connect()).rejects.toMatchObject({
        name: 'HostRuntimeError',
        message:
          tag === 'HostKeyUnknown'
            ? 'unknown SSH host key'
            : 'SSH host key changed',
        nativeTag: tag,
        code,
        details: challenge,
      });
      consoleError.mockRestore();
    },
  );

  it('projects an unsupported host certificate without a trust challenge', async () => {
    const rustRuntime = {
      runtimeId: jest.fn(() => 'runtime-host-certificate'),
      connect: jest.fn().mockRejectedValue({
        tag: 'UnsupportedHostCertificate',
      }),
    };
    mockGenerated.createHostRuntime.mockReturnValueOnce(rustRuntime);
    const runtime = createHostRuntime({
      runtimeId: 'runtime-host-certificate',
      ssh: {
        host: 'host.test',
        port: 22,
        username: 'me',
        authMode: 'password',
        secret: 'secret',
      },
      jumpHosts: [],
      sessionName: 'main',
      herdrCommand: 'herdr',
    });
    const consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    await expect(runtime.connect()).rejects.toMatchObject({
      name: 'HostRuntimeError',
      message: 'SSH host certificates are not supported',
      nativeTag: 'UnsupportedHostCertificate',
      code: 'UNSUPPORTED_HOST_CERTIFICATE',
    });
    await expect(runtime.connect()).rejects.not.toHaveProperty('details');
    consoleError.mockRestore();
  });

  it('preserves structured Herdr protocol mismatch fields', async () => {
    const rustRuntime = {
      runtimeId: jest.fn(() => 'runtime-protocol-mismatch'),
      startHerdrServer: jest.fn().mockRejectedValue({
        tag: 'HerdrProtocolMismatch',
        inner: { expected: '17–22', received: 23 },
      }),
    };
    mockGenerated.createHostRuntime.mockReturnValueOnce(rustRuntime);
    const runtime = createHostRuntime({
      runtimeId: 'runtime-protocol-mismatch',
      ssh: {
        host: 'host.test',
        port: 22,
        username: 'me',
        authMode: 'password',
        secret: 'secret',
      },
      jumpHosts: [],
      sessionName: 'main',
      herdrCommand: 'herdr',
    });

    await expect(runtime.startHerdrServer()).rejects.toMatchObject({
      code: 'HERDR_PROTOCOL_MISMATCH',
      expected: '17–22',
      received: 23,
    });
  });

  it.each([[1, 'codex'], [2, 'opencode'], [0, 'claude']] as const)('projects native %s (%s) snapshots and callbacks without JSON', async (nativeAgent, agent) => {
    const nativeState = {
      sessionId: 'session-1',
      agent: nativeAgent,
      revision: 4n,
      status: 1,
      messages: [
        {
          id: 'assistant:1',
          role: 1,
          parts: [
            {
              tag: 'Text',
              inner: { id: 'text:1', text: 'hello', timestampMs: 12n },
            },
            {
              tag: 'Tool',
              inner: {
                id: 'tool:1',
                callId: 'call:1',
                tool: 'patch',
                timestampMs: 13n,
                state: {
                  status: 2,
                  input: [
                    {
                      key: 'path',
                      value: { tag: 'String', inner: { value: 'src/main.rs' } },
                    },
                  ],
                  files: [{ file: 'src/main.rs', additions: 1, deletions: 1 }],
                  diagnostics: [
                    {
                      file: 'src/main.rs',
                      line: 5,
                      column: 9,
                      message: 'expected `;`',
                      severity: 0,
                    },
                  ],
                  loaded: ['AGENTS.md'],
                  exitCode: 0n,
                },
              },
            },
          ],
          diffs: [],
        },
      ],
      turns: [
        {
          id: 'turn:1',
          assistantMessageIds: ['assistant:1'],
          messageIds: ['assistant:1'],
          status: AgentTurnStatus.Idle,
          details: { model: 'test-model', reasoningEffort: 'xhigh' },
          diffs: [],
        } satisfies AgentTranscriptTurn,
      ],
    };
    const rustRuntime = {
      runtimeId: jest.fn(() => 'runtime-agent'),
      runtimeIncarnation: jest.fn(() => 7n),
      openAgentChat: jest.fn(() => ({
        tag: 'Bound',
        inner: {
          binding: {
            runtimeIncarnation: 7n,
            bindingToken: 'binding-1',
            bindingGeneration: 1n,
            terminalId: 'terminal-1',
            paneId: 'pane-1',
            agent: nativeAgent,
            sessionId: 'session-1',
            transcriptKey: 'codex:session-1',
            state: nativeState,
          },
        },
      })),
      agentChatBindingIsCurrent: jest.fn(() => true),
      currentAgentChat: jest.fn(() => ({
        runtimeIncarnation: 7n,
        bindingToken: 'binding-1',
        bindingGeneration: 1n,
        terminalId: 'terminal-1',
        paneId: 'pane-1',
        agent: nativeAgent,
        sessionId: 'session-1',
        transcriptKey: 'codex:session-1',
        state: nativeState,
      })),
      startAgentChat: jest.fn(() => ({
        tag: 'Started',
        inner: { state: nativeState },
      })),
      agentTranscript: jest.fn(() => nativeState),
      detachAgentChat: jest.fn(() => undefined),
      acceptsAgentTranscriptEvent: jest.fn(() => true),
    };
    mockGenerated.createHostRuntime.mockReturnValueOnce(rustRuntime);
    const runtime = createHostRuntime({
      runtimeId: 'runtime-agent',
      ssh: {
        host: 'host.test',
        port: 22,
        username: 'me',
        authMode: 'password',
        secret: 'secret',
      },
      jumpHosts: [],
      sessionName: 'main',
      herdrCommand: 'herdr',
    });
    const handler = jest.fn();
    const result = runtime.openAgentChat('terminal-1', handler);
    if (result.type !== 'bound') throw new Error('expected binding');
    const current = runtime.currentAgentChat('terminal-1', handler);
    const started = await runtime.startAgentChat(result.binding.bindingToken);

    expect(current?.bindingToken).toBe('binding-1');
    expect(runtime.agentChatBindingIsCurrent('terminal-1', 'binding-1', 1)).toBe(true);
    expect(rustRuntime.agentChatBindingIsCurrent).toHaveBeenCalledWith('terminal-1', 'binding-1', 1n);
    expect(current?.agent).toBe(agent);
    expect(result.binding.agent).toBe(agent);
    expect(result.binding.state.agent).toBe(agent);

    expect(result.binding.state).toEqual(
      expect.objectContaining({
        sessionId: 'session-1',
        revision: 4,
        status: 'live',
        turns: [
          expect.objectContaining({
            id: 'turn:1',
            assistantMessageIds: ['assistant:1'],
            messageIds: ['assistant:1'],
            status: 'idle',
            details: { model: 'test-model', reasoningEffort: 'xhigh' },
          }),
        ],
        messages: [
          expect.objectContaining({
            id: 'assistant:1',
            role: 'assistant',
            parts: [
              { type: 'text', id: 'text:1', text: 'hello', timestamp: 12 },
              expect.objectContaining({
                type: 'tool',
                tool: 'patch',
                state: expect.objectContaining({
                  input: { path: 'src/main.rs' },
                  diagnostics: [
                    {
                      file: 'src/main.rs',
                      line: 5,
                      column: 9,
                      message: 'expected `;`',
                      severity: 'error',
                    },
                  ],
                  loaded: ['AGENTS.md'],
                  exitCode: 0,
                }),
              }),
            ],
          }),
        ],
      }),
    );
    expect(result.binding.runtimeIncarnation).toBe(7);
    expect(started.type).toBe('started');
    expect(started).toEqual({
      type: 'started',
      state: expect.objectContaining({ revision: 4, status: 'live' }),
    });
    mockAgentEventSink.event({
      runtimeId: 'runtime-agent',
      runtimeIncarnation: 7n,
      key: 'codex:session-1',
      baseRevision: 2n,
      update: {
        revision: 4n,
        deltas: [{ tag: 'Reset', inner: { state: nativeState } }],
      },
    });
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'codex:session-1',
        baseRevision: 2,
        revision: 4,
        deltas: [
          { type: 'reset', state: expect.objectContaining({ revision: 4 }) },
        ],
      }),
    );
    handler.mockClear();
    // An old Closed event must not remove the replacement route or persist
    // its checkpoint after the native operation was evicted.
    rustRuntime.acceptsAgentTranscriptEvent.mockReturnValueOnce(false);
    mockAgentEventSink.event({
      runtimeId: 'runtime-agent', runtimeIncarnation: 7n, operationEpoch: 1n,
      key: 'codex:session-1',
      update: { revision: 99n, deltas: [{ tag: 'StatusChanged', inner: { status: 5 } }] },
    });
    expect(handler).not.toHaveBeenCalled();
    expect(runtime.hasAgentChatRoute('terminal-1', result.binding.bindingToken)).toBe(true);
    mockAgentEventSink.event({
      runtimeId: 'runtime-agent',
      runtimeIncarnation: 7n,
      key: 'codex:session-1',
      update: {
        revision: 5n,
        deltas: [
          { tag: 'StatusChanged', inner: { status: 5, error: undefined } },
        ],
      },
    });
    mockAgentEventSink.event({
      runtimeId: 'runtime-agent',
      runtimeIncarnation: 7n,
      key: 'codex:session-1',
      update: { revision: 6n, deltas: [] },
    });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(runtime.hasAgentChatRoute('terminal-1', result.binding.bindingToken)).toBe(false);
  });

  it('routes transcript events by native runtime incarnation', async () => {
    const nativeState = {
      sessionId: 'session-1',
      agent: mockGenerated.AgentTranscriptKind.Codex,
      revision: 1n,
      status: 1,
      messages: [],
      turns: [],
    };
    const rustRuntime = (runtimeIncarnation: bigint) => ({
      runtimeId: jest.fn(() => 'runtime-agent-reused'),
      runtimeIncarnation: jest.fn(() => runtimeIncarnation),
      acceptsAgentTranscriptEvent: jest.fn(() => true),
      openAgentChat: jest.fn(() => ({
        tag: 'Bound',
        inner: {
          binding: {
            runtimeIncarnation,
            bindingToken: `binding-${runtimeIncarnation}`,
            bindingGeneration: 1n,
            terminalId: 'terminal-1',
            paneId: 'pane-1',
            agent: mockGenerated.AgentTranscriptKind.Codex,
            sessionId: 'session-1',
            transcriptKey: 'codex:session-1',
            state: nativeState,
          },
        },
      })),
      disconnect: jest.fn().mockResolvedValue(undefined),
    });
    const config = {
      runtimeId: 'runtime-agent-reused',
      ssh: {
        host: 'host.test',
        port: 22,
        username: 'me',
        authMode: 'password' as const,
        secret: 'secret',
      },
      jumpHosts: [],
      sessionName: 'main',
      herdrCommand: 'herdr',
    };
    const oldNative = rustRuntime(11n);
    const replacementNative = rustRuntime(12n);
    mockGenerated.createHostRuntime
      .mockReturnValueOnce(oldNative)
      .mockReturnValueOnce(replacementNative);
    const oldRuntime = createHostRuntime(config);
    const replacementRuntime = createHostRuntime(config);
    const oldHandler = jest.fn();
    const replacementHandler = jest.fn();
    oldRuntime.openAgentChat('terminal-1', oldHandler);
    replacementRuntime.openAgentChat('terminal-1', replacementHandler);

    mockAgentEventSink.event({
      runtimeId: 'runtime-agent-reused',
      runtimeIncarnation: 11n,
      key: 'codex:session-1',
      update: { revision: 2n, deltas: [] },
    });
    expect(oldHandler).toHaveBeenCalledTimes(1);
    expect(replacementHandler).not.toHaveBeenCalled();

    await oldRuntime.disconnect();
    mockAgentEventSink.event({
      runtimeId: 'runtime-agent-reused',
      runtimeIncarnation: 11n,
      key: 'codex:session-1',
      update: { revision: 3n, deltas: [] },
    });
    mockAgentEventSink.event({
      runtimeId: 'runtime-agent-reused',
      runtimeIncarnation: 12n,
      key: 'codex:session-1',
      update: { revision: 2n, deltas: [] },
    });
    expect(oldHandler).toHaveBeenCalledTimes(1);
    expect(replacementHandler).toHaveBeenCalledTimes(1);
  });
});


test('AppCore and Herd retain typed native agent controls in their projections', () => {
  const control = {
    terminalId: 'terminal-1', kind: HerdrAgentKind.Codex, sessionId: 'conversation',
    reverseControl: true, shizukuAccess: false, connected: false,
    reverseControlState: ReverseControlState.Recovering,
  };
  const nativeCore = {
    view: jest.fn(() => ({
      revision: 5n, activeSessionId: 'host',
      sessions: [{
        id: 'host', hostId: 'profile', connectionStatus: mockGenerated.AppConnectionStatus.Ready,
        reconnectAttempt: 0, selection: {}, agentControls: [control],
        terminalRail: { resumeBlob: '', terminals: [] },
      }],
    })),
    herdView: jest.fn(() => ({
      revision: 5n, hosts: [], agents: [{
        hostId: 'host', hostLabel: 'Host', workspaceLabel: 'Workspace', tabLabel: 'Tab', primaryLabel: 'Tab',
        agent: {
          terminalId: 'terminal-1', paneId: 'pane-1', workspaceId: 'workspace-1', tabId: 'tab-1',
          agent: 'codex', agentStatus: mockGenerated.HerdrAgentStatus.Idle, revision: 1, focused: false,
        },
        control,
      }],
    })),
  };
  mockGenerated.AppCore.mockImplementation(() => nativeCore);
  const core = new NativeAppCore();
  expect(core.view().sessions[0].agentControls[0]).toBe(control);
  expect(core.herdView([]).agents[0].control).toBe(control);
});
