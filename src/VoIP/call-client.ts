import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { WACallEvent } from '../Types/Call'
import { VoipCallStateMachine } from './engine/call-state-machine.js'
import type { NativeGoEngineOptions } from './engine/native-go-engine-adapter.js'
import type { PrivateCallRecord } from './private-call-registry.js'
import type {
	VoipCallErrorEvent,
	VoipCallInvite,
	VoipCallOptions,
	VoipCallStateChangeEvent,
	VoipGroupCallCapabilities,
	VoipGroupCallHandle,
	VoipPrivateCallClientApi,
	VoipPrivateCallOptions
} from './index.js'
import { VoipCallController } from './call-controller.js'
import type { PrivateCallRelayCandidatesEvent } from './relay-candidate-parser.js'
import { RelayRtcTransport, type RelayTransportConfig } from './relay-transport.js'
import { SignalingBridge } from './signaling.js'
import { createVoipSocketAdapter } from './socket-adapter.js'
import type { VoipReadinessReport } from './types.js'
import {
	type GroupCallOptions,
	type JoinGroupCallOptions,
	type VoipAudioPlaybackFrame,
	type VoipCallLifecycleState,
	type VoipCallPeerContext,
	type VoipEngineAdapter,
	type VoipEngineCapabilityReport,
	type VoipEngineFactory
} from './types.js'

let globalOwner: symbol | undefined

class GroupCallHandle extends EventEmitter implements VoipGroupCallHandle {
	private readonly lifecycle: VoipCallStateMachine
	private rawState: number | null = null
	private closed = false
	private termination?: Promise<void>
	private failure?: Error
	private stateTimer?: NodeJS.Timeout

	private readonly waiters = new Set<{
		state: string
		resolve: () => void
		reject: (error: Error) => void
		timer: NodeJS.Timeout
	}>()

	constructor(
		readonly callId: string,
		readonly groupJid: string,
		initial: VoipCallLifecycleState,
		timeoutMs: number,
		private readonly finish: (reason: string) => Promise<void>,
		private readonly muteCall: (muted: boolean) => void
	) {
		super()
		this.lifecycle = new VoipCallStateMachine(initial)

		this.stateTimer = setTimeout(() => this.fail(new Error('Timed out waiting for call state confirmation')), timeoutMs)
	}

	get state() {
		return this.lifecycle.state
	}

	get engineState() {
		return this.rawState
	}

	mute(muted: boolean): void {
		if (this.closed) return
		this.muteCall(muted)
	}

	updateLifecycle(state: VoipCallLifecycleState, engineState?: number, rawEvent?: unknown) {
		if (this.closed) return

		if (state === 'failed') {
			this.fail(new Error('VoIP engine reported call failure'))
			return
		}

		if (engineState !== undefined) {
			this.rawState = engineState
		}

		const accepted = this.setState(state)

		this.emit('engine-state', {
			state: engineState ?? null,
			eventData: rawEvent,
			lifecycle: this.lifecycle.state,
			accepted
		})

		if (state === 'active' && this.lifecycle.state === 'active') {
			clearTimeout(this.stateTimer)
		}

		if (state === 'ended' && this.lifecycle.state === 'ended') {
			void this.terminate('ended')
		}
	}

	fail(error: Error) {
		if (this.closed) return

		this.failure ??= error
		this.setState('failed')
		this.rejectWaiters(error)

		void this.terminate('failure')
	}

	private setState(state: VoipCallLifecycleState): boolean {
		const transition = this.lifecycle.transition(state)

		if (!transition.accepted) {
			this.emit('invalid-state-transition', transition)
			return false
		}

		if (transition.changed) {
			this.emit('state', transition.current)
		}

		for (const waiter of [...this.waiters]) {
			if (waiter.state === state) {
				clearTimeout(waiter.timer)
				this.waiters.delete(waiter)
				waiter.resolve()
			}
		}

		return transition.accepted
	}

	waitForState(state: 'active' | 'ended' | 'failed', timeoutMs = 30_000): Promise<void> {
		if (this.lifecycle.state === state) {
			return Promise.resolve()
		}

		if (this.lifecycle.isTerminal) {
			return Promise.reject(new Error(`Call already ${this.lifecycle.state}`))
		}

		return new Promise((resolve, reject) => {
			const waiter = {
				state,
				resolve,
				reject,
				timer: setTimeout(() => {
					this.waiters.delete(waiter)
					reject(new Error(`Timed out waiting for call state ${state}`))
				}, timeoutMs)
			}

			this.waiters.add(waiter)
		})
	}

