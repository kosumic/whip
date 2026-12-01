import {
  type HerdrBridgeEvent,
  type HostRuntimeConnection,
  type RuntimeTerminalGeometry,
  type RuntimeTerminalResizeOutcome,
  type RuntimeTerminalDelivery,
  type TerminalDeliveryBatch,
  type TerminalInputPermitLike,
} from 'react-native-whip-ssh';

import { type TerminalControlEvent, type TerminalOutput } from '../lib/terminalBridge';
import { isSshShellTerminalId } from '../terminalSessions';
import {
  abandonTerminalResizeTrace,
  beginAppPerformanceTrace,
  abandonTerminalInboundTrace,
  terminalInboundJsReceived,
  endAppPerformanceTrace,
  terminalNativePreflightStarted,
  terminalNativeResponseDelivered,
  terminalNativeResponseReceived,
  terminalNativeWriteQueued,
  terminalNativeWriteStarted,
  terminalResizeDeduplicated,
  terminalResizeNativeDispatchEnded,
  terminalResizeNativeDispatchStarted,
  terminalResizeSuperseded,
  terminalResizeWaitStarted,
  type TerminalInputTrace,
  type TerminalResizeTrace,
} from './performanceTrace';

type TerminalFrameHandler = (frame: TerminalOutput) => void;
type TerminalClosedHandler = (reason?: string) => void;
type TerminalControlHandler = (event: TerminalControlEvent) => void;

declare const terminalAttachmentIdBrand: unique symbol;

/** Opaque ownership token for one installed terminal controller. */
export type TerminalAttachmentId = {
  readonly [terminalAttachmentIdBrand]: true;
};

interface TerminalAttachment {
  attachmentId: TerminalAttachmentId;
  onFrame: TerminalFrameHandler;
  onClosed?: TerminalClosedHandler;
  onControl?: TerminalControlHandler;
  sequence: number;
  delivery?: RuntimeTerminalDelivery;
  renderer?: TerminalBatchRenderer;
}

export interface TerminalBatchRenderer {
  key: string;
  identity: string;
  native?: boolean;
  onAttached?: (generation: string) => void;
  canDeliver: () => boolean;
  onBatch: (batch: TerminalDeliveryBatch, generation: string, inboundCookie: number | null) => void;
}

const DEFAULT_TERMINAL_SIZE: RuntimeTerminalGeometry = {
  columns: 80,
  rows: 24,
  cellWidthPx: 0,
  cellHeightPx: 0,
};

/** Owns the JavaScript attachment, tracing, and lifecycle state around native terminals. */
export class TerminalBridgeController {
  private readonly inputRenderers = new Map<string, { identity: string; runtime: HostRuntimeConnection | null }>();
  private readonly attachments = new Map<string, TerminalAttachment>();
  private readonly focusedTerminals = new Set<string>();
  private readonly applicationMouseCapture = new Map<string, boolean>();
  private readonly inputTraces = new Map<string, TerminalInputTrace[]>();
  private readonly pendingResizeTraces = new Map<string, TerminalResizeTrace>();

  constructor(private readonly currentRuntime: () => HostRuntimeConnection | null) {}
  get localScrollback():boolean {return this.currentRuntime()?.localTerminalScrollback ?? false;}

  registerInputRenderer(terminalId: string, identity: string): void {
    const current = this.inputRenderers.get(terminalId);
    if (current?.identity === identity) return;
    this.inputRenderers.set(terminalId, { identity, runtime: null });
  }

  updateInputRenderer(terminalId: string, identity: string, ready: boolean, eligible: boolean, size: RuntimeTerminalGeometry): void {
    const binding = this.inputRenderers.get(terminalId);
    const runtime = this.currentRuntime();
    if (binding?.identity !== identity || !runtime) return;
    if (binding.runtime !== runtime) {
      runtime.bindTerminalRenderer(terminalId, identity);
      binding.runtime = runtime;
    }
    runtime.updateTerminalRenderer(terminalId, identity, ready, eligible, {
      ...size,
      cellWidthPx: Math.max(0, Math.round(size.cellWidthPx)),
      cellHeightPx: Math.max(0, Math.round(size.cellHeightPx)),
    });
  }

