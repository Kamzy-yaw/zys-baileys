import { EventEmitter } from 'node:events'
import { jest } from '@jest/globals'
import { makeVoipCallClient } from '../../VoIP/call-client.js'
import { RelayRtcTransport, type RelayTransportConfig } from '../../VoIP/relay-transport.js'
import { createWasmEngineAdapter } from '../../VoIP/engine/wasm-engine-adapter.js'
import type {
    VoipEngineAdapter,
    VoipEngineCallbacks,
    VoipOutboundSignalingMessage,
    VoipPrivateCallProtocolAdapter
} from '../../VoIP/types.js'

const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
const mockWorkerModules = `__d('WorkerBundleResource', [], function(g,r,i,a,mo,m) { m.exports = { createDedicatedWebWorker: () => null } }); __d('WorkerClient', [], function(g,r,i,a,mo,m) { m.exports = { init: () => undefined } }); __d('WorkerMessagePort', [], function(g,r,i,a,mo,m) { m.exports = { WorkerSyncedMessagePort: class {} } });`
const loader = `__d('WAWebVoipWebWasmLoader', [], function(g,r,i,a,mo,m){ m.exports = function(c){ if(c.wasmModule){ c.instantiateWasm({}, x => x); g.self.startWorker(c); return Promise.resolve(c) } return WebAssembly.instantiate(c.wasmBinary, {}).then(x => ({ wasmInstance:x.instance, StringList:class{push_back(){} delete(){}}, initVoipStack(){ g.WhatsAppVoipWasmCallbacks.onVoipReady() }, startVoipGroupCall(pn,lid,dev,id){ g.WhatsAppVoipWasmCallbacks.onCallEvent({eventType:156,eventDataJson:JSON.stringify({relay_tokens:['t'],relay_key:'k',relays:[{relay_id:1,relay_name:'fixture',token_id:0,addresses:[{protocol:0,ipv4:'127.0.0.1',port:47000}]}]})}); g.WhatsAppVoipWasmCallbacks.sendDataToRelay({data:new Uint8Array([9,8]),ip:'127.0.0.1',port:47000}); g.WhatsAppVoipWasmCallbacks.onCallEvent({eventType:16,eventDataJson:JSON.stringify({call_info:{call_id:id,call_state:6}})}) }, joinVoipOngoingCall(id){ g.WhatsAppVoipWasmCallbacks.onCallEvent({eventType:16,eventDataJson:JSON.stringify({call_info:{call_id:id,call_state:6}})}) }, endCall(){ g.WhatsAppVoipWasmCallbacks.onCallEvent({eventType:16,eventDataJson:JSON.stringify({call_info:{call_state:13}})}) }, setCallMute(){ return 0 } })) } })`

function socketFixture() {
    const ev = new EventEmitter()
    const ws = Object.assign(new EventEmitter(), { isOpen: true })
    const keys = { get: async () => undefined, set: async () => undefined }
    return {
        ev, ws,
        authState: { creds: { me: { id: '100@s.whatsapp.net', lid: '100@lid' } }, keys },
        signalRepository: { encryptMessage: jest.fn(), decryptMessage: jest.fn(), lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null, storeLIDPNMappings: async () => undefined } },
        assertSessions: async () => true,
        getUSyncDevices: async (jids: string[]) => [{ jid: `${jids[0]!.split('@')[0]}:0@s.whatsapp.net`, user: jids[0]!.split('@')[0], server: 's.whatsapp.net', device: 0 }],
        groupMetadata: async () => ({ subject: 'Test', participants: [{ id: '200@s.whatsapp.net' }] }),
        query: async () => undefined, waitForMessage: async () => undefined, sendNode: async () => undefined,
        generateMessageTag: () => 'tag', registerSocketEndHandler: jest.fn()
    }
}