	async end() {
		if (this.closed) return

		if (this.lifecycle.isTerminal) {
			return this.termination
		}

		if (!this.termination) {
			this.setState('ending')
			this.terminate('local_end')
		}

		return this.termination
	}

	private terminate(reason: string): Promise<void> {
		if (this.termination) return this.termination

		this.termination = Promise.resolve().then(async () => {
			let finishError: Error | undefined

			try {
				await this.finish(reason)
			} catch (error) {
				finishError = error instanceof Error ? error : new Error(String(error))
			} finally {
				if (finishError) {
					this.failure ??= finishError
				}

				await this.close(this.failure ? 'failed' : 'ended')
			}

			if (finishError) {
				throw finishError
			}
		})

		return this.termination
	}

	private async close(reason: 'failed' | 'ended') {
		if (this.closed) return

		this.closed = true
		clearTimeout(this.stateTimer)

		const finalState = this.failure ? 'failed' : reason
		this.setState(finalState)

		this.rejectWaiters(this.failure ?? new Error(`Call ${finalState}`))

		this.emit('ended', finalState)
	}

	private rejectWaiters(error: Error) {
		for (const waiter of this.waiters) {
			clearTimeout(waiter.timer)
			waiter.reject(error)
		}

		this.waiters.clear()
	}
}

export type VoipCallClientOptions = import('./types.js').WasmEngineOptions & {
	/** Native engine executable configuration. Defaults to ZYSVOIP_ENGINE_BIN or zysvoip-engine/dist. */
	nativeEngine?: NativeGoEngineOptions
	/** Inject a backend without coupling the client to its implementation. */
	engineFactory?: VoipEngineFactory
	logger?: (...args: unknown[]) => void
	/** Emits sanitized relay-signaling structure to logger for private-call investigation. */
	relayDiagnostics?: boolean
	onRelayData?: (data: { data: Uint8Array; ip: string; port: number }) => void
	callStateTimeoutMs?: number
	relayTransportFactory?: (config: RelayTransportConfig) => RelayRtcTransport
	/** Optional TypeScript/Baileys protocol, independent of the media engine. */
	privateCallProtocol?: import('./types.js').VoipPrivateCallProtocolAdapter
}

