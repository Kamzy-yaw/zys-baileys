import { describe, expect, it } from '@jest/globals'
import { VoipCallStateMachine } from '../../VoIP/engine/call-state-machine.js'

describe('VoipCallStateMachine', () => {
    it('allows the expected outgoing group-call lifecycle', () => {
        const machine = new VoipCallStateMachine('calling')

        expect(machine.transition('active')).toEqual({
            previous: 'calling',
            current: 'active',
            changed: true,
            accepted: true
        })
        expect(machine.transition('ending').accepted).toBe(true)
        expect(machine.transition('ended').accepted).toBe(true)
        expect(machine.state).toBe('ended')
        expect(machine.isTerminal).toBe(true)
    })

    it('allows an incoming/joining call to become active', () => {
        const machine = new VoipCallStateMachine('accepting')

        expect(machine.canTransition('active')).toBe(true)
        expect(machine.transition('active').changed).toBe(true)
    })

    it('rejects stale state regressions without changing the current state', () => {
        const machine = new VoipCallStateMachine('active')

        expect(machine.transition('accepting')).toEqual({
            previous: 'active',
            current: 'active',
            changed: false,
            accepted: false
        })
        expect(machine.state).toBe('active')
    })

    it('keeps terminal states immutable', () => {
        const machine = new VoipCallStateMachine('failed')

        expect(machine.transition('active').accepted).toBe(false)
        expect(machine.transition('ended').accepted).toBe(false)
        expect(machine.state).toBe('failed')
    })

    it('treats duplicate notifications as accepted no-op transitions', () => {
        const machine = new VoipCallStateMachine('active')

        expect(machine.transition('active')).toEqual({
            previous: 'active',
            current: 'active',
            changed: false,
            accepted: true
        })
    })
})
