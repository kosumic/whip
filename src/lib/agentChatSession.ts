import type { RuntimeAgentKind } from 'react-native-whip-ssh';
import type { TerminalSession } from '../terminalSessions';
import type { PaneInfo } from '../types';

export type ChatAgent = RuntimeAgentKind;

const CHAT_AGENT_NAMES: Record<ChatAgent, string> = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', pi: 'Pi', agy: 'Antigravity CLI' };
type ChatPane = Pick<PaneInfo, 'chat'>;

export function chatAgentDisplayName(agent: ChatAgent): string {
  return CHAT_AGENT_NAMES[agent];
}

export function isClaudePane(pane: PaneInfo | undefined): boolean {
  return chatAgentForPane(pane) === 'claude';
}

export function isCodexPane(pane: PaneInfo | undefined): boolean {
  return chatAgentForPane(pane) === 'codex';
}

export function isOpenCodePane(pane: PaneInfo | undefined): boolean {
  return chatAgentForPane(pane) === 'opencode';
}

export function chatAgentForPane(pane: ChatPane | undefined): ChatAgent | null {
  return pane?.chat?.agent ?? null;
}

export function activePaneForTerminal(
  panes: readonly PaneInfo[],
  sessions: readonly TerminalSession[],
  activeTerminalId: string | null,
): PaneInfo | undefined {
  const active = sessions.find(
    session => session.terminalId === activeTerminalId,
  );
  return panes.find(pane => pane.terminal_id === active?.terminalId);
}

export function agentChatControlState(
  pane: PaneInfo | undefined,
  busy: boolean,
  loading: boolean,
): { agent: ChatAgent; disabled: boolean; loading: boolean } | null {
  const agent = chatAgentForPane(pane);
  return agent ? { agent, disabled: busy || loading, loading } : null;
}
