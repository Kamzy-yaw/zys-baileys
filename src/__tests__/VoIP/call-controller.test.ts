import { jest } from '@jest/globals'
import { VoipCallController } from '../../VoIP/call-controller.js'
import type { PrivateCallRecord } from '../../VoIP/private-call-registry.js'
import type { VoipPrivateCallLifecycleCapability } from '../../VoIP/types.js'

const PEER_JID = '123@s.whatsapp.net'

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void
	let reject!: (reason?: unknown) => void
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

function createController(
	overrides: Partial<VoipPrivateCallLifecycleCapability> = {},
	timeoutMs = 10_000,
	registerIncoming = true
) {
	const onCleanup = jest.fn((call: PrivateCallRecord, reason: 'ended' | 'failed') => undefined)
	const lifecycle: VoipPrivateCallLifecycleCapability = {
		requestOutgoingPrivateCall: async () => undefined,
		acceptPrivateCall: async () => undefined,
		rejectPrivateCall: async () => undefined,
		endPrivateCall: async () => undefined,
		setPrivateCallMuted: async () => undefined,
		...overrides
	}
	const controller = new VoipCallController({
		privateCalls: 'supported',
		timeoutMs,
		lifecycle,
		onCleanup
	})
	if (registerIncoming) controller.registerIncoming({ callId: 'call-1', peerJid: PEER_JID })
	return { controller, onCleanup }
}

const cleanupsFor = (onCleanup: ReturnType<typeof createController>['onCleanup'], callId: string) =>
	onCleanup.mock.calls.filter(([call]) => call.callId === callId)

