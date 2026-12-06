import type { VoipCallLifecycleState } from '../types.js'

export interface VoipCallStateTransition {
    previous: VoipCallLifecycleState
    current: VoipCallLifecycleState
    changed: boolean
    accepted: boolean
}

const TERMINAL_STATES = new Set<VoipCallLifecycleState>(['ended', 'failed'])

const ALLOWED_TRANSITIONS: Record<VoipCallLifecycleState, ReadonlySet<VoipCallLifecycleState>> = {
    calling: new Set(['invite_received', 'accepting', 'active', 'ending', 'ended', 'failed']),
    invite_received: new Set(['accepting', 'active', 'ending', 'ended', 'failed']),
    accepting: new Set(['active', 'ending', 'ended', 'failed']),
    active: new Set(['ending', 'ended', 'failed']),
    ending: new Set(['ended', 'failed']),
    ended: new Set(),
    failed: new Set()
}

/**
 * Backend-independent call lifecycle state machine.
 * It deliberately knows nothing about WhatsApp XML, WebRTC, codecs, or media.
 */
export class VoipCallStateMachine {
    private currentState: VoipCallLifecycleState

    constructor(initialState: VoipCallLifecycleState) {
        this.currentState = initialState
    }

    get state(): VoipCallLifecycleState {
        return this.currentState
    }

    get isTerminal(): boolean {
        return TERMINAL_STATES.has(this.currentState)
    }

    canTransition(nextState: VoipCallLifecycleState): boolean {
        return nextState === this.currentState || ALLOWED_TRANSITIONS[this.currentState].has(nextState)
    }

    transition(nextState: VoipCallLifecycleState): VoipCallStateTransition {
        const previous = this.currentState
        if (nextState === previous) {
            return { previous, current: this.currentState, changed: false, accepted: true }
        }

        if (!ALLOWED_TRANSITIONS[previous].has(nextState)) {
            return { previous, current: this.currentState, changed: false, accepted: false }
        }

        this.currentState = nextState
        return { previous, current: this.currentState, changed: true, accepted: true }
    }
}
