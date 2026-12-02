import { ScrollView } from 'react-native';
import type { ChatAgent } from '../lib/agentChatSession';
import { Button } from './ui/button';
import { Text } from './ui/text';

const COMMANDS: Record<ChatAgent, readonly string[]> = {
  claude: ['/compact', '/context', '/model', '/plan', '/clear', '/help', '/init', '/mcp', '/memory', '/permissions', '/resume', '/review', '/status', '/usage'],
  codex: ['/compact', '/status', '/model', '/plan', '/diff', '/fork', '/init', '/mcp', '/new', '/permissions', '/resume', '/review', '/skills'],
  opencode: ['/models', '/sessions', '/new', '/compact', '/editor', '/help', '/redo', '/undo'],
  pi: ['/compact', '/model', '/session', '/tree', '/export', '/fork', '/name', '/new', '/reload', '/resume', '/settings'],
  agy: ['/compact', '/context', '/model', '/agents', '/diff', '/help', '/mcp', '/permissions', '/resume', '/tasks', '/usage'],
};

export function ChatSlashCommands({ agent, draft, glass, onSelect }: {
  agent: ChatAgent;
  draft: string;
  glass: boolean;
  onSelect: (command: string) => void;
}) {
  if (!draft.startsWith('/')) return null;
  const prefix = draft.toLowerCase();
  const matches = COMMANDS[agent].filter(command => command.startsWith(prefix));
  if (!matches.length) return null;

  return (
    <ScrollView horizontal keyboardShouldPersistTaps="always" className="grow-0"
      contentContainerClassName="items-center gap-1 px-3">
      {matches.map(command => (
        <Button key={command} size="sm" variant="ghost" accessibilityLabel={command}
          onPress={() => onSelect(command)}>
          <Text className={glass ? 'font-mono text-sm text-foreground' : 'font-mono text-sm text-terminal-text'}>
            {command}
          </Text>
        </Button>
      ))}
    </ScrollView>
  );
}
