import { isSshTunnelHost } from '../lib/terminalLinks';

const REDNOTE_HANDOFF = 'https://oia.rednote.com';
const REDNOTE_PAGES = new Set([
  'https://www.rednote.com',
  REDNOTE_HANDOFF,
  'https://www.xiaohongshu.com',
]);

// These are WebView resources, local/system capabilities or links back to Whip.
const RESERVED_SCHEMES = new Set([
  'about:',
  'android-app:',
  'android.resource:',
  'app-settings:',
  'app-prefs:',
  'blob:',
  'chrome:',
  'chrome-extension:',
  'content:',
  'data:',
  'file:',
  'filesystem:',
  'ftp:',
  'http:',
  'https:',
  'intent:',
  // eslint-disable-next-line no-script-url -- This scheme must be blocked.
  'javascript:',
  'prefs:',
  'resource:',
  'view-source:',
  'whip:',
  'ws:',
  'wss:',
]);

/** Never pass a local preview or embedded credentials to another app. */
export function browserWebAppUrl(value?: string | null): string | null {
  if (!value || !/^https:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/\.$/, '');
    if (
      url.username ||
      url.password ||
      !host.includes('.') ||
      host.endsWith('.local') ||
      isSshTunnelHost(host)
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

export function isCustomAppLink(url: URL): boolean {
  return (
    !RESERVED_SCHEMES.has(url.protocol) &&
    !url.username &&
    !url.password &&
    !/[\s\\]/.test(url.href)
  );
}

/** Only the first-party Rednote handoff wraps a note in a web URL. */
export function rednoteLink(page: URL, destination: URL): string | null {
  if (!REDNOTE_PAGES.has(page.origin) || page.username || page.password)
    return null;
  let link = destination;
  if (link.origin === REDNOTE_HANDOFF && link.pathname === '/oia') {
    const nested = link.searchParams.get('deeplink');
    if (!nested || link.username || link.password) return null;
    try {
      link = new URL(nested);
    } catch {
      return null;
    }
  }
  if (
    link.protocol !== 'xhsdiscover:' ||
    (link.host !== 'item' && link.host !== 'video_feed') ||
    link.username ||
    link.password ||
    !/^\/[a-z\d_-]+$/i.test(link.pathname)
  )
    return null;
  return link.href;
}
