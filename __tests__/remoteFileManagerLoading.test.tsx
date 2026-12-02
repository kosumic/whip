import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { StrictMode, type ReactNode } from 'react';
import { AppState, FlatList, PanResponder, Modal, Pressable } from 'react-native';
import { File } from 'expo-file-system';
import * as WebBrowser from 'expo-web-browser';
import type { RuntimeGitRepository, RuntimeGitStatusEntry, RuntimeRemoteDirectoryListing, RuntimeRemoteFileEntry } from 'react-native-whip-ssh';
import Clipboard from '@react-native-clipboard/clipboard';
import { Text } from '../src/components/ui/text';
import { Input } from '../src/components/ui/input';
import { RemoteFileContextSheet } from '../src/components/RemoteFileContextSheet';
import { cacheRemoteFile } from '../src/services/remoteFileTransfer';
import { acquireRemoteImage } from '../src/services/remoteImageCache';
import { remoteDownloads, type RemoteDownload } from '../src/services/remoteDownloads';
import { projectRemoteDownload as report, projectRemoteDownloads } from '../test-support/mockRemoteDownloads';
import { RemoteFileManager } from '../src/components/RemoteFileManager';
import { EdgeBackGesture } from '../src/components/EdgeBackGesture';
jest.mock('expo-modules-core', () => ({ requireNativeViewManager: () => 'NativeEdgeBack' }));
import { Button } from '../src/components/ui/button';
import { ConfirmationPopup } from '../src/components/ConfirmationPopup';
import type { HerdrClient } from '../src/services/HerdrClient';
import { loadRemoteGitCollapsedPaths, loadRemoteGitMode, saveRemoteGitCollapsedPaths, saveRemoteGitMode } from '../src/services/remoteGitPreferences';
import { reportBackgroundFailure } from '../src/services/backgroundOperations';
import { recordOperationalDiagnostic } from '../src/services/operationalDiagnostics';
import * as remoteGit from '../src/lib/remoteGit';
import { useRemoteFileViewPreferences } from '../src/hooks/useRemoteFileViewPreferences';
import { refreshRemoteFilesOnAgentDone } from '../src/services/remoteFilesAgentRefresh';
import type { HerdrSnapshot } from '../src/types';
import { loadGitReviewState } from '../src/services/gitReviewState';

jest.mock('react-native-css-interop/jsx-runtime', () => jest.requireActual('react/jsx-runtime'));
jest.mock('react-native-css-interop', () => {
  const { createElement } = jest.requireActual<typeof import('react')>('react');
  return { createElement, createInteropElement: createElement };
});
jest.mock('react-native-whip-ssh', () => ({ formatGitDiffSelection: jest.fn() }));
jest.mock('@react-native-clipboard/clipboard', () => ({ setString: jest.fn() }));
jest.mock('../src/components/ui/input', () => ({ Input: 'Input' }));
jest.mock('expo-web-browser', () => ({
  openBrowserAsync: jest.fn(),
  WebBrowserResultType: { OPENED: 'opened', DISMISS: 'dismiss' },
}));
jest.mock('lucide-react-native/icons/arrow-down', () => ('ArrowDown'));
jest.mock('lucide-react-native/icons/arrow-up', () => ('ArrowUp'));
jest.mock('lucide-react-native/icons/check', () => ('Check'));
jest.mock('lucide-react-native/icons/chevron-down', () => ('ChevronDown'));
jest.mock('lucide-react-native/icons/chevron-left', () => ('ChevronLeft'));
jest.mock('lucide-react-native/icons/chevron-right', () => ('ChevronRight'));
jest.mock('lucide-react-native/icons/copy', () => ('Copy'));
jest.mock('lucide-react-native/icons/download', () => ('Download'));
jest.mock('lucide-react-native/icons/external-link', () => ('ExternalLink'));
jest.mock('lucide-react-native/icons/file-code-corner', () => ('FileCode2'));
jest.mock('lucide-react-native/icons/file-music', () => ('FileMusic'));
jest.mock('lucide-react-native/icons/file-play', () => ('FileVideo'));
jest.mock('lucide-react-native/icons/file-text', () => ('FileText'));
jest.mock('lucide-react-native/icons/folder', () => ('Folder'));
jest.mock('lucide-react-native/icons/folder-input', () => ('FolderInput'));
jest.mock('lucide-react-native/icons/folder-open', () => ('FolderOpen'));
jest.mock('lucide-react-native/icons/git-compare-arrows', () => ('GitCompareArrows'));
jest.mock('lucide-react-native/icons/git-branch', () => ('GitBranch'));
jest.mock('lucide-react-native/icons/image', () => ('Image'));
jest.mock('lucide-react-native/icons/info', () => ('Info'));
jest.mock('lucide-react-native/icons/pencil', () => ('Pencil'));
jest.mock('lucide-react-native/icons/refresh-cw', () => ('RefreshCw'));
jest.mock('lucide-react-native/icons/sliders-horizontal', () => ('SlidersHorizontal'));
jest.mock('lucide-react-native/icons/trash', () => ('Trash2'));
jest.mock('lucide-react-native/icons/upload', () => ('Upload'));
jest.mock('lucide-react-native/icons/x', () => ('X'));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: 'AnimatedView' },
  cancelAnimation: jest.fn(),
  useAnimatedStyle: (callback: () => unknown) => callback(),
  useSharedValue: (value: number) => jest.requireActual('react').useRef({ value }).current,
  withSpring: (value: number) => value,
}));
jest.mock('react-native', () => {
  const native = jest.requireActual<typeof import('react-native')>('react-native');
  // Load RN's real list during setup so lazy imports do not consume the first
  // test's timeout, while row-count checks still exercise its render window.
  return Object.setPrototypeOf({
    ActivityIndicator: 'ActivityIndicator', Alert: {},
    AppState: { currentState: 'active', addEventListener: jest.fn(() => ({ remove: jest.fn() })) },
    FlatList: native.FlatList,
    Modal: 'Modal', Pressable: 'Pressable', View: 'View',
    KeyboardAvoidingView: 'KeyboardAvoidingView', Keyboard: { dismiss: jest.fn() },
    PanResponder: { create: jest.fn(() => ({ panHandlers: {} })) },
  }, native);
});
jest.mock('react-i18next', () => ({ useTranslation: () => ({
  i18n: { resolvedLanguage: 'en-US' },
  t: (key: string, values?: { name?: string; speed?: string; eta?: string; minutes?: number; seconds?: number }) => {
    if (key === 'files.networkRate') return `${key}:${values?.speed}:${values?.eta}`;
    if (key === 'files.etaSeconds') return `~${values?.seconds} s`;
    if (key === 'files.etaMinutes') return `~${values?.minutes} m`;
    if (key === 'files.etaMinutesSeconds') return `~${values?.minutes} m ${values?.seconds} s`;
    return values?.name ? `${key}:${values.name}` : key;
  },
}) }));
jest.mock('../src/theme', () => ({ useTheme: () => ({ colors: { canvas: '#101218' } }), colorWithAlpha: () => '#000' }));
jest.mock('../src/components/GlassSurface', () => ({
  GlassOverlayHost: ({ children, overlays }: { children: ReactNode; overlays?: ReactNode }) =>
    jest.requireActual<typeof import('react')>('react').createElement('GlassOverlayHost', null, children, overlays),
  GlassSurface: 'GlassSurface',
  useAppGlassEnabled: () => mockAppGlassEnabled,
}));
jest.mock('../src/components/app-ui', () => ({ hapticPress: (callback: () => unknown) => callback }));
jest.mock('../src/components/ui/button', () => ({ Button: 'Button' }));
jest.mock('../src/components/ui/text', () => ({ Text: 'Text' }));
jest.mock('../src/components/ui/icon', () => ({ Icon: 'Icon' }));
jest.mock('../src/components/ui/switch', () => ({ Switch: 'Switch' }));
jest.mock('../src/components/CodePreview', () => ({ CodeEditor: 'CodeEditor', CodePreview: 'CodePreview' }));
jest.mock('../src/components/ConfirmationPopup', () => ({ ConfirmationPopup: 'ConfirmationPopup' }));
jest.mock('../src/components/MarkdownPreview', () => ({ MarkdownPreview: 'MarkdownPreview' }));
jest.mock('../src/components/MermaidPreview', () => ({ MermaidPreview: 'MermaidPreview' }));
jest.mock('../src/components/RemoteGitDiffPreview', () => ({ RemoteGitDiffPreview: 'RemoteGitDiffPreview' }));
jest.mock('../src/components/RemoteAudioPreview', () => ({ RemoteAudioPreview: 'RemoteAudioPreview' }));
jest.mock('../src/components/RemoteTextPreview', () => ({ RemoteTextPreview: 'RemoteTextPreview' }));
jest.mock('../src/components/PagedRemoteTextPreview', () => ({ PagedRemoteTextPreview: 'PagedRemoteTextPreview' }));
jest.mock('../src/components/RemoteVideoPreview', () => ({ RemoteVideoPreview: 'RemoteVideoPreview' }));
jest.mock('../src/components/SvgPreview', () => ({ SvgPreview: 'SvgPreview' }));
jest.mock('../src/components/ZoomableImagePreview', () => ({ ZoomableImagePreview: 'ZoomableImagePreview' }));
jest.mock('../src/services/appStorage', () => ({ appStorage: { getItem: jest.fn().mockResolvedValue(null), setItem: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../src/services/downloadExecution', () => ({ downloadExecution: {
  downloadCancellations: jest.fn().mockResolvedValue([]), acknowledgeDownloadCancellation: jest.fn().mockResolvedValue(undefined),
  beginDownloadExecution: jest.fn().mockResolvedValue(undefined), updateDownloadExecution: jest.fn(), bindDownloadTransfer: jest.fn(),
  endDownloadExecution: jest.fn().mockResolvedValue(undefined), releaseDownloadDestination: jest.fn().mockResolvedValue(undefined),
} }));
jest.mock('expo-file-system', () => ({ Directory: class { uri = ""; }, File: class { uri = ""; } }));
jest.mock('../src/services/remoteDownloads', () => ({
  ...jest.requireActual<typeof import('../src/services/remoteDownloads')>('../src/services/remoteDownloads'),
  ...jest.requireActual('../test-support/mockRemoteDownloads'),
}));
jest.mock('../src/services/remoteFileTransfer', () => ({ cacheRemoteFile: jest.fn(), saveDownloadedEntry: jest.fn() }));
jest.mock('../src/services/savedRemoteDestination', () => ({ revealSavedRemoteDestination: jest.fn() }));
jest.mock('../src/services/backgroundOperations', () => ({
  bestEffortCleanup: jest.fn(),
  reportBackgroundFailure: jest.fn((promise: Promise<unknown>) => {
    jest.requireActual<typeof import('../src/services/backgroundOperations')>('../src/services/backgroundOperations')
      .bestEffortCleanup(promise);
  }),
}));
jest.mock('../src/services/operationalDiagnostics', () => ({
  operationalErrorDetails: (error: unknown) => ({ message: String(error) }),
  recordOperationalDiagnostic: jest.fn(),
}));
jest.mock('../src/services/remoteGitPreferences', () => ({
  loadRemoteGitMode: jest.fn(), loadRemoteGitCollapsedPaths: jest.fn(),
  saveRemoteGitMode: jest.fn(), saveRemoteGitCollapsedPaths: jest.fn(),
}));
jest.mock('../src/services/gitReviewState', () => ({
  gitReviewKey: jest.fn(), loadGitReviewState: jest.fn(), rememberGitReviewState: jest.fn(),
}));
jest.mock('../src/hooks/useRemoteFileViewPreferences', () => ({ useRemoteFileViewPreferences: jest.fn() }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function listing(path: string): RuntimeRemoteDirectoryListing {
  return { path, entries: [{ name: 'child', path: `${path}/child`, kind: 'directory', size: 0 }] };
}

const repository: RuntimeGitRepository = { root: '/repo', hasHead: true };
const COMMIT_TIME = '2026-11-10T12:34:00Z';
const changes: RuntimeGitStatusEntry[] = [{
  path: 'src/file.ts', absolutePath: '/repo/src/file.ts', originalPath: null,
  indexStatus: ' ', worktreeStatus: 'M',
}];
let tree: ReactTestRenderer;
let mockAppGlassEnabled = false;
let native: {
  runtimeId: string;
  runtimeIncarnation: number;
  status: jest.Mock;
  listDirectory: jest.Mock;
  cachedDirectory: jest.Mock;
  statRemotePath: jest.Mock;
  startRemoteFilePreview: jest.Mock;
  stopPreview: jest.Mock;
  removeRemotePath: jest.Mock;
  renameRemotePath: jest.Mock;
  discoverGitRepository: jest.Mock;
  gitStatus: jest.Mock;
  gitSummary: jest.Mock;
  gitCommitFiles: jest.Mock;
  gitDiff: jest.Mock;
};
let client: HerdrClient;
let props: React.ComponentProps<typeof RemoteFileManager>;
const button = (label: string) => tree.root.findAllByType(Button).find(node => node.props.accessibilityLabel === label)!;
const hasButton = (label: string) => Boolean(button(label));
const text = () => JSON.stringify(tree.toJSON());
async function mount() {
  await act(async () => { tree = create(<RemoteFileManager {...props} />); });
}
async function navigate(path: string) {
  await act(async () => { await button('files.openDirectory:child').props.onPress(); });
  expect(native.listDirectory).toHaveBeenLastCalledWith(path);
}

beforeEach(() => {
  jest.requireMock('../src/services/remoteDownloads').resetRemoteDownloads();
  jest.clearAllMocks();
  mockAppGlassEnabled = false;
  jest.mocked(cacheRemoteFile).mockReset();
  jest.mocked(WebBrowser.openBrowserAsync).mockReset();
  jest.mocked(loadRemoteGitMode).mockResolvedValue(false);
  jest.mocked(loadRemoteGitCollapsedPaths).mockResolvedValue([]);
  jest.mocked(saveRemoteGitCollapsedPaths).mockResolvedValue(undefined);
  jest.mocked(saveRemoteGitMode).mockReset().mockResolvedValue(undefined);
  jest.mocked(useRemoteFileViewPreferences).mockReturnValue({
    showHiddenFiles: true, sortField: 'name', sortDirection: 'ascending',
    setShowHiddenFiles: jest.fn(), selectSortField: jest.fn(),
  });
  native = {
    runtimeId: 'host',
    runtimeIncarnation: 1,
    status: jest.fn(() => ({ state: 'connected', generation: 1n })),
    listDirectory: jest.fn(async (path: string) => listing(path)),
    cachedDirectory: jest.fn().mockReturnValue(null),
    statRemotePath: jest.fn(),
    startRemoteFilePreview: jest.fn().mockResolvedValue({ id: 'file-preview', url: 'http://localhost/audio' }),
    stopPreview: jest.fn().mockResolvedValue(undefined),
    removeRemotePath: jest.fn().mockResolvedValue(undefined),
    renameRemotePath: jest.fn().mockResolvedValue(undefined),
    discoverGitRepository: jest.fn().mockResolvedValue(null),
    gitStatus: jest.fn().mockResolvedValue(changes),
    gitSummary: jest.fn().mockResolvedValue({ branch: 'main', commits: [] }),
    gitCommitFiles: jest.fn().mockResolvedValue([]),
    gitDiff: jest.fn().mockResolvedValue({ kind: 'empty', rows: [], additions: 0, deletions: 0, hunkRows: [], truncated: false, revision: 'test' }),
  };
  client = { native, activeNative: native } as unknown as HerdrClient;
  props = { visible: true, client, hostId: native.runtimeId, initialPath: '/repo', onPathChange: jest.fn(), onClose: jest.fn() };
});
afterEach(() => { act(() => tree?.unmount()); jest.restoreAllMocks(); });

async function flushGitQueries() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

it('edge back preserves a dirty editor until discard is confirmed, then returns to the directory before closing', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'file.ts', path: '/repo/file.ts', kind: 'file', size: 100 };
  native.listDirectory.mockResolvedValue({ path: '/repo', entries: [entry] });
  jest.mocked(cacheRemoteFile).mockResolvedValue({
    file: { text: jest.fn().mockResolvedValue('original') },
    uri: 'file:///cache/source', nativePath: '/cache/source', dispose: jest.fn(),
  } as unknown as Awaited<ReturnType<typeof cacheRemoteFile>>);
  await mount();
  await act(async () => { button('files.openFile:file.ts').props.onPress(); });
  await act(async () => { button('files.edit').props.onPress(); });
  const editor = () => tree.root.find(node => String(node.type) === 'CodeEditor');
  act(() => { editor().props.onChangeText('unsaved draft'); });
  const edge = () => tree.root.findByType(EdgeBackGesture);
  const discard = () => tree.root.findAllByType(ConfirmationPopup).find(node => node.props.visible)!;
  act(() => { edge().props.onBack(); });
  expect(edge().props.enabled).toBe(false);
  expect(discard().props.title).toBe('files.discardTitle');
  expect(editor().props.value).toBe('unsaved draft');
  act(() => { discard().props.onCancel(); });
  expect(edge().props.enabled).toBe(true);
  expect(editor().props.value).toBe('unsaved draft');
  act(() => { edge().props.onBack(); });
  act(() => { discard().props.onConfirm(); });
  expect(hasButton('files.openFile:file.ts')).toBe(true);
  expect(props.onClose).not.toHaveBeenCalled();
  act(() => { edge().props.onBack(); });
  expect(props.onClose).toHaveBeenCalledTimes(1);
});

