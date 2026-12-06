
import type { EventEmitter } from 'node:events'
import { makeVoipCallClient } from './call-client.js'
import type { VoipCallLifecycleState, VoipReadinessCapability, VoipCallPeerContext, VoipAudioPlaybackFrame } from './types.js'
import type { PrivateCallRecord } from './private-call-registry.js'
import type { PrivateCallRelayCandidatesEvent } from './relay-candidate-parser.js'

export { parseTe2Candidate } from './relay-candidate-parser.js'
export type {
	PrivateCallRelayCandidatesEvent,
	Te2CandidateParseError,
	Te2CandidateParseErrorCode,
	Te2CandidateParseResult,
	Te2RelayCandidate
} from './relay-candidate-parser.js'

export { SignalingBridge } from './signaling.js'
export { VoipAudioResourceRegistry, VoipAudioCleanupError } from './audio-resource-registry.js'
export { NativeGoEngineAdapter, createNativeGoEngineAdapter } from './engine/native-go-engine-adapter.js'
export type { NativeGoEngineOptions } from './engine/native-go-engine-adapter.js'
export { createWasmEngineAdapter } from './engine/wasm-engine-adapter.js'
export { checkVoipResources, getVoipResourceStatus, inspectWasmResources, loadWasmAssets, resolveVoipResourceDirectory, setupVoipResources, validateVoipResources, WasmResourceError } from './wasm-assets.js'
export type { LoadedWasmAssets, ResolvedWasmResourcePaths, VoipResourceFileReport, VoipResourceFileState, VoipResourceOptions, VoipResourceReport, VoipResourceSetupReport, WasmAssetState, WasmAssetStatus, WasmResourceReadiness, WasmResourceStatusReport } from './wasm-assets.js'
export type { VoipIntegrationReadinessReport } from './wasm-runtime.js'
export type {
	VoipEngineAdapter,
	VoipBackendCapabilities,
	VoipEngineCallbacks,
	VoipEngineErrorEvent,
	VoipEngineFactory,
	VoipCallLifecycleState,
	VoipEngineCallStateEvent,
	VoipInboundSignalingMessage,
	VoipInboundSignalingAck,
	VoipInboundSignalingReceipt,
	VoipOutboundSignalingMessage,
	VoipEngineLifecycleCapability,
	VoipSignalingCapability,
	VoipSignalingController,
	VoipPrivateCallProtocolAdapter,
	VoipVoipStackLifecycleCapability,
	VoipMediaCapability,
	VoipPrivateCallLifecycleCapability,
	VoipCallPeerContext,
	VoipGroupCallCapability,
	VoipGroupCallContext,
	VoipAudioFrameFormat,
	VoipAudioFrame,
	VoipAudioCaptureDriver,
	VoipAudioProcessor,
	VoipAudioCodec,
	VoipAudioPlaybackDriver,
	VoipAudioTransport,
	VoipAudioCallResources,
	VoipAudioPipelineFactory,
	VoipReadinessState,
	VoipReadinessReport,
	VoipReadinessCapability,
	VoipCapabilityStatus,
	VoipBackendCapabilityReport,
	VoipEngineCapabilityReport,
	VoipAudioPlaybackFrame
} from './types.js'
export type { WasmSignalingMessage } from './signaling.js'

/**
 * Configuration for the VoIP client.
 */

export interface VoipClientOptions {
	debug?: boolean
	logger?: (...args: unknown[]) => void
	ffmpegPath?: string

	wasmPath?: string
	wasmBinary?: Uint8Array | Buffer
	resourcesPath?: string
	storageDir?: string
}


/**
 * Configuration for an individual VoIP call.
 */
export interface VoipCallOptions {
	durationMs?: number
	audioSource?: string
	playlist?: string[]
	endWhenQueueEmpty?: boolean
	idleGraceMs?: number
	audioStartDelayMs?: number
	video?: boolean
	isVideo?: boolean
	videoSource?: string
	videoPlaylist?: string[]
	screenShare?: boolean
	participants?: string[]
	metadata?: unknown
}

/**
 * Incoming group call invitation.
 */
export interface VoipCallInvite {
	callId: string
	callCreatorJid: string
	groupJid?: string
	initialPeerJid?: string
	pnUserJids?: string[]
	lidUserJids?: string[]
	deviceJidsCsv?: string[]
	chatName?: string
}

export interface VoipGroupCallHandle extends EventEmitter {
	readonly callId: string
	readonly groupJid: string
	readonly state: VoipCallLifecycleState
	readonly engineState: number | null
	waitForState(state: 'active' | 'ended' | 'failed', timeoutMs?: number): Promise<void>
	end(): Promise<void>
	mute(muted: boolean): void
}

