/** Convert a native filesystem path to a URI without treating filename characters as URI syntax. */
export function fileUri(path: string): string {
  if (path.startsWith('file://')) return path;
  return `file://${path.split('/').map(encodeURIComponent).join('/')}`;
}
