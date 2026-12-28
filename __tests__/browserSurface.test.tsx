import { act, create, type ReactTestRenderer } from 'react-test-renderer';
jest.mock('expo-localization', () => ({ getLocales: () => [] }));
import '../src/i18n';
jest.mock('../src/services/appStorage', () => ({
  appStorage: { getItem: jest.fn(async () => null), setItem: jest.fn(async () => undefined) },
}));
import { BrowserSurface } from '../src/browser/BrowserSurface';
import { EdgeBackGesture } from '../src/components/EdgeBackGesture';
jest.mock('expo-modules-core', () => ({ requireNativeViewManager: () => 'NativeEdgeBack' }));
import {
  browserRegistry,
  connectedBrowserRuntimes,
} from '../src/browser/registry';
import {
  configureBrowserProfile,
  prepareBrowserView,
} from '../src/browser/native';
import {
  Alert,
  AppState,
  BackHandler,
  Keyboard,
  Linking,
  NativeModules,
  Platform,
  Share,
} from 'react-native';
import { BROWSER_ACTION_TIMEOUT_MS } from '../src/browser/controller';
import { browserArchive } from '../src/browser/archive';
import { browserLibrary, type BrowserSavedDownload } from '../src/browser/library';
import { LOCAL_BROWSER_RUNTIME_ID } from '../src/browser/routing';
import Clipboard from '@react-native-clipboard/clipboard';
import { browserSearchHistory } from '../src/browser/searchHistory';
import {
  browserPreferences,
  DEFAULT_BROWSER_PREFERENCES,
} from '../src/browser/preferences';

