import { parentRemotePath } from './remoteFiles';
import { markdownImageTargets as nativeImageTargets, rewriteMarkdownImageTargets as nativeRewriteImages } from 'react-native-whip-ssh';

export interface MarkdownImageTarget {
  target: string;
  start: number;
  end: number;
}

export function resolveRemoteMarkdownPath(markdownPath: string, target: string): string | null {
  const trimmed = target.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) return null;

  const pathOnly = trimmed.split(/[?#]/, 1)[0];
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    decoded = pathOnly;
  }
  const combined = decoded.startsWith('/')
    ? decoded
    : `${parentRemotePath(markdownPath)}/${decoded}`;
  const segments: string[] = [];
  for (const segment of combined.replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

export function markdownImageTargets(markdown: string): MarkdownImageTarget[] {
  return JSON.parse(nativeImageTargets(markdown)) as MarkdownImageTarget[];
}

export function rewriteMarkdownImages(markdown: string, replacementFor: (target: string) => string | undefined): string {
  const replacements = Object.fromEntries(markdownImageTargets(markdown).flatMap(image => {
    const replacement = replacementFor(image.target);
    return replacement ? [[image.target, replacement]] : [];
  }));
  return nativeRewriteImages(markdown, JSON.stringify(replacements));
}
