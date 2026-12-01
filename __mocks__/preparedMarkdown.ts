import fixtures from '../packages/react-native-whip-ssh/rust/test-fixtures/prepared-markdown.json';
import type { PreparedMarkdownView, PreparedSpeechProjection } from 'react-native-whip-ssh';

// These are legacy behavior fixtures, verified by the real Rust owner. Jest
// tests exercise UI effects/bridge wiring; native tests exercise transformations.
function fixture(group: string, input: string): unknown {
  const result = (fixtures as Record<string, Record<string, unknown>>)[group]?.[input];
  if (result === undefined) throw new Error(`Missing native Markdown fixture (${group}): ${input}`);
  return result;
}
export function normalizeMarkdown(input: string): string { return fixture('normalize', input) as string; }
export function splitMarkdownDiagrams(input: string): string { return JSON.stringify(fixture('diagrams', input)); }
export function markdownImageTargets(input: string): string { return JSON.stringify(fixture('images', input)); }
export function rewriteMarkdownImageTargets(input: string, uris: string): string {
  const replacements = JSON.parse(uris) as Record<string, string>;
  const targets = fixture('images', input) as { target: string; start: number; end: number }[];
  for (const image of [...targets].sort((a, b) => b.start - a.start)) {
    const uri = replacements[image.target];
    if (uri) input = input.slice(0, image.start) + uri + input.slice(image.end);
  }
  return input;
}
export const preparedSpeechProjection = jest.fn<((PreparedSpeechProjection | null)[] | null), unknown[]>();
export const preparedMarkdownOwners: NativePreparedMarkdown[] = [];
export class NativePreparedMarkdown {
  constructor() { preparedMarkdownOwners.push(this); }
  private revision = 0;
  prepare = jest.fn((source: string, diagrams: boolean): PreparedMarkdownView => {
    const view = fixture('prepared', JSON.stringify([source, diagrams])) as Omit<PreparedMarkdownView, 'revision' | 'rewriteRevision'>;
    return { ...view, revision: ++this.revision, rewriteRevision: 0 };
  });
  rewrite = jest.fn((view: PreparedMarkdownView, replacements: Readonly<Record<string, string>>): PreparedMarkdownView => ({
    ...view, parts: view.parts.map(part => part.type === 'markdown'
      ? { ...part, content: rewriteMarkdownImageTargets(part.content, JSON.stringify(replacements)) } : part),
  }));
  project = preparedSpeechProjection;
  dispose = jest.fn();
}