  detachInputRenderer(terminalId: string, identity: string): void {
    const binding = this.inputRenderers.get(terminalId);
    if (binding?.identity !== identity) return;
    binding.runtime?.detachTerminalRenderer(terminalId, identity);
    this.inputRenderers.delete(terminalId);
  }

  reserveInput(terminalId: string, identity: string, userInput: boolean): TerminalInputPermitLike {
    if (this.inputRenderers.get(terminalId)?.identity !== identity) throw new Error('Terminal renderer was replaced');
    return this.requireRuntime().reserveTerminalInput(terminalId, identity, userInput);
  }

  admission(terminalId: string) { return this.currentRuntime()?.terminalAdmission(terminalId); }

  resumeTerminal(terminalId: string, identity: string): void { this.requireRuntime().resumeTerminal(terminalId, identity); }

  async openTerminal(
    terminalId: string,
    onFrame: TerminalFrameHandler,
    onClosed?: TerminalClosedHandler,
    onControl?: TerminalControlHandler,
    initialGeometry?: RuntimeTerminalGeometry,
    renderer?: TerminalBatchRenderer,
  ): Promise<TerminalAttachmentId> {
    const attachmentId = Object.freeze({}) as TerminalAttachmentId;
    const previousAttachment = this.attachments.get(terminalId);
    previousAttachment?.delivery?.detach();
    const attachment: TerminalAttachment = {
      attachmentId,
      onFrame,
      onClosed,
      onControl,
      sequence: previousAttachment?.sequence ?? 0,
      renderer,
    };
    this.attachments.set(terminalId, attachment);
    if (renderer) {
      const rendererIdentity = renderer.identity;
      attachment.delivery = this.requireRuntime().attachTerminalDelivery(
        terminalId, renderer.key, renderer.identity,
        cookie => this.flushTerminalDelivery(terminalId, rendererIdentity, cookie),
        renderer.native,
      );
      renderer.onAttached?.(attachment.delivery.generation);
    }
    if (isSshShellTerminalId(terminalId)) {
      try {
        await this.attachSshShell(terminalId);
      } catch (error) {
        if (this.attachments.get(terminalId)?.attachmentId === attachmentId) {
          this.attachments.get(terminalId)?.delivery?.detach();
          this.attachments.delete(terminalId);
        }
        throw error;
      }
      return attachmentId;
    }

    const coldAttach = !this.requireRuntime().hasHerdrBridge(terminalId);
    if (coldAttach) this.applicationMouseCapture.delete(terminalId);
    const bridgeAttachTrace = coldAttach
      ? beginAppPerformanceTrace('Whip terminal bridge attach')
      : null;
    try {
      await this.attachTerminal(terminalId, coldAttach, initialGeometry);
      if (this.requireRuntime().hasHerdrBridge(terminalId)) this.requireRuntime().herdrBridgeFocus(terminalId,this.focusedTerminals.has(terminalId));
      this.attachments.get(terminalId)?.onControl?.({
        type: 'mouse-capture',
        enabled: this.applicationMouseCapture.get(terminalId) === true,
      });
      this.attachments.get(terminalId)?.onControl?.({
        type: 'protocol-state',
        state: this.requireRuntime().herdrBridgeProtocolState(terminalId),
      });
    } catch (error) {
      // Native arbitration may yield while an attachment is opening. Keep its
      // renderer mailbox; the next explicit input can reclaim it.
      if (this.attachments.get(terminalId)?.attachmentId === attachmentId
        && this.currentRuntime()?.terminalAdmission(terminalId)?.state === 'yielded') return attachmentId;
      if (this.attachments.get(terminalId)?.attachmentId === attachmentId) {
        this.attachments.get(terminalId)?.delivery?.detach();
        this.attachments.delete(terminalId);
      }
      throw error;
    } finally {
      endAppPerformanceTrace(bridgeAttachTrace);
    }
    return attachmentId;
  }

