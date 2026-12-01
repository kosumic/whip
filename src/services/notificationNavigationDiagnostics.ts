import type { AgentNotificationTarget } from '../lib/notificationNavigation';
import { recordNetworkDiagnostic } from './networkDiagnostics';
import { beginAppPerformanceTrace, endAppPerformanceTrace, type AppPerformanceTrace } from './performanceTrace';

interface NotificationTrace {
  target: AgentNotificationTarget;
  startedAt: number;
  destination: AppPerformanceTrace | null;
  ready: AppPerformanceTrace | null;
  committed: boolean;
  readyRecorded: boolean;
  terminal?: { sessionId: string; terminalId: string; incarnation: string };
}
let current: NotificationTrace | undefined;

export function beginNotificationNavigation(target: AgentNotificationTarget): void {
  endAppPerformanceTrace(current?.destination ?? null);
  endAppPerformanceTrace(current?.ready ?? null);
  current = { target, startedAt: Date.now(), committed: false, readyRecorded: false,
    destination: beginAppPerformanceTrace('Whip notification tap to destination'),
    ready: beginAppPerformanceTrace('Whip notification tap to terminal ready') };
  recordNetworkDiagnostic('info', 'notification-navigation-started', { ...target });
}

export function notificationDestinationCommitted(notificationId: string): void {
  if (current?.target.notificationId !== notificationId || current.committed) return;
  current.committed = true;
  endAppPerformanceTrace(current.destination);
  current.destination = null;
  recordNetworkDiagnostic('info', 'notification-destination-committed', {
    ...current.target, elapsedMs: Date.now() - current.startedAt,
  });
  if (current.readyRecorded) current = undefined;
}

export function notificationTerminalDestinationCommitted(): void {
  if (current?.terminal) notificationDestinationCommitted(current.target.notificationId);
}

export function notificationTerminalSelected(sessionId: string, terminalId: string, incarnation: string): void {
  if (current) current.terminal = { sessionId, terminalId, incarnation };
}

export function notificationTerminalReady(sessionId: string, terminalId: string, incarnation: string): void {
  if (current?.terminal?.sessionId !== sessionId
      || current.terminal.terminalId !== terminalId || current.terminal.incarnation !== incarnation) return;
  endAppPerformanceTrace(current.ready);
  current.ready = null;
  current.readyRecorded = true;
  recordNetworkDiagnostic('info', 'notification-terminal-ready', {
    ...current.target, terminalId, elapsedMs: Date.now() - current.startedAt,
  });
  if (current.committed) current = undefined;
}

export function notificationNavigationFailed(notificationId: string): void {
  if (current?.target.notificationId !== notificationId) return;
  endAppPerformanceTrace(current.destination);
  endAppPerformanceTrace(current.ready);
  current = undefined;
}

export function cancelPendingNotificationNavigation(): void {
  if (current && !current.terminal) notificationNavigationFailed(current.target.notificationId);
}
