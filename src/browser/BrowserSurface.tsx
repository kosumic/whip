import { KeyboardAvoidingView, useKeyboardState } from 'react-native-keyboard-controller';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  BackHandler,
  findNodeHandle,
  Keyboard,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type ViewStyle,
  type TextInputInstance,
  type ViewInstance,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import WebView from 'react-native-webview';
import { EdgeBackGesture } from '../components/EdgeBackGesture';
import ArrowLeft from 'lucide-react-native/icons/arrow-left';
import Bookmark from 'lucide-react-native/icons/bookmark';
import ArrowRight from 'lucide-react-native/icons/arrow-right';
import ArrowUpLeft from 'lucide-react-native/icons/arrow-up-left';
import Check from 'lucide-react-native/icons/check';
import ChevronDown from 'lucide-react-native/icons/chevron-down';
import Download from 'lucide-react-native/icons/download';
import ExternalLink from 'lucide-react-native/icons/external-link';
import Globe from 'lucide-react-native/icons/globe';
import History from 'lucide-react-native/icons/rotate-ccw-clock';
import MoreVertical from 'lucide-react-native/icons/ellipsis-vertical';
import Plus from 'lucide-react-native/icons/plus';
import RotateCw from 'lucide-react-native/icons/rotate-cw';
import QrCode from 'lucide-react-native/icons/qr-code';
import SettingsIcon from 'lucide-react-native/icons/settings';
import Smartphone from 'lucide-react-native/icons/smartphone';
import SlidersHorizontal from 'lucide-react-native/icons/sliders-horizontal';
import X from 'lucide-react-native/icons/x';
import { subscribeReverseControlEvents } from 'react-native-whip-ssh';
import {
  browserRegistry,
  type BrowserEntry,
  type BrowserRuntime,
} from './registry';
import {
  browserPreferences,
  browserUserAgent,
  browserViewport,
  type BrowserProfile,
} from './preferences';
import {
  configureBrowserProfile,
  defaultBrowserUserAgent,
  nativeBrowserDriver,
  openBrowserAppLink,
  prepareBrowserView,
  supportsBrowserControl,
  recordBrowserSite,
} from './native';
import {
  BROWSER_ACTION_TIMEOUT_MS,
  BROWSER_DATA_CLEARED_MESSAGE,
  type BrowserDriver,
  type BrowserTab,
} from './controller';
import { browserAddress, browserOmniboxAddress } from './address';
import { browserWebAppUrl } from './appLinks';
import { BrowserQrScanner } from './BrowserQrScanner';
import { BrowserAddressActions } from './BrowserAddressActions';
import { BrowserFavicon } from './BrowserFavicon';
import { SearchEngineIcon } from './SearchEngineIcon';
import { BROWSER_SEARCH_ENGINES, browserSearchUrl } from './search';
import { browserSearchHistory } from './searchHistory';
import { BrowserSettings } from './BrowserSettings';
import { BrowserStartPage } from './BrowserStartPage';
import { BrowserLibraryScreen } from './BrowserLibraryScreen';
import { BrowserDownloadsScreen } from './BrowserDownloadsScreen';
import { BrowserDownloadIndicator } from './BrowserDownloadIndicator';
import { useBrowserDownloads } from './useBrowserDownloads';
import { useBrowserAppLinks } from './useBrowserAppLinks';
import { BrowserSiteInfo } from './BrowserSiteInfo';
import { browserDisplayAddress } from './siteInfo';
import { browserLibrary } from './library';
import { runBrowserDeletion } from './runBrowserDeletion';
import { terminalWebLinkTarget } from '../lib/terminalLinks';
import { useTheme } from '../theme';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Text } from '../components/ui/text';
import {
  bestEffortCleanup,
  reportBackgroundFailure,
} from '../services/backgroundOperations';

const SYSTEM_BROWSER_LABEL = 'Open in system browser';
const ANDROID_RAIL_GAP_REDUCTION = 12;