let mockMounted = 0;
let mockDownloads: BrowserSavedDownload[] = [];
jest.mock('../src/browser/useBrowserDownloads', () => ({
  useBrowserDownloads: jest.fn(),
}));
jest.mock('../src/browser/BrowserDownloadsScreen', () => ({
  BrowserDownloadsScreen: 'BrowserDownloadsScreen',
}));
jest.mock('../src/hooks/useKeyboardInset', () => ({
  useKeyboardInset: () => ({ inset: 0, resetInset: jest.fn() }),
}));
jest.mock('../src/browser/library', () => ({
  browserLibrary: {
    subscribe: () => () => undefined,
    getSnapshot: () => 0,
    load: jest.fn(async () => undefined),
    bookmarks: () => [],
    history: () => [],
    shortcuts: () => [],
    downloads: () => mockDownloads,
    tunneling: () => false,
    visit: jest.fn(async () => undefined),
    bookmark: jest.fn(async () => undefined),
  },
}));
let mockUnmounted = 0;
let mockRendered = 0;
let mockCameraPermission = { granted: true, canAskAgain: true };
const mockRequestCameraPermission = jest.fn(async () => mockCameraPermission);
const mockGetCameraPermission = jest.fn(async () => mockCameraPermission);
let mockRecentSearches: string[] = [];
let mockHistoryRevision = 0;
const mockHistoryListeners = new Set<() => void>();
jest.mock('../src/browser/searchHistory', () => ({
  browserSearchHistory: {
    subscribe: (listener: () => void) => {
      mockHistoryListeners.add(listener);
      return () => {
        mockHistoryListeners.delete(listener);
      };
    },
    getSnapshot: () => mockHistoryRevision,
    load: jest.fn(async () => undefined),
    suggestions: (query: string) =>
      mockRecentSearches.filter(saved =>
        saved.toLowerCase().includes(query.trim().toLowerCase()),
      ),
    record: jest.fn(async (query: string) => {
      mockRecentSearches = [
        query.trim(),
        ...mockRecentSearches.filter(saved => saved !== query.trim()),
      ];
      mockHistoryRevision++;
      for (const listener of mockHistoryListeners) listener();
    }),
    clear: jest.fn(async () => {
      mockRecentSearches = [];
      mockHistoryRevision++;
      for (const listener of mockHistoryListeners) listener();
    }),
    remove: jest.fn(async (query: string) => {
      mockRecentSearches = mockRecentSearches.filter(saved => saved !== query);
      mockHistoryRevision++;
      for (const listener of mockHistoryListeners) listener();
    }),
  },
}));
jest.mock('expo-camera', () => {
  const React = jest.requireActual('react');
  return {
    CameraView: 'CameraView',
    useCameraPermissions: () => {
      const [permission, setPermission] = React.useState(mockCameraPermission);
      const request = React.useCallback(async () => {
        const response = await mockRequestCameraPermission();
        setPermission(response);
        return response;
      }, []);
      const get = React.useCallback(async () => {
        const response = await mockGetCameraPermission();
        setPermission(response);
        return response;
      }, []);
      return [permission, request, get];
    },
  };
});
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: 'SafeAreaView',
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 24, left: 0 }),
}));
jest.mock('react-native-css-interop/jsx-runtime', () =>
  jest.requireActual('react/jsx-runtime'),
);
jest.mock('react-native', () => ({
  Platform: { OS: 'android' },
  Alert: { alert: jest.fn() },
  NativeModules: {
    WhipBrowser: {
      openAppLink: jest.fn(async () => undefined),
      parseAppIntent: jest.fn(async () => null),
      openUniversalLink: jest.fn(async () => undefined),
    },
  },
  View: 'View',
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  ScrollView: 'ScrollView',
  Pressable: 'Pressable',
  Share: { share: jest.fn(async () => undefined) },
  ActivityIndicator: 'ActivityIndicator',
  Modal: 'Modal',
  Keyboard: { dismiss: jest.fn() },
  Linking: {
    openSettings: jest.fn(async () => undefined),
    openURL: jest.fn(async () => undefined),
  },
  AppState: {
    currentState: 'active',
    addEventListener: jest.fn(() => ({ remove: jest.fn() })),
  },
  StyleSheet: { create: (value: unknown) => value },
  BackHandler: { addEventListener: jest.fn(() => ({ remove: jest.fn() })) },
  findNodeHandle: () => 42,
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
jest.mock('react-native-webview', () => {
  const React = jest.requireActual('react');
  return {
    __esModule: true,
    default: React.forwardRef(
      (props: { source?: { uri: string } }, ref: object) => {
        mockRendered++;
        const currentProps = React.useRef(props);
        currentProps.current = props;
        React.useImperativeHandle(ref, () => ({
          get documentUrl() {
            return currentProps.current.source?.uri || 'about:blank';
          },
          injectJavaScript: jest.fn(),
          goBack: jest.fn(),
          goForward: jest.fn(),
          reload: jest.fn(),
        }));
        React.useEffect(() => {
          mockMounted++;
          return () => {
            mockUnmounted++;
          };
        }, []);
        return React.createElement('BrowserWebView', props);
      },
    ),
  };
});
jest.mock('react-native-whip-ssh', () => ({
  subscribeReverseControlEvents: () => () => undefined,
}));
jest.mock('../src/browser/native', () => ({
  openBrowserAppLink: jest.requireActual('../src/browser/native').openBrowserAppLink,
  parseBrowserAppIntent: jest.requireActual('../src/browser/native').parseBrowserAppIntent,
  supportsBrowserProxy: () => false,
  supportsBrowserControl: () => true,
  prepareBrowserView: jest.fn(async () => undefined),
  configureBrowserProfile: jest.fn(async () => undefined),
  defaultBrowserUserAgent: jest.fn(async () => undefined),
  recordBrowserSite: jest.fn(),
  nativeBrowserDriver: (_tag: number, handle: { documentUrl: string }) => ({
    documentState: jest.fn(async () => ({
      id: handle.documentUrl,
      url: handle.documentUrl,
      ready: true,
    })),
    evaluate: jest.fn(async () => ({
      ok: true,
      value: { title: 'Shared page' },
    })),
    navigate: jest.fn(),
    screenshot: jest.fn(),
    back: jest.fn(),
    forward: jest.fn(),
    reload: jest.fn(),
    clearData: jest.fn(),
    siteInfo: jest.fn(async (url: string) => ({
      url,
      secure: true,
      hasCookies: false,
      thirdPartyCookiesAllowed: true,
      canClearSiteData: true,
      permissions: { location: 'blocked', camera: 'ask', microphone: 'ask' },
    })),
    clearSiteData: jest.fn(async () => undefined),
  }),
}));
jest.mock('../src/components/ui/button', () => ({ Button: 'Button' }));
jest.mock('../src/components/ui/input', () => ({ Input: 'Input' }));
jest.mock('../src/components/ui/text', () => ({ Text: 'Text' }));
jest.mock('../src/components/ConfirmationPopup', () => ({
  ConfirmationPopup: 'ConfirmationPopup',
}));
jest.mock('../src/browser/SearchEngineIcon', () => ({
  SearchEngineIcon: 'SearchEngineIcon',
}));
jest.mock('../src/browser/BrowserFavicon', () => ({
  BrowserFavicon: 'BrowserFavicon',
}));
jest.mock('../src/browser/BrowserSettings', () => ({
  BrowserSettings: 'BrowserSettings',
}));
jest.mock('../src/theme', () => ({
  useTheme: () => ({ colors: { text: 'black', primary: 'blue' } }),
}));
jest.mock('lucide-react-native/icons/arrow-left', () => ('ArrowLeft'));
jest.mock('lucide-react-native/icons/arrow-right', () => ('ArrowRight'));
jest.mock('lucide-react-native/icons/arrow-up-left', () => ('ArrowUpLeft'));
jest.mock('lucide-react-native/icons/bookmark', () => ('Bookmark'));
jest.mock('lucide-react-native/icons/check', () => ('Check'));
jest.mock('lucide-react-native/icons/chevron-down', () => ('ChevronDown'));
jest.mock('lucide-react-native/icons/chevron-right', () => ('ChevronRight'));
jest.mock('lucide-react-native/icons/cookie', () => ('Cookie'));
jest.mock('lucide-react-native/icons/copy', () => ('Copy'));
jest.mock('lucide-react-native/icons/download', () => ('Download'));
jest.mock('lucide-react-native/icons/ellipsis-vertical', () => ('MoreVertical'));
jest.mock('lucide-react-native/icons/external-link', () => ('ExternalLink'));
jest.mock('lucide-react-native/icons/flashlight', () => ('Flashlight'));
jest.mock('lucide-react-native/icons/globe', () => ('Globe'));
jest.mock('lucide-react-native/icons/smartphone', () => ('Smartphone'));
jest.mock('lucide-react-native/icons/lock', () => ('Lock'));
jest.mock('lucide-react-native/icons/pencil', () => ('Pencil'));
jest.mock('lucide-react-native/icons/plus', () => ('Plus'));
jest.mock('lucide-react-native/icons/qr-code', () => ('QrCode'));
jest.mock('lucide-react-native/icons/rotate-ccw-clock', () => ('History'));
jest.mock('lucide-react-native/icons/rotate-cw', () => ('RotateCw'));
jest.mock('lucide-react-native/icons/settings', () => ('Settings'));
jest.mock('lucide-react-native/icons/share-2', () => ('Share2'));
jest.mock('lucide-react-native/icons/shield-alert', () => ('ShieldAlert'));
jest.mock('lucide-react-native/icons/sliders-horizontal', () => ('SlidersHorizontal'));
jest.mock('lucide-react-native/icons/x', () => ('X'));

async function layoutBrowserViews(view: ReactTestRenderer) {
  await act(async () => {
    for (const container of view.root.findAllByProps({ collapsable: false }))
      if (container.props.onLayout)
        container.props.onLayout({ currentTarget: 42 });
  });
}

function browserSession(id: string) {
  const identity = {
    runtimeId: id + '-host',
    sessionId: id + '-session',
    paneId: 'pane',
    terminalId: 'terminal',
  };
  const runtime = {
    runtimeId: identity.runtimeId,
    reverseControlSessions: () => [identity],
    reverseControlReply: jest.fn(),
    startWebPreview: jest.fn(),
    stopPreview: jest.fn(),
  };
  return {
    identity,
    runtime,
    entry: browserRegistry.ensure(identity, runtime),
  };
}

test('an active page download opens Downloads directly from the browser surface', async () => {
  const { identity, runtime } = browserSession('download-indicator');
  mockDownloads = [{
    id: 'download', name: 'report.pdf', bytes: 512n, totalBytes: 1024n,
    state: 'downloading', mimeType: 'application/pdf', createdAt: 1n,
  }];
  browserRegistry.open(identity.sessionId);
  let view!: ReactTestRenderer;
  try {
    await act(async () => { view = create(<BrowserSurface runtimes={[runtime]} />); });
    expect(view.root.findByProps({ accessibilityRole: 'progressbar' }).props.accessibilityValue.now).toBe(50);
    await act(async () => { view.root.findByProps({ accessibilityLabel: 'Open downloads' }).props.onPress(); });
    expect(view.root.findByType('BrowserDownloadsScreen' as never).props.visible).toBe(true);
  } finally {
    mockDownloads = [];
    await act(async () => { await browserRegistry.close(identity.sessionId); view?.unmount(); });
  }
});

test('edge back dismisses panels before history and hides the browser without closing its tabs', async () => {
  const { identity, runtime, entry } = browserSession('edge-back');
  let view!: ReactTestRenderer;
  try {
    browserRegistry.open(identity.sessionId);
    await act(async () => { view = create(<BrowserSurface runtimes={[runtime]} />); });
    await layoutBrowserViews(view);
    const tab = entry.controller.tab();
    const driver = tab.driver!;
    await act(async () => { entry.controller.navigation(tab.id, { url: 'https://example.com/two', title: 'Two', canGoBack: true, canGoForward: false }); });
    const edge = () => view.root.findByType(EdgeBackGesture);
    await act(async () => { view.root.findByProps({ accessibilityLabel: 'Open browser tabs' }).props.onPress(); });
    expect(edge().props.preferWebHistory).toBe(false);
    await act(async () => { edge().props.onBack(); });
    expect(edge().props.preferWebHistory).toBe(true);
    expect(driver.back).not.toHaveBeenCalled();
    expect(browserRegistry.visibleId).toBe(identity.sessionId);
    await act(async () => { edge().props.onBack(); });
    expect(driver.back).toHaveBeenCalledTimes(1);
    expect(browserRegistry.visibleId).toBe(identity.sessionId);
    await act(async () => { entry.controller.navigation(tab.id, { url: 'https://example.com/one', title: 'One', canGoBack: false, canGoForward: true }); });
    await act(async () => { edge().props.onBack(); });
    expect(browserRegistry.visibleId).toBeNull();
    expect(entry.controller.tabs).toContain(tab);
    expect(tab.driver).toBe(driver);
    expect(edge().props.enabled).toBe(false);
  } finally {
    await act(async () => { await browserRegistry.close(identity.sessionId); view?.unmount(); });
  }
});

test('startup restores tabs without WebViews and opening or selecting loads only that page', async () => {
  const tabs = [
    { url: 'https://example.test/first', title: 'First' },
    { url: 'https://example.test/last', title: 'Last' },
    { url: 'https://example.test/unvisited', title: 'Unvisited' },
  ];
  browserArchive.save({
    id: LOCAL_BROWSER_RUNTIME_ID,
    runtimeId: LOCAL_BROWSER_RUNTIME_ID,
    paneId: '',
    terminalId: '',
    selected: 1,
    tabs,
  });
  await browserArchive.flush();
  let view!: ReactTestRenderer;
  try {
    await act(async () => {
      view = create(<BrowserSurface runtimes={[]} />);
    });
    const entry = browserRegistry.entries.get(LOCAL_BROWSER_RUNTIME_ID)!;
    expect(entry.controller.tabs.map(tab => tab.url)).toEqual(
      tabs.map(tab => tab.url),
    );
    expect(browserRegistry.visibleId).toBeNull();
    expect(view.root.findAllByType('BrowserWebView' as never)).toHaveLength(0);
    await act(async () => {
      await browserRegistry.openLocal();
    });
    await layoutBrowserViews(view);
    await act(async () => {
      await entry.controller.action('list_tabs');
    });
    expect(
      view.root
        .findAllByType('BrowserWebView' as never)
        .map(webView => webView.props.source.uri),
    ).toEqual([tabs[1].url]);
    expect(entry.controller.tabs[0].lifecycle).toBe('suspended');
    expect(entry.controller.tabs[2].lifecycle).toBe('suspended');
    await act(async () => entry.controller.select(entry.controller.tabs[0].id));
    await layoutBrowserViews(view);
    await act(async () => {
      await entry.controller.action('list_tabs');
    });
    expect(
      view.root
        .findAllByType('BrowserWebView' as never)
        .map(webView => webView.props.source.uri),
    ).toEqual([tabs[0].url, tabs[1].url]);
    expect(entry.controller.tabs[2].lifecycle).toBe('suspended');
  } finally {
    await act(async () => {
      await browserRegistry.close(LOCAL_BROWSER_RUNTIME_ID);
      view?.unmount();
    });
  }
});

test('the browser menu opens Downloads and the library remains usable after the browser hides', async () => {
  const { identity, runtime } = browserSession('downloads-menu');
  let view!: ReactTestRenderer;
  try {
    await act(async () => {
      view = create(<BrowserSurface runtimes={[runtime]} />);
      browserRegistry.open(identity.sessionId);
    });
    await act(async () =>
      view.root
        .findByProps({ accessibilityLabel: 'Open browser menu' })
        .props.onPress(),
    );
    await act(async () =>
      view.root
        .findByProps({ accessibilityLabel: 'Open downloads' })
        .props.onPress(),
    );
    const screen = () =>
      view.root.findByType('BrowserDownloadsScreen' as never);
    expect(screen().props.visible).toBe(true);
    await act(async () => browserRegistry.hide());
    expect(screen().props.visible).toBe(true);
    expect(
      view.root.findByProps({
        collapsable: false,
        importantForAccessibility: 'auto',
      }).props.pointerEvents,
    ).toBe('auto');
    await act(async () => screen().props.onClose());
    expect(screen().props.visible).toBe(false);
  } finally {
    await act(async () => {
      await browserRegistry.close(identity.sessionId);
      view.unmount();
    });
  }
});

test('host refresh and SSH reconnect retain the visible page until explicit disconnect', async () => {
  const { identity, runtime, entry } = browserSession('snapshot-refresh');
  const getRuntime = (id: string) =>
    id === runtime.runtimeId ? runtime : undefined;
  const runtimesFor = (
    status: 'ready' | 'connected' | 'reconnecting' | 'disconnected',
  ) =>
    connectedBrowserRuntimes(
      [{ id: runtime.runtimeId, connectionStatus: status }],
      getRuntime,
    );
  let view!: ReactTestRenderer;
  try {
    await act(async () => {
      view = create(<BrowserSurface runtimes={runtimesFor('ready')} />);
      browserRegistry.open(identity.sessionId);
    });
    await layoutBrowserViews(view);
    const tab = entry.controller.tab();
    const driver = tab.driver;
    const page = {
      url: 'https://m.youtube.com/',
      title: 'YouTube',
      canGoBack: true,
      canGoForward: false,
    };
    await act(async () => entry.controller.navigation(tab.id, page));
    for (const status of [
      'connected',
      'reconnecting',
      'connected',
      'ready',
    ] as const) {
      await act(async () => {
        view.update(<BrowserSurface runtimes={runtimesFor(status)} />);
      });
      expect(browserRegistry.entries.get(identity.sessionId)).toBe(entry);
      expect(browserRegistry.visibleId).toBe(identity.sessionId);
      expect(entry.controller.tab()).toBe(tab);
      expect(tab.driver).toBe(driver);
      expect(tab).toMatchObject(page);
      expect(view.root.findAllByType('BrowserWebView' as never)).toHaveLength(
        1,
      );
    }
    await act(async () => {
      view.update(<BrowserSurface runtimes={runtimesFor('disconnected')} />);
    });
    expect(browserRegistry.entries.has(identity.sessionId)).toBe(false);
    expect(browserRegistry.visibleId).toBeNull();
    expect(entry.controller.disposed).toBe(true);
    expect(view.root.findAllByType('BrowserWebView' as never)).toHaveLength(0);
  } finally {
    await act(async () => {
      await browserRegistry.close(identity.sessionId);
      view.unmount();
    });
  }
});

test('the actual browser surface keeps its WebView mounted across hide/reopen and unmounts on session cleanup', async () => {
  mockMounted = mockUnmounted = mockRendered = 0;
  const identity = {
    runtimeId: 'surface-host',
    sessionId: 'surface-session',
    paneId: 'pane',
    terminalId: 'terminal',
  };
  const runtime = {
    runtimeId: 'surface-host',
    reverseControlSessions: () => [identity],
    reverseControlReply: jest.fn(),
    startWebPreview: jest.fn(),
    stopPreview: jest.fn(),
  };
  const entry = browserRegistry.ensure(identity, runtime);
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(<BrowserSurface runtimes={[runtime]} />);
  });
  await layoutBrowserViews(view);
  expect(mockMounted).toBe(1);
  const driver = entry.controller.tab().driver;
  await act(async () => {
    browserRegistry.open(identity.sessionId);
  });
  await act(async () => {
    browserRegistry.hide();
  });
  await act(async () => {
    browserRegistry.open(identity.sessionId);
  });
  expect(mockMounted).toBe(1);
  expect(mockUnmounted).toBe(0);
  expect(entry.controller.tab().driver).toBe(driver);
  await act(async () => {
    await browserRegistry.close(identity.sessionId);
  });
  expect(mockUnmounted).toBe(1);
  await act(async () => view.unmount());
});

test('loading a second tab keeps the first WebView mounted and does not rerender it', async () => {
  mockMounted = mockUnmounted = mockRendered = 0;
  const identity = {
    runtimeId: 'multi-host',
    sessionId: 'multi-session',
    paneId: 'multi-pane',
    terminalId: 'multi-terminal',
  };
  const runtime = {
    runtimeId: identity.runtimeId,
    reverseControlSessions: () => [identity],
    reverseControlReply: jest.fn(),
    startWebPreview: jest.fn(),
    stopPreview: jest.fn(),
  };
  const entry = browserRegistry.ensure(identity, runtime);
  const runtimes = [runtime];
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(<BrowserSurface runtimes={runtimes} />);
    browserRegistry.open(identity.sessionId);
  });
  await layoutBrowserViews(view);
  const first = entry.controller.tab();
  const firstDriver = first.driver;
  await act(async () => {
    entry.controller.newTab();
  });
  await layoutBrowserViews(view);
  expect(mockMounted).toBe(2);
  const rendered = mockRendered;
  const second = entry.controller.tab();
  await act(async () => {
    entry.controller.loadStart(second.id);
    entry.controller.navigation(second.id, {
      url: 'https://google.com/',
      title: 'Google',
      canGoBack: true,
      canGoForward: false,
      loading: true,
    });
    entry.controller.loadEnd(second.id);
  });
  expect(mockRendered).toBe(rendered);
  expect(first.driver).toBe(firstDriver);
  expect(mockUnmounted).toBe(0);
  await act(async () => {
    entry.controller.select(first.id);
    browserRegistry.hide();
    browserRegistry.open(identity.sessionId);
  });
  expect(mockMounted).toBe(2);
  await act(async () => {
    await browserRegistry.close(identity.sessionId);
    view.unmount();
  });
});

