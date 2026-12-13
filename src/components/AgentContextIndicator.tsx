import { useTranslation } from 'react-i18next';
import type { NativeAgentContextUsage } from 'react-native-whip-ssh';
import type { AgentChatConnectionStatus } from '../agentChat';
import { Text } from './ui/text';

const tokens = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });

/** The Rust adapter supplies accounting and percentages; React only formats it. */
export function AgentContextIndicator({ usage, sessionId, status }: {
  usage?: NativeAgentContextUsage;
  sessionId: string;
  status: AgentChatConnectionStatus;
}) {
  const { t } = useTranslation();
  const current = usage?.sessionId === sessionId ? usage : undefined;
  const count = current
    ? current.contextWindow === undefined
      ? t('chat.contextTokens', { used: tokens.format(current.usedTokens) })
      : t('chat.contextFraction', { used: tokens.format(current.usedTokens), limit: tokens.format(current.contextWindow) })
    : t('chat.contextUnavailable');
  const labels = [t('chat.contextWindow'), count];
  if (current?.usedPercent !== undefined) labels.push(`${Math.round(current.usedPercent)}%`);
  if (current?.accuracy === 'estimated') labels.push(t('chat.contextEstimated'));
  if (current && (current.stale || status !== 'live')) labels.push(t('chat.contextStale'));
  return <Text testID="agent-context-usage" accessibilityLabel={labels.join(', ')}
    className="px-4 py-1 text-right text-[10px] text-muted-foreground">{labels.join(' · ')}</Text>;
}