  async writeToTerminal(
    terminalId: string,
    data: string,
    inputTrace: TerminalInputTrace | null = null,
    permit?: TerminalInputPermitLike,
  ): Promise<string> {
    terminalNativePreflightStarted(inputTrace);
    if (permit) {
      this.queueInputTrace(terminalId, inputTrace);
      terminalNativeWriteStarted(inputTrace);
      try {
        await permit.write(data);
        terminalNativeWriteQueued(inputTrace, true);
        return '';
      } catch (error) {
        terminalNativeWriteQueued(inputTrace, false);
        this.removeInputTrace(terminalId, inputTrace);
        throw error;
      }
    }
    if (isSshShellTerminalId(terminalId)) {
      this.queueInputTrace(terminalId, inputTrace);
      terminalNativeWriteStarted(inputTrace);
      try {
        const runtime = this.requireRuntime();
        if (!runtime.hasSshShell(terminalId)) {
          throw new Error(`SSH shell ${terminalId} is not connected`);
        }
        const bytes = new TextEncoder().encode(data);
        const buffer = bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        );
        runtime.sshShellInput(terminalId, buffer);
        terminalNativeWriteQueued(inputTrace, true);
        return '';
      } catch (error) {
        terminalNativeWriteQueued(inputTrace, false);
        this.removeInputTrace(terminalId, inputTrace);
        throw error;
      }
    }
    const runtime = this.requireRuntime();
    if (!runtime.hasHerdrBridge(terminalId)) {
      await this.ensureTerminalBridge(terminalId);
    }
    this.queueInputTrace(terminalId, inputTrace);
    terminalNativeWriteStarted(inputTrace);
    try {
      await runtime.herdrBridgeInput(terminalId, data);
      terminalNativeWriteQueued(inputTrace, true);
    } catch (error) {
      terminalNativeWriteQueued(inputTrace, false);
      this.removeInputTrace(terminalId, inputTrace);
      throw error;
    }
    return '';
  }

  async resizeTerminal(
    terminalId: string,
    columns: number,
    rows: number,
    cellWidthPx = 0,
    cellHeightPx = 0,
    performanceTrace: TerminalResizeTrace | null = null,
    forceDispatch = false,
  ): Promise<void> {
    const size = {
      columns,
      rows,
      cellWidthPx: Math.max(0, Math.round(cellWidthPx)),
      cellHeightPx: Math.max(0, Math.round(cellHeightPx)),
    };
    terminalResizeWaitStarted(performanceTrace);
    const runtime = this.requireRuntime();
    const sshShell = isSshShellTerminalId(terminalId);
    const expectedDispatch = sshShell
      ? runtime.hasSshShell(terminalId)
      : runtime.hasHerdrBridge(terminalId);
    if (expectedDispatch) terminalResizeNativeDispatchStarted(performanceTrace);

    let outcome: RuntimeTerminalResizeOutcome;
    try {
      outcome = sshShell
        ? runtime.resizeSshShell(
          terminalId,
          size.columns,
          size.rows,
          size.cellWidthPx,
          size.cellHeightPx,
          forceDispatch,
        )
        : await runtime.herdrBridgeResize(
          terminalId,
          size.columns,
          size.rows,
          size.cellWidthPx,
          size.cellHeightPx,
          forceDispatch,
        );
    } catch (error) {
      terminalResizeNativeDispatchEnded(performanceTrace, false);
      throw error;
    }
    if (outcome === 'dispatched') {
      if (!expectedDispatch) terminalResizeNativeDispatchStarted(performanceTrace);
      terminalResizeNativeDispatchEnded(performanceTrace, true);
      return;
    }
    if (outcome === 'deduplicated') {
      terminalResizeDeduplicated(performanceTrace);
      return;
    }
    if (performanceTrace) {
      if (!sshShell && runtime.isHerdrBridgeOpening(terminalId)) {
        terminalResizeSuperseded(performanceTrace);
        return;
      }
      terminalResizeSuperseded(this.pendingResizeTraces.get(terminalId) || null);
      this.pendingResizeTraces.set(terminalId, performanceTrace);
    }
  }

  async scrollTerminal(
    terminalId: string,
    direction: 'up' | 'down',
    lines: number,
    column?: number,
    row?: number,
  ): Promise<string> {
    if (isSshShellTerminalId(terminalId)) return '';
    await this.ensureTerminalBridge(terminalId);
    await this.requireRuntime().herdrBridgeScroll(
      terminalId,
      direction === 'up',
      Math.max(1, Math.round(lines)),
      column,
      row,
    );
    return '';
  }

  focusTerminal(terminalId:string,focused:boolean):void {
    const previous=this.focusedTerminals.has(terminalId);
    if (focused) this.focusedTerminals.add(terminalId); else this.focusedTerminals.delete(terminalId);
    if (previous!==focused) this.currentRuntime()?.herdrBridgeFocus(terminalId,focused);
  }

  closeTerminal(terminalId: string): void {
    this.inputRenderers.delete(terminalId);
    this.focusedTerminals.delete(terminalId);
    this.attachments.get(terminalId)?.delivery?.detach();
    this.attachments.delete(terminalId);
    this.clearBridgeState(terminalId);
    if (isSshShellTerminalId(terminalId)) {
      this.currentRuntime()?.closeSshShell(terminalId);
      return;
    }
    this.currentRuntime()?.closeHerdrBridge(terminalId);
  }

  isTerminalBridgeRetained(terminalId: string): boolean {
    return isSshShellTerminalId(terminalId)
      ? Boolean(this.currentRuntime()?.hasSshShell(terminalId))
      : Boolean(this.currentRuntime()?.hasHerdrBridge(terminalId));
  }

  isTerminalBridgeOpening(terminalId: string): boolean {
    return Boolean(this.currentRuntime()?.isHerdrBridgeOpening(terminalId));
  }

  flushTerminalDelivery(terminalId: string, rendererIdentity: string, inboundCookie: number | null = terminalInboundJsReceived()): void {
    const attachment = this.attachments.get(terminalId);
    if (attachment?.renderer?.identity !== rendererIdentity || !attachment.renderer.canDeliver()) {
      abandonTerminalInboundTrace(inboundCookie);
      return;
    }
    const batch = attachment.delivery?.take();
    const delivery = attachment.delivery;
    if (batch && delivery) {
      this.deliverTracedFrame(terminalId, () => attachment.renderer?.onBatch(batch, delivery.generation, inboundCookie));
    } else abandonTerminalInboundTrace(inboundCookie);
  }

  acknowledgeTerminalBatch(terminalId: string, rendererIdentity: string, generation: string, batchId: string): void {
    const attachment = this.attachments.get(terminalId);
    if (attachment?.renderer?.identity !== rendererIdentity || attachment.delivery?.generation !== generation) return;
    attachment.delivery.acknowledge(batchId);
  }

  useJavascriptTerminalDelivery(terminalId: string, rendererIdentity: string, generation: string): void {
    const attachment = this.attachments.get(terminalId);
    if (attachment?.renderer?.identity !== rendererIdentity || attachment.delivery?.generation !== generation) return;
    attachment.delivery.useJavascript?.();
  }

  restartTerminalDelivery(terminalId: string, previousIdentity: string, identity: string): void {
    const attachment = this.attachments.get(terminalId);
    if (attachment?.renderer?.identity !== previousIdentity) return;
    attachment.delivery?.detach();
    attachment.renderer.identity = identity;
    attachment.delivery = this.requireRuntime().attachTerminalDelivery(
      terminalId, attachment.renderer.key, identity,
      cookie => this.flushTerminalDelivery(terminalId, identity, cookie),
      attachment.renderer.native,
    );
    attachment.renderer.onAttached?.(attachment.delivery.generation);
  }

  releaseTerminal(
    terminalId: string,
    attachmentId: TerminalAttachmentId,
  ): void {
    const attachment = this.attachments.get(terminalId);
    if (attachment?.attachmentId !== attachmentId) return;

    attachment.delivery?.detach();
    this.attachments.delete(terminalId);
    this.clearBridgeState(terminalId);
    if (isSshShellTerminalId(terminalId)) {
      this.currentRuntime()?.closeSshShell(terminalId);
    } else {
      this.currentRuntime()?.suspendHerdrBridge(terminalId);
    }
  }

  /** Background release must also cancel an attachment still waiting on native admission. */
  releaseTerminalRenderer(terminalId: string, identity: string): void {
    if (this.inputRenderers.get(terminalId)?.identity !== identity) return;
    const attachment = this.attachments.get(terminalId);
    if (attachment) {
      this.releaseTerminal(terminalId, attachment.attachmentId);
    } else if (!isSshShellTerminalId(terminalId)) {
      this.currentRuntime()?.suspendHerdrBridge(terminalId);
    }
  }

  detachTerminal(
    terminalId: string,
    attachmentId: TerminalAttachmentId,
  ): void {
    const attachment = this.attachments.get(terminalId);
    if (attachment?.attachmentId !== attachmentId) return;
    attachment.delivery?.detach();
    this.attachments.delete(terminalId);
    if (isSshShellTerminalId(terminalId)) {
      this.currentRuntime()?.closeSshShell(terminalId);
    } else {
      this.currentRuntime()?.detachHerdrBridge(terminalId);
    }
  }

  closeTerminalBridge(terminalId: string): void {
    this.closeTerminal(terminalId);
  }

  releaseAllTerminals(): void {
    const runtime = this.currentRuntime();
    if (runtime) {
      for (const terminalId of this.attachments.keys()) {
        if (isSshShellTerminalId(terminalId)) runtime.closeSshShell(terminalId);
      }
      runtime.closeAllHerdrBridges();
    }
    this.clearAllState();
  }

  /** Clears JS-owned state before its native runtime is disconnected. */
  reset(runtime: HostRuntimeConnection): void {
    for (const terminalId of this.attachments.keys()) {
      if (isSshShellTerminalId(terminalId)) runtime.closeSshShell(terminalId);
    }
    this.clearAllState();
  }

  /** A disappearing UI releases callbacks, not native terminals. */
  detach(): void {
    this.clearAllState();
  }

  private requireRuntime(): HostRuntimeConnection {
    const runtime = this.currentRuntime();
    if (!runtime) throw new Error('Host runtime is not active');
    return runtime;
  }

  private async attachSshShell(terminalId: string): Promise<void> {
    const runtime = this.requireRuntime();
    const size = runtime.sshShellGeometry(terminalId) || DEFAULT_TERMINAL_SIZE;
    const resizeTrace = this.pendingResizeTraces.get(terminalId) || null;
    const onData = (data: ArrayBuffer) => {
      const active = this.attachments.get(terminalId);
      if (!active || active.renderer) return;
      const activeSize = this.currentRuntime()?.sshShellGeometry(terminalId) || size;
      this.deliverTracedFrame(terminalId, () => {
        active.onFrame({
          type: 'terminal.frame',
          seq: ++active.sequence,
          encoding: 'utf8',
          width: activeSize.columns,
          height: activeSize.rows,
          full: false,
          bytes: data,
        });
      });
    };
    terminalResizeNativeDispatchStarted(resizeTrace);
    try {
      await runtime.openSshShell(
        terminalId,
        size.columns,
        size.rows,
        size.cellWidthPx,
        size.cellHeightPx,
        {
          data: onData,
          closed: reason => {
            this.attachments.get(terminalId)?.onClosed?.(reason);
          },
        },
      );
      this.pendingResizeTraces.delete(terminalId);
      terminalResizeNativeDispatchEnded(resizeTrace, true);
    } catch (error) {
      this.pendingResizeTraces.delete(terminalId);
      terminalResizeNativeDispatchEnded(resizeTrace, false);
      throw error;
    }
  }

  private async attachTerminal(
    terminalId: string,
    coldAttach: boolean,
    initialGeometry?: RuntimeTerminalGeometry,
  ): Promise<void> {
    const resizeTrace = this.pendingResizeTraces.get(terminalId) || null;
    const initialResizeTrace = coldAttach
      ? beginAppPerformanceTrace('Whip Herdr terminal initial resize')
      : null;
    const uncorrelatedNativeDispatchTrace = resizeTrace
      ? null
      : beginAppPerformanceTrace('Whip terminal resize native dispatch');
    terminalResizeNativeDispatchStarted(resizeTrace);
    try {
      await this.ensureTerminalBridge(terminalId, initialGeometry);
      this.pendingResizeTraces.delete(terminalId);
      terminalResizeNativeDispatchEnded(resizeTrace, true);
    } catch (error) {
      this.pendingResizeTraces.delete(terminalId);
      terminalResizeNativeDispatchEnded(resizeTrace, false);
      throw error;
    } finally {
      endAppPerformanceTrace(uncorrelatedNativeDispatchTrace);
      endAppPerformanceTrace(initialResizeTrace);
    }
  }

  private async ensureTerminalBridge(
    terminalId: string,
    initialGeometry?: RuntimeTerminalGeometry,
  ): Promise<void> {
    const runtime = this.requireRuntime();
    // Releasing the bridge discards native geometry while xterm keeps its grid.
    // Reattach at that measured size even when an unchanged fit emits no resize.
    const size = initialGeometry ?? runtime.herdrBridgeGeometry(terminalId) ?? DEFAULT_TERMINAL_SIZE;
    await runtime.startHerdrBridge(
      terminalId,
      true,
      size.columns,
      size.rows,
      size.cellWidthPx,
      size.cellHeightPx,
      event => this.handleHerdrBridgeEvent(terminalId, event),
    );
  }

  private handleHerdrBridgeEvent(terminalId: string, event: HerdrBridgeEvent): void {
    // A legacy callback can already be queued when a new renderer registers its
    // mailbox. It must not feed old bytes into that renderer through a second
    // transport path. Control events continue to use the existing callback.
    if (this.attachments.get(terminalId)?.renderer && (
      event.type === 'terminal' || event.type === 'graphics' || event.type === 'terminal_bell'
    )) {
      if (event.type === 'terminal') abandonTerminalInboundTrace(event.inboundTraceCookie ?? null);
      return;
    }
    if (event.type === 'graphics') {
      if (
        typeof event.bytes === 'string'
        || event.bytes instanceof ArrayBuffer
        || ArrayBuffer.isView(event.bytes)
      ) {
        this.attachments.get(terminalId)?.onFrame({
          type: 'terminal.graphics',
          bytes: event.bytes,
        });
      }
      return;
    }
    if (event.type === 'terminal') {
      if (
        typeof event.seq === 'number'
        && typeof event.width === 'number'
        && typeof event.height === 'number'
        && (
          typeof event.bytes === 'string'
          || event.bytes instanceof ArrayBuffer
          || ArrayBuffer.isView(event.bytes)
        )
      ) {
        this.deliverTracedFrame(terminalId, () => {
          this.attachments.get(terminalId)?.onFrame({
            type: 'terminal.frame',
            seq: event.seq as number,
            encoding: 'ansi',
            width: event.width as number,
            height: event.height as number,
            full: Boolean(event.full),
            bytes: event.bytes as string | ArrayBufferView,
            final: event.final !== false,
            inboundTraceCookie: event.inboundTraceCookie ?? null,
          });
        });
      }
      return;
    }
    if (event.type === 'terminal_bell') {
      const count = Math.max(0, Math.min(0xffff, Math.trunc(event.count || 0)));
      if (count > 0) {
        this.attachments.get(terminalId)?.onFrame({
          type: 'terminal.frame',
          seq: 0,
          encoding: 'utf8',
          width: 0,
          height: 0,
          full: false,
          bytes: '\u0007'.repeat(count),
        });
      }
      return;
    }
    if (event.type === 'mouse_capture') {
      // For direct attachments Herdr reports the child application's request,
      // separately from the cell repaint, which does not preserve terminal modes.
      const enabled = event.flag === true;
      this.applicationMouseCapture.set(terminalId, enabled);
      this.attachments.get(terminalId)?.onControl?.({ type: 'mouse-capture', enabled });
      return;
    }
    if (event.type === 'kitty_keyboard_report_all') {
      this.attachments.get(terminalId)?.onControl?.({
        type: 'protocol-state',
        state: { kittyKeyboardReportAll: event.flag === true },
      });
      return;
    }
    if (event.type === 'clipboard') {
      this.attachments.get(terminalId)?.onControl?.({
        type: 'clipboard-write',
        text: event.text || '',
      });
      return;
    }
    if (event.type === 'title') {
      this.attachments.get(terminalId)?.onControl?.({
        type: 'title',
        title: event.text || '',
      });
      return;
    }
    if (event.type === 'closed') {
      this.clearBridgeState(terminalId);
      this.attachments.get(terminalId)?.onClosed?.(
        event.text || 'Herdr remote-client-bridge closed',
      );
    }
  }

  private clearBridgeState(terminalId: string): void {
    this.applicationMouseCapture.delete(terminalId);
    abandonTerminalResizeTrace(this.pendingResizeTraces.get(terminalId) || null);
    this.pendingResizeTraces.delete(terminalId);
    this.inputTraces.delete(terminalId);
  }

  private clearAllState(): void {
    for (const [terminalId, binding] of this.inputRenderers) binding.runtime?.detachTerminalRenderer(terminalId, binding.identity);
    this.inputRenderers.clear();
    for (const attachment of this.attachments.values()) attachment.delivery?.detach();
    this.applicationMouseCapture.clear();
    for (const trace of this.pendingResizeTraces.values()) {
      abandonTerminalResizeTrace(trace);
    }
    this.pendingResizeTraces.clear();
    this.inputTraces.clear();
    this.attachments.clear();
  }

  private queueInputTrace(terminalId: string, trace: TerminalInputTrace | null): void {
    if (!trace) return;
    const queue = this.inputTraces.get(terminalId) || [];
    queue.push(trace);
    this.inputTraces.set(terminalId, queue);
  }

  private removeInputTrace(terminalId: string, trace: TerminalInputTrace | null): void {
    if (!trace) return;
    const queue = this.inputTraces.get(terminalId);
    if (!queue) return;
    const next = queue.filter(item => item !== trace);
    if (next.length) this.inputTraces.set(terminalId, next);
    else this.inputTraces.delete(terminalId);
  }

  private takeInputTrace(terminalId: string): TerminalInputTrace | null {
    const queue = this.inputTraces.get(terminalId);
    if (!queue) return null;
    while (queue.length > 0) {
      const trace = queue.shift();
      if (trace && terminalNativeResponseReceived(trace)) {
        if (queue.length === 0) this.inputTraces.delete(terminalId);
        return trace;
      }
    }
    this.inputTraces.delete(terminalId);
    return null;
  }

  private deliverTracedFrame(terminalId: string, deliver: () => void): void {
    const trace = this.takeInputTrace(terminalId);
    try {
      deliver();
    } finally {
      terminalNativeResponseDelivered(trace);
    }
  }
}
