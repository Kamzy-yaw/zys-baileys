import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { makeVoipCallClient } from '../../VoIP/call-client.js'
import { createWasmEngineAdapter } from '../../VoIP/engine/wasm-engine-adapter.js'
import type {
	VoipCallPeerContext,
	VoipEngineAdapter,
	VoipEngineCallbacks,
	VoipPrivateCallLifecycleCapability,
	VoipPrivateCallProtocolAdapter
} from '../../VoIP/types.js'
import { WasmRuntime } from '../../VoIP/wasm-runtime.js'

const VALID_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])

const WORKER_MODULES = `
__d('WorkerBundleResource', [], function(g,r,i,a,mo,m) { m.exports = { createDedicatedWebWorker: () => null } })
__d('WorkerClient', [], function(g,r,i,a,mo,m) { m.exports = { init: () => undefined } })
__d('WorkerMessagePort', [], function(g,r,i,a,mo,m) { m.exports = { WorkerSyncedMessagePort: class {} } })
`

const LOADER = `
__d('WAWebVoipWebWasmLoader', [], function(global, require, importDefault, importAll, moduleObject, module) {
	module.exports = function(config) {
		if (config.wasmModule) {
			config.instantiateWasm({}, instance => instance)
			global.self.startWorker(config)
			return Promise.resolve(config)
		}
		return WebAssembly.instantiate(config.wasmBinary, {}).then(result => ({
			wasmInstance: result.instance,
			initVoipStack() { global.WhatsAppVoipWasmCallbacks.onVoipReady() },
			acceptCall() { global.WhatsAppVoipWasmCallbacks.onCallEvent({ eventType: 91 }) },
			endCall() { global.WhatsAppVoipWasmCallbacks.onCallEvent({ eventType: 92 }) },
			setCallMute() { global.WhatsAppVoipWasmCallbacks.onCallEvent({ eventType: 93 }) }
		}))
	}
})
`

