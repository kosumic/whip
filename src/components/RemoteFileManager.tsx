import { SwipeableDeleteRow } from './SwipeableDeleteRow';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import type { RuntimeGitCommit, RuntimePreviewInfo, RuntimeRemoteDirectoryListing, RuntimeRemoteFileEntry } from 'react-native-whip-ssh';
import { formatGitDiffSelection } from 'react-native-whip-ssh';
import * as WebBrowser from 'expo-web-browser';
import ArrowDown from 'lucide-react-native/icons/arrow-down';
import ArrowUp from 'lucide-react-native/icons/arrow-up';
import Check from 'lucide-react-native/icons/check';
import ChevronDown from 'lucide-react-native/icons/chevron-down';
import ChevronLeft from 'lucide-react-native/icons/chevron-left';
import { EdgeBackGesture } from './EdgeBackGesture';
import ChevronRight from 'lucide-react-native/icons/chevron-right';
import Download from 'lucide-react-native/icons/download';
import ExternalLink from 'lucide-react-native/icons/external-link';
import FileCode2 from 'lucide-react-native/icons/file-code-corner';
import FileMusic from 'lucide-react-native/icons/file-music';
import FileText from 'lucide-react-native/icons/file-text';
import FileVideo from 'lucide-react-native/icons/file-play';
import Folder from 'lucide-react-native/icons/folder';
import FolderOpen from 'lucide-react-native/icons/folder-open';
import GitCompareArrows from 'lucide-react-native/icons/git-compare-arrows';
import ImageIcon from 'lucide-react-native/icons/image';
import Pencil from 'lucide-react-native/icons/pencil';
import RefreshCw from 'lucide-react-native/icons/refresh-cw';
import SlidersHorizontal from 'lucide-react-native/icons/sliders-horizontal';
import Trash2 from 'lucide-react-native/icons/trash';
import Upload from 'lucide-react-native/icons/upload';
import X from 'lucide-react-native/icons/x';
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { skipToken, useQuery } from '@tanstack/react-query';
import { ActivityIndicator, Alert, AppState, FlatList, Modal, Platform, Pressable, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { formatRemoteFileSize, isRemoteHiddenPath, parentRemotePath, remoteEntryName, remotePreviewKind, sortRemoteEntries, type RemoteFileSortField, type RemotePreviewKind } from '@/src/lib/remoteFiles';
import { APP_FROSTED_GLASS_SURFACE_PROPS, appGlassBackgroundClassName, appGlassModalPresentation } from '@/src/lib/appGlass';
import { REMOTE_FILE_GLASS_SURFACE_PROPS } from '@/src/lib/remoteFileGlass';
import { cn } from '@/src/lib/utils';
import { buildRemoteGitTree, collectRemoteGitFiles, flattenRemoteGitTree, isRemoteGitEntryDeleted, remoteGitStatusLabel, type RemoteGitDiff, type RemoteGitRepository, type RemoteGitStatusEntry } from '@/src/lib/remoteGit';
import type { HerdrClient } from '@/src/services/HerdrClient';
import { cacheRemoteFile, pickLocalFileForUpload, saveCachedRemoteText, type CachedRemoteFile } from '@/src/services/remoteFileTransfer';
import { acquireRemoteImage } from '@/src/services/remoteImageCache';
import { useRemoteFileDownload } from '@/src/hooks/useRemoteFileDownload';
import { RemoteDownloadProgress } from './RemoteDownloadProgress';
import { bestEffortCleanup, reportBackgroundFailure } from '../services/backgroundOperations';
import { operationalErrorDetails, recordOperationalDiagnostic } from '../services/operationalDiagnostics';
import { useRemoteFileViewPreferences } from '@/src/hooks/useRemoteFileViewPreferences';
import { useGitReviewRefresh } from '@/src/hooks/useGitReviewRefresh';
import { discoverRemoteGitRepository, gitCommitFilesQueryOptions, gitStatusQueryOptions, gitSummaryQueryOptions, hasFreshGitStatus, invalidateRemoteGitQueries, loadRemoteGitDiff, loadRemoteGitStatus, remoteConnectionRequest } from '@/src/services/remoteGitQueries';
import { appQueryClient } from '@/src/services/appQueryClient';
import { cachedRemoteDirectory, directoryQueryOptions, invalidateRemoteDirectory, loadRemoteDirectory } from '@/src/services/remoteDirectoryQueries';
import { loadRemoteGitCollapsedPaths, loadRemoteGitMode, saveRemoteGitCollapsedPaths, saveRemoteGitMode } from '@/src/services/remoteGitPreferences';
import { gitReviewKey, loadGitReviewState, rememberGitReviewState, type GitReviewState } from '@/src/services/gitReviewState';
import { colorWithAlpha, useTheme, type ThemeColors } from '@/src/theme';
import { hapticPress } from './app-ui';
import { CodeEditor, CodePreview, type CodeEditorHandle } from './CodePreview';
import { ConfirmationPopup } from './ConfirmationPopup';
import { GlassOverlayHost, GlassSurface, useAppGlassEnabled } from './GlassSurface';
import { MarkdownPreview } from './MarkdownPreview';
import { MermaidPreview } from './MermaidPreview';
import { RemoteGitDiffPreview } from './RemoteGitDiffPreview';
import { RemoteGitRepositorySummary } from './RemoteGitRepositorySummary';
import { RemoteAudioPreview } from './RemoteAudioPreview';
import { RemoteFileContextSheet } from './RemoteFileContextSheet';
import { RemoteTextPreview } from './RemoteTextPreview';
import { PagedRemoteTextPreview } from './PagedRemoteTextPreview';
import { RemoteVideoPreview } from './RemoteVideoPreview';
import { SvgPreview } from './SvgPreview';
import { ZoomableImagePreview } from './ZoomableImagePreview';
import { Button } from './ui/button';
import { Switch } from './ui/switch';
import { Text } from './ui/text';

const EMPTY_GIT_STATUS: readonly RemoteGitStatusEntry[] = [];

type GitDiscoveryState =
  | { status: 'idle' | 'detecting' | 'not-repository'; repository: null }
  | { status: 'found'; repository: RemoteGitRepository }
  | { status: 'failed'; repository: RemoteGitRepository | null; error: string };

interface GitNavigationContext {
  connection: ReturnType<typeof remoteConnectionRequest>;
  hostId: string;
  repository: RemoteGitRepository;
  enabled: boolean;
  modeSave: Promise<void> | null;
  collapsedPathsLoaded: boolean;
  collapsedPathsLoad: Promise<string[]> | null;
}

function createGitContext(connection: GitNavigationContext['connection'], hostId: string, repository: RemoteGitRepository, enabled: boolean): GitNavigationContext {
  return { connection, hostId, repository, enabled, modeSave: null, collapsedPathsLoaded: false, collapsedPathsLoad: null };
}

function matchesGitContext(context: GitNavigationContext | null, connection: GitNavigationContext['connection'], hostId: string, root: string): context is GitNavigationContext {
  return context?.hostId === hostId && context.repository.root === root
    && context.connection.native === connection.native && context.connection.generation === connection.generation;
}

function isInsideRepository(path: string, root: string): boolean {
  return path === root || path.startsWith(root === '/' ? root : `${root}/`);
}

interface Props {
  onAskAgent?: (text: string) => boolean;
  visible: boolean;
  client: HerdrClient;
  hostId: string;
  initialPath: string;
  initialFilePath?: string;
  initialLine?: number;
  onOpenHtmlPreview?: (path: string, isCurrent: () => boolean) => Promise<void>;
  onPathChange: (path: string) => void;
  onFileChange?: (path: string | null) => void;
  onClose: () => void;
}

interface FilePreview {
  unresolvedPath?: string;
  gitCommit?: RuntimeGitCommit | null;
  reviewState?: GitReviewState;
  entry: RuntimeRemoteFileEntry;
  path: string;
  kind: RemotePreviewKind;
  cached: CachedRemoteFile | null;
  content: string | null;
  draft: string;
  editing: boolean;
  error: string | null;
  filePreview: RuntimePreviewInfo | null;
  gitDiff: RemoteGitDiff | null;
  gitStatus: RemoteGitStatusEntry | null;
  initialLine?: number;
}

function createFilePreview(entry: RuntimeRemoteFileEntry, initialLine?: number): FilePreview {
  return {
    entry,
    path: entry.path,
    kind: remotePreviewKind(remoteEntryName(entry), entry.size),
    cached: null,
    content: null,
    draft: '',
    editing: false,
    error: null,
    filePreview: null,
    gitDiff: null,
    gitStatus: null,
    initialLine,
  };
}

interface FileNavigationLocation {
  entry: RuntimeRemoteFileEntry;
  directoryPath: string;
}

const remoteFileSortFields: RemoteFileSortField[] = ['name', 'modified', 'size'];
const remoteFileListContentStyle = {
  paddingHorizontal: 12,
  paddingVertical: 4,
} as const;
const remoteDirectoryListOptions = {
  initialNumToRender: 16,
  maxToRenderPerBatch: 16,
  windowSize: 5,
} as const;
const remoteGitTreeIndentStyles = Array.from({ length: 16 }, (_, depth) => ({
  paddingLeft: 8 + depth * 16,
}));

export function RemoteFileManager({ visible, client, hostId, initialPath, initialFilePath, initialLine, onOpenHtmlPreview, onPathChange, onFileChange, onClose, onAskAgent }: Props) {
  const { colors } = useTheme();
  const appGlassEnabled = useAppGlassEnabled();
  const backgroundClassName = appGlassBackgroundClassName(appGlassEnabled);
  const mutedBackgroundClassName = appGlassEnabled ? 'bg-muted/50' : 'bg-muted';
  const { t } = useTranslation();
  const safeAreaInsets = useSafeAreaInsets();
  const fileViewPreferences = useRemoteFileViewPreferences();
  const {
    showHiddenFiles,
    sortField,
    sortDirection,
    setShowHiddenFiles,
    selectSortField,
  } = fileViewPreferences;
  const [path, setPath] = useState('');
  const [entries, setEntries] = useState<RuntimeRemoteFileEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [otherActionBusy, setActionBusy] = useState(false);
  const [deletingPath, setDeletingPath] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ directoryPath: string; entry: RuntimeRemoteFileEntry } | null>(null);
  const [discardAction, setDiscardAction] = useState<(() => void) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const download = useRemoteFileDownload(client, hostId, visible && !preview?.gitStatus && !preview?.unresolvedPath ? preview?.path : undefined);
  const actionBusy = otherActionBusy;
  // CodeMirror blurs its own scrolling code, isolated from the app behind it.
  const codeSurfaceVisible = preview?.editing || preview?.kind === 'code';
  const FileSurface = codeSurfaceVisible ? View : GlassSurface;
  const [contextEntry, setContextEntry] = useState<RuntimeRemoteFileEntry | null>(null);
  const longPressedPath = useRef<string | null>(null);
  const [sortMenuVisible, setSortMenuVisible] = useState(false);
  const [gitDiscovery, setGitDiscovery] = useState<GitDiscoveryState>({ status: 'idle', repository: null });
  const gitRepository = gitDiscovery.repository;
  const [gitMode, setGitMode] = useState(false);
  const [selectedCommit, setSelectedCommit] = useState<RuntimeGitCommit | null>(null);
  const [gitCollapsedPaths, setGitCollapsedPaths] = useState<Set<string>>(new Set());
  const gitCollapsedPathsRef = useRef(gitCollapsedPaths);
  const [gitOperationBusy, setGitBusy] = useState(false);
  const [gitOperationError, setGitError] = useState<string | null>(null);
  const fileConnection = client.activeNative ? remoteConnectionRequest(client) : null;
  const gitConnection = gitRepository ? fileConnection : null;
  const directoryQuery = useQuery({
    ...(fileConnection && path ? directoryQueryOptions(fileConnection, path)
      : { queryKey: ['remote-directory', 'inactive'], queryFn: skipToken }),
    enabled: false,
  }, appQueryClient);
  const gitStatusQuery = useQuery({
    ...(gitConnection && gitRepository ? gitStatusQueryOptions(gitConnection, gitRepository.root)
      : { queryKey: ['remote-git', 'inactive'], queryFn: skipToken }),
    enabled: false,
  }, appQueryClient);
  const gitCommitFilesQuery = useQuery({
    ...(gitConnection && gitRepository && selectedCommit
      ? gitCommitFilesQueryOptions(gitConnection, gitRepository.root, selectedCommit.id)
      : { queryKey: ['remote-git', 'inactive-commit'], queryFn: skipToken }),
    enabled: Boolean(visible && gitMode && selectedCommit),
  }, appQueryClient);
  const gitStatus = gitMode ? (selectedCommit ? gitCommitFilesQuery.data : gitStatusQuery.data) ?? EMPTY_GIT_STATUS : EMPTY_GIT_STATUS;
  const gitBusy = gitOperationBusy || gitStatusQuery.isFetching || gitCommitFilesQuery.isFetching;
  const gitHasData = Boolean(selectedCommit ? gitCommitFilesQuery.data : gitStatusQuery.data);
  const gitLoading = gitBusy && !gitHasData;
  const gitQueryError = selectedCommit ? gitCommitFilesQuery.error : gitStatusQuery.error;
  const gitError = gitOperationError || (gitDiscovery.status === 'failed' ? gitDiscovery.error : null)
    || (gitMode && gitQueryError ? String(gitQueryError) : null);
  const [reviewRefreshVersion, setReviewRefreshVersion] = useState(0);
  const previewRef = useRef<FilePreview | null>(null);
  // History holds locations only; leaving a file still releases its cache/stream.
  const fileHistoryRef = useRef<FileNavigationLocation[]>([]);
  const closePreviewRef = useRef<(() => void) | null>(null);
  const codeEditorRef = useRef<CodeEditorHandle>(null);
  const pathRef = useRef('');
  const loadedDirectoryRef = useRef('');
  const requestRef = useRef(0);
  const gitRequestRef = useRef(0);
  const gitPendingRef = useRef<number | null>(null);
  const gitContextRef = useRef<GitNavigationContext | null>(null);
  const pdfBrowserRequestRef = useRef<number | null>(null);
  const pdfBrowserLeftAppRef = useRef(false);
  const onPathChangeRef = useRef(onPathChange);
  onPathChangeRef.current = onPathChange;
  const onFileChangeRef = useRef(onFileChange);
  onFileChangeRef.current = onFileChange;
  const visibleEntries = useMemo(() => (showHiddenFiles ? entries : entries.filter(entry => !isRemoteHiddenPath(remoteEntryName(entry)))), [entries, showHiddenFiles]);
  const sortedEntries = useMemo(() => sortRemoteEntries(visibleEntries, sortField, sortDirection), [sortDirection, sortField, visibleEntries]);
  const visibleGitStatus = useMemo(() => (showHiddenFiles ? gitStatus : gitStatus.filter(status => !isRemoteHiddenPath(status.path))), [gitStatus, showHiddenFiles]);
  const gitTree = useMemo(() => buildRemoteGitTree(visibleGitStatus), [visibleGitStatus]);
  const gitTreeRows = useMemo(() => flattenRemoteGitTree(gitTree, gitCollapsedPaths), [gitTree, gitCollapsedPaths]);
  const gitReviewFiles = useMemo(() => collectRemoteGitFiles(gitTree), [gitTree]);
  const gitReviewIndex = preview?.gitStatus ? gitReviewFiles.findIndex(status => status.path === preview.gitStatus?.path) : -1;

  const showDirectoryEntries = useCallback((listing: RuntimeRemoteDirectoryListing) => {
    loadedDirectoryRef.current = listing.path;
    setEntries(listing.entries);
  }, []);

  useEffect(() => {
    if (visible && directoryQuery.data?.path === pathRef.current) showDirectoryEntries(directoryQuery.data);
  }, [directoryQuery.data, showDirectoryEntries, visible]);

  useEffect(() => {
    const current = previewRef.current;
    const changes = gitStatusQuery.data;
    if (!current?.gitStatus || current.gitCommit || !changes) return;
    const status = changes.find(item => item.path === current.gitStatus!.path);
    const updated = { ...current, gitStatus: status ?? current.gitStatus,
      gitDiff: status ? current.gitDiff : { kind: 'empty' as const, rows: [], additions: 0, deletions: 0, hunkRows: [], truncated: false, revision: 'clean' } };
    previewRef.current = updated;
    setPreview(updated);
    if (status) setReviewRefreshVersion(value => value + 1);
  }, [gitStatusQuery.data, gitStatusQuery.dataUpdatedAt]);

  const replacePreview = useCallback(
    (next: FilePreview | null) => {
      const previous = previewRef.current;
      if (previous?.cached && previous.cached !== next?.cached) previous.cached.dispose();
      if (previous?.filePreview && previous.filePreview !== next?.filePreview) {
        bestEffortCleanup(client.native.stopPreview(previous.filePreview.id));
      }
      previewRef.current = next;
      setPreview(next);
    },
    [client],
  );

  const replaceGitCollapsedPaths = useCallback((next: Set<string>) => {
    gitCollapsedPathsRef.current = next;
    setGitCollapsedPaths(next);
  }, []);

  const clearGitContext = useCallback(() => {
    setSelectedCommit(null);
    gitContextRef.current = null;
    setGitDiscovery({ status: 'idle', repository: null });
    setGitMode(false);
    replaceGitCollapsedPaths(new Set());
    setGitBusy(false);
    setGitError(null);
  }, [replaceGitCollapsedPaths]);

  const restoreGitCollapsedPaths = useCallback(async (context: GitNavigationContext, isCurrent: () => boolean) => {
    if (context.collapsedPathsLoaded) return;
    const pending = context.collapsedPathsLoad ?? loadRemoteGitCollapsedPaths(context.hostId, context.repository.root);
    context.collapsedPathsLoad = pending;
    try {
      const paths = await pending;
      if (!isCurrent() || context.collapsedPathsLoaded) return;
      replaceGitCollapsedPaths(new Set(paths));
      context.collapsedPathsLoaded = true;
    } finally {
      if (context.collapsedPathsLoad === pending) context.collapsedPathsLoad = null;
    }
  }, [replaceGitCollapsedPaths]);

  const loadDirectory = useCallback(
    async (requestedPath: string, useCache = true) => {
      const request = ++requestRef.current;
      loadedDirectoryRef.current = '';
      fileHistoryRef.current = [];
      const gitRequest = ++gitRequestRef.current;
      gitPendingRef.current = gitRequest;
      setBusy(true);
      setError(null);
      const knownContext = gitContextRef.current;
      const retainedContext = knownContext?.hostId === hostId
        && knownContext.connection.native === client.activeNative
        && knownContext.connection.isCurrent()
        && isInsideRepository(requestedPath, knownContext.repository.root)
        ? knownContext : null;
      if (retainedContext) setGitDiscovery({ status: 'found', repository: retainedContext.repository });
      else clearGitContext();
      setGitError(null);
      onFileChangeRef.current?.(null);
      replacePreview(null);
      setSelectedCommit(null);
      let connectionIsCurrent = () => true;
      let cachedPath: string | null = null;
      const showListing = (listing: RuntimeRemoteDirectoryListing) => {
        pathRef.current = listing.path;
        setPath(listing.path);
        showDirectoryEntries(listing);
        setBusy(false);
        if (cachedPath !== listing.path) onPathChangeRef.current(listing.path);
      };
      try {
        const connection = remoteConnectionRequest(client);
        connectionIsCurrent = connection.isCurrent;
        if (!useCache) await Promise.all([
          invalidateRemoteDirectory(connection, requestedPath),
          invalidateRemoteGitQueries(connection),
        ]);
        const cached = useCache ? cachedRemoteDirectory(connection, requestedPath) : null;
        if (cached && connectionIsCurrent()) {
          showListing(cached);
          cachedPath = cached.path;
        }
        const listing = await loadRemoteDirectory(connection, requestedPath);
        if (request !== requestRef.current || !connectionIsCurrent()) {
          if (gitRequest === gitRequestRef.current) gitPendingRef.current = null;
          return;
        }
        showListing(listing);
        // Git has its own request lifetime: opening a file may change requestRef
        // without changing the directory whose Git preferences we are restoring.
        const gitIsCurrent = () => gitRequest === gitRequestRef.current && connectionIsCurrent();
        if (!gitIsCurrent()) return;
        // Listings include hidden entries, so a nested .git file or directory
        // invalidates the inherited root without rediscovering ordinary children.
        const nestedRepository = retainedContext && listing.path !== retainedContext.repository.root
          && listing.entries.some(entry => entry.name === '.git');
        const reuseRepository = retainedContext && useCache && !nestedRepository
          && isInsideRepository(listing.path, retainedContext.repository.root);
        if (!reuseRepository) {
          setGitBusy(true);
          if (!retainedContext) setGitDiscovery({ status: 'detecting', repository: null });
        }
        const restoreGit = async () => {
          let persistedGitMode = false;
          let discoveryComplete = false;
          try {
            const repository = reuseRepository ? retainedContext.repository : await discoverRemoteGitRepository(connection, listing.path);
            if (!gitIsCurrent()) return;
            discoveryComplete = true;
            if (!repository) {
              clearGitContext();
              setGitDiscovery({ status: 'not-repository', repository: null });
              return;
            }
            let context = retainedContext?.repository.root === repository.root ? retainedContext : null;
            if (!context) {
              if (gitContextRef.current) clearGitContext();
              setGitDiscovery({ status: 'found', repository });
              const enabled = await loadRemoteGitMode(hostId, repository.root);
              if (!gitIsCurrent()) return;
              context = createGitContext(connection, hostId, repository, enabled);
              gitContextRef.current = context;
            } else {
              context.repository = repository;
              setGitDiscovery({ status: 'found', repository });
            }
            if (context.modeSave) {
              await context.modeSave;
              if (!gitIsCurrent()) return;
            }
            persistedGitMode = context.enabled;
            if (!context.enabled) {
              setGitMode(false);
            } else {
              const cachedStatus = hasFreshGitStatus(connection, repository.root);
              if (appQueryClient.getQueryData(gitStatusQueryOptions(connection, repository.root).queryKey) !== undefined) setGitMode(true);
              if (!cachedStatus || !context.collapsedPathsLoaded) {
                setGitBusy(true);
                setGitError(null);
              }
              await Promise.all([
                loadRemoteGitStatus(connection, repository.root),
                restoreGitCollapsedPaths(context, gitIsCurrent),
              ]);
              if (!gitIsCurrent()) return;
              setGitMode(true);
            }
          } catch (reason) {
            if (gitIsCurrent()) {
              if (persistedGitMode) setGitMode(true);
              if (discoveryComplete) setGitError(String(reason));
              else setGitDiscovery(previous => ({ status: 'failed', repository: previous.repository, error: String(reason) }));
              recordOperationalDiagnostic('error', 'Application', discoveryComplete ? 'remote-git-restore-failed' : 'remote-git-discovery-failed', {
                hostId, path: listing.path, generation: String(connection.generation), ...operationalErrorDetails(reason),
              });
            }
          } finally {
            if (gitRequest === gitRequestRef.current) gitPendingRef.current = null;
            if (gitIsCurrent()) setGitBusy(false);
          }
        };
        void restoreGit();
      } catch (reason) {
        if (gitRequest === gitRequestRef.current) {
          gitPendingRef.current = null;
          setGitBusy(false);
        }
        if (request === requestRef.current && connectionIsCurrent()) {
          if (cachedPath !== null) reportBackgroundFailure(Promise.reject(reason instanceof Error ? reason : new Error(String(reason))), 'remote-directory-refresh');
          else setError(String(reason));
        }
      } finally {
        if (request === requestRef.current && connectionIsCurrent()) setBusy(false);
      }
    },
    [clearGitContext, client, hostId, replacePreview, restoreGitCollapsedPaths, showDirectoryEntries],
  );

  useEffect(() => {
    fileHistoryRef.current = [];
    if (visible && !initialFilePath) {
      reportBackgroundFailure(loadDirectory(initialPath), 'remote-directory-load');
    }
    else {
      requestRef.current += 1;
      gitRequestRef.current += 1;
      loadedDirectoryRef.current = '';
      replacePreview(null);
    }
    return () => {
      requestRef.current += 1;
      gitRequestRef.current += 1;
    };
  }, [initialFilePath, initialPath, loadDirectory, replacePreview, visible]);

  useEffect(
    () => () => {
      const current = previewRef.current;
      current?.cached?.dispose();
      if (current?.filePreview) bestEffortCleanup(client.native.stopPreview(current.filePreview.id));
      previewRef.current = null;
      fileHistoryRef.current = [];
    },
    [client],
  );

  const finishPdfBrowser = useCallback(
    (request: number) => {
      if (pdfBrowserRequestRef.current !== request) return;
      pdfBrowserRequestRef.current = null;
      pdfBrowserLeftAppRef.current = false;
      if (request !== requestRef.current || previewRef.current?.kind !== 'pdf') return;
      closePreviewRef.current?.();
    },
    [],
  );

  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      const request = pdfBrowserRequestRef.current;
      if (request === null) return;
      if (state !== 'active') {
        pdfBrowserLeftAppRef.current = true;
      } else if (pdfBrowserLeftAppRef.current) {
        finishPdfBrowser(request);
      }
    });
    return () => subscription.remove();
  }, [finishPdfBrowser]);

  const openPdfBrowser = async (url: string, request: number) => {
    pdfBrowserRequestRef.current = request;
    pdfBrowserLeftAppRef.current = false;
    try {
      const result = await WebBrowser.openBrowserAsync(url);
      if (result.type !== WebBrowser.WebBrowserResultType.OPENED) finishPdfBrowser(request);
    } catch (reason) {
      if (pdfBrowserRequestRef.current === request) {
        pdfBrowserRequestRef.current = null;
        pdfBrowserLeftAppRef.current = false;
      }
      throw reason;
    }
  };

  const refreshGitChanges = async (repository = gitRepository, force = true) => {
    if (!visible || !repository || (!gitMode && !previewRef.current?.gitStatus) || gitPendingRef.current === gitRequestRef.current || !client.activeNative) return;
    const request = ++gitRequestRef.current;
    const connection = remoteConnectionRequest(client);
    const isCurrent = () => request === gitRequestRef.current && connection.isCurrent();
    gitPendingRef.current = request;
    setGitBusy(true);
    setGitError(null);
    try {
      const directoryPath = pathRef.current;
      if (force) await Promise.all([
        invalidateRemoteDirectory(connection, directoryPath),
        invalidateRemoteGitQueries(connection, repository.root),
      ]);
      const [currentRepository, listing] = await Promise.all([
        discoverRemoteGitRepository(connection, repository.root),
        loadRemoteDirectory(connection, directoryPath),
      ]);
      if (!isCurrent()) return;
      if (pathRef.current === directoryPath) showDirectoryEntries(listing);
      if (!currentRepository) throw new Error(t('files.gitDiffEmpty'));
      let context = gitContextRef.current;
      if (!matchesGitContext(context, connection, hostId, currentRepository.root)) {
        context = createGitContext(connection, hostId, currentRepository, true);
        gitContextRef.current = context;
      }
      const summary = gitSummaryQueryOptions(connection, currentRepository.root);
      await Promise.all([
        loadRemoteGitStatus(connection, currentRepository.root),
        restoreGitCollapsedPaths(context, isCurrent),
        ...(!force && appQueryClient.getQueryData(summary.queryKey) !== undefined
          ? [appQueryClient.fetchInfiniteQuery(summary)] : []),
      ]);
      if (isCurrent()) {
        setGitDiscovery({ status: 'found', repository: currentRepository });
      }
    } catch (reason) {
      if (isCurrent()) setGitError(String(reason));
    } finally {
      if (request === gitRequestRef.current) gitPendingRef.current = null;
      if (isCurrent()) setGitBusy(false);
    }
  };

  useGitReviewRefresh(Boolean(visible && gitRepository && (gitMode || preview?.gitStatus)), () => { void refreshGitChanges(undefined, false); });

  const toggleGitMode = async () => {
    if (!gitRepository || gitPendingRef.current === gitRequestRef.current || !client.activeNative) return;
    const next = !gitMode;
    const request = ++gitRequestRef.current;
    const connection = remoteConnectionRequest(client);
    const isCurrent = () => request === gitRequestRef.current && connection.isCurrent();
    gitPendingRef.current = request;
    setGitBusy(true);
    setGitError(null);
    try {
      // Validate the nearest root when entering Git mode, including direct
      // navigation into a nested repository whose parent was not visited.
      const repository = next ? await discoverRemoteGitRepository(connection, pathRef.current) : gitRepository;
      if (!isCurrent()) return;
      if (!repository) throw new Error(t('files.gitDiffEmpty'));
      let context = gitContextRef.current;
      if (!matchesGitContext(context, connection, hostId, repository.root)) {
        context = createGitContext(connection, hostId, repository, gitMode);
        gitContextRef.current = context;
      }
      setGitDiscovery({ status: 'found', repository });
      const savingContext = context;
      const save = saveRemoteGitMode(hostId, repository.root, next).then(() => {
        savingContext.enabled = next;
      });
      context.modeSave = save;
      try {
        await save;
      } finally {
        if (context.modeSave === save) context.modeSave = null;
      }
      if (!isCurrent()) return;
      setGitMode(next);
      if (!next) setSelectedCommit(null);
      if (next) {
        await Promise.all([
          loadRemoteGitStatus(connection, repository.root),
          restoreGitCollapsedPaths(context, isCurrent),
        ]);
      } else {
        await invalidateRemoteGitQueries(connection, repository.root);
      }
    } catch (reason) {
      if (isCurrent()) setGitError(String(reason));
    } finally {
      if (request === gitRequestRef.current) gitPendingRef.current = null;
      if (isCurrent()) setGitBusy(false);
    }
  };

  const toggleGitDirectory = (directoryPath: string) => {
    if (!gitRepository) return;
    const next = new Set(gitCollapsedPathsRef.current);
    if (next.has(directoryPath)) next.delete(directoryPath);
    else next.add(directoryPath);
    replaceGitCollapsedPaths(next);
    reportBackgroundFailure(
      saveRemoteGitCollapsedPaths(hostId, gitRepository.root, [...next]),
      'remote-git-collapse-persist',
    );
  };

  const updateShowHiddenFiles = (show: boolean) => {
    setShowHiddenFiles(show);
  };

  const openGitChange = async (status: RemoteGitStatusEntry, commit = selectedCommit) => {
    if (!gitRepository) return;
    const connection = remoteConnectionRequest(client);
    fileHistoryRef.current = [];
    onFileChangeRef.current?.(null);
    const request = ++requestRef.current;
    const entryPath = status.absolutePath;
    const entry = remoteGitStatusEntry(status);
    const loadingPreview: FilePreview = {
      entry,
      path: entryPath,
      kind: remotePreviewKind(remoteEntryName(entry), entry.size),
      cached: null,
      content: null,
      draft: '',
      editing: false,
      error: null,
      filePreview: null,
      gitDiff: null,
      gitStatus: status,
      gitCommit: commit,
    };
    replacePreview(loadingPreview);
    try {
      const reviewState = await loadGitReviewState(gitReviewKey(hostId, gitRepository.root, status.path, commit?.id));
      if (request !== requestRef.current || !connection.isCurrent()) return;
      const gitDiff = await loadRemoteGitDiff(connection, gitRepository, status, reviewState.context, reviewState.expansions, commit?.id);
      if (request === requestRef.current && connection.isCurrent()) replacePreview({ ...loadingPreview, gitDiff, reviewState });
    } catch (reason) {
      if (request === requestRef.current) {
        replacePreview({ ...loadingPreview, error: String(reason) });
      }
    }
  };

  const openEntry = async (
    selectedEntry: RuntimeRemoteFileEntry,
    targetLine?: number,
    previous?: FileNavigationLocation,
  ) => {
    const request = ++requestRef.current;
    let entry = selectedEntry;
    let connectionIsCurrent = () => true;
    const isCurrent = () => request === requestRef.current && connectionIsCurrent();
    if (entry.kind === 'symlink') {
      setBusy(true);
      setError(null);
      try {
        const connection = remoteConnectionRequest(client);
        connectionIsCurrent = connection.isCurrent;
        entry = await connection.native.statRemotePath(entry.path);
        if (!isCurrent()) return;
      } catch (reason) {
        if (isCurrent()) setError(String(reason));
        return;
      } finally {
        if (isCurrent()) setBusy(false);
      }
    }
    const name = remoteEntryName(entry);
    const entryPath = entry.path;
    if (entry.kind === 'directory') {
      await loadDirectory(entryPath);
      return;
    }

    const kind = remotePreviewKind(name, entry.size);
    if (kind === 'html') {
      const pendingPreview = previewRef.current;
      setBusy(true);
      setError(null);
      try {
        connectionIsCurrent = remoteConnectionRequest(client).isCurrent;
        if (!onOpenHtmlPreview) throw new Error('HTML browser previews are unavailable.');
        await onOpenHtmlPreview(entryPath, isCurrent);
        if (isCurrent()) {
          fileHistoryRef.current = [];
          onFileChangeRef.current?.(null);
          onClose();
        }
      } catch (reason) {
        if (isCurrent()) {
          if (pendingPreview?.unresolvedPath) replacePreview({ ...pendingPreview, error: String(reason) });
          else setError(String(reason));
        }
      } finally {
        if (isCurrent()) setBusy(false);
      }
      return;
    }
    if (previous && previous.entry.path !== entryPath) fileHistoryRef.current.push(previous);
    const loadingPreview = createFilePreview(entry, targetLine);
    onFileChangeRef.current?.(entryPath);
    replacePreview(loadingPreview);
    if (kind === 'unsupported' || kind === 'paged-text') return;

    let cached: CachedRemoteFile | null = null;
    let filePreview: RuntimePreviewInfo | null = null;
    let connection: ReturnType<typeof remoteConnectionRequest> | null = null;
    try {
      connection = remoteConnectionRequest(client);
      connectionIsCurrent = connection.isCurrent;
      let content: string | null = null;
      if (isSftpStreamPreview(kind)) {
        filePreview = await connection.native.startRemoteFilePreview(entryPath);
      } else if (kind === 'image') {
        const image = await acquireRemoteImage(client, entryPath);
        cached = image;
        entry = { ...entry, size: image.size };
      } else {
        cached = await cacheRemoteFile(client, entryPath, { utf8: kind === 'text' });
        content = isTextPreview(kind) ? await cached.file.text() : null;
      }
      if (!isCurrent()) {
        cached?.dispose();
        if (filePreview) bestEffortCleanup(connection.native.stopPreview(filePreview.id));
        return;
      }
      replacePreview({
        ...loadingPreview,
        entry,
        cached,
        content,
        draft: content || '',
        filePreview,
      });
      if (kind === 'pdf' && filePreview) await openPdfBrowser(filePreview.url, request);
    } catch (reason) {
      cached?.dispose();
      if (filePreview && connection) bestEffortCleanup(connection.native.stopPreview(filePreview.id));
      if (isCurrent()) {
        replacePreview({ ...loadingPreview, error: String(reason) });
      }
    }
  };

  const openRemotePath = async (remotePath: string, targetLine?: number, rememberCurrent = false) => {
    const request = ++requestRef.current;
    const current = rememberCurrent ? previewRef.current : null;
    const previous = current ? { entry: current.entry, directoryPath: pathRef.current } : undefined;
    const loadingPreview: FilePreview = {
      ...createFilePreview({ name: remotePath.split('/').pop() || remotePath, path: remotePath, kind: 'file' }, targetLine),
      unresolvedPath: remotePath,
    };
    const rememberParent = (filePath: string) => {
      const directory = parentRemotePath(filePath);
      if (pathRef.current === directory) return;
      pathRef.current = directory;
      loadedDirectoryRef.current = '';
      setPath(directory);
      setEntries([]);
      onPathChangeRef.current(directory);
    };
    if (!current) {
      rememberParent(remotePath);
      setBusy(false);
      setError(null);
      replacePreview(loadingPreview);
    }
    let connectionIsCurrent = () => true;
    const isCurrent = () => request === requestRef.current && connectionIsCurrent();
    try {
      const connection = remoteConnectionRequest(client);
      connectionIsCurrent = connection.isCurrent;
      // A known path needs only its own metadata. List its parent on Back.
      const entry = await connection.native.statRemotePath(remotePath);
      if (!isCurrent()) return;
      rememberParent(entry.path);
      await openEntry(entry, targetLine, previous);
    } catch (reason) {
      if (isCurrent()) {
        // A broken link leaves the current file and its history intact.
        if (current) throw reason;
        onFileChangeRef.current?.(null);
        replacePreview({ ...loadingPreview, error: String(reason) });
      }
    }
  };

  const openInitialFile = useEffectEvent(async (remotePath: string, targetLine?: number) => {
    await openRemotePath(remotePath, targetLine);
  });

  useEffect(() => {
    if (!visible || !initialFilePath) return;
    reportBackgroundFailure(openInitialFile(initialFilePath, initialLine), 'remote-file-open');
  }, [client, hostId, initialFilePath, initialLine, initialPath, visible]);

  useEffect(() => { setContextEntry(null); }, [visible, initialPath, client]);

  const dismissNow = () => {
    if (actionBusy) return;
    requestRef.current += 1;
    gitRequestRef.current += 1;
    setSortMenuVisible(false);
    setContextEntry(null);
    fileHistoryRef.current = [];
    replacePreview(null);
    onClose();
  };

  const closePreviewNow = () => {
    requestRef.current += 1;
    const previous = fileHistoryRef.current.pop();
    if (previous) {
      pathRef.current = previous.directoryPath;
      setPath(previous.directoryPath);
      if (loadedDirectoryRef.current !== previous.directoryPath) {
        loadedDirectoryRef.current = '';
        setEntries([]);
      }
      setBusy(false);
      setError(null);
      onPathChangeRef.current(previous.directoryPath);
      // Omit the original line target so the saved reading position is restored.
      reportBackgroundFailure(openEntry(previous.entry), 'remote-file-history-open');
    } else {
      onFileChangeRef.current?.(null);
      replacePreview(null);
      if (loadedDirectoryRef.current !== pathRef.current) {
        reportBackgroundFailure(loadDirectory(pathRef.current || initialPath), 'remote-directory-load');
      }
    }
  };
  closePreviewRef.current = closePreviewNow;

  const selectGitCommit = async (commit: RuntimeGitCommit | null) => {
    const request = ++requestRef.current;
    fileHistoryRef.current = [];
    onFileChangeRef.current?.(null);
    replacePreview(null);
    setGitError(null);
    setSelectedCommit(commit);
    if (!commit || !gitRepository || !client.activeNative) return;
    const connection = remoteConnectionRequest(client);
    try {
      const files = await appQueryClient.fetchQuery(gitCommitFilesQueryOptions(connection, gitRepository.root, commit.id));
      if (request !== requestRef.current || !connection.isCurrent()) return;
      const visibleFiles = showHiddenFiles ? files : files.filter(status => !isRemoteHiddenPath(status.path));
      const first = collectRemoteGitFiles(buildRemoteGitTree(visibleFiles))[0];
      if (first) await openGitChange(first, commit);
    } catch {
      // The observed commit-files query presents the error and refresh action.
    }
  };

  const confirmDiscard = (action: () => void) => {
    const current = previewRef.current;
    if (!current?.editing || current.draft === current.content) {
      action();
      return;
    }
    setDiscardAction(() => action);
  };

  const goBack = () => {
    if (actionBusy || discardAction) return;
    if (contextEntry) setContextEntry(null);
    else if (sortMenuVisible) setSortMenuVisible(false);
    else confirmDiscard(preview ? closePreviewNow : dismissNow);
  };

  const updatePreview = (updates: Partial<FilePreview>) => {
    const current = previewRef.current;
    if (current) replacePreview({ ...current, ...updates });
  };

  const savePreview = async (draft: string) => {
    const current = previewRef.current;
    if (!current?.cached || !isTextPreview(current.kind)) return;
    setActionBusy(true);
    try {
      const connection = remoteConnectionRequest(client);
      await saveCachedRemoteText(client, current.cached, parentRemotePath(current.path), draft);
      await invalidateRemoteDirectory(connection, parentRemotePath(current.path));
      updatePreview({
        content: draft,
        draft,
        editing: false,
      });
      Alert.alert(t('files.savedTitle'), t('files.savedCopy', { name: remoteEntryName(current.entry) }));
    } catch (reason) {
      Alert.alert(t('files.saveFailed'), String(reason));
    } finally {
      setActionBusy(false);
    }
  };

  const openSavedDownload = async () => {
    if (!download.openSaved || actionBusy) return;
    setActionBusy(true);
    try {
      await download.openSaved();
    } catch (reason) {
      Alert.alert(t('files.openFailed'), String(reason));
    } finally {
      setActionBusy(false);
    }
  };

  const uploadFile = async () => {
    setActionBusy(true);
    let picked: Awaited<ReturnType<typeof pickLocalFileForUpload>> = null;
    try {
      picked = await pickLocalFileForUpload();
      if (!picked) return;
      await client.native.startUpload(picked.nativePath, path).result;
      const uploadedName = picked.name;
      await loadDirectory(path, false);
      Alert.alert(t('files.uploadedTitle'), t('files.uploadedCopy', { name: uploadedName }));
    } catch (reason) {
      Alert.alert(t('files.uploadFailed'), String(reason));
    } finally {
      picked?.dispose();
      setActionBusy(false);
    }
  };

  const deleteEntry = async (entry: RuntimeRemoteFileEntry, directoryPath: string) => {
    const name = remoteEntryName(entry);
    const entryPath = entry.path;
    const request = requestRef.current;
    setDeletingPath(entryPath);
    try {
      const connection = remoteConnectionRequest(client);
      await client.native.removeRemotePath(entryPath, entry.kind === 'directory');
      if (pathRef.current === directoryPath) {
        // A background listing started before deletion must not restore the row.
        if (request === requestRef.current) requestRef.current += 1;
        setEntries(current => current.filter(candidate => remoteEntryName(candidate) !== name));
      }
      await invalidateRemoteDirectory(connection, directoryPath);
    } catch (reason) {
      Alert.alert(t('files.deleteFailed', { name }), String(reason));
    } finally {
      setDeletingPath(null);
    }
  };

  const confirmDeleteEntry = (entry: RuntimeRemoteFileEntry) => {
    setDeleteTarget({ entry, directoryPath: path });
  };

  const previewLoading = preview && !preview.error && (preview.unresolvedPath || (preview.gitStatus ? !preview.gitDiff : preview.kind !== 'unsupported' && preview.kind !== 'paged-text' && (isSftpStreamPreview(preview.kind) ? !preview.filePreview : !preview.cached)));
  const canEdit = preview && !preview.gitStatus && isTextPreview(preview.kind) && Boolean(preview.cached) && preview.content !== null;
  const previewProgressIdentity = preview ? {
    hostId,
    remotePath: preview.path,
    fileSize: preview.entry.size ?? 0,
    modificationDate: preview.entry.modifiedAt?.toString() || '',
  } : null;

  const overlays = (
    <>
      {sortMenuVisible ? (
        <View className="absolute inset-0 z-50 justify-end">
          <Pressable accessibilityLabel={t('common.close')} className="absolute inset-0 bg-black/55" onPress={() => setSortMenuVisible(false)} />
          <GlassSurface {...REMOTE_FILE_GLASS_SURFACE_PROPS} className={cn('rounded-t-[22px] border-t px-4 pt-4', appGlassEnabled ? 'border-white/30 dark:border-white/10' : 'border-border')} fallbackClassName="bg-card" style={{ paddingBottom: Math.max(16, safeAreaInsets.bottom) }}>
            <View className="mb-3 flex-row items-center">
              <Text className="min-w-0 flex-1 text-[18px] font-semibold text-foreground">{t('files.optionsTitle')}</Text>
              <Button accessibilityLabel={t('common.close')} className="size-10 rounded-full px-0" variant="ghost" onPress={() => setSortMenuVisible(false)}>
                <X size={19} color={colors.text} />
              </Button>
            </View>
            <View className={cn('min-h-[68px] flex-row items-center rounded-lg border border-border px-3.5 py-3', backgroundClassName)}>
              <View className="min-w-0 flex-1 pr-4">
                <Text className="text-[14px] font-semibold text-foreground">{t('files.showHidden')}</Text>
                <Text className="mt-0.5 text-[10px] leading-[14px] text-muted-foreground">{t('files.showHiddenCopy')}</Text>
              </View>
              <Switch accessibilityLabel={t('files.showHidden')} checked={showHiddenFiles} onCheckedChange={updateShowHiddenFiles} />
            </View>
            {!gitMode ? (
              <>
                <Text className="mb-2 mt-4 text-[11px] font-semibold uppercase tracking-[1px] text-muted-foreground">{t('files.sortBy')}</Text>
                <View className="overflow-hidden rounded-lg border border-border">
                  {remoteFileSortFields.map((field, index) => {
                    const selected = field === sortField;
                    return (
                      <Button
                        key={field}
                        accessibilityRole="radio"
                        accessibilityState={{ selected }}
                        className={cn('min-h-[58px] justify-start rounded-none px-3.5', index > 0 && 'border-t border-border', appGlassEnabled && selected && 'bg-secondary/50')}
                        variant={selected ? 'secondary' : 'ghost'}
                        onPress={hapticPress(() => selectSortField(field))}
                      >
                        <Text className="min-w-0 flex-1 text-left text-sm font-medium">{t(`files.sort.${field}`)}</Text>
                        {selected ? (
                          <View className="items-end">
                            <View className="flex-row items-center gap-1.5">
                              <Text className="text-[11px] font-semibold text-primary">{t(`files.sort.${sortDirection}`)}</Text>
                              {sortDirection === 'ascending' ? <ArrowUp size={16} color={colors.primary} /> : <ArrowDown size={16} color={colors.primary} />}
                            </View>
                            <Text className="mt-0.5 text-[8px] text-muted-foreground">{t('files.sortTapAgain')}</Text>
                          </View>
                        ) : null}
                      </Button>
                    );
                  })}
                </View>
              </>
            ) : null}
          </GlassSurface>
        </View>
      ) : null}
      {contextEntry ? (
        <RemoteFileContextSheet key={contextEntry.path} entry={contextEntry} client={client} hostId={hostId} onClose={() => setContextEntry(null)} onBusyChange={setActionBusy} onChanged={() => loadDirectory(pathRef.current, false)} />
      ) : null}
      <ConfirmationPopup
        confirmLabel={t('files.discard')}
        copy={t('files.discardCopy')}
        icon={Trash2}
        title={t('files.discardTitle')}
        visible={discardAction !== null}
        onCancel={() => setDiscardAction(null)}
        onConfirm={() => {
          const action = discardAction;
          setDiscardAction(null);
          action?.();
        }}
      />
      <ConfirmationPopup
        confirmLabel={t('common.delete')}
        copy={t(deleteTarget?.entry.kind === 'directory' ? 'files.deleteDirectoryCopy' : 'files.deleteFileCopy')}
        detail={deleteTarget
          ? deleteTarget.entry.path
          : undefined}
        detailIcon={deleteTarget?.entry.kind === 'directory' ? Folder : FileText}
        icon={Trash2}
        title={t('files.deleteTitle', {
          name: deleteTarget ? remoteEntryName(deleteTarget.entry) : '',
        })}
        visible={deleteTarget !== null}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          const target = deleteTarget;
          setDeleteTarget(null);
          if (target) {
            reportBackgroundFailure(
              deleteEntry(target.entry, target.directoryPath),
              'remote-entry-delete',
            );
          }
        }}
      />
    </>
  );

  return (
    <Modal {...appGlassModalPresentation(appGlassEnabled, Platform.OS)} animationType="slide" onRequestClose={goBack} statusBarTranslucent visible={visible}>
      <EdgeBackGesture style={{ flex: 1 }} enabled={visible && !actionBusy && !discardAction} onBack={goBack}>
      <KeyboardAvoidingView behavior="padding" automaticOffset style={{ flex: 1 }}>
      <GlassOverlayHost overlays={overlays}>
        <FileSurface
          {...(codeSurfaceVisible ? {} : {
            ...REMOTE_FILE_GLASS_SURFACE_PROPS,
            ...(preview ? APP_FROSTED_GLASS_SURFACE_PROPS : {}),
            fallbackClassName: 'bg-background',
          })}
          className="flex-1"
          style={{
            backgroundColor: codeSurfaceVisible ? colors.canvas : undefined,
            paddingTop: safeAreaInsets.top,
            paddingBottom: safeAreaInsets.bottom,
          }}
        >
          <View className="flex-1" accessibilityElementsHidden={contextEntry !== null} importantForAccessibility={contextEntry ? 'no-hide-descendants' : 'auto'}>
          {preview ? (
            <>
              <View className={cn('h-14 flex-row items-center border-b border-border', backgroundClassName)}>
                <Button accessibilityLabel={t(fileHistoryRef.current.length ? 'files.backToPreviousFile' : 'files.backToDirectory')} className="h-14 w-11 rounded-none px-0" disabled={actionBusy} variant="ghost" onPress={() => confirmDiscard(closePreviewNow)}>
                  <ChevronLeft size={21} color={colors.text} />
                </Button>
                <View className="min-w-0 flex-1 px-1">
                  <Text numberOfLines={1} className="text-[14px] font-bold text-foreground">
                    {remoteEntryName(preview.entry)}
                  </Text>
                  <Text numberOfLines={1} className="font-mono text-[8px] text-muted-foreground">
                    {preview.path}
                  </Text>
                </View>
                {canEdit &&
                  (preview.editing ? (
                    <>
                      <Button
                        accessibilityLabel={t('files.cancelEdit')}
                        className="h-14 w-11 rounded-none px-0"
                        disabled={actionBusy}
                        variant="ghost"
                        onPress={() =>
                          updatePreview({
                            editing: false,
                            draft: preview.content || '',
                          })
                        }
                      >
                        <X size={18} color={colors.textSecondary} />
                      </Button>
                      <Button accessibilityLabel={t('files.save')} className="h-14 w-11 rounded-none px-0" disabled={actionBusy} variant="ghost" onPress={hapticPress(() => codeEditorRef.current?.save())}>
                        {actionBusy ? <ActivityIndicator size="small" color={colors.primary} /> : <Check size={19} color={colors.primary} />}
                      </Button>
                    </>
                  ) : (
                    <Button accessibilityLabel={t('files.edit')} className="h-14 w-11 rounded-none px-0" disabled={actionBusy} variant="ghost" onPress={hapticPress(() => updatePreview({ editing: true }))}>
                      <Pencil size={17} color={colors.text} />
                    </Button>
                  ))}
                {!preview.editing && !preview.gitStatus && (
                  <Button accessibilityLabel={t('files.download')} className="h-14 w-11 rounded-none px-0" disabled={actionBusy || Boolean(preview.unresolvedPath)} variant="ghost" onPress={hapticPress(download.start)}>
                    <Download size={18} color={colors.text} />
                  </Button>
                )}
                {!preview.editing && download.openSaved ? (
                  <Button accessibilityLabel={t('files.openInFileBrowser')} className="h-14 w-11 rounded-none px-0" disabled={actionBusy} variant="ghost" onPress={hapticPress(openSavedDownload)}>
                    <FolderOpen size={19} color={colors.text} />
                  </Button>
                ) : null}
                <Button accessibilityLabel={t('files.close')} className="h-14 w-11 rounded-none px-0" disabled={actionBusy} variant="ghost" onPress={() => confirmDiscard(dismissNow)}>
                  <X size={19} color={colors.text} />
                </Button>
              </View>
              <RemoteDownloadProgress progress={download.progress} onCancel={download.cancel} onRetry={download.start} />
              {visible && preview.gitStatus && gitConnection && gitRepository ? (
                <RemoteGitRepositorySummary key="preview-summary" connection={gitConnection} root={gitRepository.root} compact onSelectCommit={commit => { void selectGitCommit(commit); }} />
              ) : null}
              {preview.gitCommit ? (
                <View className="flex-row items-start gap-2 border-b border-border px-3 py-2">
                  <Text className="shrink-0 font-mono text-[11px] text-muted-foreground">{preview.gitCommit.shortId}</Text>
                  <Text selectable className="min-w-0 flex-1 text-[12px] font-semibold">{preview.gitCommit.subject}</Text>
                </View>
              ) : null}
              {preview.gitStatus && gitReviewIndex >= 0 ? (
                <View className="h-12 flex-row items-center border-b border-border px-2">
                  <Button accessibilityLabel={t('files.gitPreviousFile')} className="size-11 rounded-full px-0" disabled={gitReviewIndex === 0} variant="ghost" onPress={hapticPress(() => openGitChange(gitReviewFiles[gitReviewIndex - 1]))}>
                    <ChevronLeft size={19} color={colors.text} />
                  </Button>
                  <Text className="flex-1 text-center text-[12px] text-muted-foreground">
                    {t('files.gitFilePosition', { current: gitReviewIndex + 1, total: gitReviewFiles.length })}
                  </Text>
                  <Button accessibilityLabel={t('files.gitNextFile')} className="size-11 rounded-full px-0" disabled={gitReviewIndex === gitReviewFiles.length - 1} variant="ghost" onPress={hapticPress(() => openGitChange(gitReviewFiles[gitReviewIndex + 1]))}>
                    <ChevronRight size={19} color={colors.text} />
                  </Button>
                </View>
              ) : null}
              {preview.editing ? (
                <CodeEditor ref={codeEditorRef} editable={!actionBusy} filename={remoteEntryName(preview.entry)} onChangeText={draft => updatePreview({ draft })} onSave={savePreview} progressIdentity={previewProgressIdentity!} value={preview.draft} />
              ) : preview.error ? (
                <FileErrorState
                  error={preview.error}
                  title={t('files.openFailed')}
                  onRetry={() => (preview.unresolvedPath ? openRemotePath(preview.unresolvedPath, preview.initialLine) : preview.gitStatus ? openGitChange(preview.gitStatus, preview.gitCommit) : openEntry(preview.entry, preview.initialLine))}
                />
              ) : previewLoading ? (
                <FileLoadingState label={t('files.opening')} />
              ) : preview.gitStatus && preview.gitDiff ? (
                <RemoteGitDiffPreview
                  key={`${preview.gitCommit?.id ?? 'worktree'}:${preview.path}`}
                  diff={preview.gitDiff}
                  filename={preview.gitStatus.path}
                  reviewState={preview.reviewState}
                  onReviewStateChange={state => rememberGitReviewState(gitReviewKey(hostId, gitRepository!.root, preview.gitStatus!.path, preview.gitCommit?.id), state)}
                  refreshVersion={reviewRefreshVersion}
                  refreshError={gitError}
                  refreshing={gitBusy}
                  onRefresh={() => { void refreshGitChanges(); }}
                  onLoadContext={(context, expansions) => loadRemoteGitDiff(remoteConnectionRequest(client), gitRepository!, preview.gitStatus!, context, expansions, preview.gitCommit?.id)}
                  onAskAgent={onAskAgent ? rows => {
                    const selection = formatGitDiffSelection(preview.path, rows);
                    if (!selection) {
                      Alert.alert(t('files.gitSelectionTooLarge'), t('files.gitSelectionTooLargeCopy'));
                      return;
                    }
                    const revision = preview.gitCommit ? `\n${preview.gitCommit.id} ${preview.gitCommit.subject}` : '';
                    if (!onAskAgent(`${t('files.gitAskPrompt')}${revision}\n\n${selection}`)) {
                      Alert.alert(t('files.gitAgentUnavailable'));
                    }
                  } : undefined}
                  onOpenFile={
                    preview.gitCommit || isRemoteGitEntryDeleted(preview.gitStatus)
                      ? null
                      : () => {
                          openRemotePath(preview.path).catch(reason => {
                            if (previewRef.current === preview) {
                              updatePreview({ error: String(reason) });
                            }
                          });
                        }
                  }
                />
              ) : preview.kind === 'unsupported' ? (
                <View className="flex-1 items-center justify-center p-8">
                  <FileText size={30} color={colors.textSecondary} />
                  <Text className="mt-4 text-center text-[15px] font-semibold">{t('files.previewUnavailable')}</Text>
                  <Text className="mt-2 text-center text-[12px] leading-[18px] text-muted-foreground">
                    {t('files.previewUnavailableCopy', {
                      size: formatRemoteFileSize(preview.entry.size ?? -1),
                    })}
                  </Text>
                </View>
              ) : preview.kind === 'paged-text' ? (
                <PagedRemoteTextPreview key={preview.path} client={client} initialLine={preview.initialLine} progressIdentity={previewProgressIdentity!} />
              ) : preview.kind === 'image' && preview.cached ? (
                <View className={cn('flex-1 p-3', appGlassBackgroundClassName(appGlassEnabled, 'bg-terminal-canvas'))}>
                  <ZoomableImagePreview accessibilityLabel={remoteEntryName(preview.entry)} uri={preview.cached.uri} />
                </View>
              ) : preview.kind === 'video' && preview.filePreview ? (
                <RemoteVideoPreview filename={remoteEntryName(preview.entry)} progressIdentity={previewProgressIdentity!} uri={preview.filePreview.url} />
              ) : preview.kind === 'audio' && preview.filePreview ? (
                <RemoteAudioPreview filename={remoteEntryName(preview.entry)} progressIdentity={previewProgressIdentity!} uri={preview.filePreview.url} />
              ) : preview.kind === 'pdf' && preview.filePreview ? (
                <View className="flex-1 items-center justify-center p-8">
                  <FileText size={34} color={colors.textSecondary} />
                  <Text className="mt-4 text-center text-[16px] font-semibold">{t('files.pdfBrowserTitle')}</Text>
                  <Text className="mt-2 max-w-[320px] text-center text-[12px] leading-[18px] text-muted-foreground">{t('files.pdfBrowserCopy')}</Text>
                  <Button
                    className="mt-5 rounded-full"
                    variant="secondary"
                    onPress={hapticPress(() => {
                      openPdfBrowser(preview.filePreview!.url, requestRef.current).catch(reason => {
                        Alert.alert(t('files.openFailed'), String(reason));
                      });
                    })}
                  >
                    <ExternalLink size={16} color={colors.text} />
                    <Text>{t('files.openPdf')}</Text>
                  </Button>
                </View>
              ) : preview.kind === 'svg' ? (
                <SvgPreview content={preview.content || ''} filename={remoteEntryName(preview.entry)} />
              ) : preview.kind === 'markdown' ? (
                <MarkdownPreview key={preview.path} client={client} content={preview.content || ''} onOpenRemotePath={remotePath => openRemotePath(remotePath, undefined, true)} progressIdentity={previewProgressIdentity!} remotePath={preview.path} />
              ) : preview.kind === 'mermaid' ? (
                <MermaidPreview content={preview.content || ''} filename={remoteEntryName(preview.entry)} />
              ) : preview.kind === 'code' ? (
                <CodePreview content={preview.content || ''} filename={remoteEntryName(preview.entry)} initialLine={preview.initialLine} progressIdentity={previewProgressIdentity!} />
              ) : (
                <RemoteTextPreview content={preview.content || ''} initialLine={preview.initialLine} progressIdentity={previewProgressIdentity!} />
              )}
            </>
          ) : (
            <>
              <View className={cn('h-14 flex-row items-center border-b border-border px-1', backgroundClassName)}>
                <View className="size-11 items-center justify-center">
                  <FolderOpen size={20} color={colors.text} />
                </View>
                <View className="min-w-0 flex-1">
                  <Text className="text-[17px] font-bold text-foreground">{t('files.title')}</Text>
                  <Text className="text-[8px] uppercase tracking-[1px] text-muted-foreground">{t(gitMode ? 'files.gitRemote' : 'files.remote')}</Text>
                </View>
                <Button accessibilityLabel={t('files.close')} className="size-11 rounded-full px-0" variant="ghost" onPress={dismissNow}>
                  <X size={19} color={colors.text} />
                </Button>
              </View>
              <View className={cn('h-12 flex-row items-center border-b border-border', appGlassEnabled ? 'bg-card/35' : 'bg-card')}>
                <Button accessibilityLabel={t('files.parentDirectory')} className="h-12 w-12 rounded-none px-0" disabled={!path || path === '/' || busy || actionBusy} variant="ghost" onPress={hapticPress(() => loadDirectory(parentRemotePath(path)))}>
                  <ChevronLeft size={20} color={colors.text} />
                </Button>
                <Text numberOfLines={1} className="min-w-0 flex-1 text-[10px] text-foreground">
                  {gitMode ? gitRepository?.root : path || initialPath}
                </Text>
                {gitRepository ? (
                  <Button accessibilityLabel={t('files.gitMode')} accessibilityRole="switch" accessibilityState={{ checked: gitMode }} className="h-12 w-12 rounded-none px-0" disabled={busy || actionBusy || gitBusy} variant={gitMode ? 'secondary' : 'ghost'} onPress={hapticPress(toggleGitMode)}>
                    {gitBusy ? <ActivityIndicator size="small" color={colors.primary} /> : <GitCompareArrows size={18} color={gitMode ? colors.primary : colors.text} />}
                  </Button>
                ) : gitBusy || gitDiscovery.status === 'detecting' ? (
                  <View className="h-12 w-12 items-center justify-center" accessibilityLabel={t('files.gitLoading')}>
                    <ActivityIndicator size="small" color={colors.primary} />
                  </View>
                ) : null}
                <Button accessibilityLabel={t('files.options')} className="h-12 w-12 rounded-none px-0" disabled={busy || actionBusy} variant="ghost" onPress={hapticPress(() => setSortMenuVisible(true))}>
                  <SlidersHorizontal size={18} color={colors.text} />
                </Button>
                <Button accessibilityLabel={t('files.upload')} className="h-12 w-12 rounded-none px-0" disabled={busy || actionBusy || !path} variant="ghost" onPress={hapticPress(uploadFile)}>
                  {actionBusy ? <ActivityIndicator size="small" color={colors.primary} /> : <Upload size={18} color={colors.text} />}
                </Button>
                <Button accessibilityLabel={t('files.refresh')} className="h-12 w-12 rounded-none px-0" disabled={busy || actionBusy || gitBusy} variant="ghost" onPress={hapticPress(() => (gitMode ? refreshGitChanges() : loadDirectory(path || initialPath, false)))}>
                  <RefreshCw size={18} color={colors.text} />
                </Button>
              </View>
              {visible && gitMode && gitConnection && gitRepository ? (
                <RemoteGitRepositorySummary key="overview-summary" connection={gitConnection} root={gitRepository.root} compact={Boolean(selectedCommit)} onSelectCommit={commit => { void selectGitCommit(commit); }} />
              ) : null}
              {gitMode && selectedCommit ? (
                <View className="flex-row items-center gap-2 border-b border-border px-3 py-1">
                  <View className="min-w-0 flex-1">
                    <Text className="font-mono text-[10px] text-muted-foreground">{selectedCommit.shortId}</Text>
                    <Text selectable className="text-[12px] font-semibold">{selectedCommit.subject}</Text>
                  </View>
                  <Button accessibilityLabel={t('files.gitWorkingTree')} variant="secondary" onPress={() => { void selectGitCommit(null); }}><Text>{t('files.gitWorkingTree')}</Text></Button>
                </View>
              ) : null}
              {!gitMode && gitError && (
                <View className="flex-row items-center gap-3 border-b border-border px-3 py-2">
                  <View className="min-w-0 flex-1">
                    <Text accessibilityRole="alert" className="text-[12px] font-semibold text-destructive">
                      {t(gitDiscovery.status === 'failed' ? 'files.gitDetectionFailed' : 'files.gitFailed')}
                    </Text>
                    <Text selectable numberOfLines={3} className="mt-1 text-[10px] text-muted-foreground">{gitError}</Text>
                  </View>
                  <Button accessibilityLabel={t('files.retryGitDiscovery')} disabled={busy || actionBusy || gitBusy} variant="secondary" onPress={hapticPress(() => loadDirectory(pathRef.current || initialPath, false))}>
                    <RefreshCw size={16} color={colors.text} />
                    <Text>{t('files.retry')}</Text>
                  </Button>
                </View>
              )}
              {gitMode && gitHasData && gitError ? (
                <Text accessibilityRole="alert" className="border-b border-border px-3 py-2 text-[12px] text-destructive">{gitError}</Text>
              ) : null}
              {busy ? (
                <FileLoadingState label={t('files.loading')} />
              ) : error ? (
                <FileErrorState
                  error={error}
                  title={t('files.listFailed')}
                  onRetry={() => loadDirectory(path || initialPath)}
                />
              ) : gitMode && gitLoading ? (
                <FileLoadingState label={t('files.gitLoading')} />
              ) : gitMode && gitError && !gitHasData ? (
                <FileErrorState
                  error={gitError}
                  title={t('files.gitFailed')}
                  onRetry={refreshGitChanges}
                />
              ) : gitMode && gitTreeRows.length ? (
                <FlatList
                  contentContainerStyle={remoteFileListContentStyle}
                  data={gitTreeRows}
                  initialNumToRender={30}
                  keyExtractor={row => row.key}
                  maxToRenderPerBatch={40}
                  renderItem={({ item: row }) => {
                    const indentStyle = remoteGitTreeIndentStyles[Math.min(row.depth, remoteGitTreeIndentStyles.length - 1)];
                    if (row.kind === 'directory') {
                      const expanded = !gitCollapsedPaths.has(row.path);
                      return (
                        <Button
                          accessibilityLabel={t(expanded ? 'files.gitCollapseFolder' : 'files.gitExpandFolder', { path: row.path })}
                          accessibilityState={{ expanded }}
                          className={cn('h-auto min-h-[52px] justify-start gap-2 rounded-none border-b border-border py-2 pr-2', backgroundClassName)}
                          style={indentStyle}
                          variant="ghost"
                          onPress={hapticPress(() => toggleGitDirectory(row.path))}
                        >
                          {expanded ? <ChevronDown size={17} color={colors.textSecondary} /> : <ChevronRight size={17} color={colors.textSecondary} />}
                          {expanded ? <FolderOpen size={18} color={colors.primary} /> : <Folder size={18} color={colors.primary} />}
                          <Text numberOfLines={1} className="min-w-0 flex-1 text-left font-mono text-[11px] font-semibold text-foreground">
                            {row.name}
                          </Text>
                          <View className={cn('min-w-7 items-center rounded-full px-2 py-1', mutedBackgroundClassName)}>
                            <Text className="font-mono text-[8px] font-bold text-muted-foreground">{row.changeCount}</Text>
                          </View>
                        </Button>
                      );
                    }
                    const status = row.status;
                    const label = remoteGitStatusLabel(status);
                    const tone = remoteGitStatusColor(status, colors);
                    return (
                      <Button
                        accessibilityLabel={t('files.gitOpenChange', {
                          path: status.path,
                        })}
                        className={cn('h-auto min-h-[58px] justify-start gap-3 rounded-none border-b border-border py-2 pr-2', backgroundClassName)}
                        style={indentStyle}
                        variant="ghost"
                        onPress={hapticPress(() => openGitChange(status))}
                      >
                        <View className={cn('size-9 items-center justify-center rounded-lg', mutedBackgroundClassName)}>
                          <FileCode2 size={18} color={tone} />
                        </View>
                        <View className="min-w-0 flex-1 items-start">
                          <Text numberOfLines={1} className="text-left font-mono text-[11px] font-semibold text-foreground">
                            {row.name}
                          </Text>
                          <Text numberOfLines={1} className="mt-0.5 font-mono text-[8px] text-muted-foreground">
                            {status.originalPath
                              ? t('files.gitRenamedFrom', {
                                  path: status.originalPath,
                                })
                              : status.path}
                          </Text>
                        </View>
                        <View className="min-w-8 items-center rounded-full px-2 py-1" style={{ backgroundColor: colorWithAlpha(tone, '20') }}>
                          <Text className="font-mono text-[9px] font-black" style={{ color: tone }}>
                            {label}
                          </Text>
                        </View>
                        <ChevronRight size={17} color={colors.textTertiary} />
                      </Button>
                    );
                  }}
                  windowSize={10}
                />
              ) : gitMode && gitStatus.length && !showHiddenFiles ? (
                <HiddenOnlyState onShow={() => updateShowHiddenFiles(true)} />
              ) : gitMode ? (
                <View className="flex-1 items-center justify-center p-8">
                  <GitCompareArrows size={30} color={colors.working} />
                  <Text className="mt-4 text-[15px] font-semibold text-foreground">{t(selectedCommit ? 'files.gitEmptyCommit' : 'files.gitClean')}</Text>
                  {!selectedCommit ? <Text className="mt-2 text-center text-[12px] leading-[18px] text-muted-foreground">{t('files.gitCleanCopy')}</Text> : null}
                </View>
              ) : sortedEntries.length ? (
                <FlatList
                  key={`directory:${path}`}
                  className="flex-1"
                  contentContainerStyle={remoteFileListContentStyle}
                  data={sortedEntries}
                  extraData={{ deletingPath, actionBusy, contextEntry }}
                  keyExtractor={entry => entry.path}
                  {...remoteDirectoryListOptions}
                  renderItem={({ item: entry }) => {
                    const name = remoteEntryName(entry);
                    const directory = entry.kind === 'directory';
                    const kind = remotePreviewKind(name, entry.size);
                    return (
                      <SwipeableDeleteRow key={entry.path} deleting={deletingPath === entry.path} disabled={Boolean(deletingPath) || actionBusy || contextEntry !== null} name={name} onDelete={() => confirmDeleteEntry(entry)}>
                        {({ actionsOpen, closeActions }) => (
                          <Button
                            accessibilityLabel={t(directory ? 'files.openDirectory' : 'files.openFile', { name })}
                            className={cn('h-auto min-h-[62px] justify-start gap-3 rounded-none px-2 py-2', backgroundClassName)}
                            disabled={Boolean(deletingPath) || actionBusy || contextEntry !== null}
                            variant="ghost"
                            delayLongPress={450}
                            onPressIn={() => { longPressedPath.current = null; }}
                            onLongPress={hapticPress(() => {
                              longPressedPath.current = entry.path;
                              closeActions();
                              if (!client.activeNative) { Alert.alert(t('common.notConnected')); return; }
                              setContextEntry(entry);
                            })}
                            onPress={hapticPress(() => {
                              if (longPressedPath.current === entry.path) return;
                              if (actionsOpen) closeActions();
                              else reportBackgroundFailure(openEntry(entry), 'remote-entry-open');
                            })}
                          >
                            <View className={cn('size-9 items-center justify-center rounded-lg', mutedBackgroundClassName)}>
                              {directory ? (
                                <Folder size={18} color={colors.primary} />
                              ) : kind === 'image' || kind === 'svg' ? (
                                <ImageIcon size={18} color={colors.textSecondary} />
                              ) : kind === 'video' ? (
                                <FileVideo size={18} color={colors.textSecondary} />
                              ) : kind === 'audio' ? (
                                <FileMusic size={18} color={colors.textSecondary} />
                              ) : kind === 'code' || kind === 'html' || kind === 'mermaid' ? (
                                <FileCode2 size={18} color={colors.textSecondary} />
                              ) : (
                                <FileText size={18} color={colors.textSecondary} />
                              )}
                            </View>
                            <View className="min-w-0 flex-1 items-start">
                              <Text numberOfLines={1} className="text-left text-[13px] font-semibold text-foreground">
                                {name}
                              </Text>
                              <Text numberOfLines={1} className="mt-0.5 text-[8px] text-muted-foreground">
                                {directory ? t('files.directory') : formatRemoteFileSize(entry.size ?? -1)}
                                {formatRemoteModificationDate(entry.modifiedAt) ? ` · ${formatRemoteModificationDate(entry.modifiedAt)}` : ''}
                              </Text>
                            </View>
                            <ChevronRight size={17} color={colors.textTertiary} />
                          </Button>
                        )}
                      </SwipeableDeleteRow>
                    );
                  }}
                />
              ) : entries.length && !showHiddenFiles ? (
                <HiddenOnlyState onShow={() => updateShowHiddenFiles(true)} />
              ) : (
                <View className="flex-1 items-center justify-center p-8">
                  <FolderOpen size={30} color={colors.textSecondary} />
                  <Text className="mt-4 text-[15px] font-semibold">{t('files.empty')}</Text>
                </View>
              )}
            </>
          )}
          </View>
        </FileSurface>
      </GlassOverlayHost>
      </KeyboardAvoidingView>
      </EdgeBackGesture>
    </Modal>
  );
}

