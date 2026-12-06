import { EventEmitter } from 'node:events'
import { jest } from '@jest/globals'
import { proto } from '../../../WAProto/index.js'
import type { AuthenticationState, SignalRepositoryWithLIDStore } from '../../Types'
import type { WACallEvent } from '../../Types/Call'
import { encodeWAMessage, unpadRandomMax16 } from '../../Utils/generics.js'
import { decodeBinaryNode, encodeBinaryNode, type BinaryNode } from '../../WABinary'
import { VoipCallController } from '../../VoIP/call-controller.js'
import { SignalingBridge } from '../../VoIP/signaling.js'
import { createVoipSocketAdapter } from '../../VoIP/socket-adapter.js'

type StoredTcToken = { token: Buffer; timestamp?: string; senderTimestamp?: number }

const peerPn = '15551234567@s.whatsapp.net'
const peerLid = '99123456789@lid'
const groupJid = '120363000000000000@g.us'

const createHarness = (options: { queryResult?: BinaryNode } = {}) => {
	const ev = new EventEmitter()
	const ws = Object.assign(new EventEmitter(), { isOpen: true })
	const store = new Map<string, StoredTcToken>()
	const sentNodes: BinaryNode[] = []
	const queryNodes: BinaryNode[] = []
	const decryptedJids: string[] = []
	const usyncRequests: Array<{ jids: string[]; useCache: boolean; ignoreZeroDevices: boolean }> = []
	let devices: Array<{ jid: string; user: string; device: number; server: 's.whatsapp.net' | 'lid' }> = []
	let queryResult = options.queryResult
	let ackResult: BinaryNode | undefined
	let ackFailure: unknown
	let ackWaitPromise: Promise<BinaryNode | undefined> | undefined
	let sendFailure: unknown
	let ackWaitRegistered = false
	let sentBeforeAckWait = false
	let encryptedInput: Uint8Array | undefined
	const keys = {
		get: async (type: string, ids: string[]) => {
			if (type !== 'tctoken') return {}
			return Object.fromEntries(ids.flatMap(id => (store.has(id) ? [[id, store.get(id)]] : [])))
		},
		set: async (data: { tctoken?: Record<string, StoredTcToken | null> }) => {
			for (const [jid, entry] of Object.entries(data.tctoken ?? {})) {
				if (entry) store.set(jid, entry)
				else store.delete(jid)
			}
		}
	} as unknown as AuthenticationState['keys']
	const signalRepository = {
		encryptMessage: async ({ data }: { jid: string; data: Uint8Array }) => {
			encryptedInput = Buffer.from(data)
			return { type: 'msg' as const, ciphertext: Buffer.from('encrypted-call-key') }
		},
		decryptMessage: async ({ jid }: { jid: string }) => {
			decryptedJids.push(jid)
			return encodeWAMessage({ call: { callKey: Buffer.from([1, 2, 3]) } })
		},
		validateSession: async () => ({ exists: true }),
		jidToSignalProtocolAddress: (jid: string) => jid,
		lidMapping: {
			getLIDForPN: async (jid: string) => (jid === peerPn ? peerLid : null),
			getPNForLID: async (jid: string) => (jid === peerLid ? peerPn : null),
			storeLIDPNMappings: async () => undefined
		}
	} as unknown as SignalRepositoryWithLIDStore

	const rawSocket = {
		ev,
		ws,
		authState: {
			creds: { me: { id: '15550000000@s.whatsapp.net', lid: '99000000000@lid' } },
			keys
		},
		signalRepository,
		assertSessions: async () => true,
		getUSyncDevices: async (jids: string[], useCache: boolean, ignoreZeroDevices: boolean) => {
			usyncRequests.push({ jids, useCache, ignoreZeroDevices })
			return devices
		},
		groupMetadata: async () => ({ id: groupJid, subject: 'test', owner: undefined, participants: [] }),
		query: async (node: BinaryNode) => {
			queryNodes.push(node)
			return queryResult
		},
		waitForMessage: async () => {
			ackWaitRegistered = true
			if (ackFailure) throw ackFailure
			if (ackWaitPromise) return ackWaitPromise
			return ackResult
		},
		sendNode: async (node: BinaryNode) => {
			if (!ackWaitRegistered) sentBeforeAckWait = true
			if (sendFailure) throw sendFailure
			sentNodes.push(node)
		},
		generateMessageTag: () => 'stanza-1',
		registerSocketEndHandler: () => undefined
	}

	return {
		ev,
		ws,
		store,
		sentNodes,
		queryNodes,
		decryptedJids,
		usyncRequests,
		signalRepository,
		socket: createVoipSocketAdapter(rawSocket),
		setQueryResult: (node: BinaryNode | undefined) => {
			queryResult = node
		},
		setAck: (node: BinaryNode | undefined) => {
			ackFailure = undefined
			ackResult = node
		},
		setAckWait: (promise: Promise<BinaryNode | undefined>) => {
			ackWaitPromise = promise
		},
		setAckFailure: (error: unknown) => {
			ackFailure = error
		},
		setSendFailure: (error: unknown | undefined) => {
			sendFailure = error
		},
		setDevices: (nextDevices: typeof devices) => {
			devices = nextDevices
		},
		getEncryptedInput: () => encryptedInput,
		wasSentBeforeAckWait: () => sentBeforeAckWait
	}
}

const makeEngine = (callbacks: {
	onOffer?: (message: Record<string, unknown>) => void
	onMessage?: (message: Record<string, unknown>) => void
	onAck?: (message: Record<string, unknown>) => void
	onReceipt?: (message: Record<string, unknown>) => void
} = {}) =>
({
	isInitialized: () => true,
	signaling: {
		handleSignalingOffer: (message: Record<string, unknown>) => callbacks.onOffer?.(message),
		handleSignalingMessage: (message: Record<string, unknown>) => callbacks.onMessage?.(message),
		handleSignalingAck: (message: Record<string, unknown>) => callbacks.onAck?.(message),
		handleSignalingReceipt: (message: Record<string, unknown>) => callbacks.onReceipt?.(message)
	}
})