const TabRenderer = memo(function BrowserTabRenderer({
  entry,
  tab,
  viewGeneration,
  profile,
  viewportStyle,
  loadFailed,
}: {
  entry: BrowserEntry;
  tab: BrowserTab;
  viewGeneration: number;
  profile: BrowserProfile;
  viewportStyle: ViewStyle;
  loadFailed: boolean;
}) {
  const ref = useRef<WebView>(null);
  // Native settings own later profile changes, applying them before reload.
  const initialProfile = useRef(profile);
  const latestProfile = useRef(profile);
  latestProfile.current = profile;
  const appliedProfile = useRef<BrowserProfile | null>(null);
  const recoveryTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const finishRecovery = useCallback(() => {
    if (recoveryTimeout.current !== null) {
      clearTimeout(recoveryTimeout.current);
      recoveryTimeout.current = null;
    }
  }, []);
  useEffect(() => finishRecovery, [finishRecovery]);
  const containerRef = useRef<ViewInstance>(null);
  const [nativeTag, setNativeTag] = useState<number | null>(null);
  const initialSource = useRef<{ uri: string } | undefined>({
    uri: tab.source,
  });
  const [prepared, setPrepared] = useState<BrowserDriver | null>(null);
  const current = useCallback(
    () =>
      !entry.controller.disposed &&
      entry.controller.tabs.includes(tab) &&
      tab.viewGeneration === viewGeneration &&
      tab.lifecycle === 'active',
    [entry.controller, tab, viewGeneration],
  );
  useEffect(() => {
    if (nativeTag === null) return;
    let mounted = true;
    const handle = ref.current;
    if (handle)
      reportBackgroundFailure(
        prepareBrowserView(
          nativeTag,
          entry.identity.runtimeId,
          browserLibrary.tunneling(
            browserRegistry.host(entry.identity.runtimeId)?.id || '',
          )
            ? browserRegistry.host(entry.identity.runtimeId)?.id
            : null,
        )
          .then(async () => {
            if (!mounted || !current()) return;
            const requestedProfile = latestProfile.current;
            await configureBrowserProfile(nativeTag, requestedProfile);
            if (!mounted || !current()) return;
            appliedProfile.current = requestedProfile;
            const driver = nativeBrowserDriver(nativeTag, handle);
            const restored = await entry.controller.restoreState(
              tab.id,
              driver,
              viewGeneration,
            );
            if (mounted && current()) {
              initialSource.current = restored
                ? undefined
                : { uri: tab.source };
              setPrepared(driver);
            }
          })
          .catch(error => {
            if (!mounted || !current()) return;
            entry.controller.rendererGone(
              tab.id,
              viewGeneration,
              'Browser renderer could not be prepared. Reload this tab to retry.',
            );
            throw error;
          }),
        'browser-prepare',
      );
    return () => {
      mounted = false;
      entry.controller.attach(tab.id, null, viewGeneration);
    };
  }, [
    entry.controller,
    entry.identity.runtimeId,
    tab.id,
    tab.source,
    viewGeneration,
    nativeTag,
    current,
  ]);
  useEffect(() => {
    if (!prepared || !current()) return;
    // Publish only after React commits the initial source. A waiting native
    // action must not navigate a view whose next commit will load the old URL.
    entry.controller.attach(tab.id, prepared, viewGeneration);
    return () => entry.controller.attach(tab.id, null, viewGeneration);
  }, [current, entry.controller, prepared, tab.id, viewGeneration]);
  useEffect(() => {
    if (!prepared || nativeTag === null || appliedProfile.current === profile)
      return;
    let cancelled = false;
    reportBackgroundFailure(
      configureBrowserProfile(nativeTag, profile).then(
        () => {
          if (cancelled) return;
          appliedProfile.current = profile;
          if (current() && tab.url !== 'about:blank')
            entry.controller.reloadRenderer(tab.id, viewGeneration);
        },
        error => {
          if (cancelled || !current()) return;
          entry.controller.rendererGone(
            tab.id,
            viewGeneration,
            'Browser mode could not be applied. Reload this tab to retry.',
          );
          throw error;
        },
      ),
      'browser-profile',
    );
    return () => {
      cancelled = true;
    };
  }, [
    current,
    entry.controller,
    nativeTag,
    prepared,
    profile,
    tab,
    viewGeneration,
  ]);
  const navigate = (url: string) => {
    reportBackgroundFailure(
      entry.controller.action('navigate', { tab_id: tab.id, url }),
      'browser-navigation',
    );
  };
  const appLinks = useBrowserAppLinks(entry, tab, current, navigate);
  const rendererGone = () => {
    finishRecovery();
    if (current()) entry.controller.rendererGone(tab.id, viewGeneration);
  };
  const contentProcessDidTerminate = () => {
    if (!current()) return;
    if (Platform.OS !== 'ios' || recoveryTimeout.current !== null) {
      rendererGone();
      return;
    }
    // Try once; a failed, stalled or repeatedly terminated reload needs a new view.
    recoveryTimeout.current = setTimeout(
      rendererGone,
      BROWSER_ACTION_TIMEOUT_MS,
    );
    entry.controller.reloadRenderer(tab.id, viewGeneration);
  };
  return (
    <View
      ref={containerRef}
      collapsable={false}
      style={viewportStyle}
      pointerEvents={loadFailed ? 'none' : 'auto'}
      accessibilityElementsHidden={loadFailed}
      importantForAccessibility={loadFailed ? 'no-hide-descendants' : 'auto'}
      // React effects can run before Fabric mounts the native descendants.
      onLayout={() => setNativeTag(findNodeHandle(containerRef.current) ?? null)}
    >
      <WebView
        ref={ref}
        whipBrowserRoute={JSON.stringify([
          entry.identity.runtimeId,
          browserLibrary.tunneling(
            browserRegistry.host(entry.identity.runtimeId)?.id || '',
          )
            ? browserRegistry.host(entry.identity.runtimeId)?.id
            : null,
        ])}
        source={prepared ? initialSource.current : undefined}
        style={styles.webView}
        userAgent={initialProfile.current.userAgent}
        contentMode={initialProfile.current.contentMode}
        androidLayerType="hardware"
        saveFormDataDisabled
        geolocationEnabled={false}
        javaScriptEnabled
        setSupportMultipleWindows={false}
        allowFileAccess={false}
        allowFileAccessFromFileURLs={false}
        allowUniversalAccessFromFileURLs={false}
        mixedContentMode="never"
        originWhitelist={['*']}
        onShouldStartLoadWithRequest={request => {
          if (!current()) return false;
          try {
            // Android's WebView events omit this flag. Its native client
            // filters subframes before calling us.
            const topFrame = request.isTopFrame ?? true;
            if (topFrame && appLinks.openAppLink(request.url, request.hasGesture))
              return false;
            if (request.url === 'about:blank') return true;
            const target = terminalWebLinkTarget(request.url);
            if (!topFrame) return true;
            if (entry.controller.isLocalPreview(tab.id, target.url))
              return true;
            if (!browserRegistry.routing && target.requiresSshTunnel) {
              navigate(target.url);
              return false;
            }
            return true;
          } catch {
            return false;
          }
        }}
        onLoadStart={event => {
          if (current()) entry.controller.loadStart(tab.id, event.nativeEvent.url);
        }}
        onLoad={() => {
          if (current()) finishRecovery();
        }}
        onLoadEnd={() => {
          if (current()) {
            entry.controller.loadEnd(tab.id);
            if (!tab.loadError && tab.url !== 'about:blank')
              reportBackgroundFailure(
                browserLibrary.visit(tab.url, tab.title),
                'browser-history-write',
              );
          }
        }}
        onFileDownload={() => {
          if (current()) entry.controller.loadEnd(tab.id);
        }}
        onError={event => {
          // Keep the native view available for retry and back navigation while
          // the surface presents the themed error view.
          event.preventDefault?.();
          if (current()) {
            if (recoveryTimeout.current !== null) {
              rendererGone();
              return;
            }
            entry.controller.loadError(
              tab.id,
              event.nativeEvent.code,
              event.nativeEvent.description,
            );
          }
        }}
        onNavigationStateChange={state => {
          if (current()) {
            recordBrowserSite(state.url, entry.identity.runtimeId);
            entry.controller.navigation(tab.id, state);
          }
        }}
        onRenderProcessGone={rendererGone}
        onContentProcessDidTerminate={contentProcessDidTerminate}
        onTouchStart={appLinks.onTouchStart}
        onTouchMove={appLinks.onTouchMove}
        onTouchEnd={appLinks.onTouchEnd}
        onTouchCancel={appLinks.onTouchCancel}
      />
    </View>
  );
});

