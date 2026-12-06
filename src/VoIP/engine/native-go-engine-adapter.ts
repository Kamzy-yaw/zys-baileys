import { resolve } from 'node:path'
import { Buffer } from 'node:buffer'
import type {
	VoipEngineAdapter,
	VoipEngineCallbacks,
	VoipEngineCapabilityReport,
	VoipReadinessReport,
	VoipPrivateCallLifecycleCapability,
	VoipSignalingCapability,
	VoipMediaCapability,
	VoipAudioFrame
} from '../types.js'
import { type EngineProcessOptions, ZysVoipEngineProcess } from './ipc/engine-process.js'
import { decodeBinaryNode, encodeBinaryNode, getBinaryNodeChild, type BinaryNode } from '../../WABinary/index.js'

export interface NativeGoEngineOptions extends Omit<EngineProcessOptions, 'command'> {
	/** Absolute path or path relative to process.cwd(). */
	binaryPath?: string
	/** Override the executable and arguments for a managed deployment. */
	command?: string
}

type NativeLifecycleState = 'uninitialized' | 'initializing' | 'ready' | 'failed' | 'shutdown'

const defaultBinaryPath = () =>
	resolve(
		process.cwd(),
		process.env.ZYSVOIP_ENGINE_BIN ??
			resolve('zysvoip-engine', 'dist', process.platform === 'win32' ? 'zysvoip-engine.exe' : 'zysvoip-engine')
	)

const capabilityReport = {
	signaling: 'supported',
	privateCalls: 'unsupported',
	groupCalls: 'unsupported',
	media: 'unverified',
	audio: 'unsupported',
	relay: 'unsupported'
} as const

export class NativeGoEngineAdapter implements VoipEngineAdapter {
	readonly lifecycleMode = 'media-engine' as const
	private engine?: ZysVoipEngineProcess
	private state: NativeLifecycleState = 'uninitialized'
	private failure?: Error
	private initializePromise?: Promise<void>
	private shutdownPromise?: Promise<void>
	private shutdownRequested = false
	private readonly offers = new Map<string, BinaryNode>()
	private readonly sessionIds = new Map<string, number>()
	private readonly sessionCalls = new Map<number, string>()
	private nextSessionId = 1

	readonly signaling: VoipSignalingCapability = {
		handleSignalingOffer: message => this.handleSignalingOffer(message),
		handleSignalingMessage: message => this.handleSignalingMessage(message),
		handleSignalingAck: message => this.handleSignalingAck(message),
		handleSignalingReceipt: message => this.handleSignalingReceipt(message)
	}

	readonly privateCall: VoipPrivateCallLifecycleCapability = {
		requestOutgoingPrivateCall: context => {
			throw new Error(`Outgoing private calls are not implemented in the native Go bridge (${context.callId})`)
		},
		acceptPrivateCall: context => this.acceptPrivateCall(context),
		rejectPrivateCall: context => this.rejectPrivateCall(context),
		endPrivateCall: context => this.endPrivateCall(context),
		setPrivateCallMuted: (context, muted) => this.setPrivateCallMuted(context, muted)
	}

	readonly media: VoipMediaCapability = {
		handleTransportMessage: () => undefined,
		submitAudioFrame: frame => this.submitAudioFrame(frame),
		pause: callId => this.pauseMedia(callId),
		resume: callId => this.resumeMedia(callId),
		skip: callId => this.skipMedia(callId),
		stop: callId => this.stopMediaSession(callId)
	}

	constructor(
		private readonly options: NativeGoEngineOptions = {},
		private readonly callbacks: VoipEngineCallbacks = {}
	) {}

	initialize() {
		if (this.state === 'ready' && this.engine?.isReady) return Promise.resolve()
		if (this.initializePromise) return this.initializePromise
		if (this.state === 'shutdown') return Promise.reject(new Error('Native Go VoIP engine has been shut down.'))
		if (this.state === 'failed')
			return Promise.reject(
				this.failure ?? new Error('Native Go VoIP engine failed and will not be restarted automatically.')
			)

		this.state = 'initializing'
		const command = this.options.command ?? resolve(process.cwd(), this.options.binaryPath ?? defaultBinaryPath())
		this.initializePromise = ZysVoipEngineProcess.launch({
			...this.options,
			command
		})
			.then(engine => {
				this.engine = engine
				engine.on('engine.error', this.handleProcessError)
				engine.on('engine.exit', this.handleProcessExit)
				engine.on('engine.event', this.handleEngineEvent)
				engine.on('engine.audio', this.handleAudioFrame)
				if (!engine.isReady) throw new Error('Native Go VoIP engine exited during startup.')
				if (!this.shutdownRequested) this.state = 'ready'
			})
			.catch(error => {
				this.failure = error instanceof Error ? error : new Error(String(error))
				if (!this.shutdownRequested) this.state = 'failed'
				throw this.failure
			})
			.finally(() => {
				this.initializePromise = undefined
			})
		return this.initializePromise
	}

