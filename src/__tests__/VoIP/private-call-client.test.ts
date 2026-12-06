import { EventEmitter } from 'node:events'
import { jest } from '@jest/globals'
import { makeVoipCallClient } from '../../VoIP/call-client.js'
import type { VoipEngineAdapter, VoipEngineCallbacks, VoipCallPeerContext, VoipAudioPlaybackFrame } from '../../VoIP/types.js'

const socketFixture = () => {
	const ev = new EventEmitter()
	const keys = { get: async () => undefined, set: async () => undefined }
	return {
		ev,
		ws: Object.assign(new EventEmitter(), { isOpen: true }),
		authState: { creds: { me: { id: '100@s.whatsapp.net', lid: '100@lid' } }, keys },
		signalRepository: { encryptMessage: jest.fn(), decryptMessage: jest.fn(), lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null, storeLIDPNMappings: async () => undefined } },
		assertSessions: async () => true,
		getUSyncDevices: async () => [],
		groupMetadata: async () => ({ subject: 'unused', participants: [] }),
		query: async () => undefined,
		waitForMessage: async () => undefined,
		sendNode: async () => undefined,
		generateMessageTag: () => 'tag',
		registerSocketEndHandler: jest.fn()
	}
}

const supportedPrivateCapabilities = () => ({
	engine: 'mock-private-only', initialization: 'ready' as const,
	privateCalls: 'supported' as const,
	audioInput: 'unsupported' as const,
	audioOutput: 'unsupported' as const,
	groupCalls: 'unsupported' as const,
	groupCallsExperimental: true as const,
	unverifiedOperations: ['mock-only; no real calls or audio verified']
})

function privateOnlyEngine(capture: { callbacks?: VoipEngineCallbacks } = {}) {
	const privateCall = {
		requestOutgoingPrivateCall: jest.fn((_context: VoipCallPeerContext): void => undefined),
		acceptPrivateCall: jest.fn((_context: VoipCallPeerContext): void => undefined),
		rejectPrivateCall: jest.fn((_context: VoipCallPeerContext): void => undefined),
		endPrivateCall: jest.fn((_context: VoipCallPeerContext): void => undefined),
		setPrivateCallMuted: jest.fn((_context: VoipCallPeerContext, _muted: boolean): void => undefined)
	}
	const engine: VoipEngineAdapter = {
		initialize: async () => undefined,
		shutdown: async () => undefined,
		isInitialized: () => true,
		voipStack: {
			initVoipStack: () => undefined,
			waitForVoipStackReady: async () => undefined,
			isVoipStackReady: () => true
		},
		getCapabilities: supportedPrivateCapabilities,
		privateCall,
		signaling: {
			handleSignalingOffer: () => undefined,
			handleSignalingMessage: () => undefined,
			handleSignalingAck: () => undefined,
			handleSignalingReceipt: () => undefined
		}
	}
	return { engine, privateCall, callbacks: capture }
}

const clientWithEngine = async (engine: VoipEngineAdapter, capture: { callbacks?: VoipEngineCallbacks }, timeoutMs = 500) => {
	const client = makeVoipCallClient(socketFixture(), {
		callStateTimeoutMs: timeoutMs,
		engineFactory: callbacks => { capture.callbacks = callbacks; return engine }
	})
	await client.connect()
	return client
}