describe('linked remote file history', () => {
  function prepareFiles() {
    const a: RuntimeRemoteFileEntry = { name: 'a.md', path: '/repo/a.md', kind: 'file', size: 100 };
    const b: RuntimeRemoteFileEntry = { name: 'b.md', path: '/repo/docs/b.md', kind: 'file', size: 100 };
    const clip: RuntimeRemoteFileEntry = { name: 'clip.mp4', path: '/repo/docs/clip.mp4', kind: 'file', size: 100 };
    const pdf: RuntimeRemoteFileEntry = { name: 'paper.pdf', path: '/repo/docs/paper.pdf', kind: 'file', size: 100 };
    const entries = [a, b, clip, pdf];
    const reads: { path: string; dispose: jest.Mock }[] = [];
    const cached = (path: string) => {
      const dispose = jest.fn();
      reads.push({ path, dispose });
      return {
        file: { text: jest.fn().mockResolvedValue(path) },
        uri: `file:///cache${path}`, nativePath: `/cache${path}`, dispose,
      } as unknown as Awaited<ReturnType<typeof cacheRemoteFile>>;
    };
    native.listDirectory.mockImplementation(async (path: string) => ({
      path,
      entries: entries.filter(entry => entry.path.slice(0, entry.path.lastIndexOf('/')) === path),
    }));
    native.statRemotePath.mockImplementation(async (path: string) => {
      const entry = entries.find(item => item.path === path);
      if (!entry) throw new Error(`Missing file: ${path}`);
      return entry;
    });
    jest.mocked(cacheRemoteFile).mockImplementation(async (_client, path) => cached(path));
    props.initialFilePath = a.path;
    props.onFileChange = jest.fn();
    return { a, b, clip, pdf, reads, cached };
  }

  const markdown = () => tree.root.find(node => String(node.type) === 'MarkdownPreview');
  async function openLink(path: string) {
    await act(async () => { await markdown().props.onOpenRemotePath(path); });
  }
  const back = (action: 'header' | 'android' | 'edge') => {
    if (action === 'header') button(hasButton('files.backToPreviousFile') ? 'files.backToPreviousFile' : 'files.backToDirectory').props.onPress();
    else if (action === 'android') tree.root.findByType(Modal).props.onRequestClose();
    else tree.root.findByType(EdgeBackGesture).props.onBack();
  };

  it.each(['header', 'android', 'edge'] as const)('uses %s Back to return through linked files before the directory, releasing inactive resources', async action => {
    const { a, b, clip, reads } = prepareFiles();
    await mount();
    expect(markdown().props.remotePath).toBe(a.path);
    await openLink(b.path);
    expect(markdown().props.remotePath).toBe(b.path);
    expect(reads[0].dispose).toHaveBeenCalledTimes(1);
    await openLink(clip.path);
    expect(tree.root.find(node => String(node.type) === 'RemoteVideoPreview').props.filename).toBe(clip.name);
    expect(reads[1].dispose).toHaveBeenCalledTimes(1);

    await act(async () => { back(action); });
    expect(markdown().props.remotePath).toBe(b.path);
    expect(native.stopPreview).toHaveBeenCalledWith('file-preview');
    expect(props.onPathChange).toHaveBeenLastCalledWith('/repo/docs');
    expect(props.onFileChange).toHaveBeenLastCalledWith(b.path);
    await act(async () => { back(action); });
    expect(markdown().props.remotePath).toBe(a.path);
    expect(props.onPathChange).toHaveBeenLastCalledWith('/repo');
    expect(props.onFileChange).toHaveBeenLastCalledWith(a.path);
    expect(hasButton('files.backToDirectory')).toBe(true);
    expect(hasButton('files.backToPreviousFile')).toBe(false);

    await act(async () => { back(action); });
    expect(hasButton('files.openFile:a.md')).toBe(true);
    expect(hasButton('files.openFile:b.md')).toBe(false);
    expect(props.onFileChange).toHaveBeenLastCalledWith(null);
    expect(props.onClose).not.toHaveBeenCalled();
    await act(async () => { tree.root.findByType(Modal).props.onRequestClose(); });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('retries a failed child read without inserting a duplicate parent in history', async () => {
    const { a, b } = prepareFiles();
    await mount();
    jest.mocked(cacheRemoteFile).mockRejectedValueOnce(new Error('read interrupted'));
    await openLink(b.path);
    expect(text()).toContain('read interrupted');
    const retry = tree.root.findAllByType(Button).find(node =>
      node.findAllByType(Text).some(child => child.props.children === 'files.retry'))!;
    await act(async () => { await retry.props.onPress(); });
    expect(markdown().props.remotePath).toBe(b.path);
    await act(async () => { back('header'); });
    expect(markdown().props.remotePath).toBe(a.path);
    await act(async () => { back('header'); });
    expect(hasButton('files.openFile:a.md')).toBe(true);
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('keeps the parent and its directory when a link cannot be resolved', async () => {
    const { a, b } = prepareFiles();
    await mount();
    await act(async () => {
      await expect(markdown().props.onOpenRemotePath('/missing/missing.md')).rejects.toThrow('Missing file');
    });
    expect(markdown().props.remotePath).toBe(a.path);
    expect(hasButton('files.backToPreviousFile')).toBe(false);
    await openLink(b.path);
    await act(async () => { back('header'); });
    expect(markdown().props.remotePath).toBe(a.path);
    await act(async () => { back('header'); });
    expect(hasButton('files.openFile:a.md')).toBe(true);
  });

  it.each(['dismiss', 'resume'] as const)('returns to the linking file after a PDF browser %s', async action => {
    const { a, pdf } = prepareFiles();
    jest.mocked(WebBrowser.openBrowserAsync).mockResolvedValue({
      type: action === 'dismiss' ? WebBrowser.WebBrowserResultType.DISMISS : WebBrowser.WebBrowserResultType.OPENED,
    });
    await mount();
    await openLink(pdf.path);
    expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith('http://localhost/audio');
    if (action === 'resume') {
      await act(async () => {
        const listeners = jest.mocked(AppState.addEventListener).mock.calls.map(call => call[1]);
        listeners.forEach(listener => { listener('background'); listener('active'); });
      });
    }
    expect(markdown().props.remotePath).toBe(a.path);
    expect(native.stopPreview).toHaveBeenCalledTimes(1);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(hasButton('files.backToPreviousFile')).toBe(false);
  });

  it('cancels a pending child read when Back restores its parent', async () => {
    const { a, b, cached } = prepareFiles();
    await mount();
    const pending = deferred<Awaited<ReturnType<typeof cacheRemoteFile>>>();
    jest.mocked(cacheRemoteFile).mockReturnValueOnce(pending.promise);
    let opening!: Promise<void>;
    await act(async () => { opening = markdown().props.onOpenRemotePath(b.path); });
    expect(hasButton('files.backToPreviousFile')).toBe(true);
    await act(async () => { back('android'); });
    expect(markdown().props.remotePath).toBe(a.path);
    const lateChild = cached(b.path);
    await act(async () => { pending.resolve(lateChild); await opening; });
    expect(lateChild.dispose).toHaveBeenCalledTimes(1);
    expect(markdown().props.remotePath).toBe(a.path);
    expect(props.onFileChange).toHaveBeenLastCalledWith(a.path);
    expect(hasButton('files.backToPreviousFile')).toBe(false);
  });

  it('does not stack a self-link or restore a destination whose metadata resolves after Back', async () => {
    const { a, b, clip } = prepareFiles();
    await mount();
    await openLink(a.path);
    expect(hasButton('files.backToPreviousFile')).toBe(false);
    await openLink(b.path);
    const pending = deferred<RuntimeRemoteFileEntry>();
    native.statRemotePath.mockReturnValueOnce(pending.promise);
    let opening!: Promise<void>;
    await act(async () => { opening = markdown().props.onOpenRemotePath(clip.path); });
    await act(async () => { back('edge'); });
    expect(markdown().props.remotePath).toBe(a.path);
    await act(async () => {
      pending.resolve(clip);
      await opening;
    });
    expect(markdown().props.remotePath).toBe(a.path);
    expect(native.startRemoteFilePreview).not.toHaveBeenCalled();
    expect(hasButton('files.backToPreviousFile')).toBe(false);
  });

  it('clears linked history when the whole viewer closes and reopens', async () => {
    const { b, reads } = prepareFiles();
    await mount();
    await openLink(b.path);
    await act(async () => { button('files.close').props.onPress(); });
    expect(reads.every(read => read.dispose.mock.calls.length === 1)).toBe(true);
    expect(props.onClose).toHaveBeenCalledTimes(1);
    await act(async () => { tree.update(<RemoteFileManager {...props} visible={false} />); });
    props.initialFilePath = b.path;
    props.initialPath = '/repo/docs';
    await act(async () => { tree.update(<RemoteFileManager {...props} />); });
    expect(markdown().props.remotePath).toBe(b.path);
    expect(hasButton('files.backToPreviousFile')).toBe(false);
    await act(async () => { back('edge'); });
    expect(hasButton('files.openFile:b.md')).toBe(true);
    expect(hasButton('files.openFile:a.md')).toBe(false);
  });

  it('keeps dirty child edits until discard is confirmed before returning to its parent', async () => {
    const { a, b } = prepareFiles();
    await mount();
    await openLink(b.path);
    await act(async () => { button('files.edit').props.onPress(); });
    const editor = () => tree.root.find(node => String(node.type) === 'CodeEditor');
    const discard = () => tree.root.findAllByType(ConfirmationPopup).find(node => node.props.visible)!;
    act(() => { editor().props.onChangeText('unsaved child'); });
    act(() => { back('edge'); });
    expect(discard().props.title).toBe('files.discardTitle');
    expect(editor().props.value).toBe('unsaved child');
    act(() => { discard().props.onCancel(); });
    expect(editor().props.value).toBe('unsaved child');
    act(() => { back('android'); });
    await act(async () => { discard().props.onConfirm(); });
    expect(markdown().props.remotePath).toBe(a.path);
    expect(hasButton('files.backToPreviousFile')).toBe(false);
    expect(props.onClose).not.toHaveBeenCalled();
  });
});

it('shows the branch and recent commits even for a clean working tree and refreshes them', async () => {
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  native.gitStatus.mockResolvedValue([]);
  native.gitSummary.mockResolvedValue({ branch: 'feature/review', commits: [{ id: 'a'.repeat(40), shortId: 'aaaaaaa', subject: 'Review history', author: 'Whip', committedAt: COMMIT_TIME }] });
  await mount();
  await flushGitQueries();
  expect(text()).toContain('feature/review');
  expect(text()).toContain('Review history');
  const timestamp = tree.root.findAllByType(Text).find(node => typeof node.props.children === 'string' && node.props.children.includes('2026'));
  expect(timestamp?.props.children).toMatch(/\d{1,2}:\d{2}/);
  expect(text()).toContain('files.gitClean');
  native.gitSummary.mockResolvedValue({ branch: 'main', commits: [] });
  await act(async () => { await button('files.refresh').props.onPress(); });
  await flushGitQueries();
  expect(text()).not.toContain('feature/review');
  expect(text()).toContain('main');
  expect(text()).toContain('files.gitNoCommits');
});

it('loads three recent commits at a time and hides Load more at the end of history', async () => {
  const commits = Array.from({ length: 8 }, (_, index) => ({
    id: index.toString(16).padStart(40, '0'), shortId: `commit${index}`, subject: `Change ${index}`, author: 'Whip', committedAt: COMMIT_TIME,
  }));
  const firstCursor = { head: commits[0].id, skip: 3 };
  const secondCursor = { head: commits[0].id, skip: 6 };
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  native.gitSummary
    .mockResolvedValueOnce({ branch: 'main', commits: commits.slice(0, 3), next: firstCursor })
    .mockResolvedValueOnce({ branch: 'main', commits: commits.slice(3, 6), next: secondCursor })
    .mockResolvedValueOnce({ branch: 'main', commits: commits.slice(6) });
  const commitButtons = () => tree.root.findAllByType(Button).filter(node => node.props.accessibilityLabel === 'files.gitOpenCommit');
  await mount();
  await flushGitQueries();
  expect(commitButtons()).toHaveLength(3);
  expect(native.gitSummary).toHaveBeenLastCalledWith(repository.root, undefined);
  await act(async () => { button('files.gitLoadMore').props.onPress(); });
  await flushGitQueries();
  expect(commitButtons()).toHaveLength(6);
  expect(native.gitSummary).toHaveBeenLastCalledWith(repository.root, firstCursor);
  await act(async () => { button('files.gitLoadMore').props.onPress(); });
  await flushGitQueries();
  expect(commitButtons()).toHaveLength(8);
  expect(native.gitSummary).toHaveBeenLastCalledWith(repository.root, secondCursor);
  expect(hasButton('files.gitLoadMore')).toBe(false);
});

it('preserves loaded commits when loading more fails and retries the same page', async () => {
  const commit = (id: number) => ({ id: id.toString(16).padStart(40, '0'), shortId: `commit${id}`, subject: `Change ${id}`, author: 'Whip', committedAt: COMMIT_TIME });
  const cursor = { head: commit(1).id, skip: 3 };
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  native.gitSummary
    .mockResolvedValueOnce({ branch: 'main', commits: [commit(1), commit(2), commit(3)], next: cursor })
    .mockRejectedValueOnce(new Error('history unavailable'))
    .mockResolvedValueOnce({ branch: 'main', commits: [commit(4), commit(5), commit(6)] });
  await mount();
  await flushGitQueries();
  await act(async () => { button('files.gitLoadMore').props.onPress(); });
  await flushGitQueries();
  expect(text()).toContain('Change 1');
  expect(text()).toContain('files.gitHistoryFailed');
  await act(async () => { button('files.retry').props.onPress(); });
  await flushGitQueries();
  expect(text()).toContain('Change 6');
  expect(native.gitSummary).toHaveBeenLastCalledWith(repository.root, cursor);
  expect(hasButton('files.gitLoadMore')).toBe(false);
});

it('opens commit files in the diff viewer with context controls and preserves the commit during refresh', async () => {
  const commit = { id: 'a'.repeat(40), shortId: 'aaaaaaa', subject: 'Remove old file', author: 'Whip', committedAt: COMMIT_TIME };
  const deleted = { ...changes[0], path: 'gone.ts', absolutePath: '/repo/gone.ts', indexStatus: 'D', worktreeStatus: ' ' };
  const added = { ...deleted, path: 'other.ts', absolutePath: '/repo/other.ts', indexStatus: 'A' };
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  jest.mocked(loadGitReviewState).mockResolvedValue({ context: 'compact', expansions: [], anchor: null });
  native.gitSummary.mockResolvedValue({ branch: 'main', commits: [commit] });
  native.gitCommitFiles.mockResolvedValue([deleted, added]);
  await mount();
  await flushGitQueries();
  await act(async () => { button('files.gitOpenCommit').props.onPress(); });
  await flushGitQueries();
  expect(native.gitCommitFiles).toHaveBeenCalledWith(repository.root, commit.id);
  expect(text()).toContain('gone.ts');
  expect(native.gitDiff).toHaveBeenLastCalledWith(repository, deleted, 'compact', [], commit.id);
  const viewer = () => tree.root.find(node => String(node.type) === 'RemoteGitDiffPreview');
  expect(viewer().props.onOpenFile).toBeNull();
  await act(async () => { await viewer().props.onLoadContext('full', []); });
  expect(native.gitDiff).toHaveBeenLastCalledWith(repository, deleted, 'full', [], commit.id);
  await act(async () => { await button('files.gitNextFile').props.onPress(); });
  expect(native.gitDiff).toHaveBeenLastCalledWith(repository, added, 'compact', [], commit.id);
  await act(async () => { await button('files.gitPreviousFile').props.onPress(); });
  expect(native.gitDiff).toHaveBeenLastCalledWith(repository, deleted, 'compact', [], commit.id);
  const diff = viewer().props.diff;
  await act(async () => { viewer().props.onRefresh(); });
  await flushGitQueries();
  expect(viewer().props.diff).toBe(diff);
  expect(text()).toContain(commit.subject);
  const directoryLoads = native.listDirectory.mock.calls.length;
  await act(async () => { button('files.backToDirectory').props.onPress(); });
  expect(text()).toContain('gone.ts');
  expect(native.listDirectory).toHaveBeenCalledTimes(directoryLoads);
  await act(async () => { button('files.gitWorkingTree').props.onPress(); });
  expect(text()).toContain('file.ts');
  expect(text()).not.toContain('gone.ts');
});

it('keeps file diffs usable when history fails and supports retrying history', async () => {
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  native.gitSummary.mockRejectedValue(new Error('history unavailable'));
  await mount();
  await flushGitQueries();
  expect(text()).toContain('files.gitHistoryFailed');
  expect(hasButton('files.gitOpenChange')).toBe(true);
  native.gitSummary.mockResolvedValue({ branch: 'recovered', commits: [] });
  await act(async () => { button('files.retry').props.onPress(); });
  await flushGitQueries();
  expect(text()).toContain('recovered');
});

it('opens a 10 MiB text file without starting a full-file download or enabling editing', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'notes', path: '/repo/notes', kind: 'file', size: 10 * 1024 * 1024 };
  native.listDirectory.mockResolvedValueOnce({ path: '/repo', entries: [entry] });
  await mount();
  await act(async () => { button('files.openFile:notes').props.onPress(); });
  const preview = tree.root.find(node => String(node.type) === 'PagedRemoteTextPreview');
  expect(preview.props.progressIdentity.remotePath).toBe(entry.path);
  expect(cacheRemoteFile).not.toHaveBeenCalled();
  expect(hasButton('files.edit')).toBe(false);
});

it.each(['close', 'back'] as const)('remembers the open file on %s and releases its preview resources', async action => {
  const entry: RuntimeRemoteFileEntry = { name: 'clip.mp4', path: '/repo/clip.mp4', kind: 'file', size: 100 };
  native.listDirectory.mockResolvedValue({ path: '/repo', entries: [entry] });
  props.onFileChange = jest.fn();
  await mount();
  await act(async () => { button('files.openFile:clip.mp4').props.onPress(); });
  expect(props.onFileChange).toHaveBeenLastCalledWith(entry.path);
  jest.mocked(props.onFileChange).mockClear();

  await act(async () => { button(action === 'close' ? 'files.close' : 'files.backToDirectory').props.onPress(); });
  expect(native.stopPreview).toHaveBeenCalledWith('file-preview');
  if (action === 'close') {
    expect(props.onFileChange).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledTimes(1);
  } else {
    expect(props.onFileChange).toHaveBeenCalledWith(null);
    expect(props.onClose).not.toHaveBeenCalled();
  }
});

it('shows file loading through metadata and content reads, then loads the parent only on Back', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'main.rs', path: '/repo/src/main.rs', kind: 'file', size: 100 };
  const metadata = deferred<RuntimeRemoteFileEntry>();
  const content = deferred<Awaited<ReturnType<typeof cacheRemoteFile>>>();
  const dispose = jest.fn();
  native.statRemotePath.mockReturnValue(metadata.promise);
  jest.mocked(cacheRemoteFile).mockReturnValue(content.promise);
  props.initialPath = '/repo/src';
  props.initialFilePath = entry.path;
  props.initialLine = 42;
  await mount();
  expect(native.statRemotePath).toHaveBeenCalledWith(entry.path);
  expect(text()).toContain('files.opening');
  expect(text()).not.toContain('files.loading');
  expect(text()).not.toContain('files.previewUnavailable');
  expect(native.listDirectory).not.toHaveBeenCalled();
  expect(native.discoverGitRepository).not.toHaveBeenCalled();
  expect(cacheRemoteFile).not.toHaveBeenCalled();

  await act(async () => { metadata.resolve(entry); });
  expect(cacheRemoteFile).toHaveBeenCalledWith(client, entry.path, { utf8: false });
  expect(text()).toContain('files.opening');
  expect(text()).not.toContain('files.loading');
  await act(async () => {
    content.resolve({
      file: { text: jest.fn().mockResolvedValue('fn main() {}') },
      uri: 'file:///cache/main.rs', nativePath: '/cache/main.rs', dispose,
    } as unknown as Awaited<ReturnType<typeof cacheRemoteFile>>);
  });
  const preview = tree.root.find(node => String(node.type) === 'CodePreview');
  expect(preview.props.content).toBe('fn main() {}');
  expect(preview.props.initialLine).toBe(42);
  expect(text()).not.toContain('files.opening');
  expect(native.listDirectory).not.toHaveBeenCalled();
  expect(native.discoverGitRepository).not.toHaveBeenCalled();
  expect(native.gitStatus).not.toHaveBeenCalled();

  await act(async () => { button('files.backToDirectory').props.onPress(); });
  expect(native.listDirectory).toHaveBeenCalledTimes(1);
  expect(native.listDirectory).toHaveBeenCalledWith('/repo/src');
  expect(hasButton('files.openDirectory:child')).toBe(true);
  expect(props.onPathChange).toHaveBeenLastCalledWith('/repo/src');
  expect(dispose).toHaveBeenCalledTimes(1);
});