describe('WASM private-call lifecycle capability', () => {
	it('keeps private calls unverified and lists the unresolved runtime contract', () => {
		const adapter = createWasmEngineAdapter()

		expect(adapter.getCapabilities()).toMatchObject({
			engine: 'wasm',
			privateCalls: 'unverified',
			unverifiedOperations: expect.arrayContaining([
				'private incoming acceptance method sequence',
				'private incoming rejection reason mapping',
				'private termination and mute semantics'
			])
		})
	})

	it('does not route private-call support through group-call runtime methods', async () => {
		const onCallEvent = jest.fn()
		const runtime = new WasmRuntime({
			wasmBinary: VALID_WASM,
			loaderCode: LOADER,
			workerModulesCode: WORKER_MODULES,
			loaderModuleName: 'WAWebVoipWebWasmLoader',
			initVoipStackMethodName: 'initVoipStack',
			pthreadResourceModuleName: 'WAWebVoipWebWasmWorkerResource',
			pthreadWorkerName: 'WAWebVoipWebWasmWorker',
			verifyBackend: () => ({
				verified: true,
				scope: 'mock',
				backendVersion: 'fixture-only',
				evidence: 'isolated capability guard fixture',
				capabilities: {
					signaling: 'supported',
					privateCalls: 'supported',
					groupCalls: 'unsupported',
					media: 'unsupported',
					audio: 'unsupported',
					relay: 'unsupported'
				}
			}),
			initVoipStackArgs: () => [],
			pthreadPoolSize: 1,
			wasmInitialMemoryPages: 256,
			wasmMaximumMemoryPages: 32768,
			readyTimeoutMs: 1000,
			callbacks: { onCallEvent }
		})

		await runtime.initialize()
		runtime.initVoipStack('self@s.whatsapp.net', 'me@s.whatsapp.net', '')
		await runtime.waitForVoipStackReady()

		expect(() => runtime.acceptCall()).toThrow('Group call accept is unsupported by this backend')
		expect(() => runtime.endCall()).toThrow('Group call end is unsupported by this backend')
		expect(() => runtime.setMute(true)).toThrow('Group call mute is unsupported by this backend')
		expect(onCallEvent).not.toHaveBeenCalled()

		await runtime.shutdown()
	})

	it('registers a private offer before runtime callback and accepts it once', async () => {
		const eventEmitter = new EventEmitter()
		const socket = {
			ev: eventEmitter,
			ws: Object.assign(new EventEmitter(), { isOpen: true }),
			authState: {
				creds: { me: { id: '100@s.whatsapp.net', lid: '100@lid' } },
				keys: { get: async () => undefined, set: async () => undefined }
			},
			signalRepository: {
				encryptMessage: jest.fn(),
				decryptMessage: jest.fn(),
				lidMapping: {
					getLIDForPN: async () => null,
					getPNForLID: async () => null,
					storeLIDPNMappings: async () => undefined
				}
			},
			assertSessions: async () => true,
			getUSyncDevices: async () => [],
			groupMetadata: async () => ({ subject: 'unused', participants: [] }),
			query: async () => undefined,
			waitForMessage: async () => undefined,
			sendNode: async () => undefined,
			generateMessageTag: () => 'tag',
			registerSocketEndHandler: jest.fn()
		}
		const acceptPrivateCall = jest.fn<VoipPrivateCallLifecycleCapability['acceptPrivateCall']>()
		const privateCall: VoipPrivateCallLifecycleCapability = {
			requestOutgoingPrivateCall: () => undefined,
			acceptPrivateCall,
			rejectPrivateCall: () => undefined,
			endPrivateCall: () => undefined,
			setPrivateCallMuted: () => undefined
		}
		let engineCallbacks: VoipEngineCallbacks | undefined
		const engine: VoipEngineAdapter = {
			initialize: async () => undefined,
			shutdown: async () => undefined,
			isInitialized: () => true,
			voipStack: {
				initVoipStack: () => undefined,
				waitForVoipStackReady: async () => undefined,
				isVoipStackReady: () => true
			},
			privateCall,
			getCapabilities: () => ({
				engine: 'mock-wasm-lifecycle',
				initialization: 'ready',
				privateCalls: 'supported',
				audioInput: 'unsupported',
				audioOutput: 'unsupported',
				groupCalls: 'unsupported',
				groupCallsExperimental: true,
				unverifiedOperations: ['mock-only']
			})
		}
		let resolveOffer!: () => void
		const offerHandled = new Promise<void>(resolve => {
			resolveOffer = resolve
		})
		const signaling: VoipPrivateCallProtocolAdapter['signaling'] = {
			handleSignalingOffer: message => {
				expect(client.getCall(message.callId)).toMatchObject({
					callId: message.callId,
					peerJid: message.peerJid,
					state: 'invite_received'
				})
				engineCallbacks?.onIncomingPrivateCall?.({
					callId: message.callId,
					peerJid: message.peerJid
				})
				resolveOffer()
			},
			handleSignalingMessage: () => undefined,
			handleSignalingAck: () => undefined,
			handleSignalingReceipt: () => undefined
		}
		const protocol: VoipPrivateCallProtocolAdapter = {
			privateCalls: 'supported',
			lifecycle: privateCall,
			signaling
		}
		const client = makeVoipCallClient(socket, {
			callStateTimeoutMs: 500,
			engineFactory: callbacks => {
				engineCallbacks = callbacks
				return engine
			},
			privateCallProtocol: protocol
		})
		await client.connect()

		const incoming = jest.fn()
		client.onIncomingCall(incoming)
		eventEmitter.emit('call.raw', {
			tag: 'call',
			attrs: { from: '201@s.whatsapp.net' },
			content: [
				{
					tag: 'offer',
					attrs: {
						'call-id': 'signaled-incoming-1',
						'call-creator': '201@s.whatsapp.net'
					}
				}
			]
		})

		await offerHandled
		expect(incoming).toHaveBeenCalledTimes(1)
		expect(client.activePrivateCalls).toMatchObject([
			{
				callId: 'signaled-incoming-1',
				peerJid: '201:0@s.whatsapp.net',
				direction: 'incoming',
				state: 'invite_received'
			}
		])
		await client.acceptCall('signaled-incoming-1')
		expect(acceptPrivateCall).toHaveBeenCalledWith({
			callId: 'signaled-incoming-1',
			peerJid: '201:0@s.whatsapp.net'
		} satisfies VoipCallPeerContext)
		await client.disconnect()
	})
})
