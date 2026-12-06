import { WasmRuntime } from '../wasm-runtime.js'
import {
	CallState,
	type VoipEngineAdapter,
	type VoipEngineCallStateEvent,
	type VoipEngineCallbacks,
	type VoipSignalingCapability,
	type VoipVoipStackLifecycleCapability,
	type WasmEngineOptions
} from '../types.js'

/**
 * Transitional adapter that exposes the legacy WASM runtime through the
 * backend-independent signaling/transport contract.
 *
 * Audio methods intentionally remain internal to the legacy runtime and are
 * not exposed by VoipEngineAdapter. New bot integrations should own media
 * decoding, encoding, processing, and playback outside this package.
 */
/** Translate legacy WASM numeric call events into the backend-neutral lifecycle. */
export const mapWasmCallEventToLifecycle = (event: { eventType?: number; eventDataJson?: string }): VoipEngineCallStateEvent | undefined => {
    if (event.eventType !== 16 || !event.eventDataJson) return undefined

    let parsed: unknown
    try {
        parsed = JSON.parse(event.eventDataJson)
    } catch {
        return undefined
    }

    if (typeof parsed !== 'object' || parsed === null) return undefined
    const callInfo = (parsed as Record<string, unknown>).call_info
    if (typeof callInfo !== 'object' || callInfo === null) return undefined

    const info = callInfo as Record<string, unknown>
    const rawCallId = info.call_id ?? info.callId
    const rawState = info.call_state ?? info.callState
    if (typeof rawCallId !== 'string' || !rawCallId.trim()) return undefined
    if (typeof rawState !== 'number' && (typeof rawState !== 'string' || !rawState.trim())) return undefined

    const stateNumber = typeof rawState === 'number' ? rawState : Number(rawState)
    if (!Number.isInteger(stateNumber)) return undefined

    let state: VoipEngineCallStateEvent['state']
    switch (stateNumber) {
        case CallState.PreacceptReceived:
        case CallState.ReceivedCall:
            state = 'invite_received'
            break
        case CallState.AcceptSent:
        case CallState.AcceptReceived:
            state = 'accepting'
            break
        case CallState.Active:
            state = 'active'
            break
        case CallState.Idle:
        case CallState.Ending:
            state = 'ended'
            break
        default:
            return undefined
    }

    return { callId: rawCallId.trim(), state, engineState: stateNumber, rawEvent: event }
}

export class WasmEngineAdapterBridge implements VoipEngineAdapter {
    private readonly runtime: WasmRuntime
    readonly voipStack: VoipVoipStackLifecycleCapability
    readonly signaling: VoipSignalingCapability
    readonly groupCall

    constructor(options: WasmEngineOptions = {}, callbacks: VoipEngineCallbacks = {}) {
        this.runtime = new WasmRuntime({
            ...options,
            callbacks: {
                ...options.callbacks,
                onSignalingXmpp: callbacks.onSignalingXmpp,
                onCallEvent: event => {
                    callbacks.onCallEvent?.(event)
                    const lifecycleEvent = mapWasmCallEventToLifecycle(event)
                    if (lifecycleEvent) callbacks.onCallState?.(lifecycleEvent)
                },
                onAudioPlaybackData: callbacks.onAudioPlayback,
                onSendDataToRelay: callbacks.onTransportSend
            }
        })
        this.voipStack = {
            initVoipStack: (selfJid, meUserJid, selfLid) => this.runtime.initVoipStack(selfJid, meUserJid, selfLid),
            waitForVoipStackReady: () => this.runtime.waitForVoipStackReady(),
            isVoipStackReady: () => this.runtime.isVoipStackReady()
        }
        this.signaling = {
            handleSignalingOffer: message => this.runtime.handleSignalingOffer(message),
            handleSignalingMessage: message => this.runtime.handleSignalingMessage(message),
            handleSignalingAck: message => this.runtime.handleSignalingAck(message),
            handleSignalingReceipt: message => this.runtime.handleSignalingReceipt(message)
        }
        this.groupCall = {
            startGroupCall: (options: import('../types.js').GroupCallOptions) => this.runtime.startGroupCall(options),
            joinOngoingCall: (options: import('../types.js').JoinGroupCallOptions) => this.runtime.joinOngoingCall(options),
            leaveGroupCall: (_context: import('../types.js').VoipGroupCallContext) => this.runtime.endCall(0, true),
            setMuted: (_context: import('../types.js').VoipGroupCallContext, muted: boolean) => { this.runtime.setMute(muted) },
            handleTransportMessage: (data: Uint8Array, ip: string, port: number) => this.runtime.handleOnTransportMessage(data, ip, port)
        }
    }

    initialize() { return this.runtime.initialize() }
    shutdown() { return this.runtime.shutdown() }
    isInitialized() { return this.runtime.isInitialized() }
    handleTransportMessage(data: Uint8Array, ip: string, port: number) {
        this.runtime.handleOnTransportMessage(data, ip, port)
    }
    getReadinessReport() { return this.runtime.getReadinessReport() }
    getCapabilities() {
        const initialized = this.runtime.isInitialized()
        return {
            engine: 'wasm',
            initialization: initialized ? (this.runtime.isVoipStackReady() ? 'ready' as const : 'initializing' as const) : 'uninitialized' as const,
            privateCalls: 'unverified' as const,
            audioInput: 'unverified' as const,
            audioOutput: 'unverified' as const,
            groupCalls: 'unverified' as const,
            groupCallsExperimental: true as const,
            unverifiedOperations: [
				'private incoming acceptance method sequence',
				'private incoming rejection reason mapping',
				'private outgoing call lifecycle',
				'private termination and mute semantics',
				'call-scoped audio input',
				'call-scoped audio output',
				'experimental group runtime compatibility'
			]
        }
    }
}

export const createWasmEngineAdapter = (
    options: WasmEngineOptions = {},
    callbacks: VoipEngineCallbacks = {}
): VoipEngineAdapter => new WasmEngineAdapterBridge(options, callbacks)