const makeBridge = (
	socket: ConstructorParameters<typeof SignalingBridge>[0],
	engine: ReturnType<typeof makeEngine> = makeEngine(),
	log?: (message: string, detail?: unknown) => void,
	relayDiagnostics = false,
	onRelayCandidates?: (event: import('../../VoIP/relay-candidate-parser.js').PrivateCallRelayCandidatesEvent) => void
) =>
	new SignalingBridge(
		socket,
		{ isInitialized: engine.isInitialized },
		engine.signaling,
		log,
		relayDiagnostics,
		onRelayCandidates
	)

const makeDeferred = <T,>() => {
	let resolve!: (value: T | PromiseLike<T>) => void
	const promise = new Promise<T>(accept => {
		resolve = accept
	})
	return { promise, resolve }
}

const groupOfferEvent = (id: string): WACallEvent => ({
	chatId: groupJid,
	from: peerPn,
	id,
	date: new Date(1_700_000_000_000),
	status: 'offer',
	offline: false,
	isGroup: true,
	groupJid
})

describe('VoIP signaling bridge', () => {
	it('parses TE2 candidates from a private offer and associates them with its call ID', async () => {
		const harness = createHarness()
		const relayEvents: unknown[] = []
		const engine = makeEngine()
		const bridge = new SignalingBridge(
			harness.socket,
			{ isInitialized: engine.isInitialized },
			engine.signaling,
			undefined,
			false,
			event => relayEvents.push(event)
		)
		bridge.start()

		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [
				{
					tag: 'offer',
					attrs: { 'call-id': 'te2-private-call', 'call-creator': peerPn, participant: peerPn },
					content: [
						{
							tag: 'relay',
							attrs: {},
							content: [
								{
									tag: 'te2',
									attrs: { relay_id: '2', token_id: '7', auth_token_id: '3' },
									content: Uint8Array.from([192, 0, 2, 1, 0x0d, 0x96])
								},
								{
									tag: 'te2',
									attrs: { relay_id: '3' },
									content: Uint8Array.from([198, 51, 100, 2, 0x0d, 0xa8])
								}
							]
						}
					]
				}
			]
		} satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))

		expect(relayEvents).toMatchObject([
			{
				callId: 'te2-private-call',
				callCreator: peerPn,
				peerJid: '15551234567:0@s.whatsapp.net',
				candidates: [
					{ address: '192.0.2.1', port: 3478, relayId: 2 },
					{ address: '198.51.100.2', port: 3496, relayId: 3 }
				],
				errors: []
			}
		])
		bridge.dispose()
	})

	it('isolates relay updates by call ID and call creator and suppresses duplicate events', async () => {
		const harness = createHarness()
		const relayEvents: unknown[] = []
		const bridge = makeBridge(harness.socket, makeEngine(), undefined, false, event => relayEvents.push(event))
		bridge.start()
		const candidate = (ip: number): BinaryNode => ({
			tag: 'te2',
			attrs: { relay_id: String(ip) },
			content: Uint8Array.from([192, 0, 2, ip, 0x0d, 0x96])
		})
		const callNode = (
			callId: string,
			callCreator: string,
			peerJid: string,
			tag: 'offer' | 'accept',
			ip: number
		): BinaryNode => ({
			tag: 'call',
			attrs: { from: peerJid },
			content: [
				{
					tag,
					attrs: { 'call-id': callId, 'call-creator': callCreator, participant: peerJid },
					content: [{ tag: 'relay', attrs: {}, content: [candidate(ip)] }]
				}
			]
		})

		harness.ev.emit('call.raw', callNode('relay-a', '99000000001@lid', peerPn, 'offer', 1))
		harness.ev.emit('call.raw', callNode('relay-b', '99000000002@lid', '15550000002@s.whatsapp.net', 'offer', 2))
		await new Promise(resolve => setImmediate(resolve))
		harness.ev.emit('call.raw', callNode('relay-a', '99000000001@lid', peerPn, 'accept', 1))
		harness.ev.emit('call.raw', callNode('relay-a', '99000000002@lid', peerPn, 'accept', 3))
		await new Promise(resolve => setImmediate(resolve))

		expect(relayEvents).toHaveLength(2)
		expect(relayEvents).toMatchObject([
			{
				callId: 'relay-a',
				callCreator: '99000000001@lid',
				peerJid: '15551234567:0@s.whatsapp.net',
				candidates: [{ address: '192.0.2.1' }]
			},
			{
				callId: 'relay-b',
				callCreator: '99000000002@lid',
				peerJid: '15550000002:0@s.whatsapp.net',
				candidates: [{ address: '192.0.2.2' }]
			}
		])
		bridge.dispose()
	})

	it('does not publish relay candidates without a validated call creator', async () => {
		const harness = createHarness()
		const relayEvents: unknown[] = []
		const offerHandled = jest.fn()
		const bridge = makeBridge(harness.socket, makeEngine({ onOffer: offerHandled }), undefined, false, event =>
			relayEvents.push(event)
		)
		bridge.start()
		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [
				{
					tag: 'offer',
					attrs: { 'call-id': 'relay-no-creator', participant: peerPn },
					content: [
						{
							tag: 'relay',
							attrs: {},
							content: [{ tag: 'te2', attrs: {}, content: Uint8Array.from([192, 0, 2, 1, 0x0d, 0x96]) }]
						}
					]
				}
			]
		} satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))

		expect(offerHandled).toHaveBeenCalledTimes(1)
		expect(relayEvents).toHaveLength(0)
		bridge.dispose()
	})

	it('publishes valid candidates alongside malformed candidates without failing signaling', async () => {
		const harness = createHarness()
		const relayEvents: unknown[] = []
		const offerHandled = jest.fn()
		const bridge = makeBridge(harness.socket, makeEngine({ onOffer: offerHandled }), undefined, false, event =>
			relayEvents.push(event)
		)
		bridge.start()
		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [
				{
					tag: 'offer',
					attrs: { 'call-id': 'relay-malformed', 'call-creator': peerPn, participant: peerPn },
					content: [
						{
							tag: 'relay',
							attrs: {},
							content: [
								{ tag: 'te2', attrs: { relay_id: '1' }, content: Uint8Array.from([192, 0, 2, 1, 0x0d, 0x96]) },
								{ tag: 'te2', attrs: { relay_id: '2' }, content: Uint8Array.from([1, 2, 3]) }
							]
						}
					]
				}
			]
		} satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))

		expect(relayEvents).toMatchObject([
			{
				callId: 'relay-malformed',
				candidates: [{ address: '192.0.2.1', port: 3478 }],
				errors: [{ error: { code: 'invalid-address-length' } }]
			}
		])
		expect(offerHandled).toHaveBeenCalledTimes(1)
		bridge.dispose()
	})

	it.each(['reject', 'terminate'] as const)('cleans relay candidates after remote %s', async tag => {
		const harness = createHarness()
		const relayEvents: unknown[] = []
		const bridge = makeBridge(harness.socket, makeEngine(), undefined, false, event => relayEvents.push(event))
		bridge.start()
		const callId = `relay-cleanup-${tag}`
		const emitCall = (callTag: string) =>
			harness.ev.emit('call.raw', {
				tag: 'call',
				attrs: { from: peerPn },
				content: [
					{
						tag: callTag,
						attrs: { 'call-id': callId, 'call-creator': peerPn, participant: peerPn },
						content:
							callTag === 'offer'
								? [
										{
											tag: 'relay',
											attrs: {},
											content: [{ tag: 'te2', attrs: {}, content: Uint8Array.from([192, 0, 2, 1, 0x0d, 0x96]) }]
										}
									]
								: []
					}
				]
			} satisfies BinaryNode)

		emitCall('offer')
		await new Promise(resolve => setImmediate(resolve))
		expect(relayEvents).toHaveLength(1)
		emitCall(tag)
		await new Promise(resolve => setImmediate(resolve))
		emitCall('accept')
		await new Promise(resolve => setImmediate(resolve))

		expect(relayEvents).toHaveLength(1)
		bridge.dispose()
	})

	it('cleans relay state when the private call times out', async () => {
		const harness = createHarness()
		const relayEvents: unknown[] = []
		let resolveCleanup!: () => void
		const cleaned = new Promise<void>(resolve => {
			resolveCleanup = resolve
		})
		let resolveRelayCleanup!: (event: { callId: string; reason: string }) => void
		const relayCleanup = new Promise<{ callId: string; reason: string }>(resolve => {
			resolveRelayCleanup = resolve
		})
		const controller = new VoipCallController({
			privateCalls: 'unsupported',
			timeoutMs: 20,
			signaling: makeEngine().signaling,
			onCleanup: resolveCleanup
		})
		controller.onCallCleanup((callId, reason) => resolveRelayCleanup({ callId, reason }))
		const bridge = new SignalingBridge(
			harness.socket,
			{ isInitialized: () => true },
			controller,
			undefined,
			false,
			event => relayEvents.push(event)
		)
		bridge.start()
		const callId = 'relay-timeout'
		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [
				{
					tag: 'offer',
					attrs: { 'call-id': callId, 'call-creator': peerPn, participant: peerPn },
					content: [
						{
							tag: 'relay',
							attrs: {},
							content: [{ tag: 'te2', attrs: {}, content: Uint8Array.from([192, 0, 2, 1, 0x0d, 0x96]) }]
						}
					]
				}
			]
		} satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))
		await cleaned
		await expect(relayCleanup).resolves.toEqual({ callId, reason: 'timeout' })
		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [
				{
					tag: 'accept',
					attrs: { 'call-id': callId, 'call-creator': peerPn, participant: peerPn },
					content: [
						{
							tag: 'relay',
							attrs: {},
							content: [{ tag: 'te2', attrs: {}, content: Uint8Array.from([192, 0, 2, 2, 0x0d, 0x96]) }]
						}
					]
				}
			]
		} satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))

		expect(relayEvents).toHaveLength(1)
		bridge.dispose()
		controller.dispose()
	})

	it('does not publish relay candidates when offer handling fails', async () => {
		const harness = createHarness()
		const relayEvents: unknown[] = []
		const controller = new VoipCallController({
			privateCalls: 'unsupported',
			signaling: makeEngine({
				onOffer: () => {
					throw new Error('test offer failure')
				}
			}).signaling
		})
		const bridge = new SignalingBridge(
			harness.socket,
			{ isInitialized: () => true },
			controller,
			undefined,
			false,
			event => relayEvents.push(event)
		)
		bridge.start()
		const callId = 'relay-failure'
		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [
				{
					tag: 'offer',
					attrs: { 'call-id': callId, 'call-creator': peerPn, participant: peerPn },
					content: [
						{
							tag: 'relay',
							attrs: {},
							content: [{ tag: 'te2', attrs: {}, content: Uint8Array.from([192, 0, 2, 1, 0x0d, 0x96]) }]
						}
					]
				}
			]
		} satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))

		expect(relayEvents).toHaveLength(0)
		expect(controller.getCall(callId)).toBeUndefined()
		bridge.dispose()
		controller.dispose()
	})

	it('clears relay call routing on socket disconnect', async () => {
		const harness = createHarness()
		const relayEvents: unknown[] = []
		const bridge = makeBridge(harness.socket, makeEngine(), undefined, false, event => relayEvents.push(event))
		bridge.start()
		const callId = 'relay-disconnect'
		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [
				{
					tag: 'offer',
					attrs: { 'call-id': callId, 'call-creator': peerPn, participant: peerPn },
					content: [
						{
							tag: 'relay',
							attrs: {},
							content: [{ tag: 'te2', attrs: {}, content: Uint8Array.from([192, 0, 2, 1, 0x0d, 0x96]) }]
						}
					]
				}
			]
		} satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))
		harness.ev.emit('connection.update', { connection: 'close' })
		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [
				{
					tag: 'accept',
					attrs: { 'call-id': callId, participant: peerPn },
					content: [
						{
							tag: 'relay',
							attrs: {},
							content: [{ tag: 'te2', attrs: {}, content: Uint8Array.from([192, 0, 2, 2, 0x0d, 0x96]) }]
						}
					]
				}
			]
		} satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))

		expect(relayEvents).toHaveLength(1)
		expect(harness.ev.listenerCount('call.raw')).toBe(0)
		bridge.dispose()
	})

	it('logs sanitized relay signaling structure and correlates repeated updates by call', async () => {
		const harness = createHarness()
		const records: Array<{ message: string; detail: unknown }> = []
		const logger = (message: string, detail?: unknown) => records.push({ message, detail })
		const callId = 'private-relay-diagnostic-call'
		const bridge = makeBridge(harness.socket, makeEngine(), logger, true)
		bridge.start()

		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [{
				tag: 'offer',
				attrs: { 'call-id': callId, participant: peerPn },
				content: [{
					tag: 'relay',
					attrs: { uuid: 'sensitive-relay-uuid', self_pid: '1' },
					content: [
						{ tag: 'key', attrs: {}, content: Buffer.from('RELAY_SECRET_KEY') },
						{ tag: 'hbh_key', attrs: {}, content: Buffer.from('HBH_SECRET_KEY') },
						{ tag: 'token', attrs: { id: '0' }, content: Buffer.from('RELAY_SECRET_TOKEN') },
						{
							tag: 'te2',
							attrs: { relay_id: '4', relay_name: 'secret-relay-name', token_id: '0', protocol: '0' },
							content: Buffer.from([127, 0, 0, 1, 0x0d, 0x96])
						}
					]
				}]
			}]
		} satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))

		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [{
				tag: 'accept',
				attrs: { 'call-id': callId },
				content: [{
					tag: 'relay',
					attrs: {},
					content: [{ tag: 'hbh_key', attrs: {}, content: Buffer.from('PATCH_SECRET_KEY') }]
				}]
			}]
		} satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))

		const diagnostics = records
			.filter(record => record.message === '[VOIP RELAY DIAGNOSTIC]')
			.map(record => record.detail as Record<string, unknown>)
		expect(diagnostics).toHaveLength(2)
		expect(diagnostics[0]).toMatchObject({
			event: 'incoming_signaling',
			relayCountInNode: 1,
			relayUpdateNumber: 1,
			acceptObserved: false,
			relayTiming: 'before-accept-observed'
		})
		expect(diagnostics[1]).toMatchObject({
			event: 'incoming_signaling',
			relayCountInNode: 1,
			relayUpdateNumber: 2,
			acceptObserved: true,
			relayTiming: 'at-or-after-accept-observed'
		})
		expect(diagnostics[0]?.callRef).toBe(diagnostics[1]?.callRef)

		const serialized = JSON.stringify(diagnostics)
		for (const secret of [
			callId,
			'sensitive-relay-uuid',
			'RELAY_SECRET_KEY',
			'HBH_SECRET_KEY',
			'RELAY_SECRET_TOKEN',
			'secret-relay-name',
			'PATCH_SECRET_KEY',
			'127.0.0.1'
		]) {
			expect(serialized).not.toContain(secret)
		}
		expect(serialized).toContain('"addressFamily":"ipv4"')
		expect(serialized).toContain('"port":3478')
		expect(serialized).toContain('"sensitiveContent":"redacted"')
		bridge.dispose()
	})

	it('continues call signaling when the opt-in diagnostic logger throws', async () => {
		const harness = createHarness()
		const onOffer = jest.fn()
		const bridge = makeBridge(
			harness.socket,
			makeEngine({ onOffer }),
			() => {
				throw new Error('diagnostic logger failed')
			},
			true
		)
		bridge.start()
		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [{ tag: 'offer', attrs: { 'call-id': 'diagnostic-logger-failure' } }]
		} satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))
		expect(onOffer).toHaveBeenCalledTimes(1)
		bridge.dispose()
	})

	it('decrypts incoming group call keys and reuses the peer TC Token helpers', async () => {
		const token = Buffer.from([7, 8, 9])
		const harness = createHarness({
			queryResult: {
				tag: 'iq',
				attrs: {},
				content: [
					{
						tag: 'tokens',
						attrs: {},
						content: [
							{
								tag: 'token',
								attrs: { type: 'trusted_contact', t: String(Math.floor(Date.now() / 1000)) },
								content: token
							}
						]
					}
				]
			}
		})
		let resolveOffer: (message: Record<string, unknown>) => void = () => undefined
		const offerReceived = new Promise<Record<string, unknown>>(resolve => {
			resolveOffer = resolve
		})
		let receiptCount = 0
		let resolveReceipt: (message: Record<string, unknown>) => void = () => undefined
		const receiptReceived = new Promise<Record<string, unknown>>(resolve => {
			resolveReceipt = resolve
		})
		const engine = makeEngine({
			onOffer: resolveOffer,
			onReceipt: message => {
				receiptCount += 1
				resolveReceipt(message)
			}
		})
		const bridge = makeBridge(harness.socket, engine)
		bridge.start()

		harness.ev.emit('call', [groupOfferEvent('group-call-1')])
		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn, t: '1700000000' },
			content: [
				{
					tag: 'offer',
					attrs: {
						'call-id': 'group-call-1',
						type: 'group',
						participant: '15551234567:2@s.whatsapp.net',
						platform: '1',
						version: '1',
						e: '1',
						t: '1700000000'
					},
					content: [{ tag: 'enc', attrs: { type: 'msg' }, content: Buffer.from('signal-ciphertext') }]
				}
			]
		} satisfies BinaryNode)

		const message = await offerReceived
		const decoded = await decodeBinaryNode(Buffer.from(String(message.payload), 'base64'))
		const callKey = getBinaryContent(decoded, 'enc')

		expect(callKey).toEqual(Buffer.from([1, 2, 3]))
		expect(message.callId).toBe('group-call-1')
		expect(message.peerJid).toBe('15551234567:2@s.whatsapp.net')
		expect(message.tcToken).toEqual(token)
		expect(harness.decryptedJids).toEqual(['15551234567:2@s.whatsapp.net'])
		expect(harness.queryNodes[0]?.attrs).toMatchObject({ xmlns: 'privacy', type: 'set' })
		expect(harness.store.get(peerLid)?.token).toEqual(token)
		expect(harness.store.get('__index')?.token.toString()).toContain(peerLid)

		const receiptNode: BinaryNode = {
			tag: 'receipt',
			attrs: { from: peerPn },
			content: [{ tag: 'receipt', attrs: { 'call-id': 'group-call-1' } }]
		}
		harness.ev.emit('call.receipt.raw', receiptNode)
		harness.ev.emit('call.receipt.raw', receiptNode)
		const receipt = await receiptReceived
		await new Promise(resolve => setImmediate(resolve))
		expect(receipt.callId).toBe('group-call-1')
		expect(receipt.peerJid).toBe('15551234567:2@s.whatsapp.net')
		expect(receipt.tcToken).toEqual(token)
		expect(receiptCount).toBe(1)
		bridge.dispose()
	})

	it('encrypts an outgoing call key with the Signal repository and routes through the existing socket', async () => {
		const harness = createHarness()
		let resolveAck: (message: Record<string, unknown>) => void = () => undefined
		const ackReceived = new Promise<Record<string, unknown>>(resolve => {
			resolveAck = resolve
		})
		harness.setAck({ tag: 'ack', attrs: { id: 'stanza-1', type: 'call', error: '0' } })
		const bridge = makeBridge(harness.socket, makeEngine({ onAck: resolveAck }))
		bridge.start()
		const callKey = Buffer.from([4, 5, 6])
		const callId = 'private-outgoing-1'
		const offer: BinaryNode = {
			tag: 'offer',
			attrs: { 'call-id': callId },
			content: [{ tag: 'enc', attrs: { count: '3' }, content: callKey }]
		}

		await bridge.onSignalingXmpp({
			peerJid: peerPn,
			callId,
			xmlPayload: encodeBinaryNode(offer)
		})

		const sent = harness.sentNodes[0]
		const sentOffer = sent?.content && Array.isArray(sent.content) ? sent.content[0] : undefined
		const encrypted = sentOffer?.content && Array.isArray(sentOffer.content) ? sentOffer.content[0] : undefined
		const decodedMessage = proto.Message.decode(unpadRandomMax16(harness.getEncryptedInput()!))

		expect(sent?.tag).toBe('call')
		expect(harness.wasSentBeforeAckWait()).toBe(false)
		expect(sent?.attrs.to).toBe('15551234567:0@s.whatsapp.net')
		expect(sentOffer?.attrs['call-creator']).toBe('99000000000@lid')
		expect(encrypted?.tag).toBe('enc')
		expect(encrypted?.content).toEqual(Buffer.from('encrypted-call-key'))
		expect(Buffer.from(decodedMessage.call?.callKey ?? [])).toEqual(callKey)
		const ack = await ackReceived
		expect(ack.callId).toBe(callId)
		expect(ack.ackError).toBe('0')
		expect(ack.msgType).toBe('call')
		const decodedAck = await decodeBinaryNode(Buffer.from(String(ack.payload), 'base64'))
		expect(decodedAck.tag).toBe('ack')
		bridge.dispose()
	})

	it('routes two interleaved private call IDs to their own peers', async () => {
		const harness = createHarness()
		const bridge = makeBridge(harness.socket)
		bridge.start()
		const peerA = '15550000001@s.whatsapp.net'
		const peerB = '15550000002@s.whatsapp.net'
		const offer = (callId: string, from: string): BinaryNode => ({
			tag: 'call', attrs: { from }, content: [{ tag: 'offer', attrs: { 'call-id': callId } }]
		})

		harness.ev.emit('call.raw', offer('private-a', peerA))
		harness.ev.emit('call.raw', offer('private-b', peerB))
		await new Promise(resolve => setImmediate(resolve))
		await bridge.onSignalingXmpp({ peerJid: peerB, callId: 'private-a', xmlPayload: encodeBinaryNode({ tag: 'accept', attrs: { 'call-id': 'private-a' } }) })
		await bridge.onSignalingXmpp({ peerJid: peerA, callId: 'private-b', xmlPayload: encodeBinaryNode({ tag: 'accept', attrs: { 'call-id': 'private-b' } }) })

		expect(harness.sentNodes.map(node => node.attrs.to)).toEqual([peerA, peerB])
		bridge.dispose()
	})

	it('keeps the incoming device identity through controller registration and remote termination', async () => {
		const harness = createHarness()
		const peerDevice = '15551234567:2@s.whatsapp.net'
		const callId = 'private-controller-route'
		const offerHandled = makeDeferred<Record<string, unknown>>()
		const cleanupHandled = makeDeferred<{ callId: string; reason: string }>()
		let controller!: VoipCallController
		const signaling = {
			handleSignalingOffer: (message: Record<string, unknown>) => offerHandled.resolve(message),
			handleSignalingMessage: async (message: Record<string, unknown>) => {
				const payload = await decodeBinaryNode(Buffer.from(String(message.payload), 'base64'))
				if (payload.tag === 'terminate' || payload.tag === 'reject') {
					controller.handleCallState({
						callId: String(message.callId),
						peerJid: String(message.peerJid),
						state: 'ended'
					})
				}
			},
			handleSignalingAck: () => undefined,
			handleSignalingReceipt: () => undefined
		}
		controller = new VoipCallController({
			privateCalls: 'supported',
			timeoutMs: 5_000,
			signaling,
			onCleanup: (call, reason) => cleanupHandled.resolve({ callId: call.callId, reason })
		})
		const bridge = new SignalingBridge(harness.socket, { isInitialized: () => true }, controller)
		bridge.start()

		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [{ tag: 'offer', attrs: { 'call-id': callId, participant: peerDevice } }]
		} satisfies BinaryNode)
		const offer = await offerHandled.promise
		expect(offer).toMatchObject({ callId, peerJid: peerDevice })
		expect(controller.getCall(callId)).toMatchObject({
			callId,
			peerJid: peerDevice,
			direction: 'incoming',
			state: 'invite_received'
		})

		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [{ tag: 'terminate', attrs: { 'call-id': callId } }]
		} satisfies BinaryNode)
		await expect(cleanupHandled.promise).resolves.toEqual({ callId, reason: 'ended' })
		expect(controller.getCall(callId)).toBeUndefined()
		await expect(bridge.onSignalingXmpp({
			peerJid: peerDevice,
			callId,
			xmlPayload: encodeBinaryNode({ tag: 'accept', attrs: { 'call-id': callId } })
		})).rejects.toThrow(/Unknown VoIP call ID/)

		bridge.dispose()
		controller.dispose()
	})

	it('rejects outbound messages for unknown call IDs', async () => {
		const harness = createHarness()
		const bridge = makeBridge(harness.socket)
		bridge.start()
		await expect(bridge.onSignalingXmpp({
			peerJid: peerPn,
			callId: 'unknown-private',
			xmlPayload: encodeBinaryNode({ tag: 'terminate', attrs: { 'call-id': 'unknown-private' } })
		})).rejects.toThrow(/Unknown VoIP call ID/)
		expect(harness.sentNodes).toHaveLength(0)
		bridge.dispose()
	})

	it.each(['reject', 'terminate'] as const)('cleans the private route after local %s', async tag => {
		const harness = createHarness()
		const bridge = makeBridge(harness.socket)
		bridge.start()
		const callId = `private-${tag}`
		await bridge.onSignalingXmpp({ peerJid: peerPn, callId, xmlPayload: encodeBinaryNode({ tag: 'offer', attrs: { 'call-id': callId } }) })
		await bridge.onSignalingXmpp({ peerJid: peerPn, callId, xmlPayload: encodeBinaryNode({ tag, attrs: { 'call-id': callId } }) })
		await expect(bridge.onSignalingXmpp({ peerJid: peerPn, callId, xmlPayload: encodeBinaryNode({ tag: 'accept', attrs: { 'call-id': callId } }) })).rejects.toThrow(/Unknown VoIP call ID/)
		bridge.dispose()
	})

	it('forwards private ACK and receipt and ignores receipt for an unknown ID', async () => {
		const harness = createHarness()
		const receivedAcks: Record<string, unknown>[] = []
		const receivedReceipts: Record<string, unknown>[] = []
		const receivedMessages: Record<string, unknown>[] = []
		const bridge = makeBridge(harness.socket, makeEngine({
			onAck: message => receivedAcks.push(message),
			onMessage: message => receivedMessages.push(message),
			onReceipt: message => receivedReceipts.push(message)
		}))
		bridge.start()
		const callId = 'private-ack-receipt'
		harness.ev.emit('call.raw', { tag: 'call', attrs: { from: peerPn }, content: [{ tag: 'offer', attrs: { 'call-id': callId } }] } satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))
		harness.ev.emit('call.raw', { tag: 'call', attrs: { from: peerPn }, content: [{ tag: 'ack', attrs: { 'call-id': callId, error: '0', type: 'offer' } }] } satisfies BinaryNode)
		harness.ev.emit('call.raw', { tag: 'call', attrs: { from: peerPn }, content: [{ tag: 'ack', attrs: { 'call-id': callId, error: '487', type: 'offer' } }] } satisfies BinaryNode)
		harness.ev.emit('call.receipt.raw', { tag: 'receipt', attrs: { from: peerPn }, content: [{ tag: 'receipt', attrs: { 'call-id': callId } }] } satisfies BinaryNode)
		harness.ev.emit('call.receipt.raw', { tag: 'receipt', attrs: { from: peerPn }, content: [{ tag: 'receipt', attrs: { 'call-id': 'unknown-receipt' } }] } satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))

		expect(receivedAcks).toHaveLength(2)
		expect(receivedAcks[0]).toMatchObject({ callId, peerJid: '15551234567:0@s.whatsapp.net', ackError: '0' })
		expect(receivedAcks[1]).toMatchObject({ callId, peerJid: '15551234567:0@s.whatsapp.net', ackError: '487' })
		expect(receivedMessages).toHaveLength(0)
		expect(receivedReceipts).toHaveLength(1)
		expect(receivedReceipts[0]).toMatchObject({ callId, peerJid: '15551234567:0@s.whatsapp.net' })
		bridge.dispose()
	})

	it('preserves terminate as a lifecycle message through the signaling bridge', async () => {
		const harness = createHarness()
		const receivedMessages: Record<string, unknown>[] = []
		const bridge = makeBridge(harness.socket, makeEngine({
			onMessage: message => receivedMessages.push(message)
		}))
		const callId = 'private-terminate-tag'
		bridge.start()

		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [{ tag: 'offer', attrs: { 'call-id': callId } }]
		} satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))
		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [{ tag: 'terminate', attrs: { 'call-id': callId } }]
		} satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))

		expect(receivedMessages).toHaveLength(1)
		expect(receivedMessages[0]).toMatchObject({ callId, tag: 'terminate' })
		bridge.dispose()
	})

	it('ignores duplicate incoming private offer nodes', async () => {
		const harness = createHarness()
		let offerCount = 0
		const bridge = makeBridge(harness.socket, makeEngine({ onOffer: () => { offerCount += 1 } }))
		bridge.start()
		const offerNode: BinaryNode = {
			tag: 'call', attrs: { from: peerPn },
			content: [{ tag: 'offer', attrs: { 'call-id': 'private-duplicate-offer' } }]
		}
		harness.ev.emit('call.raw', offerNode)
		harness.ev.emit('call.raw', offerNode)
		await new Promise(resolve => setImmediate(resolve))

		expect(offerCount).toBe(1)
		bridge.dispose()
	})

	it('delivers ACK-wait failure to the logger without leaving a private route', async () => {
		const harness = createHarness()
		const logged: Array<[string, unknown]> = []
		harness.setAckFailure(new Error('mock ACK wait failed'))
		const bridge = makeBridge(harness.socket, makeEngine(), (message, detail) => logged.push([message, detail]))
		bridge.start()
		const callId = 'private-ack-failure'
		await bridge.onSignalingXmpp({ peerJid: peerPn, callId, xmlPayload: encodeBinaryNode({ tag: 'offer', attrs: { 'call-id': callId } }) })
		await new Promise(resolve => setImmediate(resolve))
		await bridge.onSignalingXmpp({ peerJid: peerPn, callId, xmlPayload: encodeBinaryNode({ tag: 'terminate', attrs: { 'call-id': callId } }) })
		await expect(bridge.onSignalingXmpp({ peerJid: peerPn, callId, xmlPayload: encodeBinaryNode({ tag: 'accept', attrs: { 'call-id': callId } }) })).rejects.toThrow(/Unknown VoIP call ID/)
		expect(logged.some(([message]) => message.includes('ACK'))).toBe(true)
		bridge.dispose()
	})

	it('logs ACK timeouts without treating them as a call failure', async () => {
		const harness = createHarness()
		let resolveLog: (entry: [string, unknown]) => void = () => undefined
		const logged = new Promise<[string, unknown]>(resolve => {
			resolveLog = resolve
		})
		const bridge = makeBridge(harness.socket, makeEngine(), (message, detail) => resolveLog([message, detail]))
		bridge.start()
		const callId = 'private-ack-timeout'

		await bridge.onSignalingXmpp({
			peerJid: peerPn,
			callId,
			xmlPayload: encodeBinaryNode({ tag: 'offer', attrs: { 'call-id': callId } })
		})
		const [message, detail] = await logged

		expect(message).toContain('failed to handle VoIP signaling ACK')
		expect(detail).toEqual(expect.objectContaining({
			message: expect.stringContaining(`Timed out waiting for VoIP signaling ACK (offer, call ${callId})`)
		}))
		await expect(bridge.onSignalingXmpp({
			peerJid: peerPn,
			callId,
			xmlPayload: encodeBinaryNode({ tag: 'accept', attrs: { 'call-id': callId } })
		})).resolves.toBeUndefined()
		bridge.dispose()
	})

	it('keeps a private call route when sending terminate fails', async () => {
		const harness = createHarness()
		const bridge = makeBridge(harness.socket)
		bridge.start()
		const callId = 'private-terminate-send-failure'

		await bridge.onSignalingXmpp({
			peerJid: peerPn,
			callId,
			xmlPayload: encodeBinaryNode({ tag: 'offer', attrs: { 'call-id': callId } })
		})
		harness.setSendFailure(new Error('mock send failure'))
		await expect(bridge.onSignalingXmpp({
			peerJid: peerPn,
			callId,
			xmlPayload: encodeBinaryNode({ tag: 'terminate', attrs: { 'call-id': callId } })
		})).rejects.toThrow('mock send failure')

		harness.setSendFailure(undefined)
		await expect(bridge.onSignalingXmpp({
			peerJid: peerPn,
			callId,
			xmlPayload: encodeBinaryNode({ tag: 'accept', attrs: { 'call-id': callId } })
		})).resolves.toBeUndefined()
		bridge.dispose()
	})

	it('cleans a remote termination route even when an engine observer throws', async () => {
		const harness = createHarness()
		const bridge = makeBridge(harness.socket, makeEngine({ onMessage: () => { throw new Error('mock callback failure') } }))
		bridge.start()
		const callId = 'private-remote-end'
		harness.ev.emit('call.raw', { tag: 'call', attrs: { from: peerPn }, content: [{ tag: 'offer', attrs: { 'call-id': callId } }] } satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))
		harness.ev.emit('call.raw', { tag: 'call', attrs: { from: peerPn }, content: [{ tag: 'terminate', attrs: { 'call-id': callId } }] } satisfies BinaryNode)
		await new Promise(resolve => setImmediate(resolve))
		await expect(bridge.onSignalingXmpp({ peerJid: peerPn, callId, xmlPayload: encodeBinaryNode({ tag: 'accept', attrs: { 'call-id': callId } }) })).rejects.toThrow(/Unknown VoIP call ID/)
		bridge.dispose()
	})

	it('resolves device JIDs through Baileys USync without guessing a device', async () => {
		const harness = createHarness()
		harness.setDevices([
			{ jid: '15551234567:2@s.whatsapp.net', user: '15551234567', device: 2, server: 's.whatsapp.net' }
		])
		const bridge = makeBridge(harness.socket)
		bridge.start()

		expect(await bridge.resolvePeerDeviceJids(peerPn)).toEqual(['15551234567:2@s.whatsapp.net'])
		expect(harness.usyncRequests[0]).toEqual({
			jids: [peerPn],
			useCache: false,
			ignoreZeroDevices: false
		})
		bridge.dispose()
	})

	it('tracks group calls without a groupJid and ignores duplicate raw call nodes', async () => {
		const harness = createHarness()
		let offerCount = 0
		let resolveMessage: (message: Record<string, unknown>) => void = () => undefined
		const messageReceived = new Promise<Record<string, unknown>>(resolve => {
			resolveMessage = resolve
		})
		const bridge = makeBridge(
			harness.socket,
			makeEngine({
				onOffer: () => {
					offerCount += 1
				},
				onMessage: resolveMessage
			})
		)
		bridge.start()

		const callId = 'group-call-no-jid'
		const offerNode: BinaryNode = {
			tag: 'call',
			attrs: { from: peerPn },
			content: [
				{
					tag: 'offer',
					attrs: { 'call-id': callId, type: 'group', participant: '15551234567:2@s.whatsapp.net' }
				}
			]
		}
		harness.ev.emit('call', [{ ...groupOfferEvent(callId), groupJid: undefined }])
		harness.ev.emit('call.raw', offerNode)
		harness.ev.emit('call.raw', offerNode)
		await new Promise(resolve => setImmediate(resolve))

		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [{ tag: 'accept', attrs: { 'call-id': callId } }]
		} satisfies BinaryNode)
		const message = await messageReceived

		expect(offerCount).toBe(1)
		expect(message.peerJid).toBe('15551234567:2@s.whatsapp.net')
		bridge.dispose()
	})

	it('keeps the incoming device route for signaling ACK callbacks', async () => {
		const harness = createHarness()
		harness.setAck({ tag: 'ack', attrs: { id: 'stanza-1', type: 'call', error: '0' } })
		let resolveOffer: (message: Record<string, unknown>) => void = () => undefined
		const offerReceived = new Promise<Record<string, unknown>>(resolve => {
			resolveOffer = resolve
		})
		let resolveAck: (message: Record<string, unknown>) => void = () => undefined
		const ackReceived = new Promise<Record<string, unknown>>(resolve => {
			resolveAck = resolve
		})
		const bridge = makeBridge(
			harness.socket,
			makeEngine({ onOffer: resolveOffer, onAck: resolveAck })
		)
		bridge.start()

		harness.ev.emit('call', [groupOfferEvent('group-call-route')])
		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [
				{
					tag: 'offer',
					attrs: {
						'call-id': 'group-call-route',
						type: 'group',
						participant: '15551234567:2@s.whatsapp.net'
					}
				}
			]
		} satisfies BinaryNode)
		await offerReceived

		await bridge.onSignalingXmpp({
			peerJid: peerPn,
			callId: 'group-call-route',
			xmlPayload: encodeBinaryNode({ tag: 'accept', attrs: { 'call-id': 'group-call-route' } })
		})
		const ack = await ackReceived

		expect(ack.callId).toBe('group-call-route')
		expect(ack.peerJid).toBe('15551234567:2@s.whatsapp.net')
		bridge.dispose()
	})


	it('forwards incoming one-to-one call offers to the VoIP engine', async () => {
		const harness = createHarness()
		let offerCount = 0

		const bridge = makeBridge(
			harness.socket,
			makeEngine({
				onOffer: () => {
					offerCount++
				}
			})
		)

		bridge.start()

		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [
				{
					tag: 'offer',
					attrs: {
						'call-id': 'private-call-1',
						platform: '1',
						version: '1'
					}
				}
			]
		} satisfies BinaryNode)

		// Beri antrean signaling kesempatan menyelesaikan handler.
		await new Promise(resolve => setImmediate(resolve))

		expect(offerCount).toBe(1)

		bridge.dispose()
	})

	it('logs rejected async signaling controller handlers', async () => {
		const harness = createHarness()
		let resolveLog: (entry: [string, unknown]) => void = () => undefined
		const logged = new Promise<[string, unknown]>(resolve => {
			resolveLog = resolve
		})
		const bridge = new SignalingBridge(
			harness.socket,
			{ isInitialized: () => true },
			{
				handleSignalingOffer: async () => {
					throw new Error('async controller failure')
				},
				handleSignalingMessage: () => undefined,
				handleSignalingAck: () => undefined,
				handleSignalingReceipt: () => undefined
			},
			(message, detail) => resolveLog([message, detail]),
			false
		)
		bridge.start()

		harness.ev.emit('call.raw', {
			tag: 'call',
			attrs: { from: peerPn },
			content: [{ tag: 'offer', attrs: { 'call-id': 'async-controller-failure' } }]
		} satisfies BinaryNode)
		const [message, detail] = await logged

		expect(message).toContain('failed to process incoming VoIP call signaling')
		expect(detail).toEqual(expect.objectContaining({ message: 'async controller failure' }))
		bridge.dispose()
	})

	it('continues processing queued signaling events after an async handler fails', async () => {
		const harness = createHarness()
		const logged: Array<[string, unknown]> = []
		let offerCount = 0

		let resolveSecondOffer: () => void = () => undefined
		const secondOfferReceived = new Promise<void>(resolve => {
			resolveSecondOffer = resolve
		})

		const bridge = new SignalingBridge(
			harness.socket,
			{ isInitialized: () => true },
			{
				handleSignalingOffer: async message => {
					offerCount += 1

					if (message.callId === 'queue-failure-first') {
						throw new Error('first offer failed')
					}

					if (message.callId === 'queue-recovery-second') {
						resolveSecondOffer()
					}
				},
				handleSignalingMessage: () => undefined,
				handleSignalingAck: () => undefined,
				handleSignalingReceipt: () => undefined
			},
			(message, detail) => logged.push([message, detail])
		)

		bridge.start()

		const makeOffer = (callId: string): BinaryNode => ({
			tag: 'call',
			attrs: { from: peerPn },
			content: [
				{
					tag: 'offer',
					attrs: { 'call-id': callId }
				}
			]
		})

		harness.ev.emit('call.raw', makeOffer('queue-failure-first'))
		harness.ev.emit('call.raw', makeOffer('queue-recovery-second'))

		await secondOfferReceived

		expect(offerCount).toBe(2)
		expect(logged.some(([message]) =>
			message.includes('failed to process incoming VoIP call signaling')
		)).toBe(true)

		bridge.dispose()
	})

	it('removes event listeners when the bridge is disposed or the socket closes', () => {
		const harness = createHarness()
		const bridge = makeBridge(harness.socket)
		bridge.start()
		bridge.start()

		expect(harness.ev.listenerCount('call.raw')).toBe(1)
		expect(harness.ev.listenerCount('call.receipt.raw')).toBe(1)
		harness.ev.emit('connection.update', { connection: 'close' })
		expect(harness.ev.listenerCount('call.raw')).toBe(0)
		expect(harness.ev.listenerCount('call.receipt.raw')).toBe(0)
		expect(harness.ev.listenerCount('connection.update')).toBe(0)
	})
	it('does not deliver a pending ACK after the bridge is disposed', async () => {
		const harness = createHarness()

		let resolveAckWait: (node: BinaryNode | undefined) => void =
			() => undefined

		const pendingAck = new Promise<BinaryNode | undefined>(resolve => {
			resolveAckWait = resolve
		})

		harness.setAckWait(pendingAck)

		let ackCount = 0

		const bridge = makeBridge(
			harness.socket,
			makeEngine({
				onAck: () => {
					ackCount += 1
				}
			})
		)

		bridge.start()

		const callId = 'private-dispose-pending-ack'

		await bridge.onSignalingXmpp({
			peerJid: peerPn,
			callId,
			xmlPayload: encodeBinaryNode({
				tag: 'offer',
				attrs: { 'call-id': callId }
			})
		})

		bridge.dispose()

		resolveAckWait({
			tag: 'ack',
			attrs: {
				id: 'stanza-1',
				type: 'call',
				error: '0'
			}
		})

		await new Promise(resolve => setImmediate(resolve))

		expect(ackCount).toBe(0)
	})
})

const getBinaryContent = (node: BinaryNode, tag: string) => {
	if (!Array.isArray(node.content)) return undefined
	return node.content.find(child => child.tag === tag)?.content
}
