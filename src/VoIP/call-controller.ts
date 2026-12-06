import { randomBytes } from 'node:crypto'
import { PrivateCallRegistry, type PrivateCallRecord, type PrivateCallRegistryOptions } from './private-call-registry.js'
import type {
  VoipCallPeerContext,
  VoipCallCleanupReason,
  VoipEngineCallStateEvent,
  VoipEngineErrorEvent,
  VoipInboundSignalingAck,
  VoipInboundSignalingMessage,
  VoipInboundSignalingReceipt,
  VoipPrivateCallLifecycleCapability,
  VoipSignalingCapability,
  VoipSignalingController
} from './types.js'

export interface VoipCallControllerOptions {
  /** A private-call implementation, independent of the media engine. */
  lifecycle?: VoipPrivateCallLifecycleCapability
  /** Temporary signaling compatibility adapter. Replace with the TS protocol implementation. */
  signaling?: VoipSignalingCapability
  /** Capability evidence is checked before any call operation. */
  privateCalls: 'supported' | 'unsupported' | 'unverified'
  timeoutMs?: number
  onIncomingCall?: (call: PrivateCallRecord) => void
  onState?: (call: PrivateCallRecord) => void
  onTimeout?: (call: PrivateCallRecord) => void
  onError?: (event: VoipEngineErrorEvent) => void
  onCleanup?: (call: PrivateCallRecord, reason: 'ended' | 'failed') => void
  registry?: Pick<PrivateCallRegistryOptions, 'defaultTimeoutMs'>
}

type PendingEndOutcome = 'ended' | 'failed'

interface PendingEndCall {
  outcome?: PendingEndOutcome
}

/**
 * Backend-independent private-call orchestration.
 *
 * This class owns call records, state transitions, timeout and operation ordering.
 * It deliberately does not decode BinaryNode payloads, encrypt call keys, resolve
 * PN/LID aliases, or implement WhatsApp's offer/accept/terminate wire protocol.
 * Those responsibilities belong to SignalingBridge and a protocol adapter.
 */
export class VoipCallController implements VoipSignalingController {
  private readonly registry: PrivateCallRegistry
  private readonly pendingEndCalls = new Map<string, PendingEndCall>()
  private readonly cleanupListeners = new Set<(callId: string, reason: VoipCallCleanupReason) => void>()
  private readonly timedOutCalls = new Set<string>()
  private disposed = false

  constructor(private readonly options: VoipCallControllerOptions) {
    const timeoutMs = options.timeoutMs ?? 30_000
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
      throw new RangeError('timeoutMs must be positive')
    }

