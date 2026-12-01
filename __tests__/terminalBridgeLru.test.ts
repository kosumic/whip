import { HerdrClient } from '../src/services/HerdrClient';
import {
  terminalNativeWriteQueued,
  terminalResizeDeduplicated,
  terminalResizeSuperseded,
  type TerminalInputTrace,
  type TerminalResizeTrace,
} from '../src/services/performanceTrace';
import type { ConnectionProfile } from '../src/types';
import type { TerminalOutput } from '../src/lib/terminalBridge';

jest.mock('react-native-whip-ssh', () => (
  require('./mockWhipSsh').createMockWhipSshModule()
));

jest.mock('../src/services/performanceTrace', () => ({
  ...jest.requireActual('../src/services/performanceTrace'),
  terminalNativePreflightStarted: jest.fn(),
  terminalNativeWriteStarted: jest.fn(),
  terminalNativeWriteQueued: jest.fn(),
  terminalResizeDeduplicated: jest.fn(),
  terminalResizeSuperseded: jest.fn(),
}));

const mockWhipSsh = require('./mockWhipSsh').getMockWhipSshControl();
const connectWithPassword: jest.Mock = mockWhipSsh.connectWithPassword;
const nativeWriteQueued = jest.mocked(terminalNativeWriteQueued);
const resizeDeduplicated = jest.mocked(terminalResizeDeduplicated);
const resizeSuperseded = jest.mocked(terminalResizeSuperseded);