it.each((['back', 'close', 'replacement', 'reconnect'] as const).flatMap(action =>
  (['success', 'failure'] as const).map(outcome => ({ action, outcome })),
))('ignores file metadata $outcome after $action', async ({ action, outcome }) => {
  const entry: RuntimeRemoteFileEntry = { name: 'old.mp4', path: '/repo/old.mp4', kind: 'file', size: 100 };
  const replacement: RuntimeRemoteFileEntry = { name: 'next.txt', path: '/other/next.txt', kind: 'file', size: 10 * 1024 * 1024 };
  const pending = deferred<RuntimeRemoteFileEntry>();
  native.statRemotePath.mockReturnValueOnce(pending.promise).mockResolvedValue(replacement);
  props.initialFilePath = entry.path;
  props.onFileChange = jest.fn();
  await mount();
  await act(async () => {
    if (action === 'back') button('files.backToDirectory').props.onPress();
    if (action === 'close') button('files.close').props.onPress();
    if (action === 'replacement') tree.update(<RemoteFileManager {...props} initialPath="/other" initialFilePath={replacement.path} />);
    if (action === 'reconnect') native.status.mockReturnValue({ state: 'connected', generation: 2n });
  });
  const visibleBefore = text();
  const fileChangesBefore = jest.mocked(props.onFileChange).mock.calls.length;
  await act(async () => {
    if (outcome === 'success') pending.resolve(entry);
    else pending.reject(new Error('stale metadata failure'));
  });
  expect(text()).toBe(visibleBefore);
  expect(jest.mocked(props.onFileChange).mock.calls).toHaveLength(fileChangesBefore);
  expect(native.startRemoteFilePreview).not.toHaveBeenCalled();
  expect(cacheRemoteFile).not.toHaveBeenCalled();
  expect(text()).not.toContain('stale metadata failure');
  if (action === 'replacement') {
    expect(tree.root.find(node => String(node.type) === 'PagedRemoteTextPreview').props.progressIdentity.remotePath).toBe(replacement.path);
  }
});

it('loads an empty parent directory after returning from a directly opened PDF', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'report.pdf', path: '/repo/report.pdf', kind: 'file', size: 100 };
  const browser = deferred<Awaited<ReturnType<typeof WebBrowser.openBrowserAsync>>>();
  native.statRemotePath.mockResolvedValue(entry);
  native.listDirectory.mockResolvedValue({ path: '/repo', entries: [] });
  jest.mocked(WebBrowser.openBrowserAsync).mockReturnValue(browser.promise);
  props.initialFilePath = entry.path;
  await mount();
  expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith('http://localhost/audio');
  expect(native.listDirectory).not.toHaveBeenCalled();
  await act(async () => { browser.resolve({ type: WebBrowser.WebBrowserResultType.DISMISS }); });
  expect(native.listDirectory).toHaveBeenCalledTimes(1);
  expect(native.listDirectory).toHaveBeenCalledWith('/repo');
  expect(native.stopPreview).toHaveBeenCalledWith('file-preview');
  expect(hasButton('files.backToDirectory')).toBe(false);
  expect(text()).not.toContain('files.opening');
  expect(text()).not.toContain('files.loading');
  expect(props.onPathChange).toHaveBeenLastCalledWith('/repo');
});

it('releases a streamed file preview that finishes after the host reconnects', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'clip.mp4', path: '/repo/clip.mp4', kind: 'file', size: 100 };
  const pending = deferred<{ id: string; url: string }>();
  native.statRemotePath.mockResolvedValue(entry);
  native.startRemoteFilePreview.mockReturnValue(pending.promise);
  props.initialFilePath = entry.path;
  await mount();
  expect(native.startRemoteFilePreview).toHaveBeenCalledWith(entry.path);
  expect(text()).toContain('files.opening');
  native.status.mockReturnValue({ state: 'connected', generation: 2n });
  await act(async () => { pending.resolve({ id: 'stale-preview', url: 'http://localhost/stale' }); });
  expect(native.stopPreview).toHaveBeenCalledWith('stale-preview');
  expect(tree.root.findAll(node => String(node.type) === 'RemoteVideoPreview')).toHaveLength(0);
  expect(native.listDirectory).not.toHaveBeenCalled();
});

it('shares an image opened by filename with its chat owner and releases only its own lease', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'photo.png', path: '/repo/photo.png', kind: 'file', size: 100, modifiedAt: 1 };
  const dispose = jest.fn();
  jest.mocked(cacheRemoteFile).mockResolvedValue({
    file: new File('file:///cache/photo.png'),
    uri: 'file:///cache/photo.png', nativePath: '/cache/photo.png', dispose,
  });
  native.statRemotePath.mockResolvedValue(entry);
  native.listDirectory.mockResolvedValue({ path: '/repo', entries: [entry] });
  const chatImage = await acquireRemoteImage(client, entry.path);
  props.initialFilePath = entry.path;

  await mount();
  expect(tree.root.find(node => String(node.type) === 'ZoomableImagePreview').props.uri).toBe(chatImage.uri);
  expect(cacheRemoteFile).toHaveBeenCalledTimes(1);
  expect(native.statRemotePath).toHaveBeenCalledTimes(3);
  expect(native.listDirectory).not.toHaveBeenCalled();
  await act(async () => { button('files.close').props.onPress(); });
  expect(dispose).not.toHaveBeenCalled();
  chatImage.dispose();
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('releases a shared image acquired after the file preview closes without deleting another owner’s file', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'photo.png', path: '/repo/photo.png', kind: 'file', size: 100, modifiedAt: 1 };
  const pending = deferred<Awaited<ReturnType<typeof cacheRemoteFile>>>();
  const dispose = jest.fn();
  jest.mocked(cacheRemoteFile).mockReturnValue(pending.promise);
  native.statRemotePath.mockResolvedValue(entry);
  native.listDirectory.mockResolvedValue({ path: '/repo', entries: [entry] });
  const chatImage = acquireRemoteImage(client, entry.path);
  props.initialFilePath = entry.path;

  await mount();
  expect(cacheRemoteFile).toHaveBeenCalledTimes(1);
  await act(async () => { button('files.close').props.onPress(); });
  await act(async () => {
    pending.resolve({
      file: new File('file:///cache/photo.png'),
      uri: 'file:///cache/photo.png', nativePath: '/cache/photo.png', dispose,
    });
  });
  expect(tree.root.findAll(node => String(node.type) === 'ZoomableImagePreview')).toHaveLength(0);
  expect(dispose).not.toHaveBeenCalled();
  (await chatImage).dispose();
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('rejects an image that grew past the preview limit after the initial metadata read', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'photo.png', path: '/repo/photo.png', kind: 'file', size: 100 };
  native.statRemotePath.mockResolvedValueOnce(entry).mockResolvedValue({ ...entry, size: 21 * 1024 * 1024 });
  props.initialFilePath = entry.path;

  await mount();
  expect(native.statRemotePath).toHaveBeenCalledWith(entry.path);
  expect(native.listDirectory).not.toHaveBeenCalled();
  expect(cacheRemoteFile).not.toHaveBeenCalled();
  expect(tree.root.findAll(node => String(node.type) === 'ZoomableImagePreview')).toHaveLength(0);
});