describe('VoipCallController operation races', () => {
	it('does not return an outgoing call that timed out while request was pending', async () => {
		jest.useFakeTimers()
		const request = deferred<void>()
		const { controller, onCleanup } = createController({
			requestOutgoingPrivateCall: () => request.promise
		}, 10_000, false)

		try {
			const result = controller.makeCall(PEER_JID, undefined, 25)
			const outgoing = controller.activeCalls[0]
			expect(outgoing).toBeDefined()
			jest.advanceTimersByTime(30)
			request.resolve(undefined)

			await expect(result).rejects.toThrow(/ended or timed out before the outgoing request completed/)
			expect(controller.getCall(outgoing!.callId)).toBeUndefined()
			expect(cleanupsFor(onCleanup, outgoing!.callId)).toHaveLength(1)
			expect(cleanupsFor(onCleanup, outgoing!.callId)[0]?.[1]).toBe('failed')
		} finally {
			controller.dispose()
			jest.useRealTimers()
		}
	})

	it('does not return an outgoing call after remote termination', async () => {
		const request = deferred<void>()
		const { controller, onCleanup } = createController({
			requestOutgoingPrivateCall: () => request.promise
		}, 10_000, false)
		const result = controller.makeCall(PEER_JID)
		const outgoing = controller.activeCalls[0]

		expect(outgoing).toBeDefined()
		expect(controller.handleCallState({ callId: outgoing!.callId, peerJid: PEER_JID, state: 'ended' })).toBe(true)
		request.resolve(undefined)
		await expect(result).rejects.toThrow(/ended or timed out before the outgoing request completed/)
		expect(controller.getCall(outgoing!.callId)).toBeUndefined()
		expect(cleanupsFor(onCleanup, outgoing!.callId)).toHaveLength(1)
		expect(cleanupsFor(onCleanup, outgoing!.callId)[0]?.[1]).toBe('ended')
	})

	it('does not complete accept after remote termination or overwrite the terminal state', async () => {
		const request = deferred<void>()
		const { controller, onCleanup } = createController({ acceptPrivateCall: () => request.promise })
		const result = controller.acceptCall('call-1')

		expect(controller.handleCallState({ callId: 'call-1', peerJid: PEER_JID, state: 'ended' })).toBe(true)
		request.resolve(undefined)
		await expect(result).rejects.toThrow(/ended or timed out before accept completed/)
		expect(controller.handleCallState({ callId: 'call-1', peerJid: PEER_JID, state: 'active' })).toBe(false)
		expect(controller.getCall('call-1')).toBeUndefined()
		expect(onCleanup).toHaveBeenCalledTimes(1)
		expect(onCleanup).toHaveBeenCalledWith(expect.objectContaining({ callId: 'call-1', state: 'ended' }), 'ended')
	})

	it('does not complete accept after timeout while accept is pending', async () => {
		jest.useFakeTimers()
		const request = deferred<void>()
		const { controller, onCleanup } = createController({ acceptPrivateCall: () => request.promise }, 25)
		const result = controller.acceptCall('call-1')

		try {
			jest.advanceTimersByTime(30)
			request.resolve(undefined)
			await expect(result).rejects.toThrow(/ended or timed out before accept completed/)
			expect(onCleanup).toHaveBeenCalledTimes(1)
			expect(onCleanup).toHaveBeenCalledWith(expect.objectContaining({ callId: 'call-1', state: 'failed' }), 'failed')
		} finally {
			controller.dispose()
			jest.useRealTimers()
		}
	})

	it('does not complete accept after disposal while accept is pending', async () => {
		const request = deferred<void>()
		const { controller, onCleanup } = createController({ acceptPrivateCall: () => request.promise })
		const result = controller.acceptCall('call-1')

		controller.dispose()
		request.resolve(undefined)
		await expect(result).rejects.toThrow(/controller has been disposed/)
		expect(onCleanup).toHaveBeenCalledTimes(1)
		expect(onCleanup).toHaveBeenCalledWith(expect.objectContaining({ callId: 'call-1', state: 'failed' }), 'failed')
	})

	it('does not complete reject after remote termination', async () => {
		const request = deferred<void>()
		const { controller, onCleanup } = createController({ rejectPrivateCall: () => request.promise })
		const result = controller.rejectCall('call-1')

		expect(controller.handleCallState({ callId: 'call-1', peerJid: PEER_JID, state: 'ended' })).toBe(true)
		request.resolve(undefined)
		await expect(result).rejects.toThrow(/ended or timed out before reject completed/)
		expect(controller.getCall('call-1')).toBeUndefined()
		expect(onCleanup).toHaveBeenCalledTimes(1)
		expect(onCleanup).toHaveBeenCalledWith(expect.objectContaining({ callId: 'call-1', state: 'ended' }), 'ended')
	})

	it('does not complete reject after timeout while reject is pending', async () => {
		jest.useFakeTimers()
		const request = deferred<void>()
		const { controller, onCleanup } = createController({ rejectPrivateCall: () => request.promise }, 25)
		const result = controller.rejectCall('call-1')

		try {
			jest.advanceTimersByTime(30)
			request.resolve(undefined)
			await expect(result).rejects.toThrow(/ended or timed out before reject completed/)
			expect(onCleanup).toHaveBeenCalledTimes(1)
			expect(onCleanup).toHaveBeenCalledWith(expect.objectContaining({ callId: 'call-1', state: 'failed' }), 'failed')
		} finally {
			controller.dispose()
			jest.useRealTimers()
		}
	})

	it('does not complete reject after disposal while reject is pending', async () => {
		const request = deferred<void>()
		const { controller, onCleanup } = createController({ rejectPrivateCall: () => request.promise })
		const result = controller.rejectCall('call-1')

		controller.dispose()
		request.resolve(undefined)
		await expect(result).rejects.toThrow(/controller has been disposed/)
		expect(onCleanup).toHaveBeenCalledTimes(1)
		expect(onCleanup).toHaveBeenCalledWith(expect.objectContaining({ callId: 'call-1', state: 'failed' }), 'failed')
	})

	it('cleans up a failed outgoing request exactly once', async () => {
		const { controller, onCleanup } = createController({
			requestOutgoingPrivateCall: async () => { throw new Error('offer send failed') }
		}, 10_000, false)

		await expect(controller.makeCall(PEER_JID)).rejects.toThrow('offer send failed')
		const failed = onCleanup.mock.calls[0]
		expect(failed?.[0].direction).toBe('outgoing')
		expect(failed?.[1]).toBe('failed')
		expect(onCleanup).toHaveBeenCalledTimes(1)
		controller.dispose()
	})

	it('resolves end when the remote ends during a pending request, ignoring its late failure', async () => {
		const request = deferred<void>()
		const { controller, onCleanup } = createController({ endPrivateCall: () => request.promise })
		const result = controller.endCall('call-1')

		expect(controller.handleCallState({ callId: 'call-1', peerJid: PEER_JID, state: 'ended' })).toBe(true)
		request.reject(new Error('late local termination failure'))
		await expect(result).resolves.toBeUndefined()
		expect(controller.getCall('call-1')).toBeUndefined()
		expect(onCleanup).toHaveBeenCalledTimes(1)
		expect(onCleanup).toHaveBeenCalledWith(expect.objectContaining({ callId: 'call-1', state: 'ended' }), 'ended')
	})

	it('does not send duplicate end requests for the same call', async () => {
		const request = deferred<void>()
		const endPrivateCall = jest.fn(() => request.promise)
		const { controller, onCleanup } = createController({ endPrivateCall })
		const first = controller.endCall('call-1')

		await expect(controller.endCall('call-1')).rejects.toThrow(/cannot be ended from state ending/)
		expect(endPrivateCall).toHaveBeenCalledTimes(1)
		expect(controller.handleCallState({ callId: 'call-1', peerJid: PEER_JID, state: 'ended' })).toBe(true)
		request.resolve(undefined)
		await expect(first).resolves.toBeUndefined()
		expect(onCleanup).toHaveBeenCalledTimes(1)
	})

	it('fails end when the call times out while the request is pending', async () => {
		jest.useFakeTimers()
		const request = deferred<void>()
		const { controller, onCleanup } = createController({ endPrivateCall: () => request.promise }, 25)
		const result = controller.endCall('call-1')

		try {
			jest.advanceTimersByTime(30)
			request.resolve(undefined)
			await expect(result).rejects.toThrow(/failed before termination completed/)
			expect(controller.getCall('call-1')).toBeUndefined()
			expect(onCleanup).toHaveBeenCalledTimes(1)
			expect(onCleanup).toHaveBeenCalledWith(expect.objectContaining({ callId: 'call-1', state: 'failed' }), 'failed')
		} finally {
			controller.dispose()
			jest.useRealTimers()
		}
	})

	it('fails end when the controller is disposed while the request is pending', async () => {
		const request = deferred<void>()
		const { controller, onCleanup } = createController({ endPrivateCall: () => request.promise })
		const result = controller.endCall('call-1')

		controller.dispose()
		request.resolve(undefined)
		await expect(result).rejects.toThrow(/failed before termination completed/)
		expect(controller.getCall('call-1')).toBeUndefined()
		expect(onCleanup).toHaveBeenCalledTimes(1)
		expect(onCleanup).toHaveBeenCalledWith(expect.objectContaining({ callId: 'call-1', state: 'failed' }), 'failed')
	})
})
