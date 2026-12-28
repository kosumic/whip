import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, AppState, type GestureResponderEvent } from 'react-native';
import { browserWebAppUrl, isCustomAppLink, rednoteLink } from './appLinks';
import type { BrowserTab } from './controller';
import { openBrowserAppLink, parseBrowserAppIntent } from './native';
import { browserRegistry, type BrowserEntry } from './registry';

const TAP_SLOP = 12;
// Rednote can wait 1.5 seconds before sending its HTTPS fallback.
const TAP_TIMEOUT_MS = 2000;

export function useBrowserAppLinks(
  entry: BrowserEntry,
  tab: BrowserTab,
  current: () => boolean,
  navigate: (url: string) => void,
) {
  const { t } = useTranslation();
  const handoff = useRef<{ generation: number; until: number } | null>(null);
  const tap = useRef<{
    x: number;
    y: number;
    generation: number;
    expires: number;
  } | null>(null);
  const visible = () =>
    current() &&
    browserRegistry.visibleId === entry.identity.sessionId &&
    entry.controller.selectedTabId === tab.id &&
    AppState.currentState === 'active';

  // A page can assign location.href asynchronously. A DOM click on its own
  // (including an agent click) must never grant permission to launch an app.
  function onTouchStart({ nativeEvent }: GestureResponderEvent) {
    tap.current = null;
    if (!current()) return;
    entry.controller.touch(tab.id);
    if (nativeEvent.touches.length !== 1 || !visible()) return;
    handoff.current = null;
    tap.current = {
      x: nativeEvent.pageX,
      y: nativeEvent.pageY,
      generation: tab.generation,
      expires: 0,
    };
  }
  function onTouchMove({ nativeEvent }: GestureResponderEvent) {
    const down = tap.current;
    if (
      down &&
      Math.hypot(nativeEvent.pageX - down.x, nativeEvent.pageY - down.y) >
        TAP_SLOP
    )
      tap.current = null;
  }
  function onTouchEnd(event: GestureResponderEvent) {
    onTouchMove(event);
    if (event.nativeEvent.touches.length) tap.current = null;
    if (tap.current) tap.current.expires = performance.now() + TAP_TIMEOUT_MS;
  }
  function onTouchCancel() {
    tap.current = null;
  }
  function openAppLink(url: string, hasGesture = false) {
    const touch = tap.current;
    tap.current = null;
    // Sites can redirect to a store or retry the app URI on a timer. Keep
    // the source page during confirmation and shortly after the handoff.
    const pending = handoff.current;
    if (
      pending?.generation === tab.generation &&
      !hasGesture &&
      performance.now() < pending.until
    )
      return true;
    if (!visible()) return false;
    // Android's synchronous navigation callback can arrive before React
    // delivers touch-end. Delayed scripts still need a completed physical tap.
    if (
      !hasGesture &&
      (!touch ||
        performance.now() >= touch.expires ||
        touch.generation !== tab.generation)
    )
      return false;

    const source = tab.url;
    const generation = tab.generation;
    const page = new URL(source);
    if (page.protocol !== 'https:' && page.protocol !== 'http:') return false;
    const destination = new URL(url);
    const note = rednoteLink(page, destination);
    const samePage = () =>
      visible() && tab.generation === generation && tab.url === source;

    function launch(
      link: string,
      packageName?: string | null,
      fallback?: string | null,
    ) {
      if (!samePage()) return;
      handoff.current = { generation, until: performance.now() + TAP_TIMEOUT_MS };
      void openBrowserAppLink(link, packageName).catch(() => {
        if (!samePage()) return;
        const web = browserWebAppUrl(fallback);
        if (web) {
          handoff.current = null;
          navigate(web);
          return;
        }
        Alert.alert(
          t('browser.openInApp'),
          t(note ? 'browser.openRednoteFailed' : 'browser.openAppFailed'),
        );
      });
    }
    function confirm(
      link: URL,
      packageName?: string | null,
      fallback?: string | null,
    ) {
      if (!samePage()) return;
      const prompt = { generation, until: Infinity };
      handoff.current = prompt;
      const dismiss = () => {
        if (handoff.current === prompt) handoff.current = null;
      };
      Alert.alert(
        t('browser.confirmOpenApp'),
        t('browser.openAppRequest', {
          site: page.host,
          target:
            packageName ||
            (link.protocol === 'https:' ? link.host : link.protocol),
        }),
        [
          { text: t('common.cancel'), style: 'cancel', onPress: dismiss },
          {
            text: t('browser.openInApp'),
            onPress: () => {
              dismiss();
              launch(link.href, packageName, fallback);
            },
          },
        ],
        { cancelable: true, onDismiss: dismiss },
      );
    }

    if (note) launch(note);
    else if (destination.protocol === 'intent:') {
      void parseBrowserAppIntent(url)
        .then(intent => {
          if (!intent || !samePage()) return;
          const link = new URL(intent.url);
          if (isCustomAppLink(link) || browserWebAppUrl(intent.url))
            confirm(link, intent.packageName, intent.fallbackUrl);
        })
        .catch(() => {
          if (samePage()) Alert.alert(t('browser.openAppFailed'));
        });
    } else if (isCustomAppLink(destination)) confirm(destination);
    else return false;
    return true;
  }
  return { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel, openAppLink };
}