/** Call-enabled client bound to the supplied authenticated Baileys socket. */
export class VoipCallClient extends EventEmitter implements VoipGroupCallCapabilities, VoipPrivateCallClientApi {
	private readonly socket
	private runtime?: VoipEngineAdapter
	private bridge?: SignalingBridge
	private connected = false
	private connecting?: Promise<void>
	private active?: GroupCallHandle
	private owner?: symbol
	private relay?: RelayRtcTransport
	private readonly callStateTimeoutMs: number
	private callController?: VoipCallController
	private requireCallController(): VoipCallController {
		if (!this.callController) {
			throw new Error('VoIP call controller is not initialized')
		}

		return this.callController
	}
	constructor(
		rawSocket: unknown,
		private readonly options: VoipCallClientOptions = {}
	) {
		super()
		this.socket = createVoipSocketAdapter(rawSocket)
		this.callStateTimeoutMs = options.callStateTimeoutMs ?? 30_000
		if (!Number.isFinite(this.callStateTimeoutMs) || this.callStateTimeoutMs < 1)
			throw new RangeError('callStateTimeoutMs must be positive')
	}
	get activeGroupCall() {
		return this.active
	}
	get activePrivateCalls(): PrivateCallRecord[] {
		return this.callController?.activeCalls ?? []
	}
	getCall(callId: string): PrivateCallRecord | undefined {
		return this.callController?.getCall(callId)
	}
	getCapabilities(): VoipEngineCapabilityReport {
		const engineCapabilities = this.getEngineCapabilities()
		return {
			...engineCapabilities,
			privateCalls: this.getEffectivePrivateCallCapability(engineCapabilities.privateCalls)
		}
	}
	private getEngineCapabilities(): VoipEngineCapabilityReport {
		return (
			this.runtime?.getCapabilities() ?? {
				engine: this.options.engineFactory ? 'injected' : 'go-native',
				initialization: 'uninitialized',
				privateCalls: this.options.engineFactory ? 'unverified' : 'unsupported',
				audioInput: this.options.engineFactory ? 'unverified' : 'unsupported',
				audioOutput: this.options.engineFactory ? 'unverified' : 'unsupported',
				groupCalls: this.options.engineFactory ? 'unverified' : 'unsupported',
				groupCallsExperimental: true,
				unverifiedOperations: [
					'runtime initialization',
					'private call lifecycle',
					'audio input/output',
					'group call compatibility'
				]
			}
		)
	}
	private getEffectivePrivateCallCapability(
		engineCapability = this.getEngineCapabilities().privateCalls
	): VoipEngineCapabilityReport['privateCalls'] {
		const protocol = this.options.privateCallProtocol
		if (protocol?.privateCalls === 'supported' && !protocol.lifecycle) return engineCapability
		return protocol?.privateCalls ?? engineCapability
	}
	onIncomingCall(listener: (call: VoipCallPeerContext & { metadata?: Readonly<Record<string, unknown>> }) => void) {
		this.on('incoming-call', listener)
		return () => this.off('incoming-call', listener)
	}
	onCallStateChange(listener: (event: VoipCallStateChangeEvent) => void) {
		this.on('call-state-change', listener)
		return () => this.off('call-state-change', listener)
	}
	onCallError(listener: (event: VoipCallErrorEvent) => void) {
		this.on('call-error', listener)
		return () => this.off('call-error', listener)
	}
	onSignalingError(listener: (event: VoipCallErrorEvent) => void) {
		this.on('signaling-error', listener)
		return () => this.off('signaling-error', listener)
	}
	onAudioPlaybackFrame(listener: (event: VoipAudioPlaybackFrame) => void) {
		this.on('audio-playback-frame', listener)
		return () => this.off('audio-playback-frame', listener)
	}
	onPrivateCallRelayCandidates(listener: (event: PrivateCallRelayCandidatesEvent) => void) {
		this.on('private-call-relay-candidates', listener)
		return () => this.off('private-call-relay-candidates', listener)
	}
	async getReadinessReport(): Promise<VoipReadinessReport> {
		if (this.runtime?.getReadinessReport) {
			return this.applyEffectiveReadinessCapability(await this.runtime.getReadinessReport())
		}

		if (this.options.engineFactory) {
			return this.applyEffectiveReadinessCapability({
				state: this.runtime ? 'runtime-incompatible' : 'runtime-unavailable',
				stage: this.runtime ? 'engine_initialized' : 'created',
				backendVerified: false,
				details:
					'Injected backend does not provide a compatibility verifier; mock initialization is not production readiness.'
			})
		}

		return this.applyEffectiveReadinessCapability({
			state: 'runtime-unavailable',
			stage: 'created',
			backendVerified: false,
			capabilities: {
				signaling: 'unverified',
				privateCalls: 'unsupported',
				groupCalls: 'unsupported',
				media: 'unverified',
				audio: 'unsupported',
				relay: 'unsupported'
			},
			details:
				'The native Go engine process has not completed its HELLO handshake. The legacy WASM resources are not loaded as a fallback.'
		})
	}
	private applyEffectiveReadinessCapability(report: VoipReadinessReport): VoipReadinessReport {
		const engineCapabilities = this.getEngineCapabilities()
		const effectiveCapabilities = report.capabilities
			? { ...report.capabilities }
			: {
					signaling: 'unverified' as const,
					privateCalls: engineCapabilities.privateCalls,
					groupCalls: engineCapabilities.groupCalls,
					media: 'unverified' as const,
					audio: 'unverified' as const,
					relay: 'unverified' as const
				}

		effectiveCapabilities.privateCalls = this.getEffectivePrivateCallCapability(engineCapabilities.privateCalls)
		return { ...report, capabilities: effectiveCapabilities }
	}
	async connect() {
		if (this.connected) return
		if (this.connecting) return this.connecting
		this.connecting = this.connectOnce()
		try {
			await this.connecting
		} finally {
			this.connecting = undefined
		}
	}
	private get engine(): VoipEngineAdapter {
		if (!this.runtime) throw new Error('VoIP engine has not been initialized')
		return this.runtime
	}
	private createEngineCallbacks(): import('./types.js').VoipEngineCallbacks {
		return {
			onIncomingPrivateCall: event => {
				this.callController?.registerIncoming(event)
			},
			onError: event => {
				this.callController?.handleError(event)

				if (!event.callId) {
					this.active?.fail(event.error)
				}
			},
			onSignalingError: event => {
				this.safeEmit('signaling-error', event)
			},
			onAudioPlaybackFrame: event => this.handleAudioPlaybackFrame(event),
			onSignalingXmpp: message => {
				const sent = this.bridge?.onSignalingXmpp(message)
				this.options.callbacks?.onSignalingXmpp?.(message)
				return sent
			},
			onCallEvent: event => {
				this.options.logger?.('[VOIP CALL EVENT]', event)
				this.handleEngineCallEvent(event)
				this.options.callbacks?.onCallEvent?.(event)
			},
			onCallState: event => {
				this.callController?.handleCallState(event)

				if (this.active && event.callId === this.active.callId) {
					this.active.updateLifecycle(event.state, event.engineState, event.rawEvent)
				}
			},
			onTransportSend: data => {
				if (!this.relay) throw new Error('VoIP engine emitted transport data before a call transport was prepared')
				const sent = this.relay.send(data.data, data.ip, data.port)
				if (!sent) this.options.onRelayData?.(data)
				this.emit('relay-data', { ...data, sent })
			}
		}
	}
	private safeEmit(event: string, ...args: unknown[]) {
		try {
			this.emit(event, ...args)
		} catch (error) {
			this.options.logger?.(`VoIP ${event} listener failed`, error)
		}
	}
	private handleAudioPlaybackFrame(event: VoipAudioPlaybackFrame) {
		const call = this.callController?.getCall(event.callId)
		if (!call || (event.peerJid !== undefined && event.peerJid !== call.peerJid)) return
		this.safeEmit('audio-playback-frame', event)
	}
	private async connectOnce() {
		const callbacks = this.createEngineCallbacks()
		this.runtime = this.options.engineFactory
			? this.options.engineFactory(callbacks)
			: await import('./engine/native-go-engine-adapter.js').then(module =>
				module.createNativeGoEngineAdapter(this.options.nativeEngine, callbacks)
			)
		try {
			const privateCallProtocol = this.options.privateCallProtocol
			if (privateCallProtocol?.privateCalls === 'supported' && !privateCallProtocol.lifecycle) {
				throw new TypeError('A supported private-call protocol must provide a lifecycle implementation.')
			}

			const signalingController = privateCallProtocol?.signaling ?? this.engine.signaling

			const callController = new VoipCallController({
				lifecycle: privateCallProtocol?.lifecycle ?? this.engine.privateCall,
				signaling: signalingController,
				privateCalls: this.getEffectivePrivateCallCapability(),
				timeoutMs: this.callStateTimeoutMs,

				onIncomingCall: call => {
					this.safeEmit('incoming-call', {
						callId: call.callId,
						peerJid: call.peerJid,
						metadata: call.metadata
					})
				},

				onState: call => {
					this.safeEmit('call-state-change', call)
				},

				onError: event => {
					this.safeEmit('call-error', {
						callId: event.callId ?? '',
						peerJid: event.peerJid ?? '',
						error: event.error
					} satisfies VoipCallErrorEvent)
				}
			})

			this.callController = callController

			if (!signalingController && this.engine.lifecycleMode !== 'media-engine') {
				throw new Error('VoIP engine does not expose a WhatsApp signaling controller.')
			}

			this.bridge = signalingController
				? new SignalingBridge(
						this.socket,
						this.engine,
						callController,
						(message, error) => this.options.logger?.(message, error),
						this.options.relayDiagnostics === true,
						event => this.safeEmit('private-call-relay-candidates', event)
					)
				: undefined

			await this.engine.initialize()
			this.bridge?.start()
			if (this.engine.lifecycleMode === 'media-engine') {
				if (!this.engine.isInitialized()) throw new Error('Native VoIP media engine process is not ready')
			} else {
				const voipStack = this.engine.voipStack
				if (!voipStack) throw new Error('VoIP engine does not expose a legacy VoIP stack.')
				const me = this.socket.authState.creds.me
				const jid = String(me?.id ?? '')
				if (!jid) throw new Error('Authenticated socket is missing the account JID')
				voipStack.initVoipStack(jid, jid, String(me?.lid ?? ''))
				await voipStack.waitForVoipStackReady()
			}

			privateCallProtocol?.setSignalingSender?.(message => {
				if (!this.bridge) {
					return Promise.reject(new Error('Baileys signaling bridge is not initialized.'))
				}

				return this.bridge.onSignalingXmpp(message)
			})

			this.socket.ev.on('call', this.handleBaileysCalls)
			this.socket.ev.on('connection.update', this.handleConnectionUpdate)
			this.connected = true

		} catch (error) {
			this.bridge?.dispose()
			this.bridge = undefined

			this.callController?.dispose()
			this.callController = undefined

			await this.engine.shutdown()
			this.runtime = undefined
			throw error
		}
	}
	private readonly handleBaileysCalls = (calls: WACallEvent[]) => {
		// Raw signaling payloads may carry call/session secrets; only expose them as
		// an in-process event for an explicitly attached consumer, never log them.
		this.options.logger?.('Baileys call event received', { count: calls.length })
		for (const call of calls) {
			this.emit('baileys-call', call)
		}
	}
	private readonly handleConnectionUpdate = (update: { connection?: string }) => {
		if (update.connection === 'close') void this.disconnect()
	}
	private handleEngineCallEvent(event: { eventType?: number; eventDataJson?: string }) {
		this.emit('engine-event', event)
		// Relay negotiation metadata remains a transport-bridge concern.
		// Call lifecycle is delivered through the backend-independent onCallState callback.
		if (event.eventType === 156 && event.eventDataJson && this.relay) {
			try {
				this.relay.updateRelayList(JSON.parse(event.eventDataJson))
			} catch (error) {
				this.active?.fail(error instanceof Error ? error : new Error(String(error)))
			}
		}
	}
	private reserve(groupJid: string, callId: string, state: VoipCallLifecycleState) {
		if (globalOwner) throw new Error('A VoIP group call is already active in this process')
		const owner = Symbol(groupJid)
		globalOwner = owner
		this.owner = owner
		const groupCall = this.engine.groupCall
		if (!groupCall || this.engine.getCapabilities().groupCalls === 'unsupported') {
			if (globalOwner === owner) globalOwner = undefined
			this.owner = undefined
			throw new Error('Experimental group calls are not available for this engine')
		}

		this.relay =
			this.options.relayTransportFactory?.({
				onTransportMessage: (data, ip, port) => groupCall.handleTransportMessage?.(data, ip, port),
				onConnectionState: (state, ip, port) => this.emit('relay-state', { state, ip, port }),
				onError: error => {
					const failure = error instanceof Error ? error : new Error(String(error))
					this.options.logger?.('VoIP relay transport failed', failure)
					this.active?.fail(failure)
				}
			}) ??
			new RelayRtcTransport({
				onTransportMessage: (data, ip, port) => groupCall.handleTransportMessage?.(data, ip, port),
				onConnectionState: (state, ip, port) => this.emit('relay-state', { state, ip, port }),
				onError: error => {
					const failure = error instanceof Error ? error : new Error(String(error))
					this.options.logger?.('VoIP relay transport failed', failure)
					this.active?.fail(failure)
				}
			})
		const handle = new GroupCallHandle(
			callId,
			groupJid,
			state,
			this.callStateTimeoutMs,
			async () => {
				await groupCall.leaveGroupCall({ callId, groupJid })
			},
			muted => {
				void groupCall.setMuted({ callId, groupJid }, muted)
			}
		)
		this.active = handle
		handle.once('ended', () => {
			if (this.active === handle) this.active = undefined
			const relay = this.relay
			this.relay = undefined
			void relay?.closeAll()
			if (this.owner === owner) {
				this.owner = undefined
				if (globalOwner === owner) globalOwner = undefined
			}
		})
		return handle
	}
	async callGroup(groupJid: string, options: VoipCallOptions = {}) {
		this.assertReady()
		if (!groupJid.endsWith('@g.us')) throw new TypeError('callGroup requires a WhatsApp group JID')
		const callId = randomBytes(16).toString('hex').toUpperCase()
		const handle = this.reserve(groupJid, callId, 'calling')
		try {
			const metadata =
				(options.metadata as Awaited<ReturnType<typeof this.socket.groupMetadata>> | undefined) ??
				(await this.socket.groupMetadata(groupJid))
			const self = new Set(
				[this.socket.authState.creds.me?.id, this.socket.authState.creds.me?.lid].filter(Boolean).map(String)
			)
			const participants = options.participants?.length
				? options.participants
				: metadata.participants.map(p => p.id).filter(id => !self.has(id))
			if (!participants.length) throw new Error('No other group participants are available for the call')
			const pn: string[] = [],
				lid: string[] = [],
				devices: string[] = []
			for (const jid of participants) {
				const resolved = await this.bridge!.resolveGroupParticipant(jid)
				pn.push(...resolved.pnUserJids)
				lid.push(...resolved.lidUserJids)
				devices.push(...resolved.deviceJidsCsv)
			}

			const args: GroupCallOptions = {
				callId,
				groupJid,
				pnUserJids: [...new Set(pn)],
				lidUserJids: [...new Set(lid)],
				deviceJidsCsv: [...new Set(devices)]
			}
			if (this.active !== handle || handle.state === 'failed')
				throw new Error('Group call setup expired before the engine request was sent')
			this.engine.groupCall!.startGroupCall(args)
			return handle
		} catch (error) {
			handle.fail(error instanceof Error ? error : new Error(String(error)))
			throw error
		}
	}
	async joinGroupCall(invite: VoipCallInvite, options: VoipCallOptions = {}) {
		this.assertReady()
		if (
			!invite?.callId?.trim() ||
			!invite.callCreatorJid?.trim() ||
			!invite.groupJid?.endsWith('@g.us') ||
			!Array.isArray(invite.deviceJidsCsv) ||
			invite.deviceJidsCsv.length === 0
		)
			throw new TypeError(
				'joinGroupCall requires callId, callCreatorJid, groupJid, and participant device JIDs from a real invite'
			)
		const handle = this.reserve(invite.groupJid, invite.callId, 'accepting')
		try {
			const args: JoinGroupCallOptions = {
				callId: invite.callId,
				callCreatorJid: invite.callCreatorJid,
				initialPeerJid: invite.initialPeerJid ?? invite.callCreatorJid,
				pnUserJids: invite.pnUserJids ?? [],
				lidUserJids: invite.lidUserJids ?? [],
				deviceJidsCsv: invite.deviceJidsCsv,
				groupJid: invite.groupJid,
				isVideo: options.video ?? options.isVideo,
				joinAndAccept: true,
				chatName: invite.chatName
			}
			this.engine.groupCall!.joinOngoingCall(args)
			return handle
		} catch (error) {
			handle.fail(error instanceof Error ? error : new Error(String(error)))
			throw error
		}
	}
	async makeCall(peer: string, options: VoipPrivateCallOptions = {}): Promise<PrivateCallRecord> {
		this.assertReady()

		return this.requireCallController().makeCall(
			peer,
			options.metadata,
			options.timeoutMs
		)
	}
	async acceptCall(callId: string): Promise<void> {
		return this.requireCallController().acceptCall(callId)
	}

