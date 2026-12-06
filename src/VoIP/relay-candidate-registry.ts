import type { Te2CandidateParseError, Te2RelayCandidate } from './relay-candidate-parser.js'

export interface PrivateCallRelayIdentity {
	readonly callId: string
	readonly callCreator: string
	readonly peerJid?: string
}

export type PrivateCallRelayCleanupReason = 'rejected' | 'terminated' | 'timeout' | 'failure' | 'disconnected'

export interface PrivateCallRelayState {
	readonly identity: PrivateCallRelayIdentity
	readonly candidates: readonly Te2RelayCandidate[]
	readonly errors: readonly {
		readonly relayIndex: number
		readonly te2Index: number
		readonly error: Te2CandidateParseError
	}[]
	readonly lifecycleStatus: 'offered' | 'accepted' | 'cleaned'
	readonly cleanupReason?: PrivateCallRelayCleanupReason
}

export interface PrivateCallRelayUpdate {
	readonly state: PrivateCallRelayState
	readonly candidates: readonly Te2RelayCandidate[]
	readonly errors: PrivateCallRelayState['errors']
	readonly changed: boolean
}

const sensitiveAttributeNames = new Set(['token', 'auth_token', 'key', 'hbh_key', 'call_key'])

const safeCandidate = (candidate: Te2RelayCandidate): Te2RelayCandidate => {
	const attributes = Object.fromEntries(
		Object.entries(candidate.attributes)
			.filter(([name]) => !sensitiveAttributeNames.has(name.toLowerCase()))
			.sort(([left], [right]) => left.localeCompare(right))
	)
	return Object.freeze({
		...candidate,
		attributes: Object.freeze(attributes)
	})
}

const candidateKey = (candidate: Te2RelayCandidate) => JSON.stringify(candidate)

const errorKey = (entry: PrivateCallRelayState['errors'][number]) =>
	`${entry.relayIndex}:${entry.te2Index}:${entry.error.code}:${entry.error.message}`

interface MutableRelayState {
	identity: PrivateCallRelayIdentity
	candidates: Map<string, Te2RelayCandidate>
	errors: Map<string, PrivateCallRelayState['errors'][number]>
	lifecycleStatus: 'offered' | 'accepted'
}

/** Tracks parsed, non-transport relay metadata for one private call ID. */
export class PrivateCallRelayRegistry {
	private readonly states = new Map<string, MutableRelayState>()

	get size() {
		return this.states.size
	}

	get(callId: string): PrivateCallRelayState | undefined {
		const state = this.states.get(callId)
		return state ? this.snapshot(state) : undefined
	}

	register(identity: PrivateCallRelayIdentity, lifecycleStatus: 'offered' | 'accepted' = 'offered'): boolean {
		const callId = identity.callId.trim()
		const callCreator = identity.callCreator.trim()
		if (!callId || !callCreator) return false

		const existing = this.states.get(callId)
		if (existing) {
			if (existing.identity.callCreator !== callCreator) return false
			if (lifecycleStatus === 'accepted') existing.lifecycleStatus = 'accepted'
			if (identity.peerJid && existing.identity.peerJid !== identity.peerJid) {
				existing.identity = Object.freeze({ ...existing.identity, peerJid: identity.peerJid })
			}

			return true
		}

		this.states.set(callId, {
			identity: Object.freeze({
				callId,
				callCreator,
				...(identity.peerJid ? { peerJid: identity.peerJid } : {})
			}),
			candidates: new Map(),
			errors: new Map(),
			lifecycleStatus
		})
		return true
	}

	markAccepted(callId: string): boolean {
		const state = this.states.get(callId)
		if (!state) return false
		state.lifecycleStatus = 'accepted'
		return true
	}

	record(
		identity: PrivateCallRelayIdentity,
		candidates: readonly Te2RelayCandidate[],
		errors: PrivateCallRelayState['errors'],
		lifecycleStatus: 'offered' | 'accepted' = 'offered'
	): PrivateCallRelayUpdate | undefined {
		if (!this.register(identity, lifecycleStatus)) return undefined
		const state = this.states.get(identity.callId.trim())
		if (!state) return undefined
		const addedCandidates: Te2RelayCandidate[] = []
		const addedErrors: PrivateCallRelayState['errors'][number][] = []

		for (const candidate of candidates) {
			const safe = safeCandidate(candidate)
			const key = candidateKey(safe)
			if (state.candidates.has(key)) continue
			state.candidates.set(key, safe)
			addedCandidates.push(safe)
		}

		for (const entry of errors) {
			const key = errorKey(entry)
			if (state.errors.has(key)) continue
			const safeError = Object.freeze({
				relayIndex: entry.relayIndex,
				te2Index: entry.te2Index,
				error: Object.freeze({ ...entry.error })
			})
			state.errors.set(key, safeError)
			addedErrors.push(safeError)
		}

		return Object.freeze({
			state: this.snapshot(state),
			candidates: Object.freeze(addedCandidates),
			errors: Object.freeze(addedErrors),
			changed: addedCandidates.length > 0 || addedErrors.length > 0
		})
	}

	cleanup(callId: string, reason: PrivateCallRelayCleanupReason): PrivateCallRelayState | undefined {
		const state = this.states.get(callId)
		if (!state) return undefined
		this.states.delete(callId)
		return Object.freeze({
			identity: state.identity,
			candidates: Object.freeze([]),
			errors: Object.freeze([]),
			lifecycleStatus: 'cleaned',
			cleanupReason: reason
		})
	}

	clear(reason: PrivateCallRelayCleanupReason = 'disconnected'): readonly PrivateCallRelayState[] {
		const cleaned = [...this.states.values()].map(state =>
			Object.freeze({
				identity: state.identity,
				candidates: Object.freeze([]),
				errors: Object.freeze([]),
				lifecycleStatus: 'cleaned' as const,
				cleanupReason: reason
			})
		)
		this.states.clear()
		return Object.freeze(cleaned)
	}

	private snapshot(state: MutableRelayState): PrivateCallRelayState {
		return Object.freeze({
			identity: state.identity,
			candidates: Object.freeze([...state.candidates.values()]),
			errors: Object.freeze([...state.errors.values()]),
			lifecycleStatus: state.lifecycleStatus
		})
	}
}
