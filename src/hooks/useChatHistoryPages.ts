import { useLayoutEffect, useMemo, useReducer } from 'react';
import type { HostRuntimeConnection } from 'react-native-whip-ssh';
import type { ChatRowsOwner } from 'react-native-whip-ssh/src/chatRows';
import type { AgentChatState } from '../agentChat';
import { agentChatStateFromNative } from '../lib/nativeAgentTranscript';
import { ChatRowStore } from '../lib/nativeChatRows';
import { operationalErrorDetails, recordOperationalDiagnostic } from '../services/operationalDiagnostics';

type Direction = 'older' | 'newer';
type Runtime = Partial<Pick<HostRuntimeConnection, 'agentTranscriptPage'>>;
type ReadPage = (cursor?: string) => ReturnType<HostRuntimeConnection['agentTranscriptPage']>;
type Page = {
  cursor: string;
  older?: string;
  state: AgentChatState;
  owner: ChatRowsOwner;
  store: ChatRowStore;
};

const PAGE_SLOTS = 3;
const MAX_EMPTY_READS = 3;
const NOTICE_ID = 'whip:recent-history';

// Keep only cursors for evicted pages toward the live end. The live owner
// continues consuming events independently, even when its rows are offscreen.
class HistoryWindow {
  pages: Page[] = [];
  private readonly forward: string[] = [];
  private generation = 0;
  private next?: string;
  private exhausted = false;
  busy?: Direction;
  failed?: Direction;

  constructor(private readonly read: ReadPage, private readonly render: () => void) {}

  get hasOlder() { return !this.exhausted; }
  get hasNewer() { return this.pages.length === PAGE_SLOTS; }

  clear() {
    this.generation++;
    for (const page of this.pages) page.owner.dispose();
    this.pages = [];
    this.forward.length = 0;
    this.exhausted = false;
    this.next = this.failed = this.busy = undefined;
  }

  private fail(direction: Direction, error: unknown) {
    this.failed = direction;
    recordOperationalDiagnostic('warn', 'Application', 'chat-history-page-failed', operationalErrorDetails(error));
  }

  async load(direction: Direction, expanded: ReadonlySet<string>) {
    const older = direction === 'older';
    if (this.busy || !(older ? this.hasOlder : this.hasNewer)) return;
    this.busy = direction;
    this.failed = undefined;
    const generation = this.generation;
    this.render();
    try {
      if (!older && !this.forward.length) {
        // The live rows are already resident.
        this.pages[0].owner.dispose();
        this.pages = this.pages.slice(1);
        this.next = this.pages[0].older;
        this.exhausted = false;
        return;
      }
      for (let i = 0; i < MAX_EMPTY_READS; i++) {
        const result = await this.read(older ? this.next : this.forward.at(-1));
        if (generation !== this.generation) { result?.rows.dispose(); return; }
        if (!result) {
          if (!older) throw new Error('History is no longer available');
          this.exhausted = true;
          return;
        }
        let retained = false;
        try {
          const { cursor, rows: owner } = result;
          const state = agentChatStateFromNative(result.state);
          const store = new ChatRowStore();
          const update = await owner.poll(0, state.revision ?? 0, false, [...expanded]);
          if (generation !== this.generation) return;
          if (!store.apply(update)) throw new Error('Invalid page rows');
          if (older) {
            this.next = result.older;
            this.exhausted = !this.next;
            // Huge raw tool results can occupy an entire page without producing rows.
            if (!store.rows.some(row => row.type !== 'meta')) {
              if (this.exhausted) return;
              continue;
            }
          }
          const page = { cursor, older: result.older, state, owner, store };
          const pages = older ? [page, ...this.pages] : [...this.pages, page];
          if (!older) this.forward.pop();
          if (pages.length > PAGE_SLOTS) {
            const removed = older ? pages.pop()! : pages.shift()!;
            if (older) this.forward.push(removed.cursor);
            removed.owner.dispose();
          }
          if (!older) {
            this.next = pages[0].older;
            this.exhausted = false;
          }
          retained = true;
          this.pages = pages;
          return;
        } finally {
          if (!retained) result.rows.dispose();
        }
      }
    } catch (error) {
      if (generation === this.generation) this.fail(direction, error);
    } finally {
      if (generation === this.generation) {
        this.busy = undefined;
        this.render();
      }
    }
  }

  async expand(page: Page, expanded: ReadonlySet<string>) {
    try {
      const update = await page.owner.poll(page.store.revision, page.state.revision ?? 0, false, [...expanded]);
      if (this.pages.includes(page) && page.store.apply(update)) {
        this.pages = [...this.pages];
        this.render();
      }
    } catch (error) {
      if (this.pages.includes(page)) {
        recordOperationalDiagnostic('warn', 'Application', 'chat-history-expansion-failed', operationalErrorDetails(error));
      }
    }
  }
}

export function useChatHistoryPages(
  runtime: Runtime | undefined, key: string | undefined, live: AgentChatState,
  liveRows: ChatRowStore, expanded: ReadonlySet<string>, searching: boolean,
) {
  const [, render] = useReducer((value: number) => value + 1, 0);
  const first = live.transcript.messages[0]?.parts[0];
  const marker = first?.type === 'notice' && first.id === NOTICE_ID ? first : undefined;
  const history = useMemo(() => {
    const read = runtime?.agentTranscriptPage?.bind(runtime);
    return read && key && marker && !searching
      ? new HistoryWindow(cursor => read(key, cursor), render)
      : undefined;
  }, [runtime, key, marker, searching]);
  useLayoutEffect(() => () => history?.clear(), [history]);
  const pages = history?.pages;
  const hasNewer = Boolean(history?.hasNewer);
  const shownLiveRows = hasNewer ? undefined : liveRows.rows;
  const state = useMemo(() => {
    if (!pages?.length) return live;
    const slices = pages.map(page => page.state.transcript);
    if (!hasNewer) slices.push(live.transcript);
    return { ...live, transcript: { ...live.transcript,
      messages: slices.flatMap(slice => slice.messages),
      turns: slices.flatMap(slice => slice.turns),
    } };
  }, [live, pages, hasNewer]);
  const store = useMemo(() => {
    if (!pages?.length) return liveRows;
    const rows = pages.flatMap(page => page.store.rows);
    if (shownLiveRows) {
      // Keep the first visible row mounted across the prepend for FlashList anchoring.
      for (const row of shownLiveRows) rows.push(row);
    }
    const combined = new ChatRowStore();
    combined.apply({ revision: 1, baseRevision: 0, transcriptRevision: liveRows.transcriptRevision,
      patches: [{ type: 'reset', rows }] });
    return combined;
  }, [pages, liveRows, shownLiveRows]);

  return {
    state, store, hasNewer,
    hasOlder: Boolean(history?.hasOlder),
    busy: history?.busy,
    failed: history?.failed,
    load: (direction: Direction) => { void history?.load(direction, expanded); },
    latest: () => { if (history) { history.clear(); render(); } },
    expand: (id: string, next: ReadonlySet<string>) => {
      const page = pages?.find(entry => entry.store.indexOf(id) >= 0);
      if (page) void history?.expand(page, next);
    },
  };
}