export interface VoipGroupCallCapabilities {
	/** Experimental group calling retained for compatibility. */
	callGroup(groupJid: string, options?: VoipCallOptions): Promise<VoipGroupCallHandle>
	joinGroupCall(invite: VoipCallInvite, options?: VoipCallOptions): Promise<VoipGroupCallHandle>
	readonly activeGroupCall?: VoipGroupCallHandle
}

export interface VoipPrivateCallOptions {
	timeoutMs?: number
	metadata?: Readonly<Record<string, unknown>>
}

export type VoipPrivateCallRecord = PrivateCallRecord
export type VoipCallStateChangeEvent = PrivateCallRecord
export interface VoipCallErrorEvent { callId?: string; peerJid?: string; error: Error }

export interface VoipPrivateCallClientApi {
	getCapabilities(): import('./types.js').VoipEngineCapabilityReport
	/** Snapshot of a live private call, or undefined after it is cleaned up. */
	getCall(callId: string): VoipPrivateCallRecord | undefined
	/** Snapshots of current private calls; each call has its own lifecycle. */
	readonly activePrivateCalls: VoipPrivateCallRecord[]
	makeCall(peer: string, options?: VoipPrivateCallOptions): Promise<VoipPrivateCallRecord>
	acceptCall(callId: string): Promise<void>
	rejectCall(callId: string): Promise<void>
	/** With a callId ends that private call; without one preserves legacy group-call behavior. */
	endCall(callId?: string): Promise<void>
	submitCallAudio(callId: string, samples: Float32Array, sequence?: number): void
	pauseCall(callId: string): Promise<void> | void
	resumeCall(callId: string): Promise<void> | void
	skipCall(callId: string): Promise<void> | void
	onIncomingCall(listener: (call: VoipCallPeerContext & { metadata?: Readonly<Record<string, unknown>> }) => void): () => void
	onCallStateChange(listener: (event: VoipCallStateChangeEvent) => void): () => void
	onCallError(listener: (event: VoipCallErrorEvent) => void): () => void
	onSignalingError(listener: (event: VoipCallErrorEvent) => void): () => void
	onAudioPlaybackFrame(listener: (event: VoipAudioPlaybackFrame) => void): () => void
	onPrivateCallRelayCandidates(
		listener: (event: PrivateCallRelayCandidatesEvent) => void
	): () => void
}

export type VoipCallEnabledClient = VoipClientLifecycle & VoipPrivateCallClientApi & VoipGroupCallCapabilities & VoipReadinessCapability

/**
 * Active VoIP call instance.
 */
export interface VoipCall extends EventEmitter {
	readonly callId: string
	readonly state: number
	readonly groupJid?: string

	end(): void
	mute(muted: boolean): void
	waitForEnd(): Promise<string>

	play(source: string): boolean
	enqueue(source: string | string[]): number
	skip(): boolean
	queued(): number
	nowPlaying(): string | null
}

/**
 * Music player configuration.
 */
export interface VoipMusicPlayerOptions {
	endWhenQueueEmpty?: boolean
	idleGraceMs?: number
	audioStartDelayMs?: number
}

/**
 * Music player API.
 *
 * Each player belongs to one VoIP client.
 * Only one active group session is allowed per client.
 */
export interface VoipMusicPlayer {
	readonly activeGroup: string | null

	joinGroup(groupJid: string): Promise<void>
	enqueue(groupJid: string, query: string): Promise<number>
	skip(groupJid: string): Promise<boolean>
	pause(groupJid: string): Promise<void>
	resume(groupJid: string): Promise<void>
	leave(groupJid: string): Promise<void>
}

/** Lifecycle available when attaching to an existing Baileys socket. */
export interface VoipClientLifecycle {
	connect(): Promise<void>
	disconnect(): Promise<void>
}

/**
 * Attach lifecycle controls to an existing authenticated Baileys socket.
 *
 * Creates a call-enabled client bound to the existing authenticated socket.
 * Call operations become available after connect() initializes the configured VoIP engine backend.
 */
export const makeVoipClient = async (
	socket: unknown,
	options: VoipClientOptions & import('./call-client.js').VoipCallClientOptions = {}
): Promise<VoipCallEnabledClient> => {
	if (!socket || typeof socket !== 'object') {
		throw new TypeError(
			'makeVoipClient() requires an existing authenticated Baileys socket.'
		)
	}

	return makeVoipCallClient(socket, options)
}

export { makeVoipCallClient, VoipCallClient } from './call-client.js'
export type { VoipCallClientOptions } from './call-client.js'