    this.registry = new PrivateCallRegistry({
      defaultTimeoutMs: options.registry?.defaultTimeoutMs ?? timeoutMs,
      onState: call => this.safeNotify(() => options.onState?.(call)),
      onTimeout: call => {
        this.timedOutCalls.add(call.callId)
        this.safeNotify(() => options.onTimeout?.(call))
        this.safeNotify(() => options.onError?.({
          callId: call.callId,
          peerJid: call.peerJid,
          error: new Error('Private call timed out')
        }))
      },
      onCleanup: (call, reason) => {
        const pending = this.pendingEndCalls.get(call.callId)

        if (pending) {
          pending.outcome = reason
        }

        this.safeNotify(() => options.onCleanup?.(call, reason))
        const cleanupReason = this.timedOutCalls.delete(call.callId) ? 'timeout' : reason
        for (const listener of this.cleanupListeners) {
          this.safeNotify(() => listener(call.callId, cleanupReason))
        }
      }
    })
  }

  onCallCleanup(listener: (callId: string, reason: VoipCallCleanupReason) => void): () => void {
    this.cleanupListeners.add(listener)
    return () => this.cleanupListeners.delete(listener)
  }

  get activeCalls(): PrivateCallRecord[] {
    return this.registry.list()
  }

  getCall(callId: string): PrivateCallRecord | undefined {
    return this.registry.get(callId)
  }

  /** Register one incoming offer. Duplicate offers are idempotent. */
  registerIncoming(
    context: VoipCallPeerContext & { metadata?: Readonly<Record<string, unknown>> }
  ): PrivateCallRecord {
    this.assertNotDisposed()
    const existing = this.registry.get(context.callId)
    if (existing) {
      if (existing.peerJid !== context.peerJid) {
        throw new Error(`Private call ${context.callId} was received from a different peer`)
      }
      return existing
    }

    const call = this.registry.register({
      callId: context.callId,
      peerJid: context.peerJid,
      direction: 'incoming',
      initialState: 'invite_received',
      metadata: context.metadata,
      timeoutMs: this.options.timeoutMs
    })
    this.safeNotify(() => this.options.onIncomingCall?.(call))
    return call
  }

  /** Apply normalized lifecycle events emitted by the protocol/media integration. */
  handleCallState(event: VoipEngineCallStateEvent): boolean {
    this.assertNotDisposed()
    const call = this.registry.get(event.callId)
    if (!call || (event.peerJid !== undefined && event.peerJid !== call.peerJid)) return false

    if (event.state === 'failed' || event.state === 'ended') {
      if (event.state === 'failed') {
        this.safeNotify(() => this.options.onError?.({
          callId: event.callId,
          peerJid: call.peerJid,
          error: new Error('Private call protocol reported failure')
        }))
      }
      return this.registry.finish(event.callId, event.state)
    }

    return this.registry.transition(event.callId, event.state, event.peerJid)
  }

  handleError(event: VoipEngineErrorEvent): void {
    this.assertNotDisposed()
    if (event.callId && this.registry.get(event.callId)) {
      this.registry.finish(event.callId, 'failed')
    } else if (!event.callId) {
      this.registry.dispose()
    }
    this.safeNotify(() => this.options.onError?.(event))
  }

  async makeCall(
    peerJid: string,
    metadata?: Readonly<Record<string, unknown>>,
    timeoutMs?: number
  ): Promise<PrivateCallRecord> {
    const lifecycle = this.requireLifecycle('outgoing call')
    const peer = this.validatePeer(peerJid)
    const callId = randomBytes(16).toString('hex').toUpperCase()

    this.registry.register({
      callId,
      peerJid: peer,
      direction: 'outgoing',
      initialState: 'calling',
      metadata,
      timeoutMs: timeoutMs ?? this.options.timeoutMs
    })

    try {
      await lifecycle.requestOutgoingPrivateCall({
        callId,
        peerJid: peer
      })
    } catch (error) {
      this.registry.finish(callId, 'failed')

      const failure = this.toError(error)
      this.reportError({
        callId,
        peerJid: peer,
        error: failure
      })

      throw failure
    }

    // The controller may have been disposed while the request was pending.
    this.assertNotDisposed()

    // Never return a stale call snapshot after registry cleanup.
    const currentCall = this.registry.get(callId)

    if (!currentCall) {
      throw new Error(
        `Private call ${callId} ended or timed out before the outgoing request completed`
      )
    }

    return currentCall
  }

  async acceptCall(callId: string): Promise<void> {
    const call = this.requireCall(callId, 'accept')

    if (call.direction !== 'incoming' || call.state !== 'invite_received') {
      throw new Error(
        `Private call ${callId} cannot be accepted from state ${call.state}`
      )
    }

    const lifecycle = this.requireLifecycle('accept')

    if (!this.registry.transition(callId, 'accepting', call.peerJid)) {
      throw new Error(
        `Private call ${callId} rejected the accepting transition`
      )
    }

    try {
      await lifecycle.acceptPrivateCall({
        callId,
        peerJid: call.peerJid
      })
    } catch (error) {
      this.registry.finish(callId, 'failed')

      const failure = this.toError(error)
      this.reportError({
        callId,
        peerJid: call.peerJid,
        error: failure
      })

      throw failure
    }

    // Controller mungkin sudah dispose selama request berlangsung.
    this.assertNotDisposed()

    // Pastikan call belum dihapus oleh timeout atau terminal event.
    const currentCall = this.registry.get(callId)

    if (!currentCall) {
      throw new Error(
        `Private call ${callId} ended or timed out before accept completed`
      )
    }

    // Accept hanya dianggap valid jika masih accepting atau sudah active.
    if (
      currentCall.state !== 'accepting' &&
      currentCall.state !== 'active'
    ) {
      throw new Error(
        `Private call ${callId} changed to ${currentCall.state} before accept completed`
      )
    }
  }

  async rejectCall(callId: string): Promise<void> {
    const call = this.requireCall(callId, 'reject')

    if (call.direction !== 'incoming' || call.state !== 'invite_received') {
      throw new Error(
        `Private call ${callId} cannot be rejected from state ${call.state}`
      )
    }

    const lifecycle = this.requireLifecycle('reject')

    if (!this.registry.transition(callId, 'ending', call.peerJid)) {
      throw new Error(
        `Private call ${callId} rejected the ending transition`
      )
    }

    try {
      await lifecycle.rejectPrivateCall({
        callId,
        peerJid: call.peerJid
      })
    } catch (error) {
      this.registry.finish(callId, 'failed')

      const failure = this.toError(error)
      this.reportError({
        callId,
        peerJid: call.peerJid,
        error: failure
      })

      throw failure
    }

    // Jangan menganggap reject berhasil jika controller sudah dispose.
    this.assertNotDisposed()

    // Pastikan call belum dihapus oleh timeout atau cleanup lain.
    const currentCall = this.registry.get(callId)

    if (!currentCall) {
      throw new Error(
        `Private call ${callId} ended or timed out before reject completed`
      )
    }

    this.registry.finish(callId, 'ended')
  }

  async endCall(callId: string): Promise<void> {
    const call = this.requireCall(callId, 'end')
    const lifecycle = this.requireLifecycle('termination')

    if (call.state === 'ending' || !this.registry.transition(callId, 'ending', call.peerJid)) {
      throw new Error(`Private call ${callId} cannot be ended from state ${call.state}`)
    }

    const pending: PendingEndCall = {}
    this.pendingEndCalls.set(callId, pending)

    try {
      await lifecycle.endPrivateCall({
        callId,
        peerJid: call.peerJid
      })

      if (pending.outcome === 'failed') {
        throw new Error(
          `Private call ${callId} failed before termination completed`
        )
      }

      if (pending.outcome === 'ended') {
        return
      }

      this.registry.finish(callId, 'ended')

      if (pending.outcome !== 'ended') {
        throw new Error(
          `Private call ${callId} could not be finalized`
        )
      }
    } catch (error) {
      // Remote already ended the call: late request failure is harmless.
      if (pending.outcome === 'ended') {
        return
      }

      const failure = this.toError(error)

      if (pending.outcome !== 'failed') {
        this.registry.finish(callId, 'failed')
      }

      this.reportError({
        callId,
        peerJid: call.peerJid,
        error: failure
      })

      throw failure
    } finally {
      this.pendingEndCalls.delete(callId)
    }
  }

  async handleSignalingOffer(
    message: VoipInboundSignalingMessage
  ): Promise<void> {
    this.assertNotDisposed()

    const signaling = this.requireSignaling()

    this.registerIncoming({
      callId: message.callId,
      peerJid: message.peerJid,
      metadata: {
        peerPlatform: message.peerPlatform,
        peerAppVersion: message.peerAppVersion,
        epochId: message.epochId,
        timestamp: message.timestamp,
        isOffline: message.isOffline
      }
    })

    try {
      await signaling.handleSignalingOffer(message)
    } catch (error) {
      this.registry.finish(message.callId, 'failed')
      throw error
    }
  }

  async handleSignalingMessage(
    message: VoipInboundSignalingMessage
  ): Promise<void> {
    this.assertNotDisposed()
    await this.requireSignaling().handleSignalingMessage(message)
  }

  async handleSignalingAck(
    message: VoipInboundSignalingAck
  ): Promise<void> {
    this.assertNotDisposed()
    await this.requireSignaling().handleSignalingAck(message)
  }

  async handleSignalingReceipt(
    message: VoipInboundSignalingReceipt
  ): Promise<void> {
    this.assertNotDisposed()
    await this.requireSignaling().handleSignalingReceipt(message)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.registry.dispose()
    this.cleanupListeners.clear()
  }

  private requireCall(callId: string, operation: string): PrivateCallRecord {
    this.assertNotDisposed()
    if (!callId?.trim()) throw new TypeError(`Private ${operation} requires a call ID`)
    const call = this.registry.get(callId)
    if (!call) throw new Error(`Unknown private call ID: ${callId}`)
    return call
  }

  private requireLifecycle(operation: string): VoipPrivateCallLifecycleCapability {
    this.assertNotDisposed()
    if (this.options.privateCalls !== 'supported' || !this.options.lifecycle) {
      throw new Error(`Private ${operation} is unavailable: private-call capability is ${this.options.privateCalls}`)
    }
    return this.options.lifecycle
  }

  private requireSignaling(): VoipSignalingCapability {
    if (!this.options.signaling) {
      throw new Error('WhatsApp signaling is unavailable: no signaling protocol adapter is configured')
    }
    return this.options.signaling
  }

  private validatePeer(peerJid: string): string {
    const peer = peerJid.trim()
    if (!peer || !peer.includes('@') || peer.endsWith('@g.us')) {
      throw new TypeError('makeCall requires a private peer JID')
    }
    return peer
  }

  private reportError(event: VoipEngineErrorEvent): void {
    this.safeNotify(() => this.options.onError?.(event))
  }

  private toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error))
  }

  private assertNotDisposed(): void {
    if (this.disposed) throw new Error('VoIP call controller has been disposed')
  }

  private safeNotify(callback: () => void): void {
    try {
      callback()
    } catch {
      // User callbacks must not interrupt call-state bookkeeping.
    }
  }
}