const relayChannels: any[] = []
class FixturePeerConnection {
    channel = { readyState: 'connecting', binaryType: '', onopen: null as (() => void) | null, onclose: null as (() => void) | null, onerror: null as ((e: unknown) => void) | null, onmessage: null as ((e: { data: ArrayBuffer }) => void) | null, send: jest.fn(), close: jest.fn() }
    constructor() { relayChannels.push(this.channel) }
    createDataChannel() { return this.channel }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\na=setup:actpass\r\n' } }
    async setLocalDescription() { }
    async setRemoteDescription() { this.channel.readyState = 'open'; this.channel.onopen?.() }
    async getStats() { return new Map() }
    close() { }
}
const wasmOptions = { wasmBinary: wasm, loaderCode: loader, workerModulesCode: mockWorkerModules, loaderModuleName: 'WAWebVoipWebWasmLoader', initVoipStackMethodName: 'initVoipStack', pthreadResourceModuleName: 'WAWebVoipWebWasmWorkerResource', pthreadWorkerName: 'WAWebVoipWebWasmWorker', verifyBackend: () => ({ verified: true as const, scope: 'mock' as const, backendVersion: 'fixture-only', evidence: 'test loader contract', capabilities: { signaling: 'supported' as const, privateCalls: 'unsupported' as const, groupCalls: 'supported' as const, media: 'unsupported' as const, audio: 'unsupported' as const, relay: 'unsupported' as const } }), initVoipStackArgs: () => [], pthreadPoolSize: 1, wasmInitialMemoryPages: 256, wasmMaximumMemoryPages: 32768, readyTimeoutMs: 1000 }
const options = { ...wasmOptions, engineFactory: (callbacks: VoipEngineCallbacks) => createWasmEngineAdapter(wasmOptions, callbacks), relayTransportFactory: (config: RelayTransportConfig) => new RelayRtcTransport({ ...config, wrtc: { RTCPeerConnection: FixturePeerConnection } }) }
const mockCapabilityReport = () => ({ engine: 'mock', initialization: 'ready' as const, privateCalls: 'unsupported' as const, audioInput: 'unsupported' as const, audioOutput: 'unsupported' as const, groupCalls: 'unverified' as const, groupCallsExperimental: true as const, unverifiedOperations: ['mock-only'] })
const mockGroupCall = (leave: () => void = () => undefined) => ({ startGroupCall: jest.fn(), joinOngoingCall: jest.fn(), leaveGroupCall: jest.fn((): void => { leave() }), setMuted: jest.fn((): void => undefined), handleTransportMessage: jest.fn() })
const mockLegacyStack = (initVoipStack = jest.fn()) => ({ initVoipStack, waitForVoipStackReady: async () => undefined, isVoipStackReady: () => true })
const mockSignaling = () => ({
	handleSignalingOffer: jest.fn((): void => undefined),
	handleSignalingMessage: jest.fn((): void => undefined),
	handleSignalingAck: jest.fn((): void => undefined),
	handleSignalingReceipt: jest.fn((): void => undefined)
})
const mockEngine = (
    getCapabilities: VoipEngineAdapter['getCapabilities'] = mockCapabilityReport
): VoipEngineAdapter => ({
	initialize: async () => undefined,
	shutdown: async () => undefined,
	isInitialized: () => true,
	voipStack: mockLegacyStack(),
	getCapabilities,
	groupCall: mockGroupCall(),
	signaling: mockSignaling(),
	handleTransportMessage: () => undefined
})

const nativeHandshakeScript = `
let buffered = Buffer.alloc(0)
process.stdin.on('data', chunk => {
  buffered = Buffer.concat([buffered, chunk])
  while (buffered.length >= 20) {
    const payloadLength = buffered.readUInt32BE(16)
    if (buffered.length < 20 + payloadLength) return
    const requestId = buffered.readUInt32BE(8)
    const messageType = buffered.readUInt8(5)
    buffered = buffered.subarray(20 + payloadLength)
    if (messageType === 5) process.exit(0)
    if (messageType !== 1) continue
    const payload = Buffer.from(JSON.stringify({
      protocolVersion: 1,
      engineVersion: 'fixture',
      capabilities: ['ipc.v1', 'control.json'],
      maxPayloads: { control: 1048576, audio: 8192, binary: 1048576 }
    }))
    const header = Buffer.alloc(20)
    header.write('ZVIO', 0, 'ascii')
    header.writeUInt8(1, 4)
    header.writeUInt8(2, 5)
    header.writeUInt32BE(requestId, 8)
    header.writeUInt32BE(payload.length, 16)
    process.stdout.write(Buffer.concat([header, payload]))
  }
})
`