test.each(['onRenderProcessGone', 'onContentProcessDidTerminate'])(
  '%s preserves both tabs and reload restores only the selected page',
  async event => {
    const identity = {
      runtimeId: 'crash-host',
      sessionId: 'crash-session',
      paneId: 'pane',
      terminalId: 'terminal',
    };
    const runtime = {
      runtimeId: identity.runtimeId,
      reverseControlSessions: () => [identity],
      reverseControlReply: jest.fn(),
      startWebPreview: jest.fn(),
      stopPreview: jest.fn(),
    };
    const entry = browserRegistry.ensure(identity, runtime);
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<BrowserSurface runtimes={[runtime]} />);
      browserRegistry.open(identity.sessionId);
    });
    await layoutBrowserViews(view);
    const first = entry.controller.tab();
    await act(async () => {
      entry.controller.navigation(first.id, {
        url: 'https://google.com/',
        title: 'Google',
        canGoBack: true,
        canGoForward: false,
      });
      entry.controller.newTab();
    });
    const second = entry.controller.tab();
    await layoutBrowserViews(view);
    await act(async () => {
      entry.controller.navigation(second.id, {
        url: 'https://reddit.com/',
        title: 'Reddit',
        canGoBack: false,
        canGoForward: false,
      });
      for (const webView of view.root.findAllByType('BrowserWebView' as never))
        webView.props[event]();
    });
    expect(entry.controller.tabs).toHaveLength(2);
    expect(view.root.findAllByType('BrowserWebView' as never)).toHaveLength(0);
    expect(first.url).toBe('https://google.com/');
    expect(second.url).toBe('https://reddit.com/');
    let restored!: Promise<unknown>;
    await act(async () => {
      restored = entry.controller.action('reload', { tab_id: second.id });
    });
    await layoutBrowserViews(view);
    await act(async () => {
      await restored;
    });
    expect(view.root.findAllByType('BrowserWebView' as never)).toHaveLength(1);
    expect(
      view.root.findByType('BrowserWebView' as never).props.source.uri,
    ).toBe('https://reddit.com/');
    expect(first.lifecycle).toBe('crashed');
    await act(async () => {
      await browserRegistry.close(identity.sessionId);
      view.unmount();
    });
  },
);

describe('iOS content-process recovery', () => {
  let view: ReactTestRenderer;
  let session: ReturnType<typeof browserSession>;
  let platform: ReturnType<typeof jest.replaceProperty>;
  const webView = () => view.root.findByType('BrowserWebView' as never);
  beforeEach(async () => {
    platform = jest.replaceProperty(Platform, 'OS', 'ios');
    jest.useFakeTimers();
    session = browserSession('ios-recovery');
    await act(async () => {
      view = create(<BrowserSurface runtimes={[session.runtime]} />);
      browserRegistry.open(session.identity.sessionId);
    });
    await layoutBrowserViews(view);
    await act(async () => {
      session.entry.controller.navigation(session.entry.controller.tab().id, {
        url: 'https://example.test/next',
        title: 'Next page',
        canGoBack: true,
        canGoForward: true,
        loading: false,
      });
    });
  });
  afterEach(async () => {
    await act(async () => {
      await browserRegistry.close(session.identity.sessionId);
      view.unmount();
    });
    jest.useRealTimers();
    platform.restore();
  });

  test('reloads the existing view and retains history after successful recovery', async () => {
    const tab = session.entry.controller.tab();
    const driver = tab.driver!;
    const viewGeneration = tab.viewGeneration;
    const mounts = mockMounted;
    const unmounts = mockUnmounted;
    await act(async () => webView().props.onContentProcessDidTerminate());
    expect(driver.reload).toHaveBeenCalledTimes(1);
    expect(tab.driver).toBe(driver);
    expect(tab.viewGeneration).toBe(viewGeneration);
    expect(tab.loading).toBe(true);
    expect(tab.canGoBack).toBe(true);
    expect(tab.canGoForward).toBe(true);
    expect(mockMounted).toBe(mounts);
    expect(mockUnmounted).toBe(unmounts);
    await act(async () => {
      webView().props.onLoadStart({ nativeEvent: { url: tab.url } });
      webView().props.onLoad();
      webView().props.onLoadEnd();
      jest.advanceTimersByTime(BROWSER_ACTION_TIMEOUT_MS);
    });
    expect(tab.lifecycle).toBe('active');
    expect(tab.loading).toBe(false);
    // A later termination gets its own attempt after a successful load.
    await act(async () => webView().props.onContentProcessDidTerminate());
    expect(driver.reload).toHaveBeenCalledTimes(2);
    expect(mockUnmounted).toBe(unmounts);
  });

  test.each(['load error', 'repeated termination', 'timeout'])(
    '%s during recovery releases the view and leaves the page available for restoration',
    async failure => {
      const tab = session.entry.controller.tab();
      const staleCallbacks = webView().props;
      const reload = tab.driver!.reload;
      const viewGeneration = tab.viewGeneration;
      await act(async () => webView().props.onContentProcessDidTerminate());
      await act(async () => {
        if (failure === 'load error')
          webView().props.onError({ nativeEvent: { code: -1009 } });
        else if (failure === 'repeated termination')
          webView().props.onContentProcessDidTerminate();
        else jest.advanceTimersByTime(BROWSER_ACTION_TIMEOUT_MS);
      });
      expect(reload).toHaveBeenCalledTimes(1);
      expect(tab).toMatchObject({
        viewGeneration: viewGeneration + 1,
        lifecycle: 'crashed',
        driver: null,
        loading: false,
        url: 'https://example.test/next',
      });
      expect(view.root.findAllByType('BrowserWebView' as never)).toHaveLength(
        0,
      );
      await act(async () => {
        staleCallbacks.onLoadStart({ nativeEvent: { url: tab.url } });
        staleCallbacks.onContentProcessDidTerminate();
        jest.advanceTimersByTime(BROWSER_ACTION_TIMEOUT_MS);
      });
      expect(tab.viewGeneration).toBe(viewGeneration + 1);
      expect(tab.lifecycle).toBe('crashed');
    },
  );
});

test('clearing the visible browser releases its renderer without automatically repopulating site data', async () => {
  const { identity, runtime, entry } = browserSession('clear-visible');
  let view!: ReactTestRenderer;
  try {
    await act(async () => {
      view = create(<BrowserSurface runtimes={[runtime]} />);
      browserRegistry.open(identity.sessionId);
    });
    await layoutBrowserViews(view);
    const action = jest.spyOn(entry.controller, 'action');
    await act(async () => {
      await entry.controller.clearData();
    });
    expect(entry.controller.tab().lifecycle).toBe('cleared');
    expect(view.root.findAllByType('BrowserWebView' as never)).toHaveLength(0);
    expect(action).not.toHaveBeenCalled();
  } finally {
    await act(async () => {
      await browserRegistry.close(identity.sessionId);
      view.unmount();
    });
  }
});

test('a tab becomes controllable when native layout arrives after the React commit', async () => {
  const { identity, runtime, entry } = browserSession('late-mount');
  let nativeMounted = false;
  jest.mocked(prepareBrowserView).mockImplementation(async () => {
    if (!nativeMounted) throw new Error('Browser tab is no longer mounted');
  });
  let view!: ReactTestRenderer;
  try {
    await act(async () => {
      view = create(<BrowserSurface runtimes={[runtime]} />);
    });
    await act(async () => {
      nativeMounted = true;
    });
    await layoutBrowserViews(view);
    expect(entry.controller.tab().driver).not.toBeNull();
    await expect(
      entry.controller.action('evaluate', { js: 'test' }),
    ).resolves.toMatchObject({
      value: { title: 'Shared page' },
    });
  } finally {
    await act(async () => {
      await browserRegistry.close(identity.sessionId);
      view.unmount();
    });
    jest.mocked(prepareBrowserView).mockResolvedValue(undefined);
  }
});