const profile: ConnectionProfile = {
  id: 'host-1',
  name: 'Test host',
  host: 'host.example.test',
  port: '22',
  username: 'herdr',
  authMode: 'password',
  secret: 'secret',
  passphrase: '',
  herdrCommand: 'herdr',
  sessionName: 'main',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function bridgeClient(protocol = 17) {
  const requestHerdrApi = jest.fn(async () => ({
    type: 'pong', version: 'test', protocol,
  }));
  const native = {
    requestHerdrApi,
    getRemoteHome: jest.fn(async () => '/home/herdr'),
    startHerdrBridge: jest.fn(async (
      _socketPath: string,
      _protocol: number,
      _terminalId: string,
      _takeover: boolean,
      _columns: number,
      _rows: number,
      _cellWidthPx: number,
      _cellHeightPx: number,
      _handler: (event: Record<string, unknown>) => void,
    ): Promise<void> => undefined),
    herdrBridgeInput: jest.fn(async (
      _terminalId: string,
      _text: string,
    ): Promise<void> => undefined),
    herdrBridgeResize: jest.fn(async (): Promise<void> => undefined),
    herdrBridgeScroll: jest.fn(async (): Promise<void> => undefined),
    closeHerdrBridge: jest.fn(),
    suspendHerdrBridge: jest.fn(),
    closeAllHerdrBridges: jest.fn(),
    off: jest.fn(),
    disconnect: jest.fn(),
  };
  return native;
}

describe('terminal bridge channels', () => {
  beforeEach(() => {
    connectWithPassword.mockReset();
    nativeWriteQueued.mockReset();
    resizeDeduplicated.mockReset();
    resizeSuperseded.mockReset();
  });

  test('delivers graphics between text frames without inventing a text sequence', async () => {
    const native = bridgeClient(22);
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    const onFrame = jest.fn<undefined, [TerminalOutput]>();
    await client.connect(profile);
    const attachment = await client.terminal.openTerminal('term-1', onFrame);
    const handler = jest.mocked(native.startHerdrBridge).mock.calls[0][8];
    const textFrame = {
      type: 'terminal', seq: 41, full: true, width: 80, height: 24, bytes: '',
    };
    handler(textFrame);
    const image = new TextEncoder().encode('\u001b_Ga=d,d=A\u001b\\');
    const storage = new Uint8Array(image.length + 2);
    storage.set(image, 1);
    const bytes = storage.subarray(1, -1);
    handler({ type: 'graphics', bytes });
    handler({ ...textFrame, seq: 42, full: false });

    expect(onFrame.mock.calls.map(([frame]) => [
      frame.type, frame.type === 'terminal.frame' ? frame.seq : undefined,
    ])).toEqual([
      ['terminal.frame', 41], ['terminal.graphics', undefined], ['terminal.frame', 42],
    ]);
    expect(onFrame.mock.calls[1][0].bytes).toBe(bytes);
    client.terminal.detachTerminal('term-1', attachment);
    handler({ type: 'graphics', bytes });
    expect(onFrame).toHaveBeenCalledTimes(3);
    await client.disconnect();
  });

  test('retains every opened bridge across SSH clients without a maximum', async () => {
    const saviorNative = bridgeClient();
    const oracleNative = bridgeClient();
    connectWithPassword
      .mockResolvedValueOnce(saviorNative)
      .mockResolvedValueOnce(oracleNative);
    const savior = new HerdrClient();
    const oracle = new HerdrClient();
    await savior.connect(profile);
    await oracle.connect({ ...profile, id: 'host-2', host: 'oracle.example.test' });

    for (let index = 1; index <= 8; index += 1) {
      await savior.terminal.openTerminal(`savior-${index}`, jest.fn());
      await oracle.terminal.openTerminal(`oracle-${index}`, jest.fn());
    }

    expect(saviorNative.closeHerdrBridge).not.toHaveBeenCalled();
    expect(oracleNative.closeHerdrBridge).not.toHaveBeenCalled();
    for (let index = 1; index <= 8; index += 1) {
      expect(savior.terminal.isTerminalBridgeRetained(`savior-${index}`)).toBe(true);
      expect(oracle.terminal.isTerminalBridgeRetained(`oracle-${index}`)).toBe(true);
    }
  });

  test('explicit release removes a retained bridge immediately', async () => {
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    await client.connect(profile);

    const attachmentId = await client.terminal.openTerminal('term-1', jest.fn());
    client.terminal.releaseTerminal('term-1', attachmentId);

    expect(client.terminal.isTerminalBridgeRetained('term-1')).toBe(false);
    expect(native.suspendHerdrBridge).toHaveBeenCalledWith('term-1');
  });

  test('background releases a renderer before its bridge attachment settles', async () => {
    const native = bridgeClient();
    let finishOpening!: () => void;
    native.startHerdrBridge.mockReturnValueOnce(new Promise<void>(resolve => {
      finishOpening = resolve;
    }));
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    await client.connect(profile);
    client.terminal.registerInputRenderer('term-1', 'renderer');
    const opening = client.terminal.openTerminal('term-1', jest.fn());
    await Promise.resolve();
    expect(native.startHerdrBridge).toHaveBeenCalledTimes(1);

    client.terminal.releaseTerminalRenderer('term-1', 'renderer');

    expect(native.suspendHerdrBridge).toHaveBeenCalledWith('term-1');
    finishOpening();
    await opening;
    await client.disconnect();
  });

  test('a replaced renderer cannot release the current terminal', async () => {
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    await client.connect(profile);
    client.terminal.registerInputRenderer('term-1', 'old');
    await client.terminal.openTerminal('term-1', jest.fn());
    client.terminal.registerInputRenderer('term-1', 'current');
    await client.terminal.openTerminal('term-1', jest.fn());

    client.terminal.releaseTerminalRenderer('term-1', 'old');
    expect(native.suspendHerdrBridge).not.toHaveBeenCalled();
    expect(client.terminal.isTerminalBridgeRetained('term-1')).toBe(true);

    client.terminal.releaseTerminalRenderer('term-1', 'current');
    expect(native.suspendHerdrBridge).toHaveBeenCalledWith('term-1');
    await client.disconnect();
  });

  test('detaching a WebView controller keeps its SSH bridge warm', async () => {
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    await client.connect(profile);

    const attachmentId = await client.terminal.openTerminal('term-1', jest.fn());
    client.terminal.detachTerminal('term-1', attachmentId);

    expect(client.terminal.isTerminalBridgeRetained('term-1')).toBe(true);
    expect(native.closeHerdrBridge).not.toHaveBeenCalled();
  });

  test('detached resize frames do not refresh host state', async () => {
    jest.useFakeTimers();
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    try {
      await client.connect(profile);
      const attachmentId = await client.terminal.openTerminal('term-1', jest.fn());
      await jest.advanceTimersByTimeAsync(120);
      const bridgeHandler = jest.mocked(native.startHerdrBridge).mock.calls[0][8];

      await client.terminal.resizeTerminal('term-1', 100, 30, 8, 16);
      client.terminal.detachTerminal('term-1', attachmentId);
      await jest.advanceTimersByTimeAsync(120);
      jest.mocked(native.requestHerdrApi).mockClear();

      await client.terminal.openTerminal('term-1', jest.fn());
      await jest.advanceTimersByTimeAsync(120);
      jest.mocked(native.requestHerdrApi).mockClear();
      bridgeHandler({
        type: 'terminal',
        seq: 1,
        full: false,
        width: 100,
        height: 30,
        bytes: '',
      });
      await jest.advanceTimersByTimeAsync(120);

      expect(native.requestHerdrApi).not.toHaveBeenCalled();
    } finally {
      await client.disconnect();
      jest.useRealTimers();
    }
  });

  test('dispatches input to a retained bridge without an async readiness yield', async () => {
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    await client.connect(profile);
    await client.terminal.openTerminal('term-1', jest.fn());

    const write = client.terminal.writeToTerminal('term-1', '\u001b[B');

    expect(native.herdrBridgeInput).toHaveBeenCalledWith('term-1', '\u001b[B');
    await write;
  });

  test('a stale detach cannot remove a replacement controller', async () => {
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    const firstOnFrame = jest.fn();
    const replacementOnFrame = jest.fn();
    await client.connect(profile);

    const firstAttachmentId = await client.terminal.openTerminal('term-1', firstOnFrame);
    await client.terminal.openTerminal('term-1', replacementOnFrame);
    client.terminal.detachTerminal('term-1', firstAttachmentId);

    const bridgeHandler = jest.mocked(native.startHerdrBridge).mock.calls[0][8];
    bridgeHandler({
      type: 'terminal',
      seq: 1,
      full: false,
      width: 80,
      height: 24,
      bytes: '',
    });

    expect(firstOnFrame).not.toHaveBeenCalled();
    expect(replacementOnFrame).toHaveBeenCalledTimes(1);
  });

  test('a stale release cannot close a replacement controller bridge', async () => {
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    await client.connect(profile);

    const firstAttachmentId = await client.terminal.openTerminal('term-1', jest.fn());
    const replacementAttachmentId = await client.terminal.openTerminal('term-1', jest.fn());
    client.terminal.releaseTerminal('term-1', firstAttachmentId);

    expect(client.terminal.isTerminalBridgeRetained('term-1')).toBe(true);
    expect(native.closeHerdrBridge).not.toHaveBeenCalled();

    client.terminal.releaseTerminal('term-1', replacementAttachmentId);
    expect(client.terminal.isTerminalBridgeRetained('term-1')).toBe(false);
    expect(native.suspendHerdrBridge).toHaveBeenCalledWith('term-1');
  });

  test('keeps the native enqueue trace open until a deferred write resolves', async () => {
    let resolveWrite!: () => void;
    const deferredWrite = new Promise<void>(resolve => {
      resolveWrite = resolve;
    });
    const native = bridgeClient();
    jest.mocked(native.herdrBridgeInput).mockReturnValueOnce(deferredWrite);
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    const inputTrace = {} as TerminalInputTrace;
    await client.connect(profile);
    await client.terminal.openTerminal('term-1', jest.fn());

    const write = client.terminal.writeToTerminal('term-1', 'status\r', inputTrace);

    expect(nativeWriteQueued).not.toHaveBeenCalled();
    resolveWrite();
    await write;
    expect(nativeWriteQueued).toHaveBeenCalledWith(inputTrace, true);
  });

  test('marks a resize arriving during cold attach as superseded without replacing the dispatched trace', async () => {
    let resolveBridge!: () => void;
    const bridgeOpening = new Promise<void>(resolve => {
      resolveBridge = resolve;
    });
    const native = bridgeClient();
    jest.mocked(native.startHerdrBridge).mockReturnValueOnce(bridgeOpening);
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    const initialTrace = { targetKey: 'initial' } as TerminalResizeTrace;
    const laterTrace = { targetKey: 'later' } as TerminalResizeTrace;
    await client.connect(profile);

    await client.terminal.resizeTerminal('term-1', 100, 30, 8, 16, initialTrace);
    const opening = client.terminal.openTerminal('term-1', jest.fn());
    await Promise.resolve();
    await client.terminal.resizeTerminal('term-1', 101, 31, 8, 16, laterTrace);

    expect(resizeSuperseded).toHaveBeenCalledWith(laterTrace);
    expect(resizeSuperseded).not.toHaveBeenCalledWith(initialTrace);

    resolveBridge();
    await opening;
  });

  test('reopens a released bridge at the measured size without another resize', async () => {
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    const size = { columns: 33, rows: 31, cellWidthPx: 28, cellHeightPx: 68 };
    await client.connect(profile);
    try {
      await client.terminal.resizeTerminal(
        'term-1', size.columns, size.rows, size.cellWidthPx, size.cellHeightPx,
      );
      const attachment = await client.terminal.openTerminal('term-1', jest.fn());
      client.terminal.releaseTerminal('term-1', attachment);
      native.startHerdrBridge.mockClear();
      native.herdrBridgeResize.mockClear();

      await client.terminal.openTerminal('term-1', jest.fn(), undefined, undefined, size);

      expect(native.startHerdrBridge).toHaveBeenCalledTimes(1);
      expect(native.startHerdrBridge.mock.calls[0].slice(2, 8)).toEqual([
        'term-1', true, size.columns, size.rows, size.cellWidthPx, size.cellHeightPx,
      ]);
      await client.terminal.resizeTerminal(
        'term-1', size.columns, size.rows, size.cellWidthPx, size.cellHeightPx,
      );
      expect(native.herdrBridgeResize).not.toHaveBeenCalled();
    } finally {
      await client.disconnect();
    }
  });

  test('skips an exact duplicate size after a retained bridge already dispatched it', async () => {
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    const duplicateTrace = { targetKey: 'duplicate' } as TerminalResizeTrace;
    await client.connect(profile);
    await client.terminal.openTerminal('term-1', jest.fn());
    jest.mocked(native.herdrBridgeResize).mockClear();

    await client.terminal.resizeTerminal('term-1', 100, 30, 8, 16);
    await client.terminal.resizeTerminal('term-1', 100, 30, 8, 16, duplicateTrace);

    expect(native.herdrBridgeResize).toHaveBeenCalledTimes(1);
    expect(resizeDeduplicated).toHaveBeenCalledWith(duplicateTrace);
  });

  test('leaves minimum terminal dimensions for the native runtime to enforce', async () => {
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    await client.connect(profile);
    await client.terminal.openTerminal('term-1', jest.fn());
    jest.mocked(native.herdrBridgeResize).mockClear();

    await client.terminal.resizeTerminal('term-1', 12, 4, -1, 15.6);

    expect(native.herdrBridgeResize).toHaveBeenCalledWith(
      'term-1', 12, 4, 0, 16,
    );
  });

  test('force-dispatches an exact duplicate when reclaiming terminal ownership', async () => {
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    await client.connect(profile);
    await client.terminal.openTerminal('term-1', jest.fn());
    jest.mocked(native.herdrBridgeResize).mockClear();

    await client.terminal.resizeTerminal('term-1', 100, 30, 8, 16);
    await client.terminal.resizeTerminal('term-1', 100, 30, 8, 16, null, true);

    expect(native.herdrBridgeResize).toHaveBeenCalledTimes(2);
    expect(resizeDeduplicated).not.toHaveBeenCalled();
  });

  test('retries the same size after a native resize dispatch fails', async () => {
    jest.useFakeTimers();
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    try {
      await client.connect(profile);
      await client.terminal.openTerminal('term-1', jest.fn());
      await jest.advanceTimersByTimeAsync(120);
      jest.mocked(native.herdrBridgeResize).mockClear();
      jest.mocked(native.requestHerdrApi).mockClear();
      jest.mocked(native.herdrBridgeResize)
        .mockRejectedValueOnce(new Error('resize failed'));

      await expect(client.terminal.resizeTerminal('term-1', 100, 30, 8, 16))
        .rejects.toThrow('resize failed');
      await jest.advanceTimersByTimeAsync(120);
      expect(native.requestHerdrApi).not.toHaveBeenCalled();

      await client.terminal.resizeTerminal('term-1', 100, 30, 8, 16);
      await jest.advanceTimersByTimeAsync(120);
      expect(native.herdrBridgeResize).toHaveBeenCalledTimes(2);
      expect(native.requestHerdrApi).not.toHaveBeenCalled();
    } finally {
      await client.disconnect();
      jest.useRealTimers();
    }
  });

  test('forwards the touched terminal cell with attached-pane scrolling', async () => {
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    await client.connect(profile);
    await client.terminal.openTerminal('term-1', jest.fn());

    await client.terminal.scrollTerminal('term-1', 'up', 3, 12, 7);

    expect(native.herdrBridgeScroll).toHaveBeenCalledWith(
      'term-1',
      'up',
      3,
      12,
      7,
    );
  });

  test('attach and resize frames do not refresh host state', async () => {
    jest.useFakeTimers();
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    try {
      await client.connect(profile);
      jest.mocked(native.requestHerdrApi).mockClear();
      await client.terminal.openTerminal('term-1', jest.fn());
      await jest.advanceTimersByTimeAsync(120);
      expect(native.requestHerdrApi).not.toHaveBeenCalled();
      const bridgeHandler = jest.mocked(native.startHerdrBridge).mock.calls[0][8];

      await client.terminal.resizeTerminal('term-1', 100, 30, 8, 16);
      await client.terminal.resizeTerminal('term-1', 100, 30, 8, 16);
      await client.terminal.resizeTerminal('term-1', 100, 35, 8, 16);
      jest.advanceTimersByTime(100);
      bridgeHandler({
        type: 'terminal',
        seq: 1,
        full: false,
        width: 100,
        height: 35,
        bytes: '',
      });
      jest.advanceTimersByTime(119);
      await Promise.resolve();
      expect(native.requestHerdrApi).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1);
      await Promise.resolve();
      expect(native.herdrBridgeResize).toHaveBeenCalledTimes(2);
      expect(native.requestHerdrApi).not.toHaveBeenCalled();

      jest.mocked(native.requestHerdrApi).mockClear();
      await client.terminal.resizeTerminal('term-1', 100, 35, 8, 16);
      await jest.advanceTimersByTimeAsync(120);
      expect(native.requestHerdrApi).not.toHaveBeenCalled();
    } finally {
      await client.disconnect();
      jest.useRealTimers();
    }
  });

  test('stale resize frames do not refresh host state', async () => {
    jest.useFakeTimers();
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    try {
      await client.connect(profile);
      await client.terminal.openTerminal('term-1', jest.fn());
      await jest.advanceTimersByTimeAsync(120);
      jest.mocked(native.requestHerdrApi).mockClear();
      const bridgeHandler = jest.mocked(native.startHerdrBridge).mock.calls[0][8];

      await client.terminal.resizeTerminal('term-1', 100, 30, 8, 16);
      await client.terminal.resizeTerminal('term-1', 100, 35, 8, 16);
      jest.advanceTimersByTime(100);
      bridgeHandler({
        type: 'terminal',
        seq: 1,
        full: false,
        width: 100,
        height: 30,
        bytes: '',
      });
      await jest.advanceTimersByTimeAsync(20);

      expect(native.requestHerdrApi).not.toHaveBeenCalled();
    } finally {
      await client.disconnect();
      jest.useRealTimers();
    }
  });

  test('scrolls the terminal without refreshing host state', async () => {
    jest.useFakeTimers();
    const native = bridgeClient();
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    try {
      await client.connect(profile);
      await client.terminal.openTerminal('term-1', jest.fn());
      await jest.advanceTimersByTimeAsync(120);
      jest.mocked(native.requestHerdrApi).mockClear();

      await client.terminal.scrollTerminal('term-1', 'up', 3, 12, 7);
      await jest.advanceTimersByTimeAsync(120);
      await client.terminal.scrollTerminal('term-1', 'down', 2, 12, 7);
      await jest.advanceTimersByTimeAsync(120);

      expect(native.herdrBridgeScroll.mock.calls).toEqual([
        ['term-1', 'up', 3, 12, 7],
        ['term-1', 'down', 2, 12, 7],
      ]);
      expect(native.requestHerdrApi).not.toHaveBeenCalled();
    } finally {
      await client.disconnect();
      jest.useRealTimers();
    }
  });

  test('forwards protocol 20 terminal bells into the terminal renderer', async () => {
    const native = bridgeClient(20);
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    const onFrame = jest.fn();
    await client.connect(profile);
    await client.terminal.openTerminal('term-1', onFrame);

    const bridgeHandler = jest.mocked(native.startHerdrBridge).mock.calls[0][8];
    bridgeHandler({ type: 'terminal_bell', count: 3 });

    expect(onFrame).toHaveBeenCalledWith({
      type: 'terminal.frame',
      seq: 0,
      encoding: 'utf8',
      width: 0,
      height: 0,
      full: false,
      bytes: '\u0007\u0007\u0007',
    });
  });

  test('forwards attached-application mouse capture separately from Kitty keyboard mode', async () => {
    const native = bridgeClient(20);
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    const onControl = jest.fn();
    await client.connect(profile);
    await client.terminal.openTerminal('term-1', jest.fn(), undefined, onControl);

    const bridgeHandler = jest.mocked(native.startHerdrBridge).mock.calls[0][8];
    bridgeHandler({ type: 'mouse_capture', flag: true });
    bridgeHandler({ type: 'kitty_keyboard_report_all', flag: true });

    expect(onControl).toHaveBeenLastCalledWith({
      type: 'protocol-state',
      state: { kittyKeyboardReportAll: true },
    });
    expect(onControl).toHaveBeenCalledWith({ type: 'mouse-capture', enabled: true });
    bridgeHandler({ type: 'mouse_capture', flag: false });
    expect(onControl).toHaveBeenLastCalledWith({ type: 'mouse-capture', enabled: false });
  });

  test('replays attached-pane protocol state when a renderer reattaches', async () => {
    const native = bridgeClient(20);
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    await client.connect(profile);
    const attachmentId = await client.terminal.openTerminal('term-1', jest.fn(), undefined, jest.fn());

    const bridgeHandler = jest.mocked(native.startHerdrBridge).mock.calls[0][8];
    bridgeHandler({ type: 'mouse_capture', flag: true });
    bridgeHandler({ type: 'kitty_keyboard_report_all', flag: true });
    client.terminal.detachTerminal('term-1', attachmentId);

    const onControl = jest.fn();
    await client.terminal.openTerminal('term-1', jest.fn(), undefined, onControl);

    expect(onControl).toHaveBeenCalledWith({
      type: 'protocol-state',
      state: { kittyKeyboardReportAll: true },
    });
    expect(onControl).toHaveBeenCalledWith({ type: 'mouse-capture', enabled: true });
    expect(native.startHerdrBridge).toHaveBeenCalledTimes(1);
  });

  test('forwards dedicated clipboard and title messages', async () => {
    const native = bridgeClient(20);
    connectWithPassword.mockResolvedValue(native);
    const client = new HerdrClient();
    const onControl = jest.fn();
    await client.connect(profile);
    await client.terminal.openTerminal('term-1', jest.fn(), undefined, onControl);

    const bridgeHandler = jest.mocked(native.startHerdrBridge).mock.calls[0][8];
    bridgeHandler({ type: 'clipboard', text: 'copied by opencode' });
    bridgeHandler({ type: 'title', text: 'OpenCode' });

    expect(onControl).toHaveBeenCalledWith({
      type: 'clipboard-write',
      text: 'copied by opencode',
    });
    expect(onControl).toHaveBeenCalledWith({ type: 'title', title: 'OpenCode' });
  });
});