enum BrowserPanel {
  Address = 'address',
  Engines = 'engines',
  Tabs = 'tabs',
  Menu = 'menu',
  Settings = 'settings',
  Bookmarks = 'bookmarks',
  BrowsingHistory = 'browsing-history',
  SiteInfo = 'site-info',
}

/** Active WebViews stay mounted under AppShell while the surface is hidden. */
export function BrowserSurface({
  runtimes,
  terminalRailVisible = false,
}: {
  runtimes: readonly BrowserRuntime[];
  terminalRailVisible?: boolean;
}) {
  const { t } = useTranslation();
  const revision = useSyncExternalStore(
    browserRegistry.subscribe,
    browserRegistry.getSnapshot,
  );
  useSyncExternalStore(browserLibrary.subscribe, browserLibrary.getSnapshot);
  useEffect(() => {
    reportBackgroundFailure(browserLibrary.load(), 'browser-library-load');
  }, []);
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [address, setAddress] = useState('');
  const addressInput = useRef<TextInputInstance>(null);
  const [panel, setPanel] = useState<BrowserPanel | null>(null);
  const [downloadsVisible, setDownloadsVisible] = useState(false);
  const openDownloads = useCallback(() => {
    setPanel(null);
    setDownloadsVisible(true);
  }, []);
  useBrowserDownloads(openDownloads);
  const addressFocused = panel === BrowserPanel.Address;
  useSyncExternalStore(
    browserSearchHistory.subscribe,
    browserSearchHistory.getSnapshot,
  );
  const [error, setError] = useState<string | null>(null);
  const [scannerTarget, setScannerTarget] = useState<{
    entry: BrowserEntry;
    tabId: string;
  } | null>(null);
  const settings = useSyncExternalStore(
    browserPreferences.subscribe,
    browserPreferences.getSnapshot,
  );
  const [nativeAgent, setNativeAgent] = useState<string>();
  const recentSearches = addressFocused
    ? browserSearchHistory.suggestions(address)
    : [];
  const hasSearchHistory =
    addressFocused && browserSearchHistory.suggestions('').length > 0;
  const window = useWindowDimensions();
  const [size, setSize] = useState({
    width: window.width,
    height: window.height,
  });
  const userAgent = browserUserAgent(settings, nativeAgent);
  const contentMode =
    settings.userAgent === 'custom' ? 'recommended' : settings.userAgent;
  const profile = useMemo<BrowserProfile>(
    () => ({ userAgent, contentMode }),
    [userAgent, contentMode],
  );
  const requestedViewport = settings.viewport;
  const viewportProfile = settings.userAgent;
  const viewportStyle = useMemo<ViewStyle>(() => {
    const viewport = browserViewport(
      { viewport: requestedViewport, userAgent: viewportProfile },
      size,
    );
    const scale = Math.min(
      size.width / viewport.width,
      size.height / viewport.height,
      1,
    );
    return {
      position: 'absolute',
      width: viewport.width,
      height: viewport.height,
      left: (size.width - viewport.width * scale) / 2,
      top: (size.height - viewport.height * scale) / 2,
      transform: [{ scale }],
      transformOrigin: 'top left',
    };
  }, [requestedViewport, viewportProfile, size]);
  const entry = browserRegistry.visibleId
    ? browserRegistry.entries.get(browserRegistry.visibleId)
    : undefined;
  const tab = entry?.controller.tabs.find(
    item => item.id === entry.controller.selectedTabId,
  );
  const dismissPanel = useCallback(() => {
    setPanel(null);
    setAddress(tab?.url === 'about:blank' ? '' : tab?.url || '');
    Keyboard.dismiss();
  }, [tab?.url]);
  const viewingSite = !!tab && tab.url !== 'about:blank' && !addressFocused;
  const fullScreenPanel =
    panel === BrowserPanel.Settings ||
    panel === BrowserPanel.Bookmarks ||
    panel === BrowserPanel.BrowsingHistory;
  const keyboardVisible = useKeyboardState(state => state.isVisible);
  useEffect(() => {
    if (entry && browserRegistry.routing)
      void browserRegistry.routing
        .activate(entry.identity.runtimeId)
        .catch(reason =>
          setError(
            reason instanceof Error
              ? reason.message
              : 'Browser route unavailable.',
          ),
        );
  }, [entry]);
  const scannerVisible =
    !!scannerTarget &&
    scannerTarget.entry === entry &&
    scannerTarget.tabId === tab?.id;
  useEffect(() => {
    if (!scannerVisible) setScannerTarget(null);
  }, [scannerVisible]);
  useEffect(() => {
    if (!supportsBrowserControl()) return;
    return subscribeReverseControlEvents((event, runtime) => {
      // Transport never logs page arguments or action results.
      void browserRegistry.event(event, runtime).catch(() => {
        runtime.reverseControlReply(
          event.session.sessionId,
          event.requestId,
          JSON.stringify({
            ok: false,
            error: {
              code: 'browser_unavailable',
              message: 'Browser session unavailable',
            },
          }),
        );
      });
    });
  }, []);
  useEffect(() => {
    if (!supportsBrowserControl()) return;
    let cancelled = false;
    reportBackgroundFailure(
      browserRegistry.loadArchive().then(() => {
        if (cancelled) return;
        browserRegistry.registerRuntimes(runtimes);
        const live = new Set(runtimes.map(runtime => runtime.runtimeId));
        for (const owned of browserRegistry.entries.values()) {
          if (!live.has(owned.identity.runtimeId))
            bestEffortCleanup(
              browserRegistry.closeHost(owned.identity.runtimeId),
            );
        }
        for (const runtime of runtimes) browserRegistry.reconcile(runtime);
      }),
      'browser-runtime-restore',
    );
    return () => {
      cancelled = true;
    };
  }, [runtimes]);
  useEffect(() => {
    reportBackgroundFailure(browserRegistry.trimViews(), 'browser-view-budget');
  }, [revision]);
  useEffect(() => {
    if (entry && tab?.lifecycle === 'suspended')
      reportBackgroundFailure(
        entry.controller.action('reload', { tab_id: tab.id }),
        'browser-resume',
      );
  }, [entry, tab?.id, tab?.lifecycle]);
  useEffect(() => {
    if (!settings.idleMinutes) return;
    const timer = setInterval(() => {
      const cutoff = Date.now() - settings.idleMinutes * 60000;
      for (const owned of browserRegistry.entries.values())
        reportBackgroundFailure(
          owned.controller.suspendInactive(
            cutoff,
            owned === entry ? tab?.id : undefined,
          ),
          'browser-idle-preview-stop',
        );
    }, 30000);
    return () => clearInterval(timer);
  }, [settings.idleMinutes, entry, tab?.id]);
  useEffect(() => {
    setAddress(tab?.url === 'about:blank' ? '' : tab?.url || '');
    setError(null);
    setPanel(null);
  }, [tab?.id, tab?.url]);
  useEffect(() => {
    if (!entry) setPanel(null);
  }, [entry]);
  useEffect(() => {
    if (!entry) return;
    const handler = BackHandler.addEventListener('hardwareBackPress', () => {
      if (panel) {
        dismissPanel();
        return true;
      }
      browserRegistry.hide();
      return true;
    });
    return () => handler.remove();
  }, [dismissPanel, entry, panel]);
  useEffect(() => {
    if (!supportsBrowserControl()) return;
    reportBackgroundFailure(
      browserPreferences.load(),
      'browser-preferences-load',
    );
    reportBackgroundFailure(browserRegistry.loadArchive(), 'browser-archive-load');
    reportBackgroundFailure(
      browserSearchHistory.load(),
      'browser-search-history-load',
    );
    reportBackgroundFailure(
      defaultBrowserUserAgent().then(setNativeAgent),
      'browser-default-user-agent',
    );
  }, []);
  if (!supportsBrowserControl()) return null;
  const action = async (
    kind: Parameters<NonNullable<typeof entry>['controller']['action']>[0],
    args = {},
  ) => {
    try {
      setError(null);
      await entry?.controller.action(kind, args);
    } catch (reason) {
      const message =
        reason instanceof Error ? reason.message : 'Browser action failed';
      if (message !== tab?.loadError) setError(message);
    }
  };
  const webAppUrl =
    panel === BrowserPanel.Menu && !browserRegistry.routing?.runtimeId
      ? browserWebAppUrl(tab?.url)
      : null;
  const openInApp = async () => {
    if (!webAppUrl) return;
    setError(null);
    try {
      await openBrowserAppLink(webAppUrl);
      setPanel(null);
    } catch {
      setError(t('browser.openAppFailed'));
    }
  };
  const openInSystemBrowser = async () => {
    if (!tab || tab.url === 'about:blank') return;
    try {
      setError(null);
      await Linking.openURL(terminalWebLinkTarget(tab.url).url);
      setPanel(null);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'Could not open system browser.',
      );
    }
  };
  const submitAddress = async (value = address) => {
    if (!value.trim() || !entry || !tab) return;
    try {
      const url = browserOmniboxAddress(value, settings.searchEngine);
      if (url === browserSearchUrl(value.trim(), settings.searchEngine)) {
        reportBackgroundFailure(
          browserSearchHistory.record(value),
          'browser-search-history-write',
        );
      }
      setAddress(value.trim());
      setPanel(null);
      Keyboard.dismiss();
      await action('navigate', { url, tab_id: tab.id });
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'Enter a web address or search',
      );
    }
  };
  const togglePanel = (next: BrowserPanel) => {
    Keyboard.dismiss();
    setAddress(tab?.url === 'about:blank' ? '' : tab?.url || '');
    setPanel(previous => (previous === next ? null : next));
  };
  const editCurrentAddress = () => {
    if (!tab || tab.url === 'about:blank') return;
    setAddress(tab.url);
    setPanel(BrowserPanel.Address);
    addressInput.current?.focus();
  };
  const edgeBack = () => {
    if (panel) {
      dismissPanel();
    } else if (tab?.canGoBack) {
      // Covers a history change between native touch admission and JS dispatch.
      void action('back');
    } else {
      browserRegistry.hide();
    }
  };
  return (
    <EdgeBackGesture
      enabled={!!entry && !downloadsVisible && !scannerVisible}
      onBack={edgeBack}
      preferWebHistory={!panel}
      collapsable={false}
      pointerEvents={entry || downloadsVisible ? 'auto' : 'none'}
      accessibilityElementsHidden={!entry && !downloadsVisible}
      importantForAccessibility={
        entry || downloadsVisible ? 'auto' : 'no-hide-descendants'
      }
      style={[
        styles.surface,
        !entry && !downloadsVisible && styles.hidden,
      ]}
    >
      <BrowserDownloadsScreen
        visible={downloadsVisible}
        onClose={() => setDownloadsVisible(false)}
      />
      <KeyboardAvoidingView
        style={styles.fill}
        behavior="padding" automaticOffset
        keyboardVerticalOffset={
          Platform.OS === 'android' && terminalRailVisible && !fullScreenPanel
            ? -ANDROID_RAIL_GAP_REDUCTION
            : 0
        }
      >
        {entry && <BrowserDownloadIndicator onOpen={openDownloads} />}
        {error && (
          <Text
            accessibilityRole="alert"
            className="bg-background px-3 py-2 text-sm text-destructive"
          >
            {error}
          </Text>
        )}
        <View
          style={styles.viewport}
          onLayout={event => {
            const { width, height } = event.nativeEvent.layout;
            if (width > 0 && height > 0)
              setSize(previous =>
                previous.width === width && previous.height === height
                  ? previous
                  : { width, height },
              );
          }}
        >
          {[...browserRegistry.entries.values()].flatMap(item =>
            item.controller.tabs
              .filter(
                itemTab =>
                  itemTab.lifecycle === 'active' ||
                  (item === entry && itemTab === tab),
              )
              .map(itemTab => (
                <View
                  key={itemTab.id}
                  style={[
                    styles.tab,
                    (item !== entry || itemTab !== tab) && styles.hidden,
                  ]}
                  pointerEvents={
                    item === entry && itemTab === tab ? 'auto' : 'none'
                  }
                  accessibilityElementsHidden={
                    item !== entry || itemTab !== tab
                  }
                  importantForAccessibility={
                    item === entry && itemTab === tab
                      ? 'auto'
                      : 'no-hide-descendants'
                  }
                >
                  {itemTab.lifecycle === 'active' &&
                  (!browserRegistry.routing ||
                    browserRegistry.routing.allows(item.identity.runtimeId)) ? (
                    <TabRenderer
                      key={itemTab.viewGeneration}
                      entry={item}
                      tab={itemTab}
                      viewGeneration={itemTab.viewGeneration}
                      profile={profile}
                      viewportStyle={viewportStyle}
                      loadFailed={!!itemTab.loadError}
                    />
                  ) : item === entry &&
                    itemTab === tab &&
                    itemTab.lifecycle === 'active' ? (
                    <View className="flex-1 items-center justify-center bg-background">
                      <Text className="text-muted-foreground">
                        Connecting browser…
                      </Text>
                    </View>
                  ) : (
                    <View className="flex-1 items-center justify-center gap-3 bg-background px-6">
                      <Text className="text-center text-muted-foreground">
                        {itemTab.lifecycle === 'crashed'
                          ? itemTab.loadError
                          : itemTab.lifecycle === 'cleared'
                            ? BROWSER_DATA_CLEARED_MESSAGE
                            : 'This tab was paused to save memory.'}
                      </Text>
                      <Button
                        onPress={() => {
                          void action('reload', { tab_id: itemTab.id });
                        }}
                      >
                        <Text>Restore tab</Text>
                      </Button>
                    </View>
                  )}
                  {itemTab.lifecycle === 'active' && itemTab.loadError && (
                    <View
                      style={styles.suggestions}
                      className="items-center justify-center gap-4 bg-background px-6"
                    >
                      <Text className="text-center text-xl font-semibold">
                        Couldn’t load this page
                      </Text>
                      <Text
                        selectable
                        className="text-center text-muted-foreground"
                      >
                        {itemTab.url}
                      </Text>
                      <Text
                        accessibilityRole="alert"
                        className="text-center text-muted-foreground"
                      >
                        {itemTab.loadError}
                      </Text>
                      <View className="flex-row gap-3">
                        <Button
                          accessibilityLabel="Retry browser page"
                          onPress={() => {
                            void action('reload', { tab_id: itemTab.id });
                          }}
                        >
                          <Text>Retry</Text>
                        </Button>
                        <Button
                          variant="outline"
                          accessibilityLabel="Edit failed browser address"
                          onPress={editCurrentAddress}
                        >
                          <Text>Edit address</Text>
                        </Button>
                      </View>
                    </View>
                  )}
                </View>
              )),
          )}
          {entry && !tab && (
            <View className="flex-1 items-center justify-center bg-background">
              <Globe color={colors.text} />
              <Text className="mt-3">Open a new tab</Text>
            </View>
          )}
          {entry &&
            tab?.url === 'about:blank' &&
            !tab.loadError &&
            !panel &&
            (!browserRegistry.routing ||
              browserRegistry.routing.allows(entry.identity.runtimeId)) && (
              <View style={styles.suggestions}>
                <BrowserStartPage
                  key={tab.viewGeneration}
                  runtimeId={entry.identity.runtimeId}
                  onOpen={url => {
                    void action('navigate', { url, tab_id: tab.id });
                  }}
                />
              </View>
            )}
          {tab?.loading && (
            <ActivityIndicator
              pointerEvents="none"
              style={styles.loading}
              color={colors.primary}
            />
          )}
          {entry && panel && panel !== BrowserPanel.Address && (
            <View
              style={styles.suggestions}
              className={fullScreenPanel ? 'bg-background' : 'justify-end'}
            >
              <Pressable
                accessibilityLabel="Dismiss browser panel"
                style={StyleSheet.absoluteFill}
                className="bg-black/30"
                onPress={() => setPanel(null)}
              />
              <View
                style={
                  fullScreenPanel
                    ? [styles.screen, { paddingBottom: insets.bottom }]
                    : styles.popup
                }
                className={
                  fullScreenPanel
                    ? 'bg-background'
                    : 'rounded-t-3xl bg-background px-3 pb-3 pt-2'
                }
              >
                <View
                  className={
                    fullScreenPanel
                      ? 'flex-row items-center justify-between border-b border-border px-4 py-3'
                      : 'flex-row items-center justify-between px-2'
                  }
                >
                  {fullScreenPanel && (
                    <Button
                      accessibilityLabel="Close browser panel"
                      variant="ghost"
                      size="icon"
                      onPress={() => setPanel(null)}
                    >
                      <ArrowLeft size={22} color={colors.text} />
                    </Button>
                  )}
                  <Text
                    className={
                      fullScreenPanel
                        ? 'flex-1 px-3 text-xl font-semibold'
                        : 'text-base font-semibold'
                    }
                  >
                    {panel === BrowserPanel.Engines
                      ? 'Search engine'
                      : panel === BrowserPanel.Tabs
                        ? 'Tabs'
                        : panel === BrowserPanel.Settings
                          ? 'Browser settings'
                          : panel === BrowserPanel.Bookmarks
                            ? 'Bookmarks'
                            : panel === BrowserPanel.BrowsingHistory
                              ? 'History'
                              : panel === BrowserPanel.SiteInfo && tab
                                ? new URL(tab.url).host
                                : 'Browser menu'}
                  </Text>
                  {!fullScreenPanel && (
                    <Button
                      accessibilityLabel="Close browser panel"
                      variant="ghost"
                      size="icon"
                      onPress={() => setPanel(null)}
                    >
                      <X size={20} color={colors.text} />
                    </Button>
                  )}
                </View>
                <ScrollView keyboardShouldPersistTaps="always">
                  {panel === BrowserPanel.SiteInfo && tab && (
                    <BrowserSiteInfo
                      key={`${tab.id}:${tab.url}:${tab.viewGeneration}`}
                      tab={tab}
                      onReload={() => {
                        setPanel(null);
                        void action('reload', { tab_id: tab.id });
                      }}
                      onOpenHistory={() =>
                        setPanel(BrowserPanel.BrowsingHistory)
                      }
                    />
                  )}
                  {panel === BrowserPanel.Engines &&
                    BROWSER_SEARCH_ENGINES.map(engine => (
                      <Button
                        key={engine.id}
                        accessibilityLabel={`Search with ${engine.label}`}
                        accessibilityState={{
                          selected: settings.searchEngine === engine.id,
                        }}
                        variant="ghost"
                        className="h-14 justify-start rounded-xl px-3"
                        onPress={async () => {
                          setError(null);
                          try {
                            await browserPreferences.set({
                              searchEngine: engine.id,
                            });
                            setPanel(current =>
                              current === BrowserPanel.Engines ? null : current,
                            );
                          } catch {
                            setError(t('browser.saveSettingFailed'));
                          }
                        }}
                      >
                        <SearchEngineIcon engine={engine.id} />
                        <Text className="flex-1 text-left text-base">
                          {engine.label}
                        </Text>
                        {settings.searchEngine === engine.id && (
                          <Check size={20} color={colors.text} />
                        )}
                      </Button>
                    ))}
                  {panel === BrowserPanel.Tabs && (
                    <View className="gap-2">
                      <BrowserAddressActions
                        url={tab?.url}
                        onEdit={editCurrentAddress}
                      />
                      {entry.controller.tabs.map(item => (
                        <View
                          key={item.id}
                          className="flex-row items-center rounded-xl bg-muted px-1"
                        >
                          <Button
                            accessibilityLabel={`Switch to browser tab ${item.id}`}
                            accessibilityState={{
                              selected: item.id === tab?.id,
                            }}
                            variant="ghost"
                            className="h-16 min-w-0 flex-1 justify-start px-3"
                            onPress={() => {
                              entry.controller.select(item.id);
                              setPanel(null);
                            }}
                          >
                            <Globe size={20} color={colors.text} />
                            <View className="min-w-0 flex-1">
                              <Text
                                numberOfLines={1}
                                className="text-left text-base"
                              >
                                {item.title || 'New tab'}
                              </Text>
                              <Text
                                numberOfLines={1}
                                className="text-left text-xs text-muted-foreground"
                              >
                                {item.url === 'about:blank'
                                  ? 'Search or enter address'
                                  : item.url}
                              </Text>
                            </View>
                          </Button>
                          <Button
                            accessibilityLabel={`Close browser tab ${item.id}`}
                            variant="ghost"
                            size="icon"
                            onPress={() => {
                              void action('close_tab', { tab_id: item.id });
                            }}
                          >
                            <X size={18} color={colors.text} />
                          </Button>
                        </View>
                      ))}
                      <Button
                        accessibilityLabel="New browser tab"
                        variant="secondary"
                        onPress={() => {
                          void action('new_tab');
                          setPanel(null);
                        }}
                      >
                        <Plus size={20} color={colors.text} />
                        <Text>New tab</Text>
                      </Button>
                    </View>
                  )}
                  {panel === BrowserPanel.Menu && (
                    <View className="gap-2">
                      <View className="flex-row justify-around rounded-xl bg-muted">
                        <Button
                          accessibilityLabel="Browser back"
                          variant="ghost"
                          size="icon"
                          disabled={!tab?.canGoBack}
                          onPress={() => {
                            void action('back');
                            setPanel(null);
                          }}
                        >
                          <ArrowLeft size={20} color={colors.text} />
                        </Button>
                        <Button
                          accessibilityLabel="Browser forward"
                          variant="ghost"
                          size="icon"
                          disabled={!tab?.canGoForward}
                          onPress={() => {
                            void action('forward');
                            setPanel(null);
                          }}
                        >
                          <ArrowRight size={20} color={colors.text} />
                        </Button>
                        <Button
                          accessibilityLabel="Reload browser"
                          variant="ghost"
                          size="icon"
                          disabled={!tab}
                          onPress={() => {
                            void action('reload');
                            setPanel(null);
                          }}
                        >
                          <RotateCw size={20} color={colors.text} />
                        </Button>
                      </View>
                      <Button
                        accessibilityLabel="Bookmark current page"
                        disabled={!tab || tab.url === 'about:blank'}
                        variant="ghost"
                        className="h-14 justify-start px-3"
                        onPress={async () => {
                          if (!tab || tab.url === 'about:blank') return;
                          setError(null);
                          try {
                            await browserLibrary.bookmark(
                              tab.url,
                              tab.title || new URL(tab.url).hostname,
                            );
                            setPanel(current =>
                              current === BrowserPanel.Menu
                                ? BrowserPanel.Bookmarks
                                : current,
                            );
                          } catch {
                            setError(t('browser.saveBookmarkFailed'));
                          }
                        }}
                      >
                        <Bookmark size={20} color={colors.text} />
                        <Text>Bookmark this page</Text>
                      </Button>
                      <Button
                        accessibilityLabel={t('browser.openInApp')}
                        disabled={!webAppUrl}
                        variant="ghost"
                        className="h-14 justify-start px-3"
                        onPress={() => {
                          void openInApp();
                        }}
                      >
                        <Smartphone size={20} color={colors.text} />
                        <Text>{t('browser.openInApp')}</Text>
                      </Button>
                      <Button
                        accessibilityLabel={SYSTEM_BROWSER_LABEL}
                        disabled={!tab || tab.url === 'about:blank'}
                        variant="ghost"
                        className="h-14 justify-start px-3"
                        onPress={() => {
                          void openInSystemBrowser();
                        }}
                      >
                        <ExternalLink size={20} color={colors.text} />
                        <Text>{SYSTEM_BROWSER_LABEL}</Text>
                      </Button>
                      <Button
                        accessibilityLabel="Open bookmarks"
                        variant="ghost"
                        className="h-14 justify-start px-3"
                        onPress={() => setPanel(BrowserPanel.Bookmarks)}
                      >
                        <Bookmark size={20} color={colors.text} />
                        <Text>Bookmarks</Text>
                      </Button>
                      <Button
                        accessibilityLabel="Open browsing history"
                        variant="ghost"
                        className="h-14 justify-start px-3"
                        onPress={() => setPanel(BrowserPanel.BrowsingHistory)}
                      >
                        <History size={20} color={colors.text} />
                        <Text>History</Text>
                      </Button>
                      <Button
                        accessibilityLabel="Open downloads"
                        variant="ghost"
                        className="h-14 justify-start px-3"
                        onPress={openDownloads}
                      >
                        <Download size={20} color={colors.text} />
                        <Text>Downloads</Text>
                      </Button>
                      <Button
                        accessibilityLabel="Open browser settings"
                        variant="ghost"
                        className="h-14 justify-start px-3"
                        onPress={() => setPanel(BrowserPanel.Settings)}
                      >
                        <SettingsIcon size={20} color={colors.text} />
                        <Text>Settings</Text>
                      </Button>
                      <Button
                        accessibilityLabel="Close browser"
                        variant="ghost"
                        className="h-14 justify-start px-3"
                        onPress={() => browserRegistry.hide()}
                      >
                        <X size={20} color={colors.text} />
                        <Text>Close browser</Text>
                      </Button>
                    </View>
                  )}
                  {panel === BrowserPanel.Settings && (
                    <BrowserSettings runtimeId={entry.identity.runtimeId} />
                  )}
                  {(panel === BrowserPanel.Bookmarks ||
                    panel === BrowserPanel.BrowsingHistory) && (
                    <BrowserLibraryScreen
                      kind={
                        panel === BrowserPanel.Bookmarks
                          ? 'bookmarks'
                          : 'history'
                      }
                      onOpen={url => {
                        setPanel(null);
                        void action('navigate', { url });
                      }}
                    />
                  )}
                </ScrollView>
              </View>
            </View>
          )}
          {entry && tab && addressFocused && (
            <ScrollView
              style={styles.suggestions}
              className="bg-background"
              keyboardShouldPersistTaps="always"
              contentContainerClassName="px-3 pb-4 pt-2"
            >
              <View className="mb-2 flex-row items-center justify-between px-3">
                <Text className="text-base font-semibold text-muted-foreground">
                  Recent searches
                </Text>
                {hasSearchHistory && (
                  <Button
                    accessibilityLabel="Clear search history"
                    variant="ghost"
                    size="sm"
                    onPress={() => {
                      void runBrowserDeletion(
                        () => browserSearchHistory.clear(),
                        t('browser.clearHistoryFailed'),
                        t,
                      );
                    }}
                  >
                    <Text className="text-sm text-muted-foreground">Clear</Text>
                  </Button>
                )}
              </View>
              <View className="overflow-hidden rounded-3xl bg-muted">
                {recentSearches.map((query, index) => (
                  <View
                    key={query}
                    className={`flex-row items-center px-2 ${index ? 'border-t border-border' : ''}`}
                  >
                    <Button
                      accessibilityLabel={`Search again: ${query}`}
                      accessibilityHint="Touch and hold to remove from history"
                      variant="ghost"
                      className="min-h-16 min-w-0 flex-1 justify-start px-3"
                      onPress={() => {
                        void submitAddress(query);
                      }}
                      onLongPress={() => {
                        void runBrowserDeletion(
                          () => browserSearchHistory.remove(query),
                          t('browser.removeEntryFailed'),
                          t,
                        );
                      }}
                    >
                      <History size={20} color={colors.text} />
                      <Text numberOfLines={1} className="flex-1 text-base">
                        {query}
                      </Text>
                    </Button>
                    <Button
                      accessibilityLabel={`Edit search: ${query}`}
                      variant="ghost"
                      size="icon"
                      onPress={() => {
                        setAddress(query);
                        addressInput.current?.focus();
                      }}
                    >
                      <ArrowUpLeft size={22} color={colors.text} />
                    </Button>
                  </View>
                ))}
              </View>
              {recentSearches.length === 0 && (
                <Text className="px-3 py-4 text-sm text-muted-foreground">
                  {address.trim()
                    ? 'No matching recent searches'
                    : 'Your searches will appear here.'}
                </Text>
              )}
            </ScrollView>
          )}
        </View>
        {!fullScreenPanel && (
          <View
            style={{ paddingBottom: keyboardVisible ? 0 : insets.bottom }}
            className="border-t border-border bg-background"
          >
            {entry &&
              tab &&
              addressFocused &&
              tab.url !== 'about:blank' &&
              !address.trim() && (
                <View className="mx-3 mt-2 flex-row items-center rounded-3xl bg-muted px-2 py-2">
                  <Button
                    accessibilityLabel="Return to current page"
                    accessibilityHint={tab.url}
                    variant="ghost"
                    className="h-auto min-h-16 min-w-0 flex-1 justify-start rounded-2xl px-2 py-2"
                    onPress={() => {
                      setPanel(null);
                      Keyboard.dismiss();
                    }}
                  >
                    <BrowserFavicon
                      url={tab.url}
                      runtimeId={entry.identity.runtimeId}
                    />
                    <View className="min-w-0 flex-1 gap-1">
                      <Text numberOfLines={1} className="text-base">
                        {tab.title || new URL(tab.url).hostname}
                      </Text>
                      <Text
                        numberOfLines={1}
                        className="text-sm text-muted-foreground"
                      >
                        {browserDisplayAddress(tab.url)}
                      </Text>
                    </View>
                  </Button>
                  <BrowserAddressActions
                    url={tab.url}
                    onEdit={editCurrentAddress}
                    compact
                  />
                </View>
              )}
            <View className="flex-row items-center gap-1 px-2 py-2">
              <View className="min-w-0 flex-1 flex-row items-center rounded-full bg-muted p-1">
                {viewingSite ? (
                  <Button
                    accessibilityLabel="Open site information"
                    accessibilityState={{
                      expanded: panel === BrowserPanel.SiteInfo,
                    }}
                    variant="ghost"
                    size="icon"
                    className="rounded-full"
                    onPress={() => togglePanel(BrowserPanel.SiteInfo)}
                  >
                    <SlidersHorizontal size={21} color={colors.text} />
                  </Button>
                ) : (
                  <Button
                    accessibilityLabel="Change browser search engine"
                    accessibilityState={{
                      expanded: panel === BrowserPanel.Engines,
                    }}
                    variant="ghost"
                    className="h-10 min-w-[50px] gap-1 rounded-full bg-background px-2"
                    onPress={() => togglePanel(BrowserPanel.Engines)}
                  >
                    <SearchEngineIcon engine={settings.searchEngine} />
                    <ChevronDown size={12} color={colors.text} />
                  </Button>
                )}
                {viewingSite ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Edit browser address"
                    accessibilityValue={{ text: tab.url }}
                    className="h-11 min-w-0 flex-1 justify-center px-2"
                    onPress={() => {
                      setAddress('');
                      setPanel(BrowserPanel.Address);
                    }}
                  >
                    <Text
                      accessibilityLabel="Current browser address"
                      numberOfLines={1}
                      ellipsizeMode="tail"
                      className="text-base"
                    >
                      {browserDisplayAddress(tab.url)}
                    </Text>
                  </Pressable>
                ) : (
                  <Input
                    ref={addressInput}
                    autoFocus={addressFocused}
                    accessibilityLabel="Browser address or search"
                    placeholder={
                      addressFocused ? 'Search or type URL' : 'Search'
                    }
                    multiline={false}
                    numberOfLines={1}
                    style={{
                      paddingVertical: 0,
                      textAlignVertical: 'center',
                      includeFontPadding: false,
                    }}
                    className="min-w-0 flex-1 rounded-full border-0 bg-transparent px-2 text-base dark:bg-transparent"
                    autoCapitalize="none"
                    autoCorrect={false}
                    selectTextOnFocus
                    returnKeyType="go"
                    value={address}
                    onChangeText={setAddress}
                    onFocus={() => {
                      if (!addressFocused) setAddress('');
                      setPanel(BrowserPanel.Address);
                    }}
                    onSubmitEditing={() => {
                      void submitAddress();
                    }}
                  />
                )}
                {!viewingSite && (
                  <Button
                    accessibilityLabel="Scan QR code"
                    variant="ghost"
                    size="icon"
                    className="rounded-full"
                    disabled={!entry || !tab}
                    onPress={() => {
                      if (!entry || !tab) return;
                      Keyboard.dismiss();
                      setPanel(null);
                      setScannerTarget({ entry, tabId: tab.id });
                    }}
                  >
                    <QrCode size={21} color={colors.text} />
                  </Button>
                )}
              </View>
              <Button
                accessibilityLabel="Open browser tabs"
                accessibilityHint={`${entry?.controller.tabs.length || 0} open tabs`}
                accessibilityState={{ expanded: panel === BrowserPanel.Tabs }}
                variant="ghost"
                size="icon"
                onPress={() => togglePanel(BrowserPanel.Tabs)}
              >
                <View className="size-7 items-center justify-center rounded-md border-2 border-foreground">
                  <Text className="text-xs font-semibold">
                    {entry?.controller.tabs.length || 0}
                  </Text>
                </View>
              </Button>
              <Button
                accessibilityLabel="Open browser menu"
                accessibilityState={{
                  expanded: panel === BrowserPanel.Menu,
                }}
                variant="ghost"
                size="icon"
                onPress={() => togglePanel(BrowserPanel.Menu)}
              >
                <MoreVertical size={23} color={colors.text} />
              </Button>
            </View>
          </View>
        )}
        {scannerVisible && scannerTarget && (
          <BrowserQrScanner
            onClose={() => setScannerTarget(null)}
            onScan={data => {
              // A pending native scan must never navigate another tab or session.
              if (
                browserRegistry.visibleId !==
                  scannerTarget.entry.identity.sessionId ||
                scannerTarget.entry.controller.selectedTabId !==
                  scannerTarget.tabId ||
                scannerTarget.entry.controller.disposed
              )
                return;
              const url = browserAddress(data);
              setScannerTarget(null);
              setAddress(url);
              void action('navigate', { url, tab_id: scannerTarget.tabId });
            }}
          />
        )}
      </KeyboardAvoidingView>
    </EdgeBackGesture>
  );
}
const styles = StyleSheet.create({
  fill: { flex: 1 },
  surface: { position: 'absolute', inset: 0, zIndex: 30 },
  hidden: { opacity: 0, zIndex: -1 },
  viewport: { flex: 1, backgroundColor: 'white', overflow: 'hidden' },
  tab: { position: 'absolute', inset: 0 },
  webView: { flex: 1 },
  loading: { position: 'absolute', top: 8, alignSelf: 'center' },
  suggestions: { position: 'absolute', inset: 0 },
  popup: { maxHeight: '90%' },
  screen: { flex: 1, width: '100%' },
});