function FileLoadingState({ label }: { label: string }) {
  const { colors } = useTheme();
  return (
    <View className="flex-1 items-center justify-center gap-3 p-8">
      <ActivityIndicator color={colors.primary} />
      <Text className="text-[12px] text-muted-foreground">{label}</Text>
    </View>
  );
}

function FileErrorState({ title, error, onRetry }: { title: string; error: string; onRetry: () => void | Promise<void> }) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  return (
    <View className="flex-1 items-center justify-center p-8">
      <Text className="text-center text-[14px] font-semibold text-destructive">{title}</Text>
      <Text className="mt-2 text-center text-[9px] leading-[14px] text-muted-foreground">{error}</Text>
      <Button className="mt-5 rounded-full" variant="secondary" onPress={hapticPress(onRetry)}>
        <RefreshCw size={16} color={colors.text} />
        <Text>{t('files.retry')}</Text>
      </Button>
    </View>
  );
}

function HiddenOnlyState({ onShow }: { onShow: () => void }) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  return (
    <View className="flex-1 items-center justify-center p-8">
      <FolderOpen size={30} color={colors.textSecondary} />
      <Text className="mt-4 text-center text-[15px] font-semibold text-foreground">{t('files.hiddenOnly')}</Text>
      <Button className="mt-5 rounded-full" variant="secondary" onPress={hapticPress(onShow)}>
        <Text>{t('files.showHiddenAction')}</Text>
      </Button>
    </View>
  );
}


function isTextPreview(kind: RemotePreviewKind): boolean {
  return kind === 'code' || kind === 'html' || kind === 'markdown' || kind === 'mermaid' || kind === 'svg' || kind === 'text';
}

function isSftpStreamPreview(kind: RemotePreviewKind): boolean {
  return kind === 'audio' || kind === 'pdf' || kind === 'video';
}

function remoteGitStatusEntry(status: RemoteGitStatusEntry): RuntimeRemoteFileEntry {
  return {
    name: status.path.split('/').pop() || status.path,
    path: status.path,
    kind: 'file',
    size: 0,
  };
}

function remoteGitStatusColor(status: RemoteGitStatusEntry, colors: ThemeColors): string {
  const label = remoteGitStatusLabel(status);
  if (label.includes('D')) return colors.error;
  if (label === '??') return colors.warning;
  if (label.includes('A')) return colors.working;
  if (label.includes('R') || label.includes('C')) return colors.primary;
  return colors.warning;
}

function formatRemoteModificationDate(value: number | undefined): string {
  if (value === undefined) return '';
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString();
}