	shutdown() {
		if (this.shutdownPromise) return this.shutdownPromise
		this.shutdownRequested = true
		this.state = 'shutdown'
		this.shutdownPromise = (async () => {
			this.offers.clear()
			this.sessionIds.clear()
			this.sessionCalls.clear()
			await this.initializePromise?.catch(() => undefined)
			const engine = this.engine
			this.engine = undefined
			if (!engine) return
			engine.off('engine.error', this.handleProcessError)
			engine.off('engine.exit', this.handleProcessExit)
			engine.off('engine.event', this.handleEngineEvent)
			engine.off('engine.audio', this.handleAudioFrame)
			await engine.shutdown()
		})()
		return this.shutdownPromise
	}

	isInitialized() {
		return this.state === 'ready' && this.engine?.isReady === true
	}

	initVoipStack(): void {
		throw new Error('The native Go media engine does not implement the WASM VoIP stack initializer.')
	}

	async waitForVoipStackReady() {
		throw new Error('The native Go media engine does not provide a WhatsApp VoIP call stack.')
	}

	isVoipStackReady() {
		return false
	}

	private async handleSignalingOffer(message: import('../types.js').VoipInboundSignalingMessage) {
		if (!message.callId || !message.peerJid) {
			throw new TypeError('A private-call offer requires callId and peerJid.')
		}
		const payload = Buffer.from(message.payload, 'base64')
		const node = await decodeBinaryNode(payload)
		if (node.tag !== 'offer') {
			throw new Error(`Expected a private-call offer, received ${node.tag}.`)
		}
		this.offers.set(message.callId, node)
		this.callbacks.onIncomingPrivateCall?.({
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
	}

	private handleSignalingMessage(message: import('../types.js').VoipInboundSignalingMessage) {
		if (message.callId && message.tag === 'terminate') {
			this.callbacks.onCallState?.({ callId: message.callId, peerJid: message.peerJid, state: 'ended' })
		}
	}

	private handleSignalingAck(message: import('../types.js').VoipInboundSignalingAck) {
		if (message.callId && message.ackError !== '0') {
			this.callbacks.onSignalingError?.({
				callId: message.callId,
				peerJid: message.peerJid,
				error: new Error(`WhatsApp signaling ACK reported error ${message.ackError} for ${message.msgType}.`)
			})
		}
	}

	private handleSignalingReceipt(message: import('../types.js').VoipInboundSignalingReceipt) {
		if (!message.callId) return
	}

	getCapabilities(): VoipEngineCapabilityReport {
		return {
			engine: 'go-native',
			initialization: this.state,
			privateCalls: capabilityReport.privateCalls,
			audioInput: 'unsupported',
			audioOutput: 'unsupported',
			groupCalls: capabilityReport.groupCalls,
			groupCallsExperimental: true,
			unverifiedOperations: ['group call signaling and lifecycle', 'real WhatsApp private-call media delivery']
		}
	}

	async getReadinessReport(): Promise<VoipReadinessReport> {
		const processReady = this.isInitialized()
		return {
			state: processReady ? 'runtime-incompatible' : 'runtime-unavailable',
			stage: processReady ? 'ipc_handshake_complete' : this.state,
			backendVerified: false,
			capabilities: capabilityReport,
			details: processReady
				? 'The Go IPC process and MLow audio pipeline are implemented. Incoming private-call signaling and acceptance are wired through Baileys, but real relay/media transport remains unverified.'
				: (this.failure?.message ?? 'The native Go VoIP engine has not completed its HELLO handshake.')
		}
	}

	private async acceptPrivateCall(context: import('../types.js').VoipCallPeerContext) {
		if (!this.engine?.isReady) throw new Error('The native Go media engine is not ready.')
		const offer = this.offers.get(context.callId)
		if (!offer) throw new Error(`No incoming private-call offer is available for ${context.callId}.`)
		const encryptedCallKey = getBinaryNodeChild(offer, 'enc')
		if (!(encryptedCallKey?.content instanceof Uint8Array) || encryptedCallKey.content.byteLength === 0) {
			throw new Error(`Incoming private-call offer ${context.callId} has no decrypted call key.`)
		}

		const sessionId = this.allocateSessionId(context.callId)
		await this.engine.startSession(sessionId, { callId: context.callId, direction: 'outgoing' })

		const acceptNode: BinaryNode = {
			tag: 'accept',
			attrs: {
				'call-id': context.callId,
				'call-creator': offer.attrs['call-creator'] ?? context.peerJid,
				count: '0'
			},
			content: [{
				tag: 'enc',
				attrs: {
					v: '2',
					type: 'pkmsg',
					count: '0'
				},
				content: Buffer.from(encryptedCallKey.content)
			}]
		}

		await this.callbacks.onSignalingXmpp?.({
			callId: context.callId,
			peerJid: context.peerJid,
			xmlPayload: encodeBinaryNode(acceptNode)
		})
		this.callbacks.onCallState?.({ callId: context.callId, peerJid: context.peerJid, state: 'accepting' })
	}

	private async rejectPrivateCall(context: import('../types.js').VoipCallPeerContext) {
		const offer = this.offers.get(context.callId)
		await this.sendTermination(context, 'reject', offer?.attrs['call-creator'] ?? context.peerJid)
		this.offers.delete(context.callId)
	}

	private async endPrivateCall(context: import('../types.js').VoipCallPeerContext) {
		await this.stopMediaSession(context.callId)
		await this.sendTermination(context, 'terminate', context.peerJid)
		this.offers.delete(context.callId)
	}

	private setPrivateCallMuted(context: import('../types.js').VoipCallPeerContext, muted: boolean) {
		const sessionId = this.sessionIds.get(context.callId)
		if (!sessionId) throw new Error(`Unknown private-call media session: ${context.callId}`)
		return this.engine?.setSessionMuted(sessionId, muted).then(() => undefined)
	}

	private async sendTermination(
		context: import('../types.js').VoipCallPeerContext,
		tag: 'reject' | 'terminate',
		callCreator: string
	) {
		const node: BinaryNode = {
			tag,
			attrs: {
				'call-id': context.callId,
				'call-creator': callCreator,
				count: '0'
			}
		}
		await this.callbacks.onSignalingXmpp?.({
			callId: context.callId,
			peerJid: context.peerJid,
			xmlPayload: encodeBinaryNode(node)
		})
	}

	private allocateSessionId(callId: string) {
		let hash = 2166136261
		for (let index = 0; index < callId.length; index++) {
			hash ^= callId.charCodeAt(index)
			hash = Math.imul(hash, 16777619) >>> 0
		}
		const sessionId = hash || this.nextSessionId++
		this.sessionIds.set(callId, sessionId)
		this.sessionCalls.set(sessionId, callId)
		return sessionId
	}

	private submitAudioFrame(frame: VoipAudioFrame) {
		if (!this.engine?.isReady) throw new Error('The native Go media engine is not ready.')
		const sessionId = this.sessionIds.get(frame.callId)
		if (!sessionId) throw new Error(`Unknown private-call media session: ${frame.callId}`)
		if (frame.format.sampleFormat !== 'f32-le' || frame.format.sampleRate !== 16000 ||
			frame.format.channels !== 1 || frame.format.framesPerChunk !== 960) {
			throw new Error('Native Go audio must be mono float32 PCM at 16 kHz with 960-sample frames.')
		}
		return this.engine.sendAudioFrame(sessionId, frame.sequence ?? 0, frame.samples)
	}

	private async pauseMedia(callId: string) {
		const sessionId = this.sessionIds.get(callId)
		if (!sessionId) throw new Error(`Unknown private-call media session: ${callId}`)
		await this.engine?.setSessionMuted(sessionId, true)
	}

	private async resumeMedia(callId: string) {
		const sessionId = this.sessionIds.get(callId)
		if (!sessionId) throw new Error(`Unknown private-call media session: ${callId}`)
		await this.engine?.setSessionMuted(sessionId, false)
	}

	private async skipMedia(callId: string) {
		const sessionId = this.sessionIds.get(callId)
		if (!sessionId) throw new Error(`Unknown private-call media session: ${callId}`)
		await this.engine?.updateSession(sessionId, { action: 'skip', callId })
	}

	private async stopMediaSession(callId: string) {
		const sessionId = this.sessionIds.get(callId)
		if (!sessionId) return
		if (this.engine?.isReady) await this.engine.stopSession(sessionId, { callId })
		this.sessionIds.delete(callId)
		this.sessionCalls.delete(sessionId)
	}

	private readonly handleProcessError = (error: Error) => {
		if (this.state === 'shutdown' || this.state === 'failed') return
		this.failure = error
		this.state = 'failed'
		this.callbacks.onError?.({ error })
	}

	private readonly handleProcessExit = (exit: { code: number | null; signal: NodeJS.Signals | null }) => {
		if (this.state === 'shutdown' || this.state === 'failed') return
		const error = new Error(
			`Native Go VoIP engine exited unexpectedly (code=${String(exit.code)}, signal=${String(exit.signal)}).`
		)
		this.failure = error
		this.state = 'failed'
		this.callbacks.onError?.({ error })
	}

	private readonly handleEngineEvent = (event: { sessionId: number; payload: Record<string, unknown> }) => {
		if (event.payload.event === 'audio_error') {
			const error = new Error(String(event.payload.message ?? 'Native media session reported an error.'))
			this.callbacks.onError?.({ error })
		}
	}

	private readonly handleAudioFrame = () => {
		// Encoded MLow frames are produced and exposed as IPC events, but
		// delivery to WhatsApp remains blocked until a private-call relay endpoint
		// is negotiated and verified.
	}

	private unsupported(operation: string) {
		return new Error(`${operation} is unsupported by the current native Go engine.`)
	}
}

export const createNativeGoEngineAdapter = (
	options: NativeGoEngineOptions = {},
	callbacks: VoipEngineCallbacks = {}
): VoipEngineAdapter => new NativeGoEngineAdapter(options, callbacks)