it.each([undefined, 42])('opens a large file directly with target line %s using its real metadata', async initialLine => {
  const entry: RuntimeRemoteFileEntry = { name: 'notes', path: '/repo/notes', kind: 'file', size: 10 * 1024 * 1024 };
  native.statRemotePath.mockResolvedValue(entry);
  props.initialFilePath = entry.path;
  props.initialLine = initialLine;
  props.onFileChange = jest.fn();
  await mount();
  const preview = tree.root.find(node => String(node.type) === 'PagedRemoteTextPreview');
  expect(preview.props.progressIdentity.remotePath).toBe(entry.path);
  expect(preview.props.progressIdentity.fileSize).toBe(entry.size);
  expect(preview.props.initialLine).toBe(initialLine);
  expect(props.onFileChange).toHaveBeenLastCalledWith(entry.path);
  expect(cacheRemoteFile).not.toHaveBeenCalled();
  expect(native.listDirectory).not.toHaveBeenCalled();
  expect(native.discoverGitRepository).not.toHaveBeenCalled();
});

it('forgets a missing remembered file and loads its parent only when going back', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'notes', path: '/repo/notes', kind: 'file', size: 10 * 1024 * 1024 };
  native.statRemotePath.mockResolvedValueOnce(entry);
  props.initialFilePath = entry.path;
  props.onFileChange = jest.fn();
  await mount();
  expect(props.onFileChange).toHaveBeenLastCalledWith(entry.path);
  act(() => { tree.unmount(); });
  native.statRemotePath.mockRejectedValue(new Error('SFTP: No such file'));
  await mount();
  expect(props.onFileChange).toHaveBeenLastCalledWith(null);
  expect(text()).toContain('SFTP: No such file');
  expect(text()).toContain('files.openFailed');
  expect(text()).not.toContain('files.listFailed');
  expect(native.listDirectory).not.toHaveBeenCalled();
  await act(async () => { await button('files.backToDirectory').props.onPress(); });
  expect(native.listDirectory).toHaveBeenCalledWith('/repo');
  expect(hasButton('files.openDirectory:child')).toBe(true);
});

it('retries a failed file metadata lookup without listing its parent', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'notes', path: '/repo/notes', kind: 'file', size: 10 * 1024 * 1024 };
  native.statRemotePath.mockRejectedValueOnce(new Error('SFTP unavailable')).mockResolvedValue(entry);
  props.initialFilePath = entry.path;
  await mount();
  expect(text()).toContain('files.openFailed');
  const retry = tree.root.findAllByType(Button).find(node => node.findAllByType(Text).some(label => label.props.children === 'files.retry'))!;
  await act(async () => { await retry.props.onPress(); });
  expect(native.statRemotePath).toHaveBeenCalledTimes(2);
  expect(tree.root.find(node => String(node.type) === 'PagedRemoteTextPreview').props.progressIdentity.remotePath).toBe(entry.path);
  expect(text()).not.toContain('SFTP unavailable');
  expect(native.listDirectory).not.toHaveBeenCalled();
});

it('opens an extensionless UTF-8 file as editable plain text', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'notes', path: '/repo/notes', kind: 'file', size: 100 };
  const content = 'Notes\n日本語 😀';
  native.listDirectory.mockResolvedValueOnce({ path: '/repo', entries: [entry] });
  jest.mocked(cacheRemoteFile).mockResolvedValue({
    file: { text: jest.fn().mockResolvedValue(content) },
    uri: 'file:///cache/notes', nativePath: '/cache/notes', dispose: jest.fn(),
  } as unknown as Awaited<ReturnType<typeof cacheRemoteFile>>);
  await mount();
  await act(async () => { button('files.openFile:notes').props.onPress(); });
  expect(cacheRemoteFile).toHaveBeenCalledWith(client, entry.path, { utf8: true });
  const preview = tree.root.find(node => String(node.type) === 'RemoteTextPreview');
  expect(preview.props.content).toBe(content);
  expect(button('files.edit').props.disabled).toBe(false);
});

it('hands HTML files to the in-app browser without downloading or owning their preview', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'report.html', path: '/repo/report.html', kind: 'file', size: 100 };
  native.listDirectory.mockResolvedValue({ path: '/repo', entries: [entry] });
  props.onOpenHtmlPreview = jest.fn().mockResolvedValue(undefined);
  props.onFileChange = jest.fn();
  await mount();
  await act(async () => { await button('files.openFile:report.html').props.onPress(); });
  expect(props.onOpenHtmlPreview).toHaveBeenCalledWith(entry.path, expect.any(Function));
  expect(cacheRemoteFile).not.toHaveBeenCalled();
  expect(props.onClose).toHaveBeenCalledTimes(1);
  expect(props.onFileChange).toHaveBeenLastCalledWith(null);
  act(() => tree.unmount());
  expect(native.stopPreview).not.toHaveBeenCalled();
});

it('does not show a file preview while an HTML browser tab is starting', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'report.html', path: '/repo/report.html', kind: 'file', size: 100 };
  native.listDirectory.mockResolvedValue({ path: '/repo', entries: [entry] });
  let finish!: () => void;
  props.onOpenHtmlPreview = jest.fn(() => new Promise(resolve => { finish = resolve; }));
  await mount();
  await act(async () => { button('files.openFile:report.html').props.onPress(); });
  expect(hasButton('files.backToDirectory')).toBe(false);
  expect(text()).not.toContain('files.opening');
  expect(props.onClose).not.toHaveBeenCalled();
  await act(async () => { finish(); });
  expect(props.onClose).toHaveBeenCalledTimes(1);
});

it('keeps HTML browser startup failures visible and retryable', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'report.html', path: '/repo/report.html', kind: 'file', size: 100 };
  native.listDirectory.mockResolvedValue({ path: '/repo', entries: [entry] });
  props.onOpenHtmlPreview = jest.fn().mockRejectedValue(new Error('SSH disconnected'));
  await mount();
  await act(async () => { await button('files.openFile:report.html').props.onPress(); });
  expect(text()).toContain('SSH disconnected');
  expect(props.onClose).not.toHaveBeenCalled();
});

it('retries a failed direct HTML handoff from the file error without listing the parent', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'report.html', path: '/repo/report.html', kind: 'file', size: 100 };
  native.statRemotePath.mockResolvedValue(entry);
  props.initialFilePath = entry.path;
  props.onOpenHtmlPreview = jest.fn().mockRejectedValueOnce(new Error('SSH disconnected')).mockResolvedValue(undefined);
  await mount();
  expect(text()).toContain('files.openFailed');
  expect(text()).toContain('SSH disconnected');
  expect(text()).not.toContain('files.opening');
  expect(props.onClose).not.toHaveBeenCalled();
  const retry = tree.root.findAllByType(Button).find(node => node.findAllByType(Text).some(label => label.props.children === 'files.retry'))!;
  await act(async () => { await retry.props.onPress(); });
  expect(native.statRemotePath).toHaveBeenCalledTimes(2);
  expect(props.onOpenHtmlPreview).toHaveBeenCalledTimes(2);
  expect(props.onOpenHtmlPreview).toHaveBeenLastCalledWith(entry.path, expect.any(Function));
  expect(props.onClose).toHaveBeenCalledTimes(1);
  expect(native.listDirectory).not.toHaveBeenCalled();
  expect(cacheRemoteFile).not.toHaveBeenCalled();
});

it.each(['file.ts', 'notes.md'])('isolates %s code editing from the native app while keeping directory glass', async filename => {
  mockAppGlassEnabled = true;
  const entry: RuntimeRemoteFileEntry = { name: filename, path: `/repo/${filename}`, kind: 'file', size: 100 };
  native.listDirectory.mockResolvedValue({ path: '/repo', entries: [entry] });
  jest.mocked(cacheRemoteFile).mockResolvedValue({
    file: { text: jest.fn().mockResolvedValue('const value = 1;') },
    uri: 'file:///cache/source', nativePath: '/cache/source', dispose: jest.fn(),
  } as unknown as Awaited<ReturnType<typeof cacheRemoteFile>>);
  const surfaces = () => tree.root.findAll(node => String(node.type) === 'GlassSurface');
  const opaqueShell = () => tree.root.findAll(node => String(node.type) === 'View' && node.props.style?.backgroundColor === '#101218');
  await mount();
  expect(surfaces()).toHaveLength(1);
  await act(async () => { button(`files.openFile:${filename}`).props.onPress(); });
  if (filename.endsWith('.ts')) {
    expect(tree.root.find(node => String(node.type) === 'CodePreview')).toBeDefined();
    expect(surfaces()).toHaveLength(0);
    expect(opaqueShell()).toHaveLength(1);
  } else {
    expect(surfaces()).toHaveLength(1);
  }
  await act(async () => { button('files.edit').props.onPress(); });
  expect(tree.root.find(node => String(node.type) === 'CodeEditor')).toBeDefined();
  expect(surfaces()).toHaveLength(0);
  expect(opaqueShell()).toHaveLength(1);
  await act(async () => { button('files.cancelEdit').props.onPress(); });
  await act(async () => { button('files.backToDirectory').props.onPress(); });
  expect(surfaces()).toHaveLength(1);
  expect(opaqueShell()).toHaveLength(0);
});

it('shows invalid UTF-8 errors without displaying replacement text or an editor', async () => {
  const entry: RuntimeRemoteFileEntry = { name: 'notes', path: '/repo/notes', kind: 'file', size: 100 };
  native.listDirectory.mockResolvedValueOnce({ path: '/repo', entries: [entry] });
  jest.mocked(cacheRemoteFile).mockRejectedValue(new Error('remote file is not valid UTF-8 text'));
  await mount();
  await act(async () => { button('files.openFile:notes').props.onPress(); });
  expect(text()).toContain('remote file is not valid UTF-8 text');
  expect(tree.root.findAll(node => String(node.type) === 'RemoteTextPreview')).toHaveLength(0);
  expect(hasButton('files.edit')).toBe(false);
});

it('reuses a recently visited directory without network reads until the user refreshes', async () => {
  await mount();
  await navigate('/repo/child');
  await act(async () => { await button('files.parentDirectory').props.onPress(); });
  expect(tree.root.findByType(FlatList).props.data).toEqual(listing('/repo').entries);
  expect(native.listDirectory).toHaveBeenCalledTimes(2);
  expect(native.discoverGitRepository).toHaveBeenCalledTimes(2);
  const fresh = { path: '/repo', entries: [{ name: 'new', path: '/repo/new', kind: 'directory', size: 0 }] };
  native.listDirectory.mockResolvedValueOnce(fresh);
  await act(async () => { await button('files.refresh').props.onPress(); });
  expect(native.listDirectory).toHaveBeenCalledTimes(3);
  expect(tree.root.findByType(FlatList).props.data).toEqual(fresh.entries);
});

it.each([false, true])('caches the directory and Git state for one minute across reopening (Git mode %s)', async enabled => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
  native.discoverGitRepository.mockResolvedValue(enabled ? repository : null);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(enabled);
  await mount();
  await flushGitQueries();
  act(() => { tree.unmount(); });
  now.mockReturnValue(60_999);
  await mount();
  await flushGitQueries();
  expect(native.listDirectory).toHaveBeenCalledTimes(1);
  expect(native.discoverGitRepository).toHaveBeenCalledTimes(1);
  expect(native.gitStatus).toHaveBeenCalledTimes(enabled ? 1 : 0);
  expect(native.gitSummary).toHaveBeenCalledTimes(enabled ? 1 : 0);
  act(() => { tree.unmount(); });
  now.mockReturnValue(61_000);
  await mount();
  await flushGitQueries();
  expect(native.listDirectory).toHaveBeenCalledTimes(2);
  expect(native.discoverGitRepository).toHaveBeenCalledTimes(2);
  expect(native.gitStatus).toHaveBeenCalledTimes(enabled ? 2 : 0);
  expect(native.gitSummary).toHaveBeenCalledTimes(enabled ? 2 : 0);
});