describe('private-call core contract (mock-only; no real VoIP or audio)', () => {
	it('initializes a private-only engine without group-call methods', async () => {
		const capture: { callbacks?: VoipEngineCallbacks } = {}
		const { engine } = privateOnlyEngine(capture)
		const client = await clientWithEngine(engine, capture)
		expect(client.getCapabilities()).toMatchObject({ engine: 'mock-private-only', privateCalls: 'supported', groupCalls: 'unsupported', groupCallsExperimental: true })
		await expect(client.callGroup('123@g.us')).rejects.toThrow(/not available/)
		await client.disconnect()
	})

	it('does not infer private support from method presence when capability is unverified', async () => {
		const capture: { callbacks?: VoipEngineCallbacks } = {}
		const { engine } = privateOnlyEngine(capture)
		engine.getCapabilities = () => ({ ...supportedPrivateCapabilities(), privateCalls: 'unverified' })
		const client = await clientWithEngine(engine, capture)
		await expect(client.makeCall('201@s.whatsapp.net')).rejects.toThrow(/capability is unverified/)
		expect(client.activePrivateCalls).toHaveLength(0)
		await client.disconnect()
	})

	it('runs an outgoing call through isolated call-scoped operations', async () => {
		const capture: { callbacks?: VoipEngineCallbacks } = {}
		const { engine, privateCall } = privateOnlyEngine(capture)
		const client = await clientWithEngine(engine, capture)
		const call = await client.makeCall('200@s.whatsapp.net', { metadata: { source: 'mock-test' } })
		expect(privateCall.requestOutgoingPrivateCall).toHaveBeenCalledWith({ callId: call.callId, peerJid: '200@s.whatsapp.net' })
		expect(call).toMatchObject({ direction: 'outgoing', state: 'calling', metadata: { source: 'mock-test' } })
		capture.callbacks?.onCallState?.({ callId: call.callId, peerJid: call.peerJid, state: 'active' })
		expect(client.activePrivateCalls[0]?.state).toBe('active')
		capture.callbacks?.onCallState?.({ callId: call.callId, peerJid: call.peerJid, state: 'ended' })
		expect(client.activePrivateCalls).toHaveLength(0)
		await client.disconnect()
	})

	it('registers duplicate incoming events once and accepts or rejects by call ID', async () => {
		const capture: { callbacks?: VoipEngineCallbacks } = {}
		const { engine, privateCall } = privateOnlyEngine(capture)
		const client = await clientWithEngine(engine, capture)
		const incoming = jest.fn()
		client.onIncomingCall(incoming)
		capture.callbacks?.onIncomingPrivateCall?.({ callId: 'incoming-1', peerJid: '201@lid', metadata: { route: 'lid/device' } })
		capture.callbacks?.onIncomingPrivateCall?.({ callId: 'incoming-1', peerJid: '201@lid', metadata: { route: 'lid/device' } })
		expect(incoming).toHaveBeenCalledTimes(1)
		expect(incoming).toHaveBeenCalledWith(expect.objectContaining({ callId: 'incoming-1', peerJid: '201@lid' }))
		expect(client.getCall('incoming-1')).toMatchObject({ callId: 'incoming-1', peerJid: '201@lid', direction: 'incoming', state: 'invite_received' })
		expect(client.getCall('missing')).toBeUndefined()
		await client.acceptCall('incoming-1')
		expect(client.getCall('incoming-1')?.state).toBe('accepting')
		expect(privateCall.acceptPrivateCall).toHaveBeenCalledWith({ callId: 'incoming-1', peerJid: '201@lid' })

		capture.callbacks?.onIncomingPrivateCall?.({ callId: 'incoming-2', peerJid: '202@s.whatsapp.net' })
		await client.rejectCall('incoming-2')
		expect(privateCall.rejectPrivateCall).toHaveBeenCalledWith({ callId: 'incoming-2', peerJid: '202@s.whatsapp.net' })
		expect(client.activePrivateCalls.map(call => call.callId)).toEqual(['incoming-1'])
		capture.callbacks?.onCallState?.({ callId: 'incoming-1', peerJid: '201@lid', state: 'ended' })
		expect(client.getCall('incoming-1')).toBeUndefined()
		await client.disconnect()
	})

	it('targets explicit termination to one private call and keeps no-argument endCall group-only', async () => {
		const capture: { callbacks?: VoipEngineCallbacks } = {}
		const { engine, privateCall } = privateOnlyEngine(capture)
		const client = await clientWithEngine(engine, capture)
		const first = await client.makeCall('210@s.whatsapp.net')
		const second = await client.makeCall('220@s.whatsapp.net')
		await client.endCall()
		expect(privateCall.endPrivateCall).not.toHaveBeenCalled()
		expect(client.activePrivateCalls.map(call => call.callId)).toEqual([first.callId, second.callId])
		await client.endCall(first.callId)
		expect(privateCall.endPrivateCall).toHaveBeenCalledWith({ callId: first.callId, peerJid: first.peerJid })
		expect(client.activePrivateCalls.map(call => call.callId)).toEqual([second.callId])
		await expect(client.endCall('unknown')).rejects.toThrow(/Unknown private call ID/)
		await client.disconnect()
	})

	it('isolates concurrent peers, ignores duplicate states, and rejects invalid transitions', async () => {
		const capture: { callbacks?: VoipEngineCallbacks } = {}
		const { engine } = privateOnlyEngine(capture)
		const client = await clientWithEngine(engine, capture)
		const first = await client.makeCall('301@s.whatsapp.net')
		const second = await client.makeCall('302@lid')
		const changes: Array<{ callId: string; peerJid: string; state: string }> = []
		client.onCallStateChange(event => changes.push(event))
		capture.callbacks?.onCallState?.({ callId: first.callId, peerJid: 'wrong@s.whatsapp.net', state: 'active' })
		capture.callbacks?.onCallState?.({ callId: first.callId, peerJid: 'wrong@s.whatsapp.net', state: 'ended' })
		capture.callbacks?.onCallState?.({ callId: first.callId, peerJid: first.peerJid, state: 'active' })
		capture.callbacks?.onCallState?.({ callId: first.callId, peerJid: first.peerJid, state: 'active' })
		capture.callbacks?.onCallState?.({ callId: first.callId, peerJid: first.peerJid, state: 'invite_received' })
		expect(client.activePrivateCalls.find(call => call.callId === first.callId)?.state).toBe('active')
		expect(changes.filter(event => event.callId === first.callId && event.state === 'active')).toHaveLength(1)
		capture.callbacks?.onCallState?.({ callId: second.callId, peerJid: second.peerJid, state: 'active' })
		expect(client.activePrivateCalls.find(call => call.callId === first.callId)?.peerJid).toBe(first.peerJid)
		expect(client.activePrivateCalls.find(call => call.callId === second.callId)?.state).toBe('active')
		await client.disconnect()
	})

	it('times out only the selected call and reports cleanup once', async () => {
		const capture: { callbacks?: VoipEngineCallbacks } = {}
		const { engine } = privateOnlyEngine(capture)
		const client = await clientWithEngine(engine, capture, 500)
		const errors: string[] = []
		client.onCallError(event => errors.push(event.callId ?? ''))
		const short = await client.makeCall('401@s.whatsapp.net', { timeoutMs: 15 })
		const long = await client.makeCall('402@s.whatsapp.net', { timeoutMs: 500 })
		await new Promise(resolve => setTimeout(resolve, 40))
		expect(errors).toEqual([short.callId])
		expect(client.activePrivateCalls.map(call => call.callId)).toEqual([long.callId])
		await client.disconnect()
	})

	it('forwards playback frames with call and peer metadata', async () => {
		const capture: { callbacks?: VoipEngineCallbacks } = {}
		const { engine } = privateOnlyEngine(capture)
		const client = await clientWithEngine(engine, capture)
		const received = jest.fn<(event: VoipAudioPlaybackFrame) => void>()
		client.onAudioPlaybackFrame(received)
		const call = await client.makeCall('501@lid')
		const frame: VoipAudioPlaybackFrame = { callId: call.callId, peerJid: call.peerJid, samples: new Float32Array([0.1]), format: { sampleFormat: 'f32-le', sampleRate: 48000, channels: 1, framesPerChunk: 1 } }
		capture.callbacks?.onAudioPlaybackFrame?.(frame)
		expect(received).toHaveBeenCalledWith(frame)
		capture.callbacks?.onAudioPlaybackFrame?.({ ...frame, peerJid: 'wrong@lid' })
		expect(received).toHaveBeenCalledTimes(1)
		await client.disconnect()
	})

	it('cleans up records when an engine callback listener throws', async () => {
		const capture: { callbacks?: VoipEngineCallbacks } = {}
		const { engine } = privateOnlyEngine(capture)
		const client = await clientWithEngine(engine, capture)
		const call = await client.makeCall('601@s.whatsapp.net')
		client.onCallStateChange(() => { throw new Error('observer error') })
		capture.callbacks?.onCallState?.({ callId: call.callId, peerJid: call.peerJid, state: 'ended' })
		expect(client.activePrivateCalls).toHaveLength(0)
		await client.disconnect()
	})

	it('propagates engine errors and cleans only the matching private call', async () => {
		const capture: { callbacks?: VoipEngineCallbacks } = {}
		const { engine } = privateOnlyEngine(capture)
		const client = await clientWithEngine(engine, capture)
		const first = await client.makeCall('701@s.whatsapp.net')
		const second = await client.makeCall('702@s.whatsapp.net')
		const errors = jest.fn()
		client.onCallError(errors)
		capture.callbacks?.onError?.({ callId: first.callId, peerJid: first.peerJid, error: new Error('mock engine failure') })
		expect(errors).toHaveBeenCalledWith(expect.objectContaining({ callId: first.callId, peerJid: first.peerJid, error: expect.any(Error) }))
		expect(client.activePrivateCalls.map(call => call.callId)).toEqual([second.callId])
		await client.disconnect()
	})
})
