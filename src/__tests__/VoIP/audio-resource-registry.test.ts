import { jest } from '@jest/globals'
import { VoipAudioResourceRegistry } from '../../VoIP/audio-resource-registry.js'

describe('VoipAudioResourceRegistry (mock resource ownership)', () => {
	it('closes only the matching call resources and is idempotent', async () => {
		const registry = new VoipAudioResourceRegistry()
		const closeA = jest.fn<() => void>()
		const closeB = jest.fn<() => void>()
		registry.register({ callId: 'call-a', close: closeA })
		registry.register({ callId: 'call-b', close: closeB })

		await expect(registry.close('call-a')).resolves.toBe(true)
		await expect(registry.close('call-a')).resolves.toBe(false)
		expect(closeA).toHaveBeenCalledTimes(1)
		expect(closeB).not.toHaveBeenCalled()
		expect(registry.size).toBe(1)
		await registry.closeAll()
		expect(closeB).toHaveBeenCalledTimes(1)
		expect(registry.size).toBe(0)
	})

	it('removes ownership even if a resource close callback fails', async () => {
		const registry = new VoipAudioResourceRegistry()
		registry.register({ callId: 'call-a', close: () => { throw new Error('mock cleanup failure') } })
		await expect(registry.close('call-a')).rejects.toThrow('mock cleanup failure')
		expect(registry.size).toBe(0)
		await expect(registry.close('call-a')).resolves.toBe(false)
	})

	it('continues closing other call resources when one close fails', async () => {
		const registry = new VoipAudioResourceRegistry()
		const closeB = jest.fn<() => void>()
		registry.register({ callId: 'call-a', close: () => { throw new Error('mock cleanup failure') } })
		registry.register({ callId: 'call-b', close: closeB })
		await expect(registry.closeAll()).rejects.toThrow('One or more per-call audio resources failed to close')
		expect(closeB).toHaveBeenCalledTimes(1)
		expect(registry.size).toBe(0)
	})
})