test('restored page source is committed before consumers acquire its driver', async () => {
  const { identity, runtime, entry } = browserSession('source-before-driver');
  const url = 'https://example.test/restored';
  entry.controller.restoreTabs([{ url, title: 'Restored page' }], 0);
  let observed: Promise<unknown> | undefined;
  const unsubscribe = entry.controller.subscribe(() => {
    const driver = entry.controller.tab().driver;
    if (driver && !observed) observed = driver.documentState();
  });
  let view!: ReactTestRenderer;
  try {
    await act(async () => {
      view = create(<BrowserSurface runtimes={[runtime]} />);
      browserRegistry.open(identity.sessionId);
    });
    await layoutBrowserViews(view);
    await act(async () => { await entry.controller.action('list_tabs'); });
    expect(observed).toBeDefined();
    await expect(observed).resolves.toMatchObject({ url });
  } finally {
    unsubscribe();
    await act(async () => {
      await browserRegistry.close(identity.sessionId);
      view?.unmount();
    });
  }
});

test('retiring a renderer during native preparation does not report a browser failure', async () => {
  const { identity, runtime } = browserSession('retired-preparation');
  let rejectPreparation!: (error: Error) => void;
  jest.mocked(prepareBrowserView).mockImplementationOnce(() => new Promise((_, reject) => {
    rejectPreparation = reject;
  }));
  const diagnostic = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  let view!: ReactTestRenderer;
  try {
    await act(async () => { view = create(<BrowserSurface runtimes={[runtime]} />); });
    await layoutBrowserViews(view);
    await act(async () => { await browserRegistry.close(identity.sessionId); });
    await act(async () => { rejectPreparation(new Error('Browser tab is no longer mounted')); });
    expect(diagnostic).not.toHaveBeenCalled();
  } finally {
    jest.mocked(prepareBrowserView).mockResolvedValue(undefined);
    await act(async () => {
      await browserRegistry.close(identity.sessionId);
      view?.unmount();
    });
    diagnostic.mockRestore();
  }
});

test('native preparation failure releases a waiting action and reload retries the same tab', async () => {
  const { identity, runtime, entry } = browserSession('prepare-failure');
  let failPreparation!: (error: Error) => void;
  jest.mocked(prepareBrowserView).mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        failPreparation = reject;
      }),
  );
  const diagnostic = jest
    .spyOn(console, 'error')
    .mockImplementation(() => undefined);
  let view!: ReactTestRenderer;
  try {
    await act(async () => {
      view = create(<BrowserSurface runtimes={[runtime]} />);
    });
    await layoutBrowserViews(view);
    const tab = entry.controller.tab();
    const failed = entry.controller
      .action('evaluate', { js: 'test' })
      .catch((error: unknown) => error);
    await act(async () => {
      failPreparation(new Error('Browser tab is no longer mounted'));
    });
    expect(await failed).toMatchObject({
      message: expect.stringContaining(
        'Browser renderer could not be prepared',
      ),
    });
    expect(tab.lifecycle).toBe('crashed');
    expect(view.root.findAllByType('BrowserWebView' as never)).toHaveLength(0);
    let restored!: Promise<unknown>;
    await act(async () => {
      restored = entry.controller.action('reload');
    });
    await layoutBrowserViews(view);
    await act(async () => {
      await restored;
    });
    expect(entry.controller.tab()).toBe(tab);
    expect(tab.lifecycle).toBe('active');
    await expect(
      entry.controller.action('evaluate', { js: 'test' }),
    ).resolves.toMatchObject({
      value: { title: 'Shared page' },
    });
  } finally {
    await act(async () => {
      await browserRegistry.close(identity.sessionId);
      view.unmount();
    });
    diagnostic.mockRestore();
  }
});

test('viewport settings resize the shared WebView while idle changes leave its renderer alone', async () => {
  await browserPreferences.set(DEFAULT_BROWSER_PREFERENCES);
  const { identity, runtime } = browserSession('settings-viewport');
  const runtimes = [runtime];
  let view!: ReactTestRenderer;
  try {
    await act(async () => {
      view = create(<BrowserSurface runtimes={runtimes} />);
    });
    await layoutBrowserViews(view);
    const webView = () => view.root.findByType('BrowserWebView' as never);
    expect(webView().props.contentMode).toBe('mobile');
    const viewport = () =>
      view.root
        .findAllByProps({ collapsable: false })
        .find(node => node.props.onLayout)?.props.style;
    expect(viewport()).toMatchObject({
      width: 390,
      height: 844,
      transform: [{ scale: 1 }],
    });
    const resize = async (width: number, height: number) =>
      act(async () => {
        view.root
          .find(
            node =>
              typeof node.props.onLayout === 'function' &&
              node.props.collapsable !== false,
          )
          .props.onLayout({ nativeEvent: { layout: { width, height } } });
      });
    await resize(360, 640);
    expect(viewport()).toMatchObject({
      width: 360,
      height: 640,
      left: 0,
      top: 0,
      transform: [{ scale: 1 }],
    });
    await resize(720, 320);
    expect(viewport()).toMatchObject({
      width: 720,
      height: 320,
      transform: [{ scale: 1 }],
    });
    await act(async () => {
      await browserPreferences.set('desktop');
    });
    expect(configureBrowserProfile).toHaveBeenLastCalledWith(
      42,
      expect.objectContaining({ contentMode: 'desktop' }),
    );
    expect(viewport()).toMatchObject({
      width: 1280,
      transform: [{ scale: 0.5625 }],
    });
    await act(async () => {
      await browserPreferences.set({ viewport: { width: 1920, height: 1080 } });
    });
    expect(viewport()).toMatchObject({ width: 1920, height: 1080 });
    await resize(360, 640);
    expect(viewport()).toMatchObject({
      width: 1920,
      height: 1080,
      transform: [{ scale: 360 / 1920 }],
    });
    await act(async () => {
      await browserPreferences.set({ viewport: null });
    });
    expect(viewport()).toMatchObject({
      width: 1280,
      left: 0,
      top: 0,
      transform: [{ scale: 0.28125 }],
    });
    const rendered = mockRendered;
    const mounted = mockMounted;
    await act(async () => {
      await browserPreferences.set({ idleMinutes: 37 });
    });
    expect(mockRendered).toBe(rendered);
    expect(mockMounted).toBe(mounted);
    await act(async () => {
      await browserPreferences.set({
        userAgent: 'custom',
        customUserAgent: 'Test Agent',
      });
    });
    expect(configureBrowserProfile).toHaveBeenLastCalledWith(42, {
      contentMode: 'recommended',
      userAgent: 'Test Agent',
    });
  } finally {
    await act(async () => {
      await browserRegistry.close(identity.sessionId);
      view.unmount();
    });
    await browserPreferences.set(DEFAULT_BROWSER_PREFERENCES);
  }
});

test('profile changes apply natively before reloading, preserve the view and ignore superseded changes', async () => {
  await browserPreferences.set(DEFAULT_BROWSER_PREFERENCES);
  const { identity, runtime, entry } = browserSession('profile-reload');
  let view!: ReactTestRenderer;
  const configure = jest.mocked(configureBrowserProfile);
  try {
    await act(async () => {
      view = create(<BrowserSurface runtimes={[runtime]} />);
      browserRegistry.open(identity.sessionId);
    });
    await layoutBrowserViews(view);
    const tab = entry.controller.tab();
    const driver = tab.driver!;
    const mounted = mockMounted;
    const generation = tab.viewGeneration;
    expect(driver.reload).not.toHaveBeenCalled();
    await act(async () =>
      entry.controller.navigation(tab.id, {
        url: 'https://example.test/page',
        title: 'Page',
        canGoBack: true,
        canGoForward: true,
      }),
    );
    let applied!: () => void;
    configure.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          applied = resolve;
        }),
    );
    await act(async () => {
      await browserPreferences.set('desktop');
    });
    expect(driver.reload).not.toHaveBeenCalled();
    expect(configure).toHaveBeenLastCalledWith(
      42,
      expect.objectContaining({ contentMode: 'desktop' }),
    );
    await act(async () => applied());
    expect(driver.reload).toHaveBeenCalledTimes(1);
    expect(tab.driver).toBe(driver);
    expect(tab.viewGeneration).toBe(generation);
    expect(tab.canGoBack).toBe(true);
    expect(tab.canGoForward).toBe(true);
    expect(mockMounted).toBe(mounted);
    await act(async () => {
      await browserPreferences.set('desktop');
    });
    await act(async () => {
      await browserPreferences.set({
        viewport: { width: 1600, height: 900 },
        idleMinutes: 37,
      });
    });
    expect(driver.reload).toHaveBeenCalledTimes(1);
    configure.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          applied = resolve;
        }),
    );
    await act(async () => {
      await browserPreferences.set('mobile');
    });
    await act(async () => {
      await browserPreferences.set('desktop');
    });
    await act(async () => applied());
    expect(driver.reload).toHaveBeenCalledTimes(2);
    await act(async () => {
      await browserPreferences.set({
        userAgent: 'custom',
        customUserAgent: 'Whip custom',
      });
    });
    expect(configure).toHaveBeenLastCalledWith(42, {
      contentMode: 'recommended',
      userAgent: 'Whip custom',
    });
    expect(driver.reload).toHaveBeenCalledTimes(3);
    let pending!: () => void;
    configure.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          pending = resolve;
        }),
    );
    await act(async () => {
      await browserPreferences.set('mobile');
    });
    await act(async () => {
      await browserRegistry.close(identity.sessionId);
    });
    await act(async () => pending());
    expect(driver.reload).toHaveBeenCalledTimes(3);
  } finally {
    configure.mockReset().mockResolvedValue(undefined);
    await act(async () => {
      await browserRegistry.close(identity.sessionId);
      view?.unmount();
    });
    await browserPreferences.set(DEFAULT_BROWSER_PREFERENCES);
  }
});

