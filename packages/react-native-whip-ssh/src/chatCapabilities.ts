import type { RuntimeAgentKind } from './transcriptKinds';

/** Versioned, read-only Rust host projection. Labels never grant binding authority. */
export interface PaneChatCapability {
  paneId: string;
  terminalId: string;
  agent: RuntimeAgentKind | null;
  chatSupported: boolean;
  identityAvailable: boolean;
  reason: 'ready' | 'missing-identity' | 'unsupported-identity' | 'unsupported-agent' | 'shell';
  canPrewarm: boolean;
  confirmedExit: boolean;
}
export interface ChatCapabilities {
  version: 1;
  authoritative: boolean;
  panes: PaneChatCapability[];
}
export function decodeChatCapabilities(json: string): ChatCapabilities {
  const view = JSON.parse(json) as ChatCapabilities;
  if (view.version !== 1) throw new Error('Unsupported chat capability projection. Install a matching Whip build.');
  return view;
}
