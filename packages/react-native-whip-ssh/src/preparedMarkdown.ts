import { PreparedMarkdown, normalizeMarkdown, markdownImageTargets as imageTargets, splitMarkdownDiagrams, rewriteMarkdownImageTargets } from './generated-entry';

export { normalizeMarkdown, splitMarkdownDiagrams, rewriteMarkdownImageTargets };
export function markdownImageTargets(value: string): string { return imageTargets(value); }

export interface PreparedMarkdownPart {
  type: 'markdown' | 'mermaid' | 'svg';
  content: string;
  source: string;
  start: number;
}
export interface PreparedMarkdownView {
  revision: number;
  rewriteRevision: number;
  parts: PreparedMarkdownPart[];
  imageTargets: string[];
}
export interface PreparedSpeechProjection {
  phase: string;
  spokenEnd: number;
  currentWord: { start: number; end: number } | null;
}
interface Caption {
  id: number; lease: number; text: string; startUtf16: number;
  hostId: string; paneId: string; messageId: string; partId: string;
  bindingTokens: readonly string[]; phase: string; spokenEndUtf16: number;
  currentWordRangeUtf16: { start: number; end: number } | null;
}

/** A mounted view owns one native slot, replacing streaming/rewrite revisions. */
export class NativePreparedMarkdown {
  private readonly native = new PreparedMarkdown();
  private revision = 0;
  private rewriteRevision = 0;
  private rewriteKey = '{}';
  private currentView?: PreparedMarkdownView;
  private evidence?: { revision: number; snapshot: Caption };
  private input?: { content: string; diagrams: boolean; identity: string };

  prepare(content: string, diagrams: boolean, identity: string): PreparedMarkdownView {
    this.input = { content, diagrams, identity };
    this.rewriteRevision = 0;
    this.rewriteKey = '{}';
    this.currentView = JSON.parse(this.native.prepare(content, diagrams, ++this.revision, identity)) as PreparedMarkdownView;
    return this.currentView;
  }
  rewrite(view: PreparedMarkdownView, replacements: Readonly<Record<string, string>>): PreparedMarkdownView {
    const key = JSON.stringify(replacements);
    if (key === this.rewriteKey && this.currentView?.revision === view.revision) return this.currentView;
    let result = this.native.rewriteImages(view.revision, ++this.rewriteRevision, key);
    // Bounded native retention can evict a mounted, offscreen view. Reacquire
    // only on a content/rewrite edit, never on a caption or visual update.
    if (result === 'null' && this.input) {
      const { content, diagrams, identity } = this.input;
      view = this.prepare(content, diagrams, identity);
      result = this.native.rewriteImages(view.revision, ++this.rewriteRevision, key);
    }
    this.rewriteKey = key;
    this.currentView = result === 'null' ? { ...view, parts: view.parts.map(part => part.type === 'markdown'
      ? { ...part, content: rewriteMarkdownImageTargets(part.content, key) } : part) }
      : JSON.parse(result) as PreparedMarkdownView;
    return this.currentView;
  }
  project(view: PreparedMarkdownView, snapshot: Caption): (PreparedSpeechProjection | null)[] | null {
    if (snapshot.phase === 'finished' || snapshot.phase === 'cancelled') return null;
    const previous = this.evidence?.snapshot;
    if (this.evidence?.revision !== view.revision || previous?.id !== snapshot.id
      || previous.lease !== snapshot.lease || previous.text !== snapshot.text || previous.startUtf16 !== snapshot.startUtf16
      || previous.hostId !== snapshot.hostId || previous.paneId !== snapshot.paneId
      || previous.messageId !== snapshot.messageId || previous.partId !== snapshot.partId
      || previous.bindingTokens.length !== snapshot.bindingTokens.length
      || previous.bindingTokens.some((token, index) => token !== snapshot.bindingTokens[index])) {
      this.native.bindSpeech(view.revision, JSON.stringify(snapshot));
      this.evidence = { revision: view.revision, snapshot };
    }
    const tick = { id: snapshot.id, lease: snapshot.lease, phase: snapshot.phase,
      spokenEndUtf16: snapshot.spokenEndUtf16, currentWordRangeUtf16: snapshot.currentWordRangeUtf16 };
    const projection = JSON.parse(this.native.project(view.revision, view.rewriteRevision, JSON.stringify(tick))) as (PreparedSpeechProjection | null)[] | null;
    return projection ?? view.parts.map(part => part.type === 'markdown'
      ? { phase: snapshot.phase, spokenEnd: 0, currentWord: null } : null);
  }
  dispose(): void { this.native.dispose(); this.native.uniffiDestroy(); this.input = undefined; this.currentView = undefined; this.evidence = undefined; }
}
