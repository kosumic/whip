import { Linking, NativeModules, Platform } from 'react-native';
import type { BrowserDocumentState, BrowserDriver } from './controller';
import type { BrowserSiteInfo } from './siteInfo';
import type { BrowserProfile } from './preferences';
import { BROWSER_POPUP_CODE, BROWSER_POPUP_MESSAGE } from './errors';
export interface BrowserAnnotations {
  elements: { ref: string; x: number; y: number }[];
  viewport_width: number;
  viewport_height: number;
  generation: string;
}
export interface BrowserSiteData {
  hasCookies: boolean;
  domains: string[];
  canClearDomains: boolean;
}

interface BrowserAppIntent {
  url: string;
  packageName: string | null;
  fallbackUrl: string | null;
}

interface NativeBrowser {
  parseAppIntent(url: string): Promise<BrowserAppIntent | null>;
  openAppLink(url: string, packageName: string | null): Promise<void>;
  openUniversalLink(url: string): Promise<void>;
  downloadUpdates(): Promise<string>;
  cancelSavedDownload(id: string): void;
  removeSavedDownload(id: string): Promise<void>;
  openSavedDownload(id: string, name: string, mimeType: string): Promise<void>;
  saveState(tag: number): Promise<string | null>;
  restoreState(tag: number, token: string): Promise<boolean>;
  discardState(token: string): void;
  download(
    tag: number,
    id: string,
    url: string,
    maxBytes: number,
  ): Promise<BrowserDownload>;
  cancelDownload(id: string): void;
  prepare(
    tag: number,
    runtimeId?: string,
    tunnelHostId?: string | null,
  ): Promise<void>;
  supportsProxy?: boolean;
  configureProxy(runtimeId: string, port: number): Promise<void>;
  favicon(runtimeId: string, url: string): Promise<string>;
  currentSiteInfo(tag: number, url: string): Promise<BrowserSiteInfo>;
  clearCurrentSiteData(tag: number, url: string): Promise<void>;
  defaultUserAgent(): Promise<string>;
  configureProfile(
    tag: number,
    userAgent: string | null,
    contentMode: BrowserProfile['contentMode'],
  ): Promise<void>;
  evaluate(tag: number, script: string): Promise<string>;
  navigate(tag: number, url: string): Promise<void>;
  screenshot(
    tag: number,
    annotations: BrowserAnnotations | null,
  ): Promise<string>;
  clearSiteData(): Promise<void>;
  clearTabData(tag: number): Promise<void>;
  recordSite(url: string, runtimeId?: string): void;
  siteData(): Promise<BrowserSiteData>;
  clearDomainCookies(domain: string): Promise<void>;
}
export interface BrowserDownload {
  local_path: string;
  bytes: number;
  mime_type: string;
}
let nextDownload = 0;
/** UI enablement follows adapter availability, so iOS can use the same layers. */
export function supportsBrowserControl(): boolean {
  return (
    (Platform?.OS === 'android' || Platform?.OS === 'ios') &&
    !!NativeModules?.WhipBrowser
  );
}
function nativeBrowser(): NativeBrowser {
  const module = NativeModules.WhipBrowser as NativeBrowser | undefined;
  if (!module)
    throw new Error('Browser control requires the native Whip browser adapter');
  return module;
}
export function nativeBrowserDriver(
  tag: number,
  handle: {
    goBack(): void;
    goForward(): void;
    reload(): void;
  },
): BrowserDriver {
  const evaluate = async (script: string): Promise<unknown> => {
    const encoded = await nativeBrowser().evaluate(tag, script);
    const value: unknown = JSON.parse(encoded);
    if (
      value &&
      typeof value === 'object' &&
      'whipNativeError' in value &&
      value.whipNativeError === BROWSER_POPUP_CODE
    )
      throw Object.assign(new Error(BROWSER_POPUP_MESSAGE), {
        browserCode: BROWSER_POPUP_CODE,
      });
    return typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
  };
  return {
    saveState: async () => {
      const module = nativeBrowser();
      const token = await module.saveState(tag);
      return token
        ? {
            restore: driver =>
              driver.restoreState?.(token) || Promise.resolve(false),
            dispose: () => module.discardState(token),
          }
        : null;
    },
    restoreState: token => nativeBrowser().restoreState(tag, token),
    download: async (url, maxBytes, signal) => {
      const id = `${tag}-${++nextDownload}`;
      const module = nativeBrowser();
      const cancel = () => module.cancelDownload(id);
      if (signal.aborted) throw new Error('Browser action cancelled');
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const result = await module.download(tag, id, url, maxBytes);
        if (signal.aborted) {
          cancel();
          throw new Error('Browser action cancelled');
        }
        return result;
      } catch {
        throw new Error(
          signal.aborted
            ? 'Browser action cancelled'
            : 'Browser download failed',
        );
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
    siteInfo: url => nativeBrowser().currentSiteInfo(tag, url),
    clearSiteData: url => nativeBrowser().clearCurrentSiteData(tag, url),
    evaluate,
    documentState: async () =>
      (await evaluate(`(function () {
        if (!document.__whipDocumentId)
          document.__whipDocumentId = Date.now().toString(36) + Math.random().toString(36);
        return JSON.stringify({id: document.__whipDocumentId, url: location.href,
          ready: document.readyState !== 'loading'});
      })();`)) as BrowserDocumentState | null,
    screenshot: annotations =>
      nativeBrowser().screenshot(tag, annotations || null),
    navigate: url => nativeBrowser().navigate(tag, url),
    back: () => handle.goBack(),
    forward: () => handle.goForward(),
    reload: () => handle.reload(),
    clearData: () => nativeBrowser().clearTabData(tag),
  };
}
// External apps are a user action. Keep these out of the agent's BrowserDriver.
export const parseBrowserAppIntent = async (url: string) =>
  Platform.OS === 'android' ? nativeBrowser().parseAppIntent(url) : null;

export async function openBrowserAppLink(
  url: string,
  packageName: string | null = null,
) {
  if (Platform.OS === 'android')
    await nativeBrowser().openAppLink(url, packageName);
  else if (url.startsWith('https:'))
    await nativeBrowser().openUniversalLink(url);
  else await Linking.openURL(url);
}

export const clearBrowserSiteData = () => nativeBrowser().clearSiteData();
export const prepareBrowserView = (
  tag: number,
  runtimeId?: string,
  tunnelHostId?: string | null,
) => nativeBrowser().prepare(tag, runtimeId, tunnelHostId || null);
export const supportsBrowserProxy = () =>
  (Platform?.OS === 'android' || Platform?.OS === 'ios') &&
  !!(NativeModules?.WhipBrowser as NativeBrowser | undefined)?.supportsProxy;
export const configureBrowserProxy = (runtimeId: string, port: number) =>
  nativeBrowser().configureProxy(runtimeId, port);
export const browserFavicon = (runtimeId: string, url: string) =>
  Platform.OS === 'android' || Platform.OS === 'ios'
    ? nativeBrowser().favicon(runtimeId, url)
    : Promise.resolve(url);
export const defaultBrowserUserAgent = () => nativeBrowser().defaultUserAgent();
export const configureBrowserProfile = (tag: number, profile: BrowserProfile) =>
  nativeBrowser().configureProfile(
    tag,
    profile.userAgent || null,
    profile.contentMode,
  );
export const recordBrowserSite = (url: string, runtimeId?: string) =>
  Platform.OS === 'android'
    ? nativeBrowser().recordSite(url, runtimeId || '')
    : nativeBrowser().recordSite(url);
export const browserSiteData = () => nativeBrowser().siteData();
export const clearBrowserDomainCookies = (domain: string) =>
  nativeBrowser().clearDomainCookies(domain);
export const browserDownloadUpdates = () => nativeBrowser().downloadUpdates();
export const cancelSavedBrowserDownload = (id: string) =>
  nativeBrowser().cancelSavedDownload(id);
export const removeSavedBrowserDownload = (id: string) =>
  nativeBrowser().removeSavedDownload(id);
export const openSavedBrowserDownload = (
  id: string,
  name: string,
  mimeType: string,
) => nativeBrowser().openSavedDownload(id, name, mimeType);