	async rejectCall(callId: string): Promise<void> {
		return this.requireCallController().rejectCall(callId)
	}
	submitCallAudio(callId: string, samples: Float32Array, sequence?: number): void {
		this.assertReady()
		if (!this.engine.media) throw new Error('The active engine does not expose a private-call media session.')
		this.engine.media.submitAudioFrame({
			callId,
			samples,
			sequence,
			format: {
				sampleFormat: 'f32-le',
				sampleRate: 16000,
				channels: 1,
				framesPerChunk: 960
			}
		})
	}
	pauseCall(callId: string): Promise<void> | void {
		this.assertReady()
		return this.engine.media?.pause?.(callId)
	}
	resumeCall(callId: string): Promise<void> | void {
		this.assertReady()
		return this.engine.media?.resume?.(callId)
	}
	skipCall(callId: string): Promise<void> | void {
		this.assertReady()
		return this.engine.media?.skip?.(callId)
	}
	async endCall(callId?: string): Promise<void> {
		if (callId !== undefined) {
			return this.requireCallController().endCall(callId)
		}

		// Preserve the legacy parameterless group-call behavior.
		if (this.active) await this.active.end()
	}
	async disconnect() {
		if (this.active) {
			try {
				await this.active.end()
			} catch {
				this.active.fail(new Error('Client disconnected'))
			}
		}

		this.callController?.dispose()
		this.callController = undefined

		if (this.connected) {
			this.socket.ev.off('call', this.handleBaileysCalls)
			this.socket.ev.off('connection.update', this.handleConnectionUpdate)
		}

		this.connected = false
		this.bridge?.dispose()
		this.bridge = undefined
		await this.relay?.closeAll()
		this.relay = undefined
		await this.runtime?.shutdown()
		this.runtime = undefined
	}
	private assertReady() {
		if (!this.connected || !this.runtime?.isInitialized()) {
			throw new Error('VoIP client is not connected or its engine is not initialized')
		}
	}
}

export const makeVoipCallClient = (socket: unknown, options: VoipCallClientOptions = {}) =>
	new VoipCallClient(socket, options)