test('the address bar submits searches to the shared selected tab and respects engine changes', async () => {
  await browserPreferences.set(DEFAULT_BROWSER_PREFERENCES);
  const { identity, runtime, entry } = browserSession('omnibox');
  const submit = jest.spyOn(entry.controller, 'action').mockResolvedValue({});
  browserRegistry.open(identity.sessionId);
  let view!: ReactTestRenderer;
  try {
    await act(async () => {
      view = create(<BrowserSurface runtimes={[runtime]} />);
    });
    await layoutBrowserViews(view);
    const input = () =>
      view.root.findByProps({
        accessibilityLabel: 'Browser address or search',
      });
    expect(input().props.value).toBe('');
    const enter = async (text: string) => {
      await act(async () => input().props.onChangeText(text));
      await act(async () => input().props.onSubmitEditing());
    };
    const id = entry.controller.selectedTabId;
    await enter('reverse control');
    expect(submit).toHaveBeenLastCalledWith('navigate', {
      url: 'https://www.google.com/search?q=reverse%20control',
      tab_id: id,
    });
    await act(async () => {
      await browserPreferences.set({ searchEngine: 'brave' });
    });
    await enter('whip');
    expect(submit).toHaveBeenLastCalledWith('navigate', {
      url: 'https://search.brave.com/search?q=whip',
      tab_id: id,
    });
    await enter('localhost:3000');
    expect(submit).toHaveBeenLastCalledWith('navigate', {
      url: 'http://localhost:3000/',
      tab_id: id,
    });
    const before = submit.mock.calls.length;
    await enter('   ');
    await enter('https://user:secret@example.test/');
    expect(submit).toHaveBeenCalledTimes(before);
  } finally {
    await act(async () => {
      await browserRegistry.close(identity.sessionId);
      view.unmount();
    });
    await browserPreferences.set(DEFAULT_BROWSER_PREFERENCES);
  }
});

test.each([
  [
    'android',
    -2,
    'net::ERR_NAME_NOT_RESOLVED',
    'chrome-error://chromewebdata/',
  ],
  [
    'ios',
    -1009,
    'The Internet connection appears to be offline.',
    'data:text/html,failed',
  ],
])(
  '%s failed links show a recoverable page with their original address',
  async (platform, code, description, errorUrl) => {
    Platform.OS = platform as typeof Platform.OS;
    const session = browserSession(`failed-link-${platform}`);
    const controller = session.entry.controller;
    const url = 'https://unreachable.test/page?q=hello%20world#details';
    let view!: ReactTestRenderer;
    const control = (accessibilityLabel: string) =>
      view.root.findByProps({ accessibilityLabel });
    const webView = () =>
      view.root.findAllByType('BrowserWebView' as never).at(-1)!;
    try {
      await act(async () => {
        view = create(<BrowserSurface runtimes={[session.runtime]} />);
      });
      let pending!: Promise<unknown>;
      await act(async () => {
        pending = browserRegistry
          .openLink(session.identity.sessionId, url)
          .catch((error: unknown) => error);
        await new Promise<void>(resolve => setImmediate(resolve));
      });
      await layoutBrowserViews(view);
      const tab = controller.tab();
      const driver = tab.driver!;
      await act(async () => {
        while (!jest.mocked(driver.navigate).mock.calls.length)
          await new Promise(resolve => setTimeout(resolve, 10));
      });
      expect(driver.navigate).toHaveBeenCalledWith(url);
      const preventDefault = jest.fn();
      await act(async () => {
        webView().props.onError({
          nativeEvent: {
            code,
            description,
            url: platform === 'ios' ? 'about:blank' : url,
          },
          preventDefault,
        });
        webView().props.onLoadStart({ nativeEvent: { url: errorUrl } });
        webView().props.onNavigationStateChange({
          url: errorUrl,
          title: 'Error',
          canGoBack: false,
          canGoForward: false,
          loading: false,
        });
        webView().props.onLoadEnd();
      });
      await act(async () => {
        expect(await pending).toBeInstanceOf(Error);
      });
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(controller.tabs).toHaveLength(2);
      expect(tab).toMatchObject({ url, loading: false });
      expect(
        control('Edit browser address').props.accessibilityValue.text,
      ).toBe(url);
      expect(
        view.root.findByProps({ accessibilityRole: 'alert' }).children,
      ).toEqual([expect.stringContaining(description)]);
      expect(
        view.root.findAllByProps({ accessibilityLabel: 'Add shortcut' }),
      ).toHaveLength(0);
      const mounts = mockMounted;
      await act(async () => {
        control('Edit failed browser address').props.onPress();
      });
      expect(control('Browser address or search').props.value).toBe(url);
      const back = jest
        .mocked(BackHandler.addEventListener)
        .mock.calls.at(-1)![1];
      await act(async () => {
        back({ type: 'hardwareBackPress', timeStamp: 0 });
      });
      await act(async () => {
        control('Edit browser address').props.onPress();
      });
      await act(async () => {
        control('Copy current browser address').props.onPress();
      });
      expect(Clipboard.setString).toHaveBeenLastCalledWith(url);
      await act(async () => {
        back({ type: 'hardwareBackPress', timeStamp: 0 });
      });
      jest.mocked(driver.navigate).mockImplementationOnce(() => {
        webView().props.onError({
          nativeEvent: { code, description, url },
          preventDefault: jest.fn(),
        });
      });
      await act(async () => {
        control('Retry browser page').props.onPress();
      });
      await act(async () => {
        await controller.action('list_tabs');
      });
      expect(tab.url).toBe(url);
      expect(
        view.root.findAllByProps({ accessibilityRole: 'alert' }),
      ).toHaveLength(1);
      jest.mocked(driver.navigate).mockImplementationOnce(() => {
        jest
          .mocked(driver.documentState)
          .mockResolvedValue({ id: 'recovered', url, ready: true });
      });
      await act(async () => {
        await control('Retry browser page').props.onPress();
      });
      // UI handlers intentionally start navigation without awaiting the page.
      await act(async () => {
        await controller.action('list_tabs');
      });
      expect(driver.navigate).toHaveBeenLastCalledWith(url);
      expect(tab.loadError).toBeNull();
      expect(
        view.root.findAllByProps({ accessibilityLabel: 'Retry browser page' }),
      ).toHaveLength(0);
      expect(mockMounted).toBe(mounts);
    } finally {
      await act(async () => {
        await browserRegistry.close(session.identity.sessionId);
        view?.unmount();
      });
      Platform.OS = 'android';
    }
  },
);

test('a WebView error page keeps its address and resumes the original page after pausing', async () => {
  const session = browserSession('error-page-restore');
  let view!: ReactTestRenderer;
  try {
    await act(async () => {
      browserRegistry.open(session.identity.sessionId);
      view = create(<BrowserSurface runtimes={[session.runtime]} />);
    });
    await layoutBrowserViews(view);
    const tab = session.entry.controller.tab();
    const webView = view.root.findByType('BrowserWebView' as never);
    await act(async () => {
      webView.props.onNavigationStateChange({
        url: 'https://example.test/page',
        title: 'Page',
        canGoBack: true,
        canGoForward: false,
        loading: true,
      });
      webView.props.onError({ nativeEvent: { code: -2 } });
      webView.props.onNavigationStateChange({
        url: 'chrome-error://chromewebdata/',
        title: 'Webpage not available',
        canGoBack: false,
        canGoForward: false,
        loading: false,
      });
    });
    expect(
      view.root.findByProps({ accessibilityLabel: 'Current browser address' })
        .children,
    ).toEqual(['example.test/page']);
    await act(async () => {
      browserRegistry.hide();
      await session.entry.controller.suspendTab(tab);
    });
    expect(tab.lifecycle).toBe('suspended');
    await act(async () => browserRegistry.open(session.identity.sessionId));
    await layoutBrowserViews(view);
    await act(async () => {
      await session.entry.controller.action('list_tabs');
    });
    expect(tab).toMatchObject({ lifecycle: 'active', loadError: null });
    expect(
      view.root.findByType('BrowserWebView' as never).props.source.uri,
    ).toBe('https://example.test/page');
  } finally {
    await act(async () => {
      await browserRegistry.close(session.identity.sessionId);
      view.unmount();
    });
  }
});

test('restoring a suspended renderer leaves native history in control of its source', async () => {
  const session = browserSession('native-history');
  let view!: ReactTestRenderer;
  const saved = { restore: jest.fn(async () => true), dispose: jest.fn() };
  try {
    await act(async () => {
      browserRegistry.open(session.identity.sessionId);
      view = create(<BrowserSurface runtimes={[session.runtime]} />);
    });
    await layoutBrowserViews(view);
    const tab = session.entry.controller.tab();
    tab.driver!.saveState = jest.fn(async () => saved);
    tab.canGoBack = true;
    await act(async () => {
      browserRegistry.hide();
      await session.entry.controller.suspendTab(tab);
    });
    expect(view.root.findAllByType('BrowserWebView' as never)).toHaveLength(0);
    await act(async () => browserRegistry.open(session.identity.sessionId));
    await layoutBrowserViews(view);
    await act(async () => {
      await session.entry.controller.action('list_tabs');
    });
    expect(saved.restore).toHaveBeenCalledTimes(1);
    expect(saved.dispose).toHaveBeenCalledTimes(1);
    expect(
      view.root.findByType('BrowserWebView' as never).props.source,
    ).toBeUndefined();
    expect(tab.canGoBack).toBe(true);
    expect(tab.driver).not.toBeNull();
  } finally {
    await act(async () => {
      await browserRegistry.close(session.identity.sessionId);
      view.unmount();
    });
  }
});