describe('call-enabled VoIP client', () => {
    beforeEach(() => { relayChannels.length = 0 })
    test('uses the native engine by default and does not fall back to supplied WASM resources', async () => {
        const client = makeVoipCallClient(socketFixture(), {
            ...options,
            engineFactory: undefined,
            nativeEngine: { binaryPath: 'missing-zysvoip-engine.exe' }
        })

        expect(client.getCapabilities().engine).toBe('go-native')
        await expect(client.connect()).rejects.toThrow()
        expect(client.getCapabilities().engine).toBe('go-native')
        await expect(client.getReadinessReport()).resolves.toMatchObject({
            state: 'runtime-unavailable',
            details: expect.stringContaining('not loaded as a fallback')
        })
    })

    test('initializes an injected mock backend without WASM but never reports production readiness', async () => {
        const engine = mockEngine()
        const client = makeVoipCallClient(socketFixture(), { engineFactory: () => engine })
        await client.connect()
        await expect(client.getReadinessReport()).resolves.toMatchObject({
            state: 'runtime-incompatible', backendVerified: false
        })
        await client.disconnect()
    })

    test('attaches an injected TypeScript signaling protocol to the default Go media backend', async () => {
        const socket = socketFixture()
        let resolveOffer!: (message: Record<string, unknown>) => void
        const offerReceived = new Promise<Record<string, unknown>>(resolve => { resolveOffer = resolve })
        const signaling = {
            handleSignalingOffer: (message: Record<string, unknown>) => resolveOffer(message),
            handleSignalingMessage: jest.fn((): void => undefined),
            handleSignalingAck: jest.fn((): void => undefined),
            handleSignalingReceipt: jest.fn((): void => undefined)
        }
        let sendSignaling: ((message: VoipOutboundSignalingMessage) => Promise<void>) | undefined
        const protocol: VoipPrivateCallProtocolAdapter = {
            privateCalls: 'unsupported',
            signaling,
            setSignalingSender: sender => { sendSignaling = sender }
        }
        const client = makeVoipCallClient(socket, {
            nativeEngine: {
                command: process.execPath,
                args: ['-e', nativeHandshakeScript]
            },
            privateCallProtocol: protocol
        })

        expect(client.getCapabilities().privateCalls).toBe('unsupported')
        await expect(client.getReadinessReport()).resolves.toMatchObject({
            state: 'runtime-unavailable',
            backendVerified: false,
            capabilities: { privateCalls: 'unsupported' }
        })
        await client.connect()
        expect(sendSignaling).toEqual(expect.any(Function))
        expect(client.getCapabilities().privateCalls).toBe('unsupported')

        socket.ev.emit('call.raw', {
            tag: 'call',
            attrs: { from: '200@s.whatsapp.net' },
            content: [{
                tag: 'offer',
                attrs: {
                    'call-id': 'native-backend-offer',
                    'call-creator': '200@s.whatsapp.net'
                }
            }]
        })

        await expect(offerReceived).resolves.toMatchObject({
            callId: 'native-backend-offer',
            peerJid: '200:0@s.whatsapp.net'
        })
        expect(client.getCall('native-backend-offer')).toMatchObject({
            state: 'invite_received',
            peerJid: '200:0@s.whatsapp.net'
        })
        await expect(client.rejectCall('native-backend-offer')).rejects.toThrow(
            /capability is unsupported/
        )
        await client.disconnect()
    })

    test('uses the engine private-call capability when no protocol override is supplied', async () => {
        const engine = mockEngine()
        const client = makeVoipCallClient(socketFixture(), { engineFactory: () => engine })

        expect(client.getCapabilities().privateCalls).toBe('unverified')
        await client.connect()
        expect(client.getCapabilities().privateCalls).toBe('unsupported')
        await client.disconnect()
    })

    test('an unsupported protocol overrides an engine that reports private calls supported', async () => {
        const engineCapabilities = { ...mockCapabilityReport(), privateCalls: 'supported' as const }
        const engine = mockEngine(() => engineCapabilities)
        const readinessCapabilities = {
            signaling: 'supported' as const,
            privateCalls: 'supported' as const,
            groupCalls: 'unsupported' as const,
            media: 'unverified' as const,
            audio: 'unsupported' as const,
            relay: 'unsupported' as const
        }
        engine.getReadinessReport = async () => ({
            state: 'runtime-incompatible',
            stage: 'engine_initialized',
            backendVerified: false,
            capabilities: readinessCapabilities
        })
        const client = makeVoipCallClient(socketFixture(), {
            engineFactory: () => engine,
            privateCallProtocol: {
                privateCalls: 'unsupported',
                signaling: mockSignaling()
            }
        })

        expect(client.getCapabilities().privateCalls).toBe('unsupported')
        await client.connect()
        expect(client.getCapabilities().privateCalls).toBe('unsupported')
        expect(engineCapabilities.privateCalls).toBe('supported')
        await expect(client.getReadinessReport()).resolves.toMatchObject({
            state: 'runtime-incompatible',
            backendVerified: false,
            capabilities: { privateCalls: 'unsupported' }
        })
        await expect(client.makeCall('200@s.whatsapp.net')).rejects.toThrow(/capability is unsupported/)
        await client.disconnect()
    })

    test('an unverified protocol capability takes precedence before and after connection', async () => {
        const engineCapabilities = mockCapabilityReport()
        const engine = mockEngine(() => engineCapabilities)
        const readinessCapabilities = {
            signaling: 'supported' as const,
            privateCalls: 'unsupported' as const,
            groupCalls: 'unsupported' as const,
            media: 'unverified' as const,
            audio: 'unsupported' as const,
            relay: 'unsupported' as const
        }
        const originalReadiness = {
            state: 'runtime-incompatible' as const,
            stage: 'engine_initialized',
            backendVerified: false,
            capabilities: readinessCapabilities,
            details: 'readiness fixture'
        }
        engine.getReadinessReport = async () => originalReadiness
        const client = makeVoipCallClient(socketFixture(), {
            engineFactory: () => engine,
            privateCallProtocol: {
                privateCalls: 'unverified',
                signaling: mockSignaling()
            }
        })

        expect(client.getCapabilities().privateCalls).toBe('unverified')
        await expect(client.getReadinessReport()).resolves.toMatchObject({
            state: 'runtime-unavailable',
            backendVerified: false,
            capabilities: { privateCalls: 'unverified' }
        })
        await client.connect()
        expect(client.getCapabilities()).toMatchObject({
            privateCalls: 'unverified',
            audioOutput: 'unsupported',
            groupCalls: 'unverified'
        })
        expect(engineCapabilities.privateCalls).toBe('unsupported')
        const readiness = await client.getReadinessReport()
        expect(readiness).toMatchObject({
            state: 'runtime-incompatible',
            stage: 'engine_initialized',
            backendVerified: false,
            details: 'readiness fixture',
            capabilities: {
                signaling: 'supported',
                privateCalls: 'unverified',
                groupCalls: 'unsupported',
                media: 'unverified',
                audio: 'unsupported',
                relay: 'unsupported'
            }
        })
        expect(readiness).not.toBe(originalReadiness)
        expect(readiness.capabilities).not.toBe(readinessCapabilities)
        expect(readinessCapabilities.privateCalls).toBe('unsupported')
        await client.disconnect()
    })

    test('a supported protocol with a lifecycle is reflected in public and readiness capabilities', async () => {
        const engine = mockEngine()
        const lifecycle = {
            requestOutgoingPrivateCall: jest.fn(),
            acceptPrivateCall: jest.fn(),
            rejectPrivateCall: jest.fn(),
            endPrivateCall: jest.fn(),
            setPrivateCallMuted: jest.fn()
        }
        const client = makeVoipCallClient(socketFixture(), {
            engineFactory: () => engine,
            privateCallProtocol: {
                privateCalls: 'supported',
                signaling: mockSignaling(),
                lifecycle
            }
        })

        expect(client.getCapabilities().privateCalls).toBe('supported')
        await client.connect()
        expect(client.getCapabilities().privateCalls).toBe('supported')
        await expect(client.getReadinessReport()).resolves.toMatchObject({
            state: 'runtime-incompatible',
            backendVerified: false,
            capabilities: { privateCalls: 'supported' }
        })
        await client.disconnect()
    })

    test('rejects a supported private-call declaration without a lifecycle implementation', async () => {
        const client = makeVoipCallClient(socketFixture(), {
            nativeEngine: {
                command: process.execPath,
                args: ['-e', nativeHandshakeScript]
            },
            privateCallProtocol: {
                privateCalls: 'supported',
                signaling: mockSignaling()
            }
        })

        await expect(client.connect()).rejects.toThrow(
            /must provide a lifecycle implementation/
        )
        expect(client.getCapabilities().privateCalls).not.toBe('supported')
    })

    test('does not write raw Baileys call payloads to the configured logger', async () => {
        const socket = socketFixture()
        const logger = jest.fn()
        const engine: VoipEngineAdapter = {
            initialize: async () => undefined,
            shutdown: async () => undefined,
            isInitialized: () => true,
            voipStack: mockLegacyStack(),
            getCapabilities: mockCapabilityReport,
            signaling: mockSignaling()
        }
        const client = makeVoipCallClient(socket, {
            logger,
            engineFactory: () => engine
        })
        const rawCall = { attrs: { callId: 'fixture-call', token: 'fixture-secret' } }
        const received = jest.fn()
        client.on('baileys-call', received)

        await client.connect()
        socket.ev.emit('call', [rawCall])

        expect(received).toHaveBeenCalledWith(rawCall)
        expect(logger).toHaveBeenCalledWith('Baileys call event received', { count: 1 })
        expect(logger).not.toHaveBeenCalledWith('[BAILEYS CALL]', rawCall)
        await client.disconnect()
    })

    test('starts a group call and only reports active from engine callback; ends on engine termination', async () => {
        const socket = socketFixture()
        const client = makeVoipCallClient(socket, options)
        await client.connect()
        const call = await client.callGroup('123@g.us')
        await call.waitForState('active')
        expect(call.state).toBe('active')
        expect(call.engineState).toBe(6)
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(relayChannels[0]?.send).toHaveBeenCalledWith(expect.any(ArrayBuffer))
        await call.end()
        expect(call.state).toBe('ended')
        await client.disconnect()
    })


    test('handles repeated engine failures without duplicate cleanup', async () => {
        let callbacks: VoipEngineCallbacks | undefined
        let callId = ''

        const engine: VoipEngineAdapter = {
            initialize: async () => undefined,
            shutdown: async () => undefined,
            isInitialized: () => true,
            voipStack: mockLegacyStack(),
            getCapabilities: mockCapabilityReport,
            groupCall: mockGroupCall(),
            signaling: mockSignaling(),
            handleTransportMessage: jest.fn()
        }

        const client = makeVoipCallClient(socketFixture(), {
            engineFactory: engineCallbacks => {
                callbacks = engineCallbacks
                return engine
            }
        })

        await client.connect()

        const call = await client.callGroup('123@g.us')
        callId = call.callId

        let endedCount = 0
        call.on('ended', () => endedCount++)

        callbacks?.onCallState?.({ callId, state: 'active' })
        await call.waitForState('active')

        callbacks?.onCallState?.({ callId, state: 'failed' })
        callbacks?.onCallState?.({ callId, state: 'failed' })
        callbacks?.onCallState?.({ callId, state: 'failed' })

        await call.waitForState('failed')

        // Allow asynchronous termination and cleanup to complete.
        await new Promise(resolve => setTimeout(resolve, 0))

        expect(engine.groupCall!.leaveGroupCall).toHaveBeenCalledTimes(1)
        expect(call.state).toBe('failed')
        expect(endedCount).toBe(1)
        expect(client.activeGroupCall).toBeUndefined()

        await client.disconnect()
    })


    test('validates join invite and keeps join distinct from a new group call', async () => {
        const client = makeVoipCallClient(socketFixture(), options)
        await client.connect()
        await expect(client.joinGroupCall({ callId: '', callCreatorJid: '', groupJid: '123@g.us' })).rejects.toThrow(/requires callId/)
        const call = await client.joinGroupCall({ callId: 'existing', callCreatorJid: '200@s.whatsapp.net', groupJid: '123@g.us', deviceJidsCsv: ['200:0@s.whatsapp.net'] })
        expect(call.callId).toBe('existing')
        await call.waitForState('active')
        await client.disconnect()
    })


    test('accepts an injected backend without requiring WASM configuration', async () => {
        const initVoipStack = jest.fn()
        const engine: VoipEngineAdapter = {
            initialize: async () => undefined,
            shutdown: async () => undefined,
            isInitialized: () => true,
            voipStack: mockLegacyStack(initVoipStack),
            getCapabilities: mockCapabilityReport,
            groupCall: mockGroupCall(),
            signaling: mockSignaling(),
            handleTransportMessage: jest.fn()
        }
        const client = makeVoipCallClient(socketFixture(), { engineFactory: () => engine })

        await client.connect()
        expect(initVoipStack).toHaveBeenCalledWith(
            '100@s.whatsapp.net',
            '100@s.whatsapp.net',
            '100@lid'
        )
        await client.disconnect()
    })

    test('forwards mock mute state to the selected group engine', async () => {
        const engine: VoipEngineAdapter = {
            initialize: async () => undefined,
            shutdown: async () => undefined,
            isInitialized: () => true,
            voipStack: mockLegacyStack(),
            getCapabilities: mockCapabilityReport,
            groupCall: mockGroupCall(),
            signaling: mockSignaling(),
            handleTransportMessage: jest.fn()
        }
        const client = makeVoipCallClient(socketFixture(), { engineFactory: () => engine })
        await client.connect()
        const call = await client.callGroup('123@g.us')

        call.mute(true)
        expect(engine.groupCall!.setMuted).toHaveBeenCalledWith({ callId: call.callId, groupJid: '123@g.us' }, true)
        await client.disconnect()
    })

    test('accepts normalized call lifecycle events from a non-WASM engine', async () => {
        let callbacks: VoipEngineCallbacks | undefined
        const engine: VoipEngineAdapter = {
            initialize: async () => undefined,
            shutdown: async () => undefined,
            isInitialized: () => true,
            voipStack: mockLegacyStack(),
            getCapabilities: mockCapabilityReport,
            groupCall: mockGroupCall(),
            signaling: mockSignaling(),
            handleTransportMessage: jest.fn()
        }
        const client = makeVoipCallClient(socketFixture(), {
            engineFactory: engineCallbacks => { callbacks = engineCallbacks; return engine }
        })

        await client.connect()
        const call = await client.callGroup('123@g.us')
        callbacks?.onCallState?.({ callId: call.callId, state: 'active' })
        await call.waitForState('active')
        expect(call.state).toBe('active')
        await client.disconnect()
    })


    test('does not call engine endCall more than once when termination callback is synchronous', async () => {
        let callbacks: VoipEngineCallbacks | undefined
        let callId = ''

        const engine: VoipEngineAdapter = {
            initialize: async () => undefined,
            shutdown: async () => undefined,
            isInitialized: () => true,
            voipStack: mockLegacyStack(),
            getCapabilities: mockCapabilityReport,
            groupCall: mockGroupCall(() => {
                callbacks?.onCallState?.({
                    callId,
                    state: 'ended'
                })
            }),
            signaling: mockSignaling(),
            handleTransportMessage: jest.fn()
        }

        const client = makeVoipCallClient(socketFixture(), {
            engineFactory: engineCallbacks => {
                callbacks = engineCallbacks
                return engine
            }
        })

        await client.connect()

        const call = await client.callGroup('123@g.us')
        callId = call.callId

        callbacks?.onCallState?.({
            callId,
            state: 'active'
        })

        await call.waitForState('active')
        await call.end()

        expect(engine.groupCall!.leaveGroupCall).toHaveBeenCalledTimes(1)
        expect(call.state).toBe('ended')

        await client.disconnect()
    })


    test('handles end and engine failure racing without duplicate termination', async () => {
        let callbacks: VoipEngineCallbacks | undefined
        let callId = ''

        const engine: VoipEngineAdapter = {
            initialize: async () => undefined,
            shutdown: async () => undefined,
            isInitialized: () => true,
            voipStack: mockLegacyStack(),
            getCapabilities: mockCapabilityReport,
            groupCall: mockGroupCall(() => {
                callbacks?.onCallState?.({
                    callId,
                    state: 'failed'
                })
            }),
            signaling: mockSignaling(),
            handleTransportMessage: jest.fn()
        }

        const client = makeVoipCallClient(socketFixture(), {
            engineFactory: engineCallbacks => {
                callbacks = engineCallbacks
                return engine
            }
        })

        await client.connect()

        const call = await client.callGroup('123@g.us')
        callId = call.callId

        let endedCount = 0
        call.on('ended', () => endedCount++)

        callbacks?.onCallState?.({
            callId,
            state: 'active'
        })

        await call.waitForState('active')

        const ending = call.end()

        // Simulate engine failure while local termination is starting.
        callbacks?.onCallState?.({
            callId,
            state: 'failed'
        })

        await ending

        expect(engine.groupCall!.leaveGroupCall).toHaveBeenCalledTimes(1)
        expect(call.state).toBe('failed')
        expect(endedCount).toBe(1)
        expect(client.activeGroupCall).toBeUndefined()

        await client.disconnect()
    })


    test('uses one socket and prevents concurrent global calls', async () => {
        const socket = socketFixture()
        const first = makeVoipCallClient(socket, options)
        await first.connect()
        const call = await first.callGroup('123@g.us')
        await call.waitForState('active')
        const second = makeVoipCallClient(socketFixture(), options)
        await second.connect()
        await expect(second.callGroup('456@g.us')).rejects.toThrow(/already active/)
        await first.disconnect()
        await second.disconnect()
    })
})