it('finishes opening a directory before refreshing it when its agent completes during the first read', async () => {
  const pending = deferred<RuntimeRemoteDirectoryListing>();
  native.listDirectory.mockReturnValueOnce(pending.promise);
  await mount();
  const fresh = { path: '/repo', entries: [{ name: 'latest.txt', path: '/repo/latest.txt', kind: 'file', size: 10 }] };
  native.listDirectory.mockResolvedValueOnce(fresh);
  let refresh!: Promise<void>;
  await act(async () => {
    refresh = refreshRemoteFilesOnAgentDone(client,
      { agents: [{ pane_id: 'pane', cwd: '/repo' }], panes: [] } as unknown as HerdrSnapshot,
      [{ paneId: 'pane', previous: 'working', current: 'done', revision: 2 }]);
    pending.resolve(listing('/repo'));
    await refresh;
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  expect(tree.root.findByType(FlatList).props.data).toEqual(fresh.entries);
  expect(text()).not.toContain('files.listFailed');
});

it('updates an open directory view when its agent finishes', async () => {
  await mount();
  const fresh = { path: '/repo', entries: [{ name: 'latest.txt', path: '/repo/latest.txt', kind: 'file', size: 10 }] };
  native.listDirectory.mockResolvedValueOnce(fresh);
  await act(async () => {
    await refreshRemoteFilesOnAgentDone(client,
      { agents: [{ pane_id: 'pane', cwd: '/repo' }], panes: [] } as unknown as HerdrSnapshot,
      [{ paneId: 'pane', previous: 'working', current: 'done', revision: 2 }]);
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  expect(tree.root.findByType(FlatList).props.data).toEqual(fresh.entries);
});

it('keeps Git changes visible while completion refreshes them in the background', async () => {
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  await mount();
  await flushGitQueries();
  const pending = deferred<RuntimeGitStatusEntry[]>();
  native.gitStatus.mockReturnValueOnce(pending.promise);
  let refresh!: Promise<void>;
  await act(async () => {
    refresh = refreshRemoteFilesOnAgentDone(client,
      { agents: [{ pane_id: 'pane', cwd: '/repo' }], panes: [] } as unknown as HerdrSnapshot,
      [{ paneId: 'pane', previous: 'blocked', current: 'done', revision: 2 }]);
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  expect(hasButton('files.gitOpenChange')).toBe(true);
  expect(text()).not.toContain('files.gitLoading');
  await act(async () => {
    pending.resolve([{ ...changes[0], path: 'latest.ts', absolutePath: '/repo/latest.ts' }]);
    await refresh;
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  expect(text()).toContain('latest.ts');
});

it('shows stale directory entries immediately and replaces them after the cache expires', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
  await mount();
  await navigate('/repo/child');
  now.mockReturnValue(61_000);
  const cached = listing('/repo');
  native.cachedDirectory.mockImplementation(path => path === '/repo' ? cached : null);
  const refresh = deferred<RuntimeRemoteDirectoryListing>();
  native.listDirectory.mockReturnValueOnce(refresh.promise);
  await act(async () => { button('files.parentDirectory').props.onPress(); });
  expect(tree.root.findByType(FlatList).props.data).toEqual(cached.entries);
  expect(props.onPathChange).toHaveBeenLastCalledWith('/repo');
  expect(button('files.parentDirectory').props.disabled).toBe(false);
  expect(text()).not.toContain('files.loading');
  expect(native.listDirectory).toHaveBeenLastCalledWith('/repo');
  const fresh = { path: '/repo', entries: [{ ...cached.entries[0], name: 'new', path: '/repo/new' }] };
  await act(async () => { refresh.resolve(fresh); });
  expect(tree.root.findByType(FlatList).props.data).toEqual(fresh.entries);
  expect(props.onPathChange).toHaveBeenCalledTimes(3);
}, 15_000);

it('keeps cached entries available if the background refresh fails', async () => {
  native.cachedDirectory.mockReturnValue(listing('/repo'));
  const refresh = deferred<RuntimeRemoteDirectoryListing>();
  native.listDirectory.mockReturnValueOnce(refresh.promise);
  await mount();
  await act(async () => { refresh.reject(new Error('SFTP unavailable')); });
  expect(hasButton('files.openDirectory:child')).toBe(true);
  expect(text()).not.toContain('files.listFailed');
  expect(reportBackgroundFailure).toHaveBeenCalledWith(expect.any(Promise), 'remote-directory-refresh');
  await navigate('/repo/child');
});

it('lets the user navigate while a cached directory refresh is pending and ignores its late response', async () => {
  native.cachedDirectory.mockImplementation(path => path === '/repo' ? listing(path) : null);
  const refresh = deferred<RuntimeRemoteDirectoryListing>();
  native.listDirectory.mockReturnValueOnce(refresh.promise);
  await mount();
  await navigate('/repo/child');
  await act(async () => { refresh.resolve(listing('/repo')); });
  expect(props.onPathChange).toHaveBeenLastCalledWith('/repo/child');
  expect(tree.root.findByType(FlatList).props.data).toEqual(listing('/repo/child').entries);
  expect(native.discoverGitRepository).toHaveBeenCalledTimes(1);
  expect(native.discoverGitRepository).toHaveBeenCalledWith('/repo/child');
});

it('treats an empty cached directory as a hit', async () => {
  native.cachedDirectory.mockReturnValue({ path: '/repo', entries: [] });
  native.listDirectory.mockReturnValue(deferred<RuntimeRemoteDirectoryListing>().promise);
  await mount();
  expect(text()).not.toContain('files.loading');
  expect(button('files.parentDirectory').props.disabled).toBe(false);
  expect(props.onPathChange).toHaveBeenCalledWith('/repo');
});

it('bypasses cached entries when the user explicitly refreshes', async () => {
  await mount();
  native.cachedDirectory.mockClear();
  native.cachedDirectory.mockReturnValue(listing('/repo'));
  const refresh = deferred<RuntimeRemoteDirectoryListing>();
  native.listDirectory.mockReturnValueOnce(refresh.promise);
  await act(async () => { button('files.refresh').props.onPress(); });
  expect(native.cachedDirectory).not.toHaveBeenCalled();
  expect(text()).toContain('files.loading');
  await act(async () => { refresh.resolve(listing('/repo')); });
  expect(hasButton('files.openDirectory:child')).toBe(true);
});

it('does not resurrect a deleted entry when an older background listing completes', async () => {
  const cached = listing('/repo');
  native.cachedDirectory.mockReturnValue(cached);
  const refresh = deferred<RuntimeRemoteDirectoryListing>();
  native.listDirectory.mockReturnValueOnce(refresh.promise);
  await mount();
  await act(async () => { button('files.deleteEntry:child').props.onPress(); });
  await act(async () => {
    tree.root.findAllByType(ConfirmationPopup).find(node => node.props.visible)!.props.onConfirm();
  });
  expect(native.removeRemotePath).toHaveBeenCalledWith('/repo/child', true);
  expect(hasButton('files.openDirectory:child')).toBe(false);
  await act(async () => { refresh.resolve(cached); });
  expect(hasButton('files.openDirectory:child')).toBe(false);
  act(() => { tree.unmount(); });
  native.listDirectory.mockResolvedValueOnce({ path: '/repo', entries: [] });
  await mount();
  expect(hasButton('files.openDirectory:child')).toBe(false);
  expect(native.listDirectory).toHaveBeenCalledTimes(2);
});

const directoryLink: RuntimeRemoteFileEntry = { name: 'linked', path: '/repo/linked', kind: 'symlink', size: 6 };

it('resolves symlinks on open and navigates through the directory link path', async () => {
  native.listDirectory.mockResolvedValueOnce({ path: '/repo', entries: [directoryLink] });
  native.statRemotePath.mockResolvedValue({ ...directoryLink, kind: 'directory' });
  await mount();
  expect(native.statRemotePath).not.toHaveBeenCalled();
  await act(async () => { button('files.openFile:linked').props.onPress(); });
  expect(native.statRemotePath).toHaveBeenCalledWith('/repo/linked');
  expect(native.listDirectory).toHaveBeenLastCalledWith('/repo/linked');
  expect(props.onPathChange).toHaveBeenLastCalledWith('/repo/linked');
  expect(native.startRemoteFilePreview).not.toHaveBeenCalled();
});

it('previews a symlink to a file using the link path', async () => {
  const link: RuntimeRemoteFileEntry = { name: 'linked.mp3', path: '/repo/linked.mp3', kind: 'symlink', size: 6 };
  native.listDirectory.mockResolvedValueOnce({ path: '/repo', entries: [link] });
  native.statRemotePath.mockResolvedValue({ ...link, kind: 'file', size: 1000 });
  await mount();
  await act(async () => { button('files.openFile:linked.mp3').props.onPress(); });
  expect(native.statRemotePath).toHaveBeenCalledWith(link.path);
  expect(native.startRemoteFilePreview).toHaveBeenCalledWith(link.path);
  expect(native.listDirectory).toHaveBeenCalledTimes(1);
  expect(text()).toContain('RemoteAudioPreview');
});

it('shows stat failures for broken links without starting a preview', async () => {
  native.listDirectory.mockResolvedValueOnce({ path: '/repo', entries: [directoryLink] });
  native.statRemotePath.mockRejectedValue(new Error('symlink target not found'));
  await mount();
  await act(async () => { button('files.openFile:linked').props.onPress(); });
  expect(text()).toContain('symlink target not found');
  expect(text()).not.toContain('files.loading');
  expect(native.listDirectory).toHaveBeenCalledTimes(1);
  expect(native.startRemoteFilePreview).not.toHaveBeenCalled();
});

it.each(['navigate', 'close', 'disconnect', 'reconnect'] as const)('ignores a symlink target resolved after %s', async action => {
  const target = deferred<RuntimeRemoteFileEntry>();
  native.listDirectory.mockResolvedValueOnce({ path: '/repo', entries: [directoryLink] });
  native.statRemotePath.mockReturnValue(target.promise);
  await mount();
  act(() => { button('files.openFile:linked').props.onPress(); });
  await act(async () => {
    if (action === 'navigate') tree.update(<RemoteFileManager {...props} initialPath="/new" />);
    if (action === 'close') button('files.close').props.onPress();
    if (action === 'disconnect') native.status.mockReturnValue({ state: 'disconnected', generation: 1n });
    if (action === 'reconnect') native.status.mockReturnValue({ state: 'connected', generation: 2n });
  });
  await act(async () => { target.resolve({ ...directoryLink, kind: 'directory' }); });
  expect(native.listDirectory).not.toHaveBeenCalledWith(directoryLink.path);
  expect(native.startRemoteFilePreview).not.toHaveBeenCalled();
});

it('mounts only the initial row window for a 2,000-entry directory while Git discovery is pending', async () => {
  const entries = Array.from({ length: 2000 }, (_, index) => ({
    name: `file-${index}.txt`, path: `/repo/file-${index}.txt`, kind: 'file' as const, size: index,
  }));
  native.listDirectory.mockResolvedValue({ path: '/repo', entries });
  const pending = deferred<RuntimeGitRepository | null>();
  native.discoverGitRepository.mockReturnValue(pending.promise);
  await mount();
  const list = tree.root.findByType(FlatList);
  expect(list.props.data).toHaveLength(entries.length);
  const mountedRows = tree.root.findAllByType(Button).filter(node => node.props.accessibilityLabel?.startsWith('files.openFile:'));
  expect(mountedRows).toHaveLength(list.props.initialNumToRender);
  expect(mountedRows.length).toBeLessThan(30);
  expect(jest.mocked(PanResponder.create).mock.calls.length).toBeLessThan(100);
  expect(hasButton('files.openFile:file-0.txt')).toBe(true);
  expect(hasButton('files.openFile:file-1999.txt')).toBe(false);
  expect(text()).not.toContain('files.loading');
  await act(async () => { pending.resolve(null); });
}, 15_000);

it('shows the completed listing and enables browsing before delayed Git discovery completes', async () => {
  const pending = deferred<RuntimeGitRepository | null>();
  native.discoverGitRepository.mockReturnValue(pending.promise);
  await mount();
  expect(hasButton('files.openDirectory:child')).toBe(true);
  expect(button('files.parentDirectory').props.disabled).toBe(false);
  expect(text()).not.toContain('files.loading');
  expect(text()).toContain('files.gitLoading');
  expect(props.onPathChange).toHaveBeenCalledWith('/repo');
  expect(native.discoverGitRepository).toHaveBeenCalledTimes(1);
  await act(async () => { pending.resolve(null); });
  expect(text()).not.toContain('files.gitLoading');
});

it('keeps normal browsing available when Git discovery fails', async () => {
  const pending = deferred<RuntimeGitRepository | null>();
  native.discoverGitRepository.mockReturnValue(pending.promise);
  await mount();
  await act(async () => { pending.reject(new Error('Git unavailable')); });
  expect(hasButton('files.openDirectory:child')).toBe(true);
  expect(text()).not.toContain('files.listFailed');
  expect(text()).not.toContain('files.gitLoading');
  expect(text()).toContain('Git unavailable');
  expect(hasButton('files.retryGitDiscovery')).toBe(true);
  await navigate('/repo/child');
});

it.each([{ name: 'clean', status: [] }, { name: 'changed', status: changes }])('offers Git mode in a $name repository', async ({ status }) => {
  native.discoverGitRepository.mockResolvedValue(repository);
  native.gitStatus.mockResolvedValue(status);
  await mount();
  expect(hasButton('files.gitMode')).toBe(true);
  expect(hasButton('files.retryGitDiscovery')).toBe(false);
  await act(async () => { await button('files.gitMode').props.onPress(); });
  expect(button('files.gitMode').props.accessibilityState.checked).toBe(true);
});

it('does not offer Git mode or a detection error outside a repository', async () => {
  await mount();
  expect(hasButton('files.gitMode')).toBe(false);
  expect(hasButton('files.retryGitDiscovery')).toBe(false);
  expect(text()).not.toContain('files.gitDetectionFailed');
});

it('retries failed Git detection and restores the toggle without enabling Git mode', async () => {
  native.discoverGitRepository.mockRejectedValueOnce(new Error('Git unavailable')).mockResolvedValue(repository);
  await mount();
  expect(hasButton('files.openDirectory:child')).toBe(true);
  expect(text()).toContain('Git unavailable');
  expect(recordOperationalDiagnostic).toHaveBeenCalledWith('error', 'Application', 'remote-git-discovery-failed', {
    hostId: 'host', path: '/repo', generation: '1', message: 'Error: Git unavailable',
  });
  await act(async () => { await button('files.retryGitDiscovery').props.onPress(); });
  expect(button('files.gitMode').props.accessibilityState.checked).toBe(false);
  expect(hasButton('files.retryGitDiscovery')).toBe(false);
  expect(text()).not.toContain('Git unavailable');
  expect(hasButton('files.openDirectory:child')).toBe(true);
});

it('clears a detection error when retry confirms the directory is outside Git', async () => {
  native.discoverGitRepository.mockRejectedValueOnce(new Error('Temporary discovery failure')).mockResolvedValue(null);
  await mount();
  expect(hasButton('files.retryGitDiscovery')).toBe(true);
  await act(async () => { await button('files.retryGitDiscovery').props.onPress(); });
  expect(hasButton('files.gitMode')).toBe(false);
  expect(hasButton('files.retryGitDiscovery')).toBe(false);
  expect(text()).not.toContain('Temporary discovery failure');
  expect(text()).not.toContain('files.gitLoading');
  expect(hasButton('files.openDirectory:child')).toBe(true);
});

it('retains a known repository toggle when a refresh fails to rediscover it', async () => {
  native.discoverGitRepository.mockResolvedValueOnce(repository).mockRejectedValueOnce(new Error('Temporary discovery failure'));
  await mount();
  await act(async () => { await button('files.refresh').props.onPress(); });
  expect(hasButton('files.gitMode')).toBe(true);
  expect(hasButton('files.retryGitDiscovery')).toBe(true);
  expect(hasButton('files.openDirectory:child')).toBe(true);
});

it.each(['failure', 'not-repository'] as const)('ignores a stale %s after a new directory detects its repository', async result => {
  const old = deferred<RuntimeGitRepository | null>();
  native.discoverGitRepository.mockReturnValueOnce(old.promise).mockResolvedValue(repository);
  await mount();
  await navigate('/repo/child');
  expect(hasButton('files.gitMode')).toBe(true);
  await act(async () => {
    if (result === 'failure') old.reject(new Error('Obsolete discovery'));
    else old.resolve(null);
  });
  expect(hasButton('files.gitMode')).toBe(true);
  expect(hasButton('files.retryGitDiscovery')).toBe(false);
  expect(text()).not.toContain('Obsolete discovery');
  expect(recordOperationalDiagnostic).not.toHaveBeenCalled();
});

it('ignores a discovery failure from an old connection after reconnecting', async () => {
  const old = deferred<RuntimeGitRepository | null>();
  native.discoverGitRepository.mockReturnValueOnce(old.promise).mockResolvedValue(repository);
  await mount();
  native.status.mockReturnValue({ state: 'connected', generation: 2n });
  await act(async () => { await button('files.refresh').props.onPress(); });
  expect(hasButton('files.gitMode')).toBe(true);
  await act(async () => { old.reject(new Error('Old connection')); });
  expect(hasButton('files.gitMode')).toBe(true);
  expect(hasButton('files.retryGitDiscovery')).toBe(false);
  expect(recordOperationalDiagnostic).not.toHaveBeenCalled();
});

it('ignores unresolved Git discovery from a previous directory without starting its preferences or status', async () => {
  const first = deferred<RuntimeGitRepository | null>();
  const second = deferred<RuntimeGitRepository | null>();
  native.discoverGitRepository.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  await mount();
  await navigate('/repo/child');
  await act(async () => { second.resolve({ root: '/new', hasHead: false }); });
  await act(async () => { first.resolve(repository); });
  expect(loadRemoteGitMode).toHaveBeenCalledTimes(1);
  expect(loadRemoteGitMode).toHaveBeenCalledWith('host', '/new');
  expect(native.gitStatus).not.toHaveBeenCalled();
  expect(props.onPathChange).toHaveBeenLastCalledWith('/repo/child');
  expect(button('files.gitMode').props.accessibilityState.checked).toBe(false);
});

it('restores persisted Git mode and collapsed paths while keeping the listing visible through preferences and status', async () => {
  const preferences = deferred<boolean>();
  const status = deferred<RuntimeGitStatusEntry[]>();
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockReturnValue(preferences.promise);
  jest.mocked(loadRemoteGitCollapsedPaths).mockResolvedValue(['src']);
  native.gitStatus.mockReturnValue(status.promise);
  await mount();
  expect(hasButton('files.openDirectory:child')).toBe(true);
  await act(async () => { preferences.resolve(true); });
  expect(hasButton('files.openDirectory:child')).toBe(true);
  expect(button('files.gitMode').props.accessibilityState.checked).toBe(false);
  await act(async () => { status.resolve(changes); });
  expect(button('files.gitMode').props.accessibilityState.checked).toBe(true);
  expect(tree.root.findByType(FlatList).props.data).toEqual([expect.objectContaining({ kind: 'directory', path: 'src' })]);
  expect(native.discoverGitRepository).toHaveBeenCalledTimes(1);
  expect(native.gitStatus).toHaveBeenCalledTimes(1);
});

it('persists each Git tree press once in Strict Mode, including batched presses', async () => {
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  jest.mocked(loadRemoteGitCollapsedPaths).mockResolvedValue(['src']);
  await act(async () => { tree = create(<StrictMode><RemoteFileManager {...props} /></StrictMode>); });
  expect(saveRemoteGitCollapsedPaths).not.toHaveBeenCalled();

  await act(async () => { button('files.gitExpandFolder').props.onPress(); });
  expect(saveRemoteGitCollapsedPaths).toHaveBeenCalledTimes(1);
  expect(saveRemoteGitCollapsedPaths).toHaveBeenLastCalledWith('host', '/repo', []);

  const press = button('files.gitCollapseFolder').props.onPress;
  await act(async () => { press(); press(); });
  expect(saveRemoteGitCollapsedPaths).toHaveBeenCalledTimes(3);
  expect(saveRemoteGitCollapsedPaths).toHaveBeenNthCalledWith(2, 'host', '/repo', ['src']);
  expect(saveRemoteGitCollapsedPaths).toHaveBeenNthCalledWith(3, 'host', '/repo', []);
  expect(button('files.gitCollapseFolder').props.accessibilityState.expanded).toBe(true);
});

it('only flattens the existing Git tree when expanding and collapsing folders', async () => {
  const build = jest.spyOn(remoteGit, 'buildRemoteGitTree');
  const flatten = jest.spyOn(remoteGit, 'flattenRemoteGitTree');
  const collect = jest.spyOn(remoteGit, 'collectRemoteGitFiles');
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  jest.mocked(loadRemoteGitCollapsedPaths).mockResolvedValue(['src']);
  await mount();
  expect(build.mock.calls.filter(([statuses]) => statuses.length)).toHaveLength(1);
  const constructedTree: remoteGit.RemoteGitTree = build.mock.results.at(-1)!.value;
  build.mockClear();
  flatten.mockClear();
  collect.mockClear();

  await act(async () => { button('files.gitExpandFolder').props.onPress(); });
  expect(tree.root.findByType(FlatList).props.data).toHaveLength(2);
  await act(async () => { button('files.gitCollapseFolder').props.onPress(); });
  expect(tree.root.findByType(FlatList).props.data).toHaveLength(1);
  expect(build).not.toHaveBeenCalled();
  expect(collect).not.toHaveBeenCalled();
  expect(flatten).toHaveBeenCalledTimes(2);
  for (const [reusedTree] of flatten.mock.calls) expect(reusedTree).toBe(constructedTree);
  expect(native.gitStatus).toHaveBeenCalledTimes(1);
});

it('rebuilds the shared Git tree when hidden-file filtering or status changes', async () => {
  const build = jest.spyOn(remoteGit, 'buildRemoteGitTree');
  const collect = jest.spyOn(remoteGit, 'collectRemoteGitFiles');
  const hidden = { ...changes[0], path: 'src/.hidden/file.ts', absolutePath: '/repo/src/.hidden/file.ts' };
  native.gitStatus.mockResolvedValue([...changes, hidden]);
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  await mount();
  build.mockClear();
  collect.mockClear();

  const preferences = jest.mocked(useRemoteFileViewPreferences).mock.results.at(-1)!.value as ReturnType<typeof useRemoteFileViewPreferences>;
  jest.mocked(useRemoteFileViewPreferences).mockReturnValue({ ...preferences, showHiddenFiles: false });
  await act(async () => { tree.update(<RemoteFileManager {...props} />); });
  expect(build).toHaveBeenCalledTimes(1);
  expect(build).toHaveBeenLastCalledWith(changes);
  expect(collect.mock.results.at(-1)!.value).toEqual(changes);
  expect(tree.root.findByType(FlatList).props.data).toEqual([
    expect.objectContaining({ path: 'src', changeCount: 1 }),
    expect.objectContaining({ status: changes[0] }),
  ]);
  expect(native.gitStatus).toHaveBeenCalledTimes(1);

  build.mockClear();
  collect.mockClear();
  const added = { ...changes[0], path: 'new.ts', absolutePath: '/repo/new.ts', indexStatus: '?', worktreeStatus: '?' };
  native.gitStatus.mockResolvedValue([...changes, hidden, added]);
  await act(async () => { await button('files.refresh').props.onPress(); });
  expect(build).toHaveBeenCalledTimes(1);
  expect(build).toHaveBeenLastCalledWith([...changes, added]);
  expect(collect).toHaveBeenCalledTimes(1);
  expect(collect.mock.results[0].value).toEqual([...changes, added]);
});

it('navigates previous and next diffs in tree order through collapsed folders and excludes hidden files', async () => {
  const entries = ['README.md', 'src/file10.ts', 'src/nested/file2.ts', 'src/file2.ts', 'src/.hidden/file.ts', '.env']
    .map(path => ({ ...changes[0], path, absolutePath: `/repo/${path}` }));
  native.gitStatus.mockResolvedValue(entries);
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  jest.mocked(loadRemoteGitCollapsedPaths).mockResolvedValue(['src']);
  jest.mocked(loadGitReviewState).mockResolvedValue({ context: 'compact', expansions: [], anchor: null });
  await mount();
  const preferences = jest.mocked(useRemoteFileViewPreferences).mock.results.at(-1)!.value as ReturnType<typeof useRemoteFileViewPreferences>;
  jest.mocked(useRemoteFileViewPreferences).mockReturnValue({ ...preferences, showHiddenFiles: false });
  await act(async () => { tree.update(<RemoteFileManager {...props} />); });
  expect(tree.root.findByType(FlatList).props.data).toHaveLength(2);

  await act(async () => { await button('files.gitOpenChange').props.onPress(); });
  expect(button('files.gitNextFile').props.disabled).toBe(true);
  for (let index = 0; index < 3; index += 1) {
    await act(async () => { await button('files.gitPreviousFile').props.onPress(); });
  }
  expect(button('files.gitPreviousFile').props.disabled).toBe(true);
  await act(async () => { await button('files.gitNextFile').props.onPress(); });
  expect(native.gitDiff.mock.calls.map(call => call[1])).toEqual([
    entries[0], entries[1], entries[3], entries[2], entries[3],
  ]);
  expect(native.gitDiff.mock.calls[0][1]).toBe(entries[0]);
  expect(native.gitDiff.mock.calls[3][1]).toBe(entries[2]);
  expect(native.gitStatus).toHaveBeenCalledTimes(1);
});

it.each(['success', 'failure'] as const)('ignores old Git status %s after navigation', async result => {
  const oldStatus = deferred<RuntimeGitStatusEntry[]>();
  native.discoverGitRepository.mockResolvedValueOnce(repository).mockResolvedValue(null);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  native.gitStatus.mockReturnValue(oldStatus.promise);
  await mount();
  await act(async () => { tree.update(<RemoteFileManager {...props} initialPath="/other" />); });
  await act(async () => {
    if (result === 'success') oldStatus.resolve(changes);
    else oldStatus.reject(new Error('old status failed'));
  });
  expect(hasButton('files.openDirectory:child')).toBe(true);
  expect(text()).not.toContain('old status failed');
  expect(text()).not.toContain('files.gitFailed');
});

it('stops a stale preference restoration before requesting Git status', async () => {
  const preferences = deferred<boolean>();
  native.discoverGitRepository.mockResolvedValueOnce(repository).mockResolvedValue(null);
  jest.mocked(loadRemoteGitMode).mockReturnValue(preferences.promise);
  await mount();
  await navigate('/repo/child');
  await act(async () => { preferences.resolve(true); });
  expect(native.gitStatus).not.toHaveBeenCalled();
  expect(hasButton('files.openDirectory:child')).toBe(true);
  expect(hasButton('files.gitMode')).toBe(false);
});

it('ignores a late directory listing after a newer directory has rendered', async () => {
  const oldListing = deferred<RuntimeRemoteDirectoryListing>();
  native.listDirectory.mockReturnValueOnce(oldListing.promise);
  await mount();
  await act(async () => { tree.update(<RemoteFileManager {...props} initialPath="/new" />); });
  await act(async () => { oldListing.resolve(listing('/repo')); });
  expect(props.onPathChange).toHaveBeenCalledTimes(1);
  expect(props.onPathChange).toHaveBeenCalledWith('/new');
  expect(native.discoverGitRepository).toHaveBeenCalledTimes(1);
  expect(native.discoverGitRepository).toHaveBeenCalledWith('/new');
});

it('preserves the Git mode error and retry behavior if restored status fails', async () => {
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  native.gitStatus.mockRejectedValue(new Error('status failed'));
  await mount();
  expect(button('files.gitMode').props.accessibilityState.checked).toBe(true);
  expect(button('files.gitMode').props.disabled).toBe(false);
  expect(text()).toContain('files.gitFailed');
  native.gitStatus.mockResolvedValue(changes);
  await act(async () => { await button('files.refresh').props.onPress(); });
  expect(text()).not.toContain('files.gitFailed');
  expect(tree.root.findByType(FlatList).props.data).toHaveLength(2);
});

it.each(['close', 'hide', 'unmount', 'disconnect', 'reconnect'] as const)(
  'stops pending Git work after %s', async action => {
    const pending = deferred<RuntimeGitRepository | null>();
    native.discoverGitRepository.mockReturnValue(pending.promise);
    await mount();
    act(() => {
      if (action === 'close') button('files.close').props.onPress();
      if (action === 'hide') tree.update(<RemoteFileManager {...props} visible={false} />);
      if (action === 'unmount') tree.unmount();
      if (action === 'disconnect') native.status.mockReturnValue({ state: 'disconnected', generation: 1n });
      if (action === 'reconnect') native.status.mockReturnValue({ state: 'connected', generation: 2n });
    });
    await act(async () => { pending.resolve(repository); });
    expect(loadRemoteGitMode).not.toHaveBeenCalled();
    expect(native.gitStatus).not.toHaveBeenCalled();
  },
);

it('deduplicates simultaneous refreshes and resume while a Git refresh is pending', async () => {
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  await mount();
  const pending = deferred<RuntimeGitRepository | null>();
  native.discoverGitRepository.mockReturnValue(pending.promise);
  await act(async () => {
    const refresh = button('files.refresh').props.onPress;
    void refresh();
    void refresh();
  });
  const listeners = jest.mocked(AppState.addEventListener).mock.calls.map(call => call[1]);
  act(() => { listeners.forEach(listener => { listener('background'); listener('active'); }); });
  expect(native.discoverGitRepository).toHaveBeenCalledTimes(2);
  await act(async () => { pending.resolve(repository); });
  expect(native.gitStatus).toHaveBeenCalledTimes(2);
});

it('does not request status while browsing with Git mode disabled, including refresh', async () => {
  native.discoverGitRepository.mockResolvedValue(repository);
  await mount();
  await navigate('/repo/child');
  expect(native.discoverGitRepository).toHaveBeenCalledTimes(1);
  expect(loadRemoteGitMode).toHaveBeenCalledTimes(1);
  expect(loadRemoteGitCollapsedPaths).not.toHaveBeenCalled();
  await act(async () => { await button('files.refresh').props.onPress(); });
  expect(native.gitStatus).not.toHaveBeenCalled();
  expect(native.discoverGitRepository).toHaveBeenCalledTimes(2);
  expect(loadRemoteGitMode).toHaveBeenCalledTimes(1);
  expect(loadRemoteGitCollapsedPaths).not.toHaveBeenCalled();
});

it('reuses recent status during navigation within the same repository, but refresh fetches it again', async () => {
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  await mount();
  await act(async () => { tree.update(<RemoteFileManager {...props} initialPath="/repo/src" />); });
  expect(native.gitStatus).toHaveBeenCalledTimes(1);
  expect(native.discoverGitRepository).toHaveBeenCalledTimes(1);
  expect(loadRemoteGitMode).toHaveBeenCalledTimes(1);
  expect(loadRemoteGitCollapsedPaths).toHaveBeenCalledTimes(1);
  expect(button('files.gitMode').props.accessibilityState.checked).toBe(true);
  await act(async () => { await button('files.refresh').props.onPress(); });
  expect(native.gitStatus).toHaveBeenCalledTimes(2);
});

it('shares pending status while navigating within the same repository', async () => {
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  const pending = deferred<RuntimeGitStatusEntry[]>();
  native.gitStatus.mockReturnValue(pending.promise);
  await mount();
  await navigate('/repo/child');
  expect(native.gitStatus).toHaveBeenCalledTimes(1);
  await act(async () => { pending.resolve(changes); });
  expect(button('files.gitMode').props.accessibilityState.checked).toBe(true);
});

it('shares pending tree preferences and retains completed status during navigation', async () => {
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  const preferences = deferred<string[]>();
  jest.mocked(loadRemoteGitCollapsedPaths).mockReturnValue(preferences.promise);
  await mount();
  await navigate('/repo/child');
  expect(loadRemoteGitMode).toHaveBeenCalledTimes(1);
  expect(loadRemoteGitCollapsedPaths).toHaveBeenCalledTimes(1);
  expect(native.gitStatus).toHaveBeenCalledTimes(1);
  await act(async () => { preferences.resolve(['src']); });
  expect(button('files.gitExpandFolder').props.accessibilityState.expanded).toBe(false);
  expect(button('files.gitMode').props.accessibilityState.checked).toBe(true);
});

it('skips status when disabling Git mode and fetches fresh status when re-enabling it', async () => {
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  await mount();
  await act(async () => { await button('files.gitMode').props.onPress(); });
  expect(native.gitStatus).toHaveBeenCalledTimes(1);
  expect(button('files.gitMode').props.accessibilityState.checked).toBe(false);
  await act(async () => { await button('files.gitMode').props.onPress(); });
  expect(native.gitStatus).toHaveBeenCalledTimes(2);
  expect(loadRemoteGitCollapsedPaths).toHaveBeenCalledTimes(1);
});

it.each(['expiry', 'reconnect', 'nested repository', 'nested worktree', 'worktree'] as const)(
  'fetches status again after %s', async action => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      native.discoverGitRepository.mockResolvedValue(repository);
      jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
      await mount();
      if (action === 'expiry') now.mockReturnValue(61_000);
      if (action === 'reconnect') native.status.mockReturnValue({ state: 'connected', generation: 2n });
      const nested = action === 'nested repository' || action === 'nested worktree';
      const destination = nested ? '/repo/nested' : action === 'worktree' ? '/worktree' : '/repo/child';
      if (nested) {
        native.discoverGitRepository.mockResolvedValue({ root: destination, hasHead: true });
        native.listDirectory.mockResolvedValueOnce({
          ...listing(destination),
          entries: [...listing(destination).entries, {
            name: '.git', path: `${destination}/.git`, kind: action === 'nested worktree' ? 'file' : 'directory', size: 0,
          }],
        });
      }
      if (action === 'worktree') native.discoverGitRepository.mockResolvedValue({ root: '/worktree', hasHead: true });
      await act(async () => { tree.update(<RemoteFileManager {...props} initialPath={destination} />); });
      expect(native.gitStatus).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  },
);

it('retains Git presentation and local collapse changes through a delayed child listing', async () => {
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(true);
  jest.mocked(loadRemoteGitCollapsedPaths).mockResolvedValue(['src']);
  await mount();
  await act(async () => { button('files.gitExpandFolder').props.onPress(); });
  const child = deferred<RuntimeRemoteDirectoryListing>();
  native.listDirectory.mockReturnValueOnce(child.promise);
  await act(async () => { tree.update(<RemoteFileManager {...props} initialPath="/repo/src" />); });
  expect(button('files.gitMode').props.accessibilityState.checked).toBe(true);
  expect(text()).not.toContain('files.gitLoading');
  await act(async () => { child.resolve(listing('/repo/src')); });

  expect(button('files.gitCollapseFolder').props.accessibilityState.expanded).toBe(true);
  expect(native.discoverGitRepository).toHaveBeenCalledTimes(1);
  expect(loadRemoteGitMode).toHaveBeenCalledTimes(1);
  expect(loadRemoteGitCollapsedPaths).toHaveBeenCalledTimes(1);
  expect(native.gitStatus).toHaveBeenCalledTimes(1);
});

it.each(['sibling prefix', 'canonical path', 'host'] as const)('invalidates retained Git context for a different %s', async action => {
  native.discoverGitRepository.mockResolvedValueOnce(repository).mockResolvedValue({ root: '/other', hasHead: true });
  await mount();
  const destination = action === 'sibling prefix' ? '/repo-other' : '/repo/child';
  if (action === 'canonical path') native.listDirectory.mockResolvedValueOnce(listing('/other'));
  await act(async () => { tree.update(<RemoteFileManager {...props} initialPath={destination} hostId={action === 'host' ? 'host-b' : props.hostId} />); });

  expect(native.discoverGitRepository).toHaveBeenCalledTimes(2);
  expect(loadRemoteGitMode).toHaveBeenCalledTimes(2);
  expect(loadRemoteGitCollapsedPaths).not.toHaveBeenCalled();
  expect(native.gitStatus).not.toHaveBeenCalled();
});

it('defers tree preferences until entering Git mode and validates the nearest repository then', async () => {
  native.discoverGitRepository.mockResolvedValue(repository);
  await mount();
  await act(async () => { tree.update(<RemoteFileManager {...props} initialPath="/repo/nested/deep" />); });
  expect(native.discoverGitRepository).toHaveBeenCalledTimes(1);
  expect(loadRemoteGitCollapsedPaths).not.toHaveBeenCalled();
  expect(native.gitStatus).not.toHaveBeenCalled();

  native.discoverGitRepository.mockResolvedValue({ root: '/repo/nested', hasHead: true });
  await act(async () => { await button('files.gitMode').props.onPress(); });
  expect(native.discoverGitRepository).toHaveBeenLastCalledWith('/repo/nested/deep');
  expect(saveRemoteGitMode).toHaveBeenCalledWith('host', '/repo/nested', true);
  expect(loadRemoteGitCollapsedPaths).toHaveBeenCalledWith('host', '/repo/nested');
  expect(native.gitStatus).toHaveBeenCalledWith('/repo/nested');
  expect(button('files.gitMode').props.accessibilityState.checked).toBe(true);
});

it.each([false, true])('retains a pending Git mode change while navigating (initial mode %s)', async enabled => {
  native.discoverGitRepository.mockResolvedValue(repository);
  jest.mocked(loadRemoteGitMode).mockResolvedValue(enabled);
  await mount();
  const save = deferred<undefined>();
  jest.mocked(saveRemoteGitMode).mockReturnValueOnce(save.promise);
  await act(async () => { void button('files.gitMode').props.onPress(); });
  await act(async () => { tree.update(<RemoteFileManager {...props} initialPath="/repo/child" />); });
  await act(async () => { save.resolve(undefined); });

  expect(button('files.gitMode').props.accessibilityState.checked).toBe(!enabled);
  expect(loadRemoteGitMode).toHaveBeenCalledTimes(1);
  expect(loadRemoteGitCollapsedPaths).toHaveBeenCalledTimes(1);
  expect(native.gitStatus).toHaveBeenCalledTimes(1);
});

const contextFile: RuntimeRemoteFileEntry = { name: 'main.rs', path: '/repo/main.rs', kind: 'file', size: 42, modifiedAt: 1700000000, permissions: 0o100644 };
async function openContext(entry = contextFile) {
  native.listDirectory.mockResolvedValueOnce({ path: '/repo', entries: [entry] });
  await mount();
  act(() => { button(`files.${entry.kind === 'directory' ? 'openDirectory' : 'openFile'}:${entry.name}`).props.onLongPress(); });
}
const contextInput = () => tree.root.findByType(Input);
const sheet = () => tree.root.findByType(RemoteFileContextSheet);

it.each([
  [contextFile, 4],
  [{ ...contextFile, name: '.env', path: '/repo/.env' }, 4],
  [{ ...contextFile, name: '.config.json', path: '/repo/.config.json' }, 7],
  [{ ...contextFile, name: 'dir.with.dots', kind: 'directory' as const }, 13],
])('selects the expected filename range when editing %s is explicitly focused', async (entry, end) => {
  await openContext(entry);
  expect(contextInput().props.value).toBe(entry.name);
  expect(contextInput().props.autoFocus).toBe(false);
  expect(contextInput().props.selection).toBeUndefined();
  act(() => { contextInput().props.onFocus(); });
  expect(contextInput().props.selection).toEqual({ start: 0, end });
  expect(button('files.commitRename')).toBeDefined();
  expect(['files.moveTo', 'files.copyPath', 'files.download', 'files.properties'].map(hasButton)).toEqual([true, true, true, true]);
});

it('suppresses the release tap and swipe after a long press, and allows the next normal tap', async () => {
  const entry = { ...contextFile, kind: 'directory' as const };
  await openContext(entry);
  await act(async () => { button('files.openDirectory:main.rs').props.onPress(); });
  expect(native.listDirectory).toHaveBeenCalledTimes(1);
  const responder = jest.mocked(PanResponder.create).mock.calls.at(-1)![0];
  expect(responder.onMoveShouldSetPanResponderCapture!({} as never, { dx: -90, dy: 0 } as never)).toBe(false);
  act(() => { sheet().props.onClose(); });
  await act(async () => {
    button('files.openDirectory:main.rs').props.onPressIn();
    await button('files.openDirectory:main.rs').props.onPress();
  });
  expect(native.listDirectory).toHaveBeenCalledWith(entry.path);
});

it('renames with Done, preserves spaces and Unicode, and refreshes the listing', async () => {
  await openContext();
  act(() => { contextInput().props.onChangeText(' 新 名.rs '); });
  await act(async () => { await contextInput().props.onSubmitEditing(); });
  expect(native.renameRemotePath).toHaveBeenCalledWith('/repo/main.rs', '/repo/ 新 名.rs ');
  expect(native.listDirectory).toHaveBeenCalledTimes(2);
  expect(tree.root.findAllByType(RemoteFileContextSheet)).toHaveLength(0);
});

it.each(['unchanged', 'cancel', 'backdrop', 'hardware back'] as const)('avoids remote rename on %s', async action => {
  await openContext();
  if (action !== 'unchanged') act(() => { contextInput().props.onChangeText('draft.rs'); });
  await act(async () => {
    if (action === 'unchanged') await button('files.commitRename').props.onPress();
    if (action === 'cancel') sheet().props.onClose();
    if (action === 'backdrop') tree.root.findAllByType(Pressable).find(node => node.props.accessibilityLabel === 'common.cancel')!.props.onPress();
    if (action === 'hardware back') tree.root.findByType(Modal).props.onRequestClose();
  });
  expect(native.renameRemotePath).not.toHaveBeenCalled();
  expect(tree.root.findAllByType(RemoteFileContextSheet)).toHaveLength(0);
});

it.each(['', '.', '..', 'bad/name', 'bad\\name', 'bad\0name'])('rejects invalid filename %s without a remote operation', async name => {
  await openContext();
  act(() => { contextInput().props.onChangeText(name); });
  await act(async () => { await button('files.commitRename').props.onPress(); });
  expect(native.renameRemotePath).not.toHaveBeenCalled();
  expect(text()).toContain('files.invalidName');
  expect(contextInput().props.value).toBe(name);
});

it('keeps conflicting input editable and supports retry without closing', async () => {
  await openContext();
  native.renameRemotePath.mockRejectedValueOnce(new Error('Destination already exists'));
  act(() => { contextInput().props.onChangeText('existing.rs'); });
  await act(async () => { await button('files.commitRename').props.onPress(); });
  expect(text()).toContain('Destination already exists');
  expect(contextInput().props.value).toBe('existing.rs');
  expect(contextInput().props.editable).toBe(true);
  act(() => { contextInput().props.onChangeText('unique.rs'); });
  await act(async () => { await button('files.commitRename').props.onPress(); });
  expect(native.renameRemotePath).toHaveBeenLastCalledWith('/repo/main.rs', '/repo/unique.rs');
});

it('disables conflicting operations and dismissal while rename is pending', async () => {
  await openContext();
  const pending = deferred<undefined>();
  native.renameRemotePath.mockReturnValue(pending.promise);
  act(() => { contextInput().props.onChangeText('new.rs'); });
  act(() => { void button('files.commitRename').props.onPress(); });
  expect(contextInput().props.editable).toBe(false);
  for (const label of ['files.commitRename', 'files.moveTo', 'files.copyPath', 'files.download', 'files.properties', 'files.upload']) expect(button(label).props.disabled).toBe(true);
  act(() => { tree.root.findByType(Modal).props.onRequestClose(); });
  expect(sheet()).toBeDefined();
  await act(async () => { pending.resolve(undefined); });
});

it.each(['file', 'directory'] as const)('moves a %s through SFTP after explicit confirmation', async kind => {
  await openContext({ ...contextFile, kind });
  await act(async () => { await button('files.moveTo').props.onPress(); });
  expect(native.listDirectory).toHaveBeenLastCalledWith('/repo');
  await act(async () => { await button('files.moveOpenDirectory:child').props.onPress(); });
  expect(native.renameRemotePath).not.toHaveBeenCalled();
  expect(button('files.moveHere').props.disabled).toBe(false);
  await act(async () => { await button('files.moveHere').props.onPress(); });
  expect(native.renameRemotePath).toHaveBeenCalledWith('/repo/main.rs', '/repo/child/main.rs');
  expect(native.listDirectory).toHaveBeenLastCalledWith('/repo');
});

it('prevents selecting the source directory and moving to the same parent', async () => {
  const entry = { ...contextFile, kind: 'directory' as const };
  await openContext(entry);
  native.listDirectory.mockResolvedValueOnce({ path: '/repo', entries: [entry] });
  await act(async () => { await button('files.moveTo').props.onPress(); });
  expect(button('files.moveOpenDirectory:main.rs').props.disabled).toBe(true);
  expect(button('files.moveHere').props.disabled).toBe(true);
});

it.each(['Destination already exists', 'cross-filesystem moves unsupported'])('shows move failure: %s', async message => {
  await openContext();
  await act(async () => { await button('files.moveTo').props.onPress(); });
  await act(async () => { await button('files.moveOpenDirectory:child').props.onPress(); });
  native.renameRemotePath.mockRejectedValue(new Error(message));
  await act(async () => { await button('files.moveHere').props.onPress(); });
  expect(text()).toContain(message);
  expect(button('files.moveHere').props.disabled).toBe(false);
});

it('allows parent navigation during a slow request and ignores the stale response', async () => {
  await openContext();
  await act(async () => { await button('files.moveTo').props.onPress(); });
  const pending = deferred<RuntimeRemoteDirectoryListing>();
  native.listDirectory.mockReturnValueOnce(pending.promise);
  act(() => { void button('files.moveOpenDirectory:child').props.onPress(); });
  expect(button('files.moveHere').props.disabled).toBe(true);
  expect(button('files.moveParent').props.disabled).toBe(false);
  await act(async () => { await button('files.moveParent').props.onPress(); });
  await act(async () => { pending.resolve({ path: '/repo/child', entries: [] }); });
  const pickerPath = sheet().findAllByType(Text).find(node => node.props.className?.includes('min-w-0 flex-1 font-mono'))!;
  expect(pickerPath.props.children).toBe('/repo');
  expect(hasButton('files.moveOpenDirectory:child')).toBe(true);
});

it('copies the absolute path and gives inline feedback', async () => {
  await openContext();
  act(() => { button('files.copyPath').props.onPress(); });
  expect(Clipboard.setString).toHaveBeenCalledWith('/repo/main.rs');
  expect(text()).toContain('files.pathCopied');
});

async function openDownloadEntry(entryPoint: 'context' | 'preview', directory = false) {
  const entry: RuntimeRemoteFileEntry = directory
    ? { name: 'folder', path: '/repo/folder', kind: 'directory' }
    : { name: 'archive.zip', path: '/repo/archive.zip', kind: 'file', size: 128 * 1024 * 1024 };
  if (entryPoint === 'context') await openContext(entry);
  else {
    native.listDirectory.mockResolvedValueOnce({ path: '/repo', entries: [entry] });
    await mount();
    await act(async () => { await button(`files.openFile:${entry.name}`).props.onPress(); });
  }
  return entry;
}


it.each(['context', 'preview'] as const)('renders native selection, transfer rate/ETA, saving and completion from %s', async entryPoint => {
  const entry = await openDownloadEntry(entryPoint);
  await act(async () => { await button('files.download').props.onPress(); });
  expect(remoteDownloads.start).toHaveBeenCalledWith(native, entry.path);
  expect(text()).toContain('files.downloadSelecting');
  expect(button('files.close').props.disabled).not.toBe(true);
  const totalBytes = entry.size!;
  act(() => { report({ phase: 'downloading', bytesTransferred: 0, totalBytes, rateCalculating: true }); });
  expect(text()).toContain('files.networkRate:—:files.etaCalculating');
  for (const bytesTransferred of [totalBytes / 4, totalBytes / 2, totalBytes]) {
    act(() => { report({ phase: 'downloading', bytesTransferred, totalBytes, bytesPerSecond: 3_355_443, remainingSeconds: 24 }); });
    expect(text()).toContain('files.downloadSsh');
    expect(text()).toContain('files.networkRate');
    expect(text()).toContain('3.2 MiB/s');
    expect(text()).toContain('~25 s');
    expect(hasButton('files.openInFileBrowser')).toBe(false);
    const bar = tree.root.findByProps({ accessibilityRole: 'progressbar' });
    expect(bar.props.accessibilityValue.now).toBe(Math.min(99, bytesTransferred / totalBytes * 100));
    expect(text()).not.toContain('files.downloadedTitle');
  }
  for (const { seconds, bytesPerSecond, display } of [
    { seconds: 60, bytesPerSecond: 900_000, display: '879 KiB/s:~60 s' },
    { seconds: 61, bytesPerSecond: 1_500_000, display: '1.4 MiB/s:~1 m 5 s' },
    { seconds: 120, bytesPerSecond: 1_500_000, display: '1.4 MiB/s:~2 m' },
  ]) {
    act(() => { report({ phase: 'downloading', bytesTransferred: totalBytes / 2, totalBytes, bytesPerSecond, remainingSeconds: seconds }); });
    expect(text()).toContain(`files.networkRate:${display}`);
  }
  act(() => { report({ phase: 'downloading', bytesTransferred: totalBytes / 2, totalBytes }); });
  expect(text()).toContain('files.networkRate:—:files.etaUnknown');
  act(() => { report({ phase: 'saving', bytesTransferred: totalBytes, totalBytes }); });
  expect(text()).toContain('files.downloadSaving');
  expect(text()).not.toContain('files.networkRate');
  expect(hasButton('files.openInFileBrowser')).toBe(false);
  expect(text()).toContain('files.downloadCopyNotice');
  expect(button('files.cancelDownload').props.disabled).not.toBe(true);
  expect(tree.root.findAllByProps({ accessibilityRole: 'progressbar' })).toHaveLength(0);
  expect(text()).not.toContain('files.downloadedTitle');

  act(() => { report({ phase: 'completed', bytesTransferred: totalBytes, totalBytes,
    saved: { uri: 'file:///picked/archive.zip', directoryUri: 'file:///picked/', isDirectory: false } }); });
  expect(text()).toContain('128 MB / 128 MB');
  await act(async () => { await button('files.openInFileBrowser').props.onPress(); });
  expect(remoteDownloads.open).toHaveBeenCalledWith('ui-download');
  expect(button('files.download').props.disabled).toBe(false);
});
it.each(['context', 'preview'] as const)('opens the newest completed copy for this host and path from %s', async entryPoint => {
  const makeDownload = (id: string, createdAt: number, overrides: Partial<RemoteDownload> = {}): RemoteDownload => ({
    id, hostId: native.runtimeId, remotePath: '/repo/archive.zip', name: 'archive.zip',
    createdAt, phase: 'completed', bytesTransferred: 100, operation: { executionId: id },
    saved: { uri: `file:///${id}/archive.zip`, directoryUri: `file:///${id}/`, isDirectory: false },
    ...overrides,
  });
  const newerUnrelated = [
    makeDownload('other-host', 5, { hostId: 'other' }),
    makeDownload('other-path', 4, { remotePath: '/other/archive.zip' }),
    makeDownload('unfinished', 3, { phase: 'downloading', saved: undefined }),
  ];
  const olderCopy = makeDownload('older-copy', 1);
  projectRemoteDownloads([...newerUnrelated, makeDownload('newest-copy', 2), olderCopy]);
  await openDownloadEntry(entryPoint);
  await act(async () => { await button('files.openInFileBrowser').props.onPress(); });
  expect(remoteDownloads.open).toHaveBeenLastCalledWith('newest-copy');
  act(() => { projectRemoteDownloads([...newerUnrelated, olderCopy]); });
  await act(async () => { await button('files.openInFileBrowser').props.onPress(); });
  expect(remoteDownloads.open).toHaveBeenLastCalledWith('older-copy');
  act(() => { projectRemoteDownloads(newerUnrelated); });
  expect(hasButton('files.openInFileBrowser')).toBe(false);
});
it('shows indeterminate native progress when the total is unknown', async () => {
  await openDownloadEntry('context', true);
  await act(async () => { await button('files.download').props.onPress(); });
  act(() => { report({ phase: 'downloading', bytesTransferred: 2048 }); });
  expect(text()).toContain('2.0 KB');
  expect(text()).toContain('ActivityIndicator');
  expect(tree.root.findAllByProps({ accessibilityRole: 'progressbar' })).toHaveLength(0);
});
it.each(['context', 'preview'] as const)('keeps native destination errors visible and sends retry from %s', async entryPoint => {
  await openDownloadEntry(entryPoint);
  await act(async () => { await button('files.download').props.onPress(); });
  act(() => { report({ phase: 'failed', failedPhase: 'saving', bytesTransferred: 128, totalBytes: 128, error: 'Destination already exists' }); });
  expect(text()).toContain('Destination already exists');
  expect(text()).toContain('files.downloadCopyNotice');
  expect(hasButton('files.openInFileBrowser')).toBe(false);
  await act(async () => { await button('files.retry').props.onPress(); });
  expect(remoteDownloads.retry).toHaveBeenCalledWith('ui-download');
  act(() => { report({ phase: 'completed', bytesTransferred: 128, totalBytes: 128 }); });
  expect(text()).toContain('128 B / 128 B');
  expect(text()).not.toContain('Destination already exists');
});
it.each(['context', 'preview'] as const)('sends cancellation for the native job from %s', async entryPoint => {
  await openDownloadEntry(entryPoint);
  await act(async () => { await button('files.download').props.onPress(); });
  act(() => { report({ phase: 'downloading', bytesTransferred: 1024 }); });
  await act(async () => { button('files.cancelDownload').props.onPress(); });
  expect(remoteDownloads.cancel).toHaveBeenCalledWith('ui-download');
  act(() => { report({ phase: 'cancelled', bytesTransferred: 1024 }); });
  expect(text()).toContain('files.downloadCancelled');
  expect(text()).not.toContain('files.downloadFailed');
  expect(button('files.retry')).toBeDefined();
});
it.each(['context', 'preview'] as const)('leaves the native download running when %s unmounts', async entryPoint => {
  await openDownloadEntry(entryPoint);
  await act(async () => { await button('files.download').props.onPress(); });
  act(() => { report({ phase: 'downloading', bytesTransferred: 1024 }); });
  act(() => { tree.unmount(); });
  expect(remoteDownloads.cancel).not.toHaveBeenCalled();
  act(() => { report({ phase: 'completed', bytesTransferred: 2048 }); });
  expect(tree.toJSON()).toBeNull();
});
it('detaches old-host progress on host replacement without cancelling its native job', async () => {
  await openDownloadEntry('preview');
  await act(async () => { await button('files.download').props.onPress(); });
  act(() => { report({ phase: 'downloading', bytesTransferred: 1024 }); });
  await act(async () => { tree.update(<RemoteFileManager {...props} hostId="replacement" />); });
  expect(remoteDownloads.cancel).not.toHaveBeenCalled();
  act(() => { report({ phase: 'completed', bytesTransferred: 2048 }); });
  expect(text()).not.toContain('files.networkRate');
  expect(hasButton('files.openInFileBrowser')).toBe(false);
});

it('shows available properties without recursively listing directories', async () => {
  await openContext();
  native.statRemotePath.mockResolvedValue(contextFile);
  await act(async () => { await button('files.properties').props.onPress(); });
  expect(native.statRemotePath).toHaveBeenCalledWith(contextFile.path);
  for (const value of ['main.rs', '/repo/main.rs', 'files.type.file', '42 B', '0644']) expect(text()).toContain(value);
  expect(native.listDirectory).toHaveBeenCalledTimes(1);
});

it('uses a symlink’s own metadata and displays unknown values without inventing them', async () => {
  await openContext({ name: 'link', path: '/repo/link', kind: 'symlink' });
  await act(async () => { await button('files.properties').props.onPress(); });
  expect(native.statRemotePath).not.toHaveBeenCalled();
  expect(text()).toContain('files.type.symlink');
  expect(text()).toContain('—');
});

it('shows directory picker failure and enables retry', async () => {
  await openContext();
  native.listDirectory.mockRejectedValueOnce(new Error('Permission denied'));
  await act(async () => { await button('files.moveTo').props.onPress(); });
  expect(text()).toContain('Permission denied');
  expect(button('files.moveHere').props.disabled).toBe(true);
  await act(async () => { await button('files.retry').props.onPress(); });
  expect(text()).not.toContain('Permission denied');
  expect(hasButton('files.moveOpenDirectory:child')).toBe(true);
});

it('retains listing metadata if refreshing properties fails', async () => {
  await openContext();
  native.statRemotePath.mockRejectedValue(new Error('Metadata unavailable'));
  await act(async () => { await button('files.properties').props.onPress(); });
  expect(text()).toContain('Metadata unavailable');
  expect(text()).toContain('42 B');
});

it('does not apply a completed rename to a replacement connection', async () => {
  await openContext();
  const pending = deferred<undefined>();
  native.renameRemotePath.mockReturnValue(pending.promise);
  act(() => { contextInput().props.onChangeText('new.rs'); void button('files.commitRename').props.onPress(); });
  native.status.mockReturnValue({ state: 'connected', generation: 2n });
  await act(async () => { pending.resolve(undefined); });
  expect(native.listDirectory).toHaveBeenCalledTimes(1);
});

it('preserves swipe-left reveal, tap-to-close, and confirmed deletion', async () => {
  await mount();
  const responder = jest.mocked(PanResponder.create).mock.calls[0][0];
  const event = {} as never;
  const gesture = { dx: -80, dy: 1, vx: -1 } as never;
  expect(responder.onMoveShouldSetPanResponderCapture!(event, gesture)).toBe(true);
  act(() => {
    responder.onPanResponderGrant!(event, gesture);
    responder.onPanResponderMove!(event, gesture);
    responder.onPanResponderRelease!(event, gesture);
  });
  expect(button('files.deleteEntry:child').parent!.props.accessibilityElementsHidden).toBe(false);
  await act(async () => { await button('files.openDirectory:child').props.onPress(); });
  expect(native.listDirectory).toHaveBeenCalledTimes(1);
  expect(button('files.deleteEntry:child').parent!.props.accessibilityElementsHidden).toBe(true);
  act(() => { responder.onPanResponderRelease!(event, gesture); });
  act(() => { button('files.deleteEntry:child').props.onPress(); });
  expect(native.removeRemotePath).not.toHaveBeenCalled();
  const confirmation = tree.root.findAllByType(ConfirmationPopup).find(node => node.props.visible)!;
  await act(async () => { confirmation.props.onConfirm(); });
  expect(native.removeRemotePath).toHaveBeenCalledWith('/repo/child', true);
  expect(tree.root.findAllByType(RemoteFileContextSheet)).toHaveLength(0);
});

it('opens without focusing the native input and selects the basename only on manual focus', async () => {
  const focus = jest.fn();
  const setNativeProps = jest.fn();
  native.listDirectory.mockResolvedValueOnce({ path: '/repo', entries: [contextFile] });
  await act(async () => {
    tree = create(<RemoteFileManager {...props} />, {
      createNodeMock: element => element.type === Input ? { focus, setNativeProps } : null,
    });
  });
  act(() => { button('files.openFile:main.rs').props.onLongPress(); });
  expect(contextInput().props.autoFocus).toBe(false);
  expect(focus).not.toHaveBeenCalled();
  expect(setNativeProps).not.toHaveBeenCalled();
  act(() => { contextInput().props.onFocus(); });
  expect(focus).not.toHaveBeenCalled();
  expect(setNativeProps).toHaveBeenCalledWith({ selection: { start: 0, end: 4 } });
  act(() => {
    contextInput().props.onChangeText('draft.rs');
    contextInput().props.onSelectionChange();
    contextInput().props.onFocus();
  });
  expect(setNativeProps).toHaveBeenCalledTimes(1);
  expect(contextInput().props.value).toBe('draft.rs');
});

it('retains the menu and shows a connection error after the client runtime is removed', async () => {
  await openContext();
  Object.defineProperty(client, 'activeNative', { value: null });
  Object.defineProperty(client, 'native', { get: () => { throw new Error('Host runtime is not active'); } });
  await act(async () => { await button('files.commitRename').props.onPress(); });
  expect(text()).toContain('common.notConnected');
  expect(contextInput().props.value).toBe(contextFile.name);
});