describe('browser controls and page navigation', () => {
  let view: ReactTestRenderer;
  let session: ReturnType<typeof browserSession>;
  let navigate: jest.SpyInstance;
  const control = (label: string) =>
    view.root.findByProps({ accessibilityLabel: label });
  const camera = () => view.root.findByType('CameraView' as never);
  const press = async (label: string) =>
    act(async () => control(label).props.onPress());
  beforeEach(async () => {
    Platform.OS = 'ios';
    mockCameraPermission = { granted: true, canAskAgain: true };
    mockRecentSearches = [];
    mockRequestCameraPermission.mockImplementation(
      async () => mockCameraPermission,
    );
    jest.clearAllMocks();
    session = browserSession('qr-history');
    navigate = jest
      .spyOn(session.entry.controller, 'action')
      .mockResolvedValue({});
    await browserPreferences.set(DEFAULT_BROWSER_PREFERENCES);
    browserRegistry.open(session.identity.sessionId);
    await act(async () => {
      view = create(<BrowserSurface runtimes={[session.runtime]} />);
    });
    await layoutBrowserViews(view);
  });
  afterEach(async () => {
    await act(async () => {
      await browserRegistry.close(session.identity.sessionId);
      view.unmount();
    });
    await browserPreferences.set(DEFAULT_BROWSER_PREFERENCES);
    Platform.OS = 'android';
  });

  test('QR scan navigates the selected tab once and keeps the browser renderer mounted', async () => {
    const mounts = mockMounted;
    await press('Scan QR code');
    expect(Keyboard.dismiss).toHaveBeenCalled();
    expect(mockRequestCameraPermission).toHaveBeenCalledTimes(1);
    expect(camera().props.barcodeScannerSettings).toEqual({
      barcodeTypes: ['qr'],
    });
    await press('Toggle scanner flashlight');
    expect(camera().props.enableTorch).toBe(true);
    const scan = camera().props.onBarcodeScanned;
    await act(async () => {
      scan({ data: ' https://example.test/from-qr ' });
      scan({ data: 'https://example.test/from-qr' });
    });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith('navigate', {
      url: 'https://example.test/from-qr',
      tab_id: session.entry.controller.selectedTabId,
    });
    expect(control('Browser address or search').props.value).toBe(
      'https://example.test/from-qr',
    );
    expect(view.root.findAllByType('CameraView' as never)).toHaveLength(0);
    expect(mockMounted).toBe(mounts);
    expect(browserSearchHistory.record).not.toHaveBeenCalled();
  });

  test('unsafe QR links stay in the scanner and a subsequent valid scan works', async () => {
    await press('Scan QR code');
    const scan = camera().props.onBarcodeScanned;
    for (const data of [
      'data:text/html,private',
      'https://user:secret@example.test/',
      'WIFI:T:WPA;S:home;P:secret;;',
    ]) {
      await act(async () => scan({ data }));
      expect(
        view.root.findAllByProps({ accessibilityRole: 'alert' }),
      ).toHaveLength(1);
    }
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => scan({ data: 'example.test' }));
    expect(navigate).toHaveBeenCalledWith('navigate', {
      url: 'https://example.test/',
      tab_id: session.entry.controller.selectedTabId,
    });
  });

  test('permanent camera denial offers settings without mounting a camera', async () => {
    mockCameraPermission = { granted: false, canAskAgain: false };
    await press('Scan QR code');
    expect(view.root.findAllByType('CameraView' as never)).toHaveLength(0);
    const settings = view.root
      .findAllByType('Button' as never)
      .find(node =>
        node
          .findAllByType('Text' as never)
          .some(text => text.children.includes('Open Settings')),
      )!;
    await act(async () => settings.props.onPress());
    expect(Linking.openSettings).toHaveBeenCalledTimes(1);
    await press('Close QR scanner');
    expect(view.root.findAllByType('Modal' as never)).toHaveLength(0);
  });

  test('backgrounding releases the camera and stale scans after close or browser hide do nothing', async () => {
    await press('Scan QR code');
    const scan = camera().props.onBarcodeScanned;
    const stateChanged = jest.mocked(AppState.addEventListener).mock
      .calls[0][1];
    await act(async () => stateChanged('background'));
    expect(view.root.findAllByType('CameraView' as never)).toHaveLength(0);
    await act(async () => scan({ data: 'https://example.test/stale' }));
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => stateChanged('active'));
    expect(view.root.findAllByType('CameraView' as never)).toHaveLength(1);
    await act(async () =>
      view.root.findByType('Modal' as never).props.onRequestClose(),
    );
    await act(async () => scan({ data: 'https://example.test/stale' }));
    expect(navigate).not.toHaveBeenCalled();
    await press('Scan QR code');
    const nextScan = camera().props.onBarcodeScanned;
    await act(async () => browserRegistry.hide());
    await act(async () => nextScan({ data: 'https://example.test/stale' }));
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => browserRegistry.open(session.identity.sessionId));
    expect(view.root.findAllByType('Modal' as never)).toHaveLength(0);
  });

  test('changing tabs cancels the scanner before a native callback can navigate', async () => {
    await press('Scan QR code');
    const scan = camera().props.onBarcodeScanned;
    await act(async () => {
      const next = session.entry.controller.newTab();
      session.entry.controller.select(next.id);
      scan({ data: 'https://example.test/stale' });
    });
    expect(navigate).not.toHaveBeenCalled();
    expect(view.root.findAllByType('CameraView' as never)).toHaveLength(0);
  });

  test('recent searches can be filtered, edited, rerun with the selected engine, and cleared', async () => {
    const input = () => control('Browser address or search');
    await act(async () => {
      input().props.onChangeText('proot ubuntu');
    });
    await act(async () => input().props.onSubmitEditing());
    expect(browserSearchHistory.record).toHaveBeenCalledWith('proot ubuntu');
    await act(async () => browserSearchHistory.record('tradingview'));
    await act(async () => input().props.onFocus());
    expect(control('Search again: proot ubuntu')).toBeDefined();
    expect(control('Search again: tradingview')).toBeDefined();
    await act(async () => input().props.onChangeText('PROOT'));
    expect(
      view.root.findAllByProps({
        accessibilityLabel: 'Search again: tradingview',
      }),
    ).toHaveLength(0);
    await press('Edit search: proot ubuntu');
    expect(input().props.value).toBe('proot ubuntu');
    await act(async () => browserPreferences.set({ searchEngine: 'brave' }));
    expect(input().props.placeholder).toBe('Search or type URL');
    await press('Search again: proot ubuntu');
    expect(navigate).toHaveBeenLastCalledWith('navigate', {
      url: 'https://search.brave.com/search?q=proot%20ubuntu',
      tab_id: session.entry.controller.selectedTabId,
    });
    expect(
      view.root.findAllByProps({
        accessibilityLabel: 'Search again: proot ubuntu',
      }),
    ).toHaveLength(0);
    await act(async () => input().props.onFocus());
    await press('Clear search history');
    expect(
      view.root.findAllByProps({
        accessibilityLabel: 'Search again: proot ubuntu',
      }),
    ).toHaveLength(0);
    const saved = jest.mocked(browserSearchHistory.record).mock.calls.length;
    await act(async () => input().props.onChangeText('https://example.test/'));
    await act(async () => input().props.onSubmitEditing());
    expect(browserSearchHistory.record).toHaveBeenCalledTimes(saved);
  });

  test('Back dismisses recent searches while retaining the current browser tab', async () => {
    await act(async () => {
      await browserSearchHistory.record('whip');
      control('Browser address or search').props.onFocus();
    });
    expect(control('Search again: whip')).toBeDefined();
    const back = jest
      .mocked(BackHandler.addEventListener)
      .mock.calls.at(-1)![1];
    await act(async () => {
      expect(back({ type: 'hardwareBackPress', timeStamp: 0 })).toBe(true);
    });
    expect(browserRegistry.visibleId).toBe(session.identity.sessionId);
    expect(
      view.root.findAllByProps({ accessibilityLabel: 'Search again: whip' }),
    ).toHaveLength(0);
    expect(Keyboard.dismiss).toHaveBeenCalled();
  });

  test('holding a recent search removes it without navigating', async () => {
    await act(async () => {
      await browserSearchHistory.record('remove me');
      control('Browser address or search').props.onFocus();
    });
    await act(async () =>
      control('Search again: remove me').props.onLongPress(),
    );
    expect(browserSearchHistory.remove).toHaveBeenCalledWith('remove me');
    expect(navigate).not.toHaveBeenCalled();
    expect(
      view.root.findAllByProps({
        accessibilityLabel: 'Search again: remove me',
      }),
    ).toHaveLength(0);
  });

  test('the bottom engine icon changes the provider and closes its menu', async () => {
    expect(
      view.root.findAllByProps({ accessibilityLabel: 'Browser back' }),
    ).toHaveLength(0);
    await press('Change browser search engine');
    expect(
      control('Search with Google').props.accessibilityState.selected,
    ).toBe(true);
    await press('Search with Brave');
    expect(browserPreferences.getSnapshot().searchEngine).toBe('brave');
    expect(
      control('Change browser search engine').props.accessibilityState.expanded,
    ).toBe(false);
    expect(
      view.root.findAllByProps({ accessibilityLabel: 'Search with Google' }),
    ).toHaveLength(0);
    await act(async () => control('Browser address or search').props.onFocus());
    expect(control('Browser address or search').props.placeholder).toBe(
      'Search or type URL',
    );
  });

  test('a website shows a site button and a compact address, while editing restores search and QR controls', async () => {
    const tabId = session.entry.controller.selectedTabId;
    await act(async () =>
      session.entry.controller.navigation(tabId, {
        url: 'https://google.com/search?q=proot+ubuntu',
        title: 'Search',
        canGoBack: false,
        canGoForward: false,
        loading: false,
      }),
    );
    expect(control('Current browser address').children).toEqual([
      'google.com/search?q=proot+ubuntu',
    ]);
    expect(
      view.root.findAllByProps({
        accessibilityLabel: 'Browser address or search',
      }),
    ).toHaveLength(0);
    expect(
      view.root.findAllByProps({
        accessibilityLabel: 'Change browser search engine',
      }),
    ).toHaveLength(0);
    await press('Open site information');
    expect(control('Connection is secure')).toBeDefined();
    expect(control('Cookies and site data')).toBeDefined();
    expect(control('Permissions')).toBeDefined();
    await press('Close browser panel');
    await press('Edit browser address');
    expect(control('Browser address or search').props.autoFocus).toBe(true);
    expect(control('Browser address or search').props.value).toBe('');
    expect(control('Change browser search engine')).toBeDefined();
    expect(control('Scan QR code')).toBeDefined();
    const suggestion = control('Return to current page');
    expect(
      suggestion.findAllByType('Text' as never).map(text => text.children),
    ).toEqual([['Search'], ['google.com/search?q=proot+ubuntu']]);
    await press('Share current browser address');
    expect(Share.share).toHaveBeenCalledWith({
      message: session.entry.controller.tab().url,
    });
    await press('Copy current browser address');
    expect(Clipboard.setString).toHaveBeenCalledWith(
      session.entry.controller.tab().url,
    );
    expect(control('Browser address or search').props.value).toBe('');
    expect(navigate).not.toHaveBeenCalled();
    await press('Edit current browser address');
    expect(control('Browser address or search').props.value).toBe(
      'https://google.com/search?q=proot+ubuntu',
    );
    expect(
      view.root.findAllByProps({
        accessibilityLabel: 'Return to current page',
      }),
    ).toHaveLength(0);
  });

  test('the current-page suggestion follows typing and tab changes and returns without reloading', async () => {
    const input = () => control('Browser address or search');
    const suggestions = () =>
      view.root.findAllByProps({
        accessibilityLabel: 'Return to current page',
      });
    const first = session.entry.controller.tab();
    const url = 'http://localhost:3000/dash?view=gpu%20usage#metrics';
    await act(async () =>
      session.entry.controller.navigation(first.id, {
        url,
        title: 'GPU usage',
        canGoBack: false,
        canGoForward: false,
      }),
    );
    const mounts = mockMounted;
    await press('Edit browser address');
    expect(control('Return to current page').props.accessibilityHint).toBe(url);
    await act(async () => input().props.onChangeText('another search'));
    expect(suggestions()).toHaveLength(0);
    await act(async () => input().props.onChangeText(''));
    expect(suggestions()).toHaveLength(1);
    await press('Return to current page');
    expect(control('Edit browser address').props.accessibilityValue.text).toBe(
      url,
    );
    expect(Keyboard.dismiss).toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(mockMounted).toBe(mounts);
    await press('Edit browser address');
    await press('Edit current browser address');
    expect(input().props.value).toBe(url);
    await act(async () => input().props.onSubmitEditing());
    expect(navigate).toHaveBeenLastCalledWith('navigate', {
      url,
      tab_id: first.id,
    });
    await act(async () => {
      session.entry.controller.newTab();
    });
    await act(async () => input().props.onFocus());
    expect(suggestions()).toHaveLength(0);
    await act(async () => session.entry.controller.select(first.id));
    await press('Edit browser address');
    expect(control('Return to current page').props.accessibilityHint).toBe(url);
  });

  test('the tab count opens a picker that switches tabs without remounting their renderers', async () => {
    const first = session.entry.controller.selectedTabId;
    await act(async () => {
      session.entry.controller.newTab();
    });
    await layoutBrowserViews(view);
    const mounts = mockMounted;
    expect(control('Open browser tabs').props.accessibilityHint).toBe(
      '2 open tabs',
    );
    await press('Open browser tabs');
    await press(`Switch to browser tab ${first}`);
    expect(session.entry.controller.selectedTabId).toBe(first);
    expect(control('Open browser tabs').props.accessibilityState.expanded).toBe(
      false,
    );
    expect(mockMounted).toBe(mounts);
    await press('Open browser tabs');
    await press('New browser tab');
    expect(navigate).toHaveBeenCalledWith('new_tab', {});
  });

  test('the tab picker keeps creation available beyond three tabs', async () => {
    await act(async () => {
      for (let index = 0; index < 4; index++) session.entry.controller.newTab();
    });
    await press('Open browser tabs');
    expect(control('New browser tab').props.disabled).toBeFalsy();
    expect(control('Open browser tabs').props.accessibilityHint).toBe(
      '5 open tabs',
    );
    await press('New browser tab');
    expect(navigate).toHaveBeenCalledWith('new_tab', {});
  });

  test('the three-dot menu exposes navigation and opens browser settings in place', async () => {
    await press('Open browser menu');
    expect(control('Browser back').props.disabled).toBe(true);
    expect(control('Reload browser')).toBeDefined();
    await press('Open browser settings');
    expect(
      view.root.findAllByProps({ accessibilityLabel: 'Open browser menu' }),
    ).toHaveLength(0);
    expect(view.root.findByType('BrowserSettings' as never)).toBeTruthy();
    expect(
      view.root.findByType('BrowserSettings' as never).props.runtimeId,
    ).toBe(session.runtime.runtimeId);
    await press('Close browser panel');
    expect(browserRegistry.visibleId).toBe(session.identity.sessionId);
    expect(view.root.findAllByType('BrowserSettings' as never)).toHaveLength(0);
    await press('Open browser menu');
    await press('Close browser');
    expect(browserRegistry.visibleId).toBeNull();
  });

  test('a bookmark write failure stays in the menu and can be retried', async () => {
    await act(async () => {
      session.entry.controller.tab().url = 'https://example.test/docs';
      browserRegistry.changed();
    });
    jest.mocked(browserLibrary.bookmark).mockRejectedValueOnce(new Error('disk full'));
    await press('Open browser menu');
    await press('Bookmark current page');
    expect(view.root.findByProps({ accessibilityRole: 'alert' }).children).toContain(
      'Could not save bookmark.',
    );
    expect(control('Bookmark current page')).toBeDefined();
    await press('Bookmark current page');
    expect(control('Search bookmarks')).toBeDefined();
    expect(view.root.findAllByProps({ accessibilityRole: 'alert' })).toHaveLength(0);
  });

  describe('opening links in installed apps', () => {
    const native = NativeModules.WhipBrowser;
    const id = '0123456789abcdef01234567';
    const original = `http://www.rednote.com/explore/${id}`;
    const page = `https://www.rednote.com/404/sec_example?source=xhs_sec_server&originalUrl=${encodeURIComponent(original)}`;
    const note = `xhsdiscover://item/${id}?open_url=%2F404%2Fsec_example&launch_method=method_url_schema`;
    const wrapper = (link: string) =>
      `https://oia.rednote.com/oia?deeplink=${encodeURIComponent(link)}&downloadLink=https%3A%2F%2Fexample.test`;
    const webView = () => view.root.findByType('BrowserWebView' as never).props;
    const showPage = async (url: string) => {
      await act(async () => {
        webView().onNavigationStateChange({
          url, title: 'Rednote', canGoBack: true, canGoForward: false, loading: false,
        });
      });
    };
    const touchStart = () => webView().onTouchStart({
      nativeEvent: { pageX: 130, pageY: 400, touches: [{}] },
    });
    const tap = (endY = 400) => {
      touchStart();
      webView().onTouchEnd({
        nativeEvent: { pageX: 130, pageY: endY, touches: [] },
      });
    };
    const requestLink = (url: string) => {
      tap();
      return webView().onShouldStartLoadWithRequest({ url });
    };
    const choose = async (label: string) => {
      const buttons = jest.mocked(Alert.alert).mock.calls.at(-1)?.[2];
      const button = buttons?.find(item => item.text === label);
      expect(button).toBeDefined();
      await act(async () => { button?.onPress?.(); });
    };
    beforeEach(async () => {
      await showPage(page);
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    test('Android launches the requested note once and keeps the page in Whip', () => {
      Platform.OS = 'android';
      const request = { url: note };
      tap();
      expect(webView().onShouldStartLoadWithRequest(request)).toBe(false);
      expect(webView().onShouldStartLoadWithRequest(request)).toBe(false);
      expect(native.openAppLink).toHaveBeenCalledTimes(1);
      expect(native.openAppLink).toHaveBeenCalledWith(note, null);
      expect(Linking.openURL).not.toHaveBeenCalled();
      expect(session.entry.controller.tab().url).toBe(page);
      expect(navigate).not.toHaveBeenCalled();
    });

    test('a direct Android link can arrive before the finger-up event and still opens only once', async () => {
      Platform.OS = 'android';
      const url = 'tel:+12025550123';
      touchStart();
      expect(webView().onShouldStartLoadWithRequest({ url, hasGesture: true })).toBe(false);
      webView().onTouchEnd({ nativeEvent: { pageX: 130, pageY: 400, touches: [] } });
      await choose('Open in app');
      expect(native.openAppLink).toHaveBeenCalledWith(url, null);
      expect(webView().onShouldStartLoadWithRequest({ url, hasGesture: false })).toBe(false);
      expect(Alert.alert).toHaveBeenCalledTimes(1);
    });

    test('the already loaded handoff page can open its note with a new tap', async () => {
      await showPage(wrapper(note));
      const request = { url: note };
      expect(webView().onShouldStartLoadWithRequest(request)).toBe(false);
      expect(Linking.openURL).not.toHaveBeenCalled();
      tap();
      expect(webView().onShouldStartLoadWithRequest(request)).toBe(false);
      expect(Linking.openURL).toHaveBeenCalledWith(note);
    });

    test('opens the video link inside the HTTPS handoff without decoding its query twice', () => {
      const video = `xhsdiscover://video_feed/${id}?open_url=%2Ffoo%3Fa%3D1%26b%3D2`;
      tap();
      jest.advanceTimersByTime(1550);
      expect(webView().onShouldStartLoadWithRequest({
        url: wrapper(video), isTopFrame: true, navigationType: 'other',
      })).toBe(false);
      expect(Linking.openURL).toHaveBeenCalledWith(video);
    });

    test('a scroll, a canceled touch, or an old tap cannot launch the app', () => {
      const navigatePage = webView().onShouldStartLoadWithRequest;
      tap(170);
      expect(navigatePage({ url: note })).toBe(false);
      touchStart();
      webView().onTouchCancel();
      expect(navigatePage({ url: note })).toBe(false);
      tap();
      jest.advanceTimersByTime(5000);
      expect(navigatePage({ url: note })).toBe(false);
      expect(Linking.openURL).not.toHaveBeenCalled();
    });

    test('a tap belongs to the foreground document where it happened', async () => {
      tap();
      const state = jest.replaceProperty(AppState, 'currentState', 'background');
      try {
        expect(webView().onShouldStartLoadWithRequest({ url: note })).toBe(false);
      } finally {
        state.restore();
      }
      tap();
      await act(async () => {
        webView().onLoadStart({ nativeEvent: { url: page } });
      });
      expect(webView().onShouldStartLoadWithRequest({ url: note })).toBe(false);
      expect(Linking.openURL).not.toHaveBeenCalled();
    });

    test('ignores automatic launches, frames, ordinary web links and hidden tabs', async () => {
      const request = { url: note, isTopFrame: true };
      const navigatePage = webView().onShouldStartLoadWithRequest;
      expect(navigatePage(request)).toBe(false);
      expect(navigatePage({ url: wrapper(note) })).toBe(true);
      tap();
      expect(navigatePage({ ...request, isTopFrame: false })).toBe(false);
      expect(navigatePage({ url: 'https://www.rednote.com/explore/' + id })).toBe(true);
      expect(navigatePage(request)).toBe(false);
      tap();
      await act(async () => { session.entry.controller.newTab(); });
      expect(navigatePage(request)).toBe(false);
      expect(Linking.openURL).not.toHaveBeenCalled();
    });

    test('only opens notes without confirmation on the actual Rednote sites', async () => {
      expect(requestLink(wrapper('whip://settings'))).toBe(true);
      expect(requestLink(wrapper('malformed'))).toBe(true);
      expect(requestLink(wrapper(note).replace('.com/', '.com.example.test/'))).toBe(true);
      expect(Alert.alert).not.toHaveBeenCalled();
      await showPage('https://www.rednote.com.example.test/');
      expect(requestLink(note)).toBe(false);
      await choose('Cancel');
      expect(Linking.openURL).not.toHaveBeenCalled();
    });

    test('a failed handoff shows a safe message and permits a fresh tap to retry', async () => {
      jest.mocked(Linking.openURL).mockRejectedValueOnce(new Error(note));
      await act(async () => {
        tap();
        webView().onShouldStartLoadWithRequest({ url: note });
      });
      expect(Alert.alert).toHaveBeenCalledWith(
        'Open in app', 'Couldn’t open Rednote. Check that the app is installed.',
      );
      jest.advanceTimersByTime(1500);
      expect(webView().onShouldStartLoadWithRequest({ url: wrapper(note) })).toBe(false);
      expect(Linking.openURL).toHaveBeenCalledTimes(1);
      expect(session.entry.controller.tab().url).toBe(page);
      expect(session.entry.controller.tab().loadError).toBeNull();
      tap();
      expect(webView().onShouldStartLoadWithRequest({ url: note })).toBe(false);
      expect(Linking.openURL).toHaveBeenCalledTimes(2);
    });

    test.each([
      'tg://resolve?domain=example&start=a%2Bb',
      'spotify:track:abc123',
      'mailto:team@example.test?subject=Link%20request',
      'tel:+15555550123',
      'sms:+15555550123?body=hello',
      'geo:35.68,139.69',
    ])('asks before opening %s and keeps Whip on the source page', async url => {
      const source = 'https://social.example.test/messages?private=1';
      await showPage(source);
      expect(requestLink(url)).toBe(false);
      expect(Alert.alert).toHaveBeenCalledWith(
        'Open in another app?',
        `social.example.test wants to open ${new URL(url).protocol} outside Whip.`,
        expect.any(Array),
        expect.any(Object),
      );
      expect(Linking.openURL).not.toHaveBeenCalled();
      await choose('Open in app');
      expect(Linking.openURL).toHaveBeenCalledWith(url);
      expect(session.entry.controller.tab().url).toBe(source);
      expect(navigate).not.toHaveBeenCalled();
    });

    test('cancel and stale confirmations do not leave Whip', async () => {
      const url = 'example-chat://channel/123';
      expect(requestLink(url)).toBe(false);
      await choose('Cancel');
      expect(Linking.openURL).not.toHaveBeenCalled();
      expect(requestLink(url)).toBe(false);
      await showPage('https://different.example.test/');
      await choose('Open in app');
      expect(Linking.openURL).not.toHaveBeenCalled();
    });

    test('a timed store redirect cannot replace the page during confirmation', async () => {
      const store = { url: 'https://store.example.test/app' };
      expect(requestLink('example-chat://room/12')).toBe(false);
      jest.advanceTimersByTime(1500);
      expect(webView().onShouldStartLoadWithRequest(store)).toBe(false);
      await choose('Cancel');
      expect(webView().onShouldStartLoadWithRequest(store)).toBe(true);
      expect(Linking.openURL).not.toHaveBeenCalled();
    });

    test('automatic, embedded and repeated requests cannot ask to leave Whip', async () => {
      const request = { url: 'tg://resolve?domain=example' };
      const navigatePage = webView().onShouldStartLoadWithRequest;
      expect(navigatePage(request)).toBe(false);
      tap();
      expect(navigatePage({ ...request, isTopFrame: false })).toBe(false);
      expect(navigatePage({ url: 'https://normal.example.test/' })).toBe(true);
      expect(navigatePage(request)).toBe(false);
      touchStart();
      webView().onTouchMove({ nativeEvent: { pageX: 130, pageY: 500 } });
      webView().onTouchEnd({ nativeEvent: { pageX: 130, pageY: 400, touches: [] } });
      expect(navigatePage(request)).toBe(false);
      expect(Alert.alert).not.toHaveBeenCalled();
      tap();
      expect(navigatePage(request)).toBe(false);
      expect(navigatePage(request)).toBe(false);
      expect(Alert.alert).toHaveBeenCalledTimes(1);
      await choose('Cancel');
    });

    test('web, local, executable and internal URLs are never sent to another app', async () => {
      expect(requestLink('https://example.test/open?deeplink=tg%3A%2F%2Fhello')).toBe(true);
      expect(requestLink('about:blank')).toBe(true);
      for (const url of [
        'file:///example', 'whip://settings', 'data:text/plain,test',
        // eslint-disable-next-line no-script-url -- Executable URLs must not reach the OS.
        'javascript:alert(1)',
        'content://files/download', 'blob:https://example.test/file', 'app-settings:',
        'android-app://com.example', 'tg://user:password@private.example.test/',
        'intent://open#Intent;scheme=tg;end',
      ])
        expect(requestLink(url)).toBe(false);
      await act(async () => {});
      expect(native.parseAppIntent).not.toHaveBeenCalled();
      expect(Alert.alert).not.toHaveBeenCalled();
      expect(Linking.openURL).not.toHaveBeenCalled();
    });

    test('Android opens only the confirmed app destination and keeps its fallback in Whip', async () => {
      Platform.OS = 'android';
      const url = 'https://video.example.test/watch?v=a%2Fb';
      const packageName = 'com.example.video';
      const fallbackUrl = 'https://example.test/alternative?v=a%2Fb';
      const intent = `intent://video.example.test/watch?v=a%2Fb#Intent;scheme=https;package=${packageName};S.browser_fallback_url=${encodeURIComponent(fallbackUrl)};end`;
      native.parseAppIntent.mockResolvedValueOnce({ url, packageName, fallbackUrl });
      native.openAppLink.mockRejectedValueOnce(new Error('no handler'));
      await act(async () => { expect(requestLink(intent)).toBe(false); });
      expect(native.parseAppIntent).toHaveBeenCalledWith(intent);
      expect(native.openAppLink).not.toHaveBeenCalled();
      expect(Alert.alert).toHaveBeenCalledWith(
        'Open in another app?',
        'www.rednote.com wants to open com.example.video outside Whip.',
        expect.any(Array),
        expect.any(Object),
      );
      await choose('Open in app');
      expect(native.openAppLink).toHaveBeenCalledWith(url, packageName);
      expect(navigate).toHaveBeenCalledWith('navigate', {
        tab_id: session.entry.controller.selectedTabId, url: fallbackUrl,
      });
      expect(Linking.openURL).not.toHaveBeenCalled();
    });

    test('Android rejects reserved intent targets and ignores an unsafe fallback', async () => {
      Platform.OS = 'android';
      const requestIntent = async (url: string, fallbackUrl: string | null = null) => {
        native.parseAppIntent.mockResolvedValueOnce({ url, packageName: null, fallbackUrl });
        await act(async () => { requestLink('intent://example#Intent;scheme=example;end'); });
      };
      await requestIntent('whip://settings');
      await requestIntent('https://localhost:5000/private');
      expect(Alert.alert).not.toHaveBeenCalled();
      await requestIntent('example://watch', 'file:///data');
      native.openAppLink.mockRejectedValueOnce(new Error('private details'));
      await choose('Open in app');
      expect(Alert.alert).toHaveBeenLastCalledWith('Open in app', 'No app could open this link.');
      expect(navigate).not.toHaveBeenCalled();
    });

    test.each(['android', 'ios'] as const)('the %s menu explicitly opens a public HTTPS page in an app', async platform => {
      Platform.OS = platform;
      const url = 'https://example.test/watch?v=123#play';
      await showPage(url);
      await press('Open browser menu');
      await press('Open in app');
      if (platform === 'android')
        expect(native.openAppLink).toHaveBeenCalledWith(url, null);
      else expect(native.openUniversalLink).toHaveBeenCalledWith(url);
      expect(Linking.openURL).not.toHaveBeenCalled();
      expect(session.entry.controller.tab().url).toBe(url);
      expect(view.root.findAllByProps({ accessibilityLabel: 'Open in app' })).toHaveLength(0);
    });

    test('an unassociated page stays in Whip with the system browser action available', async () => {
      native.openUniversalLink.mockRejectedValueOnce(new Error('no handler'));
      await press('Open browser menu');
      await press('Open in app');
      expect(control('Open in system browser')).toBeDefined();
      expect(view.root.findByProps({ accessibilityRole: 'alert' }).children)
        .toContain('No app could open this link.');
      expect(Linking.openURL).not.toHaveBeenCalled();
    });

    test.each(['https://localhost:5173/', 'https://192.168.1.3/', 'https://host.local/', 'http://example.test/'])(
      'the app menu does not share %s', async url => {
        await showPage(url);
        await press('Open browser menu');
        expect(control('Open in app').props.disabled).toBe(true);
        await press('Open in app');
        expect(native.openUniversalLink).not.toHaveBeenCalled();
      },
    );
  });

  test('system browser opens the original page URL and retains the in-app tab', async () => {
    const tab = session.entry.controller.tab();
    const remote = 'http://localhost:5173/docs?view=full#intro';
    await act(async () => {
      tab.url = remote;
      tab.source = 'http://127.0.0.1:45123/docs?view=full#intro';
      browserRegistry.changed();
    });
    await press('Open browser menu');
    await press('Open in system browser');
    expect(Linking.openURL).toHaveBeenCalledWith(remote);
    expect(browserRegistry.visibleId).toBe(session.identity.sessionId);
    expect(session.entry.controller.tab()).toBe(tab);
    expect(
      view.root.findAllByProps({
        accessibilityLabel: 'Open in system browser',
      }),
    ).toHaveLength(0);
  });

  test('system browser action is disabled on a new blank tab', async () => {
    await press('Open browser menu');
    expect(control('Open in app').props.disabled).toBe(true);
    expect(control('Open in system browser').props.disabled).toBe(true);
    await press('Open in system browser');
    expect(Linking.openURL).not.toHaveBeenCalled();
  });

  test('system browser failures leave the page and menu available to retry', async () => {
    await act(async () => {
      session.entry.controller.tab().url = 'https://example.test/docs';
      browserRegistry.changed();
    });
    jest
      .mocked(Linking.openURL)
      .mockRejectedValueOnce(new Error('No browser available'));
    await press('Open browser menu');
    await press('Open in system browser');
    expect(control('Open in system browser')).toBeDefined();
    expect(
      view.root.findAllByProps({ accessibilityRole: 'alert' })[0].props
        .children,
    ).toBe('No browser available');
    expect(browserRegistry.visibleId).toBe(session.identity.sessionId);
  });
});
