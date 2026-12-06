import { VoipCallStateMachine } from './engine/call-state-machine.js'
import type { VoipCallLifecycleState } from './types.js'

export type PrivateCallDirection = 'incoming' | 'outgoing'

export interface PrivateCallRecordInput {
	callId: string
	peerJid: string
	direction: PrivateCallDirection
	initialState: 'calling' | 'invite_received'
	metadata?: Readonly<Record<string, unknown>>
	timeoutMs?: number
}

export interface PrivateCallRecord {
	readonly callId: string
	readonly peerJid: string
	readonly direction: PrivateCallDirection
	readonly createdAt: number
	readonly metadata: Readonly<Record<string, unknown>>
	readonly state: VoipCallLifecycleState
}

export interface PrivateCallRegistryOptions {
	defaultTimeoutMs?: number
	onState?: (record: PrivateCallRecord) => void
	onTimeout?: (record: PrivateCallRecord) => void
	onCleanup?: (record: PrivateCallRecord, reason: 'ended' | 'failed') => void
}

interface ManagedCall {
	callId: string
	peerJid: string
	direction: PrivateCallDirection
	createdAt: number
	metadata: Readonly<Record<string, unknown>>
	lifecycle: VoipCallStateMachine
	timer?: NodeJS.Timeout
	cleaned: boolean
}

/** In-memory private-call lifecycle records; it does not start or transport calls. */
export class PrivateCallRegistry {
	private readonly calls = new Map<string, ManagedCall>()
	private readonly defaultTimeoutMs: number

	constructor(private readonly options: PrivateCallRegistryOptions = {}) {
		this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000
		if (!Number.isFinite(this.defaultTimeoutMs) || this.defaultTimeoutMs < 1) {
			throw new RangeError('defaultTimeoutMs must be positive')
		}
	}
	get size() {
		return this.calls.size
	}

	get(callId: string): PrivateCallRecord | undefined {
		const call = this.calls.get(callId)
		return call ? this.snapshot(call) : undefined
	}

	list(): PrivateCallRecord[] {
		return [...this.calls.values()].map(call => this.snapshot(call))
	}

	register(input: PrivateCallRecordInput): PrivateCallRecord {
		const callId = input.callId.trim()
		const peerJid = input.peerJid.trim()
		if (!callId || !peerJid) throw new TypeError('Private calls require a call ID and peer JID')
		if (this.calls.has(callId)) throw new Error(`Private call ${callId} is already registered`)

		const timeoutMs = input.timeoutMs ?? this.defaultTimeoutMs
		if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new RangeError('timeoutMs must be positive')

		const call: ManagedCall = {
			callId,
			peerJid,
			direction: input.direction,
			createdAt: Date.now(),
			metadata: { ...input.metadata },
			lifecycle: new VoipCallStateMachine(input.initialState),
			timer: setTimeout(() => {
				this.notify(() => this.options.onTimeout?.(this.snapshot(call)))
				this.finish(callId, 'failed')
			}, timeoutMs),
			cleaned: false
		}
		this.calls.set(callId, call)
		this.notifyState(call)
		return this.snapshot(call)
	}

	transition(callId: string, state: VoipCallLifecycleState, peerJid?: string): boolean {
		const call = this.calls.get(callId)
		if (!call || (peerJid !== undefined && peerJid !== call.peerJid)) return false
		const transition = call.lifecycle.transition(state)
		if (!transition.accepted) return false
		if (state === 'active') {
			clearTimeout(call.timer)
			call.timer = undefined
		}
		if (!transition.changed) return true
		if (state === 'ended' || state === 'failed') {
			this.finish(callId, state)
			return true
		}
		this.notifyState(call)
		return true
	}

	finish(callId: string, reason: 'ended' | 'failed' = 'ended'): boolean {
		const call = this.calls.get(callId)
		if (!call || call.cleaned) return false

		if (!call.lifecycle.isTerminal) {
			const transition = call.lifecycle.transition(reason)
			if (!transition.accepted) return false
		}

		clearTimeout(call.timer)
		call.timer = undefined
		call.cleaned = true
		this.calls.delete(callId)

		const record = this.snapshot(call)
		this.notify(() => this.options.onState?.(record))
		this.notify(() => this.options.onCleanup?.(record, reason))
		return true
	}

	dispose(): void {
		for (const callId of [...this.calls.keys()]) this.finish(callId, 'failed')
	}

	private snapshot(call: ManagedCall): PrivateCallRecord {
		return {
			callId: call.callId,
			peerJid: call.peerJid,
			direction: call.direction,
			createdAt: call.createdAt,
			metadata: call.metadata,
			state: call.lifecycle.state
		}
	}

	private notifyState(call: ManagedCall): void {
		const record = this.snapshot(call)
		this.notify(() => this.options.onState?.(record))
	}

	private notify(callback: () => void): void {
		try {
			callback()
		} catch {
			// Observers cannot prevent lifecycle bookkeeping or cleanup.
		}
	}
}
