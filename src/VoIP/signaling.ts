import { createHash } from 'node:crypto'
import { proto } from '../../WAProto/index.js'
import { encodeSignedDeviceIdentity } from '../Utils/validate-connection.js'
import { encodeWAMessage, unpadRandomMax16 } from '../Utils/generics.js'

import {
	decodeBinaryNode,
	encodeBinaryNode,
	getAllBinaryNodeChildren,
	getBinaryNodeChild,
	jidDecode,
	jidNormalizedUser,
	S_WHATSAPP_NET,
	type BinaryNode
} from '../WABinary'

import {
	buildTcTokenFromJid,
	buildMergedTcTokenIndexWrite,
	resolveTcTokenJid,
	storeTcTokensFromIqResult
} from '../Utils/tc-token-utils.js'

import type { WACallEvent } from '../Types/Call'
import type { VoipSocketAdapter } from './socket-adapter.js'

import type {
	VoipEngineAdapter,
	VoipInboundSignalingMessage,
	VoipOutboundSignalingMessage,
	VoipSignalingController
} from './types.js'
import {
	parseTe2Candidate,
	type PrivateCallRelayCandidatesEvent,
	type Te2CandidateParseError
} from './relay-candidate-parser.js'
import {
	PrivateCallRelayRegistry,
	type PrivateCallRelayCleanupReason,
	type PrivateCallRelayIdentity
} from './relay-candidate-registry.js'

const ACK_TIMEOUT_MS = 15_000
const TC_TOKEN_REQUEST_TIMEOUT_MS = 15_000

type SignalingEngine = Pick<VoipEngineAdapter, 'isInitialized'>

/** @deprecated Legacy name retained for source compatibility. */
export type WasmSignalingMessage = VoipOutboundSignalingMessage

const cloneNode = (node: BinaryNode): BinaryNode => ({
	tag: node.tag,
	attrs: { ...node.attrs },
	content: Array.isArray(node.content)
		? node.content.map(cloneNode)
		: node.content instanceof Uint8Array
			? Buffer.from(node.content)
			: node.content
})

const setChildren = (node: BinaryNode, children: BinaryNode[]) => {
	node.content = children.length ? children : undefined
}

const replaceChild = (node: BinaryNode, nextChild: BinaryNode) => {
	const children = getAllBinaryNodeChildren(node)
	const index = children.findIndex(child => child.tag === nextChild.tag)
	if (index < 0) children.push(nextChild)
	else children[index] = nextChild
	setChildren(node, children)
}

const childCallId = (node: BinaryNode | undefined) => {
	const id = node?.attrs['call-id'] ?? node?.attrs.call_id
	return typeof id === 'string' && id.length > 0 ? id : undefined
}

const diagnosticCallId = (callId: string | undefined) =>
	callId
		? createHash('sha256').update(callId).digest('hex').slice(0, 12)
		: undefined

const diagnosticNodeSummary = (node: BinaryNode) => {
	const nodes: Array<Record<string, unknown>> = []
	let relayCount = 0

	const visit = (current: BinaryNode, path: string) => {
		const children = Array.isArray(current.content) ? current.content : []
		if (current.tag === 'relay') relayCount++
		const content = current.content
		const isBytes = content instanceof Uint8Array
		const binaryLength = isBytes ? content.byteLength : 0
		const te2Result = current.tag === 'te2' ? parseTe2Candidate(current) : undefined
		const te2 = te2Result?.ok
			? {
					addressFamily: te2Result.candidate.addressFamily,
					addressRedacted: true,
					port: te2Result.candidate.port,
					relayId: te2Result.candidate.relayId,
					tokenIdPresent: te2Result.candidate.tokenId !== undefined,
					authTokenIdPresent: te2Result.candidate.authTokenId !== undefined,
					isFnaPresent: te2Result.candidate.isFna !== undefined
				}
			: undefined

		nodes.push({
			path,
			tag: current.tag,
			attributeNames: Object.keys(current.attrs).sort(),
			childTags: children.map(child => child.tag),
			contentType: isBytes ? 'binary' : Array.isArray(content) ? 'children' : typeof content,
			contentBytes: isBytes ? binaryLength : typeof content === 'string' ? Buffer.byteLength(content) : undefined,
			...(te2 ? { candidate: te2 } : {}),
			...(te2Result && !te2Result.ok ? { parseError: te2Result.error.code } : {}),
			...(['key', 'hbh_key', 'token', 'auth_token', 'enc'].includes(current.tag)
				? { sensitiveContent: 'redacted' }
				: {})
		})

		children.forEach((child, index) => visit(child, `${path}.${index}`))
	}

	visit(node, '0')
	return {
		rootTag: node.tag,
		directChildTags: Array.isArray(node.content) ? node.content.map(child => child.tag) : [],
		nodes,
		relayCount
	}
}

const toBareJid = (jid: string) => jidNormalizedUser(jid)

const toCallDeviceJid = (jid: string) => {
	const decoded = jidDecode(jid)
	if (!decoded?.user || decoded.device !== undefined) return jid
	return `${decoded.user}:0@${decoded.server}`
}

const asBytes = (value: unknown): Buffer => {
	if (value instanceof Uint8Array) return Buffer.from(value)
	if (value instanceof ArrayBuffer) return Buffer.from(value)
	if (Array.isArray(value)) {
		const bytes = value as unknown[]
		if (
			bytes.every(
				byte => typeof byte === 'number' && Number.isInteger(byte) && byte >= 0 && byte <= 255
			)
		) {
			return Buffer.from(bytes as number[])
		}
	}
	if (typeof value === 'string') return Buffer.from(value)
	throw new TypeError('VoIP signaling payload must be bytes or a binary string.')
}

/**
 * Bridges the verified Baileys socket primitives to a VoIP engine.
 * The caller must provide an initialized engine; this class never opens another socket.
 */
export class SignalingBridge {
	private started = false
	private disposed = false
	private incomingQueue: Promise<void> = Promise.resolve()
	private outgoingQueue: Promise<void> = Promise.resolve()
	private readonly groupCallIds = new Set<string>()
	private readonly privateCallIds = new Set<string>()
	private readonly routeByCallId = new Map<string, string>()
	private readonly tokenRequests = new Map<string, Promise<Uint8Array | undefined>>()
	private readonly processedCallNodes = new WeakSet<BinaryNode>()
	private readonly processedReceiptNodes = new WeakSet<BinaryNode>()
	private readonly diagnosticState = new Map<string, { accepted: boolean; relayUpdates: number }>()
	private readonly relayCandidates = new PrivateCallRelayRegistry()
	private unsubscribeCallCleanup?: () => void

	constructor(
		private readonly socket: VoipSocketAdapter,
		private readonly engine: SignalingEngine,
		private readonly controller: VoipSignalingController,
		private readonly log: (message: string, detail?: unknown) => void = () => undefined,
		private readonly relayDiagnostics = true,
		private readonly onRelayCandidates?: (event: PrivateCallRelayCandidatesEvent) => void
	) { }

	start() {
		if (this.disposed) throw new Error('Signaling bridge has been disposed.')
		if (this.started) return

		this.socket.ev.on('call', this.handleCallUpdates)
		this.socket.ev.on('call.raw', this.handleIncomingCallEvent)
		this.socket.ev.on('call.receipt.raw', this.handleIncomingReceiptEvent)
		this.socket.ev.on('connection.update', this.handleConnectionUpdate)
		this.unsubscribeCallCleanup = this.controller.onCallCleanup?.((callId, reason) => {
			const cleanupReason = reason === 'ended' ? 'terminated' : reason === 'timeout' ? 'timeout' : 'failure'
			this.clearCallRoute(callId, cleanupReason)
		})
		this.started = true
	}

	dispose() {
		if (this.disposed) return
		this.disposed = true

		if (this.started) {
			this.socket.ev.off('call', this.handleCallUpdates)
			this.socket.ev.off('call.raw', this.handleIncomingCallEvent)
			this.socket.ev.off('call.receipt.raw', this.handleIncomingReceiptEvent)
			this.socket.ev.off('connection.update', this.handleConnectionUpdate)
		}

		this.unsubscribeCallCleanup?.()
		this.unsubscribeCallCleanup = undefined
		this.groupCallIds.clear()
		this.privateCallIds.clear()
		this.routeByCallId.clear()
		this.tokenRequests.clear()
		this.diagnosticState.clear()
		this.relayCandidates.clear('disconnected')
	}

	/** Pass this method as the engine's onSignalingXmpp callback. */
	readonly onSignalingXmpp = (message: VoipOutboundSignalingMessage) => {
		const task = this.outgoingQueue.then(() => this.sendSignaling(message))
		this.outgoingQueue = task.catch(error => {
			this.log('failed to send VoIP signaling', error)
		})
		return task
	}

	/** Resolve peer devices through Baileys USync, preserving returned PN/LID JIDs. */
	async resolvePeerDeviceJids(jid: string): Promise<string[]> {
		this.assertActive()
		const aliases = await this.peerJids(jid)
		for (const alias of aliases) {
			const devices = await this.socket.getUSyncDevices([alias], false, false)
			const resolved = [
				...new Set(
					devices
						.map(device => device.jid)
						.filter(deviceJid => !!jidDecode(deviceJid)?.user)
						.map(toCallDeviceJid)
				)
			]
			if (resolved.length) return resolved
		}

		throw new Error('Baileys USync returned no devices for the VoIP peer.')
	}

	/** Resolve PN/LID aliases and device routes for a group call participant. */
	async resolveGroupParticipant(jid: string) {
		this.assertActive()
		const aliases = await this.peerJids(jid)
		const pnUserJids = [...new Set(aliases.filter(alias => alias.endsWith('@s.whatsapp.net')))]
		const lidUserJids = [...new Set(aliases.filter(alias => alias.endsWith('@lid')))]
		const deviceJidsCsv: string[] = []
		for (const alias of aliases) {
			const devices = await this.socket.getUSyncDevices([alias], false, false)
			deviceJidsCsv.push(...devices.map(device => device.jid).filter(value => !!jidDecode(value)?.user).map(toCallDeviceJid))
		}
		const uniqueDevices = [...new Set(deviceJidsCsv)]
		if (!uniqueDevices.length) throw new Error('Baileys USync returned no devices for a group call participant.')
		await this.socket.assertSessions(uniqueDevices)
		return { pnUserJids, lidUserJids, deviceJidsCsv: uniqueDevices }
	}

	private readonly handleCallUpdates = (calls: WACallEvent[]) => {
		if (this.disposed) return
		for (const call of calls) {
			if (call.isGroup && call.id) {
				this.groupCallIds.add(call.id)
			} else if (call.status === 'offer' && call.id && call.from) {
				try {
					this.privateCallIds.add(call.id)
					this.routeByCallId.set(call.id, this.preferDeviceJid(call.from, call.callerPn))
				} catch (error) {
					this.log('ignored private call update with invalid peer JID', error)
				}
			} else if (call.status === 'accept' && call.id && this.privateCallIds.has(call.id)) {
				this.relayCandidates.markAccepted(call.id)
			}
		}
	}

	private readonly handleConnectionUpdate = (update: { connection?: string }) => {
		if (update.connection === 'close') this.dispose()
	}

	private readonly handleIncomingCallEvent = (node: BinaryNode) => {
		if (this.disposed || this.processedCallNodes.has(node)) return
		this.processedCallNodes.add(node)

		const task = this.incomingQueue.then(() => this.handleIncomingCall(node))
		this.incomingQueue = task.catch(error => {
			this.log('failed to process incoming VoIP call signaling', error)
		})
	}

	private readonly handleIncomingReceiptEvent = (node: BinaryNode) => {
		if (this.disposed || this.processedReceiptNodes.has(node)) return
		this.processedReceiptNodes.add(node)

		const task = this.incomingQueue.then(() => this.handleIncomingReceipt(node))
		this.incomingQueue = task.catch(error => {
			this.log('failed to process incoming VoIP call receipt', error)
		})
	}

	private async sendSignaling(message: VoipOutboundSignalingMessage) {
		this.assertActive()
		const callId = message.callId.trim()
		const peerJid = message.peerJid.trim()
		const barePeerJid = toBareJid(peerJid)
		if (!callId || !barePeerJid) throw new TypeError('VoIP signaling requires a call ID and peer JID.')

		const callNode = await this.decodeSignalingPayload(asBytes(message.xmlPayload))
		const tag = callNode.tag
		this.diagnoseRelayNode('outgoing_signaling', callNode, callId)
		if (tag !== 'offer' && !this.routeByCallId.has(callId) && !this.groupCallIds.has(callId)) {
			throw new Error(`Unknown VoIP call ID: ${callId}`)
		}

		if (tag === 'offer' && !this.groupCallIds.has(callId)) this.privateCallIds.add(callId)
		this.routeByCallId.set(callId, this.routeByCallId.get(callId) ?? peerJid)
		const effectivePeerJid = this.routeByCallId.get(callId) ?? peerJid
		if (tag === 'offer' && !callNode.attrs['call-creator']) {
			const selfJid = this.socket.authState.creds.me?.lid ?? this.socket.authState.creds.me?.id
			if (!selfJid) throw new Error('Authenticated account identity is unavailable for VoIP signaling.')
			callNode.attrs['call-creator'] = toBareJid(selfJid)
		}

		if (tag === 'offer' && !this.groupCallIds.has(callId)) {
			const callCreator = this.normalizeCallCreator(callNode.attrs['call-creator'])
			if (callCreator) this.registerRelayIdentity({ callId, callCreator, peerJid: effectivePeerJid })
		}

		const destination = getBinaryNodeChild(callNode, 'destination')
		if (destination) {
			const destinations = getAllBinaryNodeChildren(destination)
			const rootCount = Number(getBinaryNodeChild(callNode, 'enc')?.attrs.count ?? 0)
			const count = Number.isFinite(rootCount) ? String(rootCount) : '0'
			let includeDeviceIdentity = false
			for (const destinationNode of destinations) {
				const targetJid = destinationNode.attrs.jid
				const encryptedNode = getBinaryNodeChild(destinationNode, 'enc')
				if (!targetJid || !encryptedNode || !(encryptedNode.content instanceof Uint8Array)) continue

				const encrypted = await this.encryptCallKey(
					targetJid,
					encryptedNode.content,
					count
				)
				includeDeviceIdentity ||= encrypted.shouldIncludeDeviceIdentity
				replaceChild(destinationNode, encrypted.node)
			}

			if (includeDeviceIdentity) this.appendDeviceIdentity(callNode)
			this.assertActive()
			await this.sendCallStanza(barePeerJid, callNode, tag, effectivePeerJid, callId)
			const cleanupReason = this.signalingCleanupReason(tag, callNode)
			if (cleanupReason) this.clearCallRoute(callId, cleanupReason)
			return
		}

		const encryptedNode = getBinaryNodeChild(callNode, 'enc')
		if (
			(tag === 'offer' || tag === 'accept' || tag === 'enc_rekey') &&
			encryptedNode &&
			encryptedNode.content instanceof Uint8Array
		) {
			const targetJid = toCallDeviceJid(effectivePeerJid)
			const encrypted = await this.encryptCallKey(
				targetJid,
				encryptedNode.content,
				encryptedNode.attrs.count ?? '0'
			)
			replaceChild(callNode, encrypted.node)
			if (encrypted.shouldIncludeDeviceIdentity) this.appendDeviceIdentity(callNode)
		}

		const routeTo = tag !== 'offer' && tag !== 'enc_rekey'
			? toBareJid(effectivePeerJid)
			: toCallDeviceJid(effectivePeerJid)
		this.assertActive()
		await this.sendCallStanza(routeTo, callNode, tag, effectivePeerJid, callId)
		const cleanupReason = this.signalingCleanupReason(tag, callNode)
		if (cleanupReason) this.clearCallRoute(callId, cleanupReason)
	}

	private async sendCallStanza(
		routeTo: string,
		callNode: BinaryNode,
		signalingTag: string,
		peerJid: string,
		callId: string
	) {
		this.assertActive()
		const stanzaId = this.socket.generateMessageTag()
		const ackPromise: Promise<{ ack?: BinaryNode; error?: unknown }> = this.socket
			.waitForMessage(stanzaId, ACK_TIMEOUT_MS)
			.then(
				ack => ({ ack }),
				error => ({ error })
			)
		try {
			await this.socket.sendNode({
				tag: 'call',
				attrs: { to: routeTo, id: stanzaId },
				content: [callNode]
			})
		} catch (error) {
			throw error
		}

		void this.deliverAck(ackPromise, signalingTag, peerJid, callId).catch(error => {
			this.log('failed to handle VoIP signaling ACK', error)
		})
	}

	private async deliverAck(
		ackPromise: Promise<{ ack?: BinaryNode; error?: unknown }>,
		signalingTag: string,
		peerJid: string,
		callId: string
	) {
		const result = await ackPromise
		if ('error' in result) throw result.error
		const ack = result.ack
		if (!ack) {
			throw new Error(`Timed out waiting for VoIP signaling ACK (${signalingTag}, call ${callId}).`)
		}
		this.diagnoseRelayNode('server_ack', ack, callId)
		if (this.disposed || !this.engine.isInitialized()) return

		const tcToken = await this.getTrustedContactToken(peerJid)
		await this.controller.handleSignalingAck({
			callId,
			payload: encodeBinaryNode(ack).toString('base64'),
			ackError: ack.attrs.error ?? '0',
			msgType: ack.attrs.type ?? signalingTag,
			peerJid,
			extraData: tcToken
		})
	}

	private async handleIncomingCall(node: BinaryNode) {
		const initialCallNode = getAllBinaryNodeChildren(node)[0]
		this.diagnoseRelayNode('incoming_signaling', node, childCallId(initialCallNode))
		this.assertActive()
		if (!this.engine.isInitialized()) return
		const originalCallNode = initialCallNode
		if (!originalCallNode) return

		const callId = childCallId(originalCallNode)
		if (!callId) return
		const tag = originalCallNode.tag
		const isGroupCall =
			originalCallNode.attrs.type === 'group' ||
			!!originalCallNode.attrs['group-jid'] ||
			this.groupCallIds.has(callId)

		if (isGroupCall) {
			this.groupCallIds.add(callId)
		} else if (!this.privateCallIds.has(callId) && !this.routeByCallId.has(callId)) {
			if (tag !== 'offer') return
		}

		const senderJid =
			originalCallNode.attrs.participant ||
			node.attrs.participant ||
			node.attrs.from ||
			originalCallNode.attrs['call-creator']
		if (!senderJid) throw new Error('Incoming VoIP call signaling has no peer JID.')

		const callNode = cloneNode(originalCallNode)
		const mappedPeer = this.routeByCallId.get(callId)
		const routePeer = this.preferDeviceJid(senderJid, mappedPeer)
		this.routeByCallId.set(callId, routePeer)
		if (!isGroupCall && tag === 'offer') this.privateCallIds.add(callId)
		const callCreator = isGroupCall ? undefined : this.resolveRelayCallCreator(callId, originalCallNode)
		const relayIdentity = callCreator
			? this.registerRelayIdentity(
					{ callId, callCreator, peerJid: routePeer },
					tag === 'accept' ? 'accepted' : 'offered'
				)
			: undefined
		const cleanupReason = this.signalingCleanupReason(tag, originalCallNode)
		if (!isGroupCall && cleanupReason) this.relayCandidates.cleanup(callId, cleanupReason)

		try {
			const encryptedNode = getBinaryNodeChild(callNode, 'enc')
			const usableNode = encryptedNode
				? await this.decryptCallKey(callNode, routePeer, encryptedNode)
				: callNode
			const tcToken = await this.getTrustedContactToken(routePeer)
			if (!this.engine.isInitialized()) {
				if (!isGroupCall) this.clearCallRoute(callId, 'failure')
				return
			}

			const payload = encodeBinaryNode(usableNode).toString('base64')
			const message: VoipInboundSignalingMessage = {
				callId,
				payload,
				tag: usableNode.tag,
				peerPlatform: Number(usableNode.attrs.platform ?? node.attrs.platform ?? 0),
				peerAppVersion: usableNode.attrs.version ?? node.attrs.version ?? '',
				epochId: usableNode.attrs.e ?? node.attrs.e ?? '0',
				timestamp: usableNode.attrs.t ?? node.attrs.t ?? '0',
				isOffline: !!(usableNode.attrs.offline ?? node.attrs.offline),
				peerJid: routePeer,
				tcToken
			}

			if (usableNode.tag === 'offer') {
				message.isOfferNotContact = false
				await this.controller.handleSignalingOffer(message)
			} else if (usableNode.tag === 'ack') {
				await this.controller.handleSignalingAck({
					callId,
					payload,
					ackError: usableNode.attrs.error ?? '0',
					msgType: usableNode.attrs.type ?? '',
					peerJid: routePeer,
					extraData: tcToken
				})
			} else {
				await this.controller.handleSignalingMessage(message)
			}

			if (relayIdentity && usableNode.tag !== 'terminate' && usableNode.tag !== 'reject') {
				if (usableNode.tag === 'accept') this.relayCandidates.markAccepted(callId)
				this.publishRelayCandidates(relayIdentity, originalCallNode)
			}
		} catch (error) {
			if (!isGroupCall) this.clearCallRoute(callId, 'failure')
			throw error
		} finally {
			if (cleanupReason) this.clearCallRoute(callId, cleanupReason)
		}
	}

	private clearCallRoute(callId: string, reason: PrivateCallRelayCleanupReason = 'failure') {
		this.groupCallIds.delete(callId)
		this.privateCallIds.delete(callId)
		this.routeByCallId.delete(callId)
		this.relayCandidates.cleanup(callId, reason)
	}

	private publishRelayCandidates(identity: PrivateCallRelayIdentity, callNode: BinaryNode) {
		try {
			const relayNodes = getAllBinaryNodeChildren(callNode).filter(child => child.tag === 'relay')
			if (!relayNodes.length) return

			const candidates: PrivateCallRelayCandidatesEvent['candidates'][number][] = []
			const errors: Array<{
				relayIndex: number
				te2Index: number
				error: Te2CandidateParseError
			}> = []
			relayNodes.forEach((relayNode, relayIndex) => {
				getAllBinaryNodeChildren(relayNode)
					.filter(child => child.tag === 'te2')
					.forEach((te2Node, te2Index) => {
						try {
							const result = parseTe2Candidate(te2Node)
							if (result.ok) candidates.push(result.candidate)
							else errors.push({ relayIndex, te2Index, error: result.error })
						} catch {
							errors.push({
								relayIndex,
								te2Index,
								error: {
									code: 'parse-failed',
									message: 'TE2 candidate could not be parsed.'
								}
							})
						}
					})
			})

			if (!candidates.length && !errors.length) return
			const update = this.relayCandidates.record(identity, candidates, errors)
			if (!update?.changed || !this.onRelayCandidates) return
			this.onRelayCandidates({
				callId: identity.callId,
				callCreator: identity.callCreator,
				...(identity.peerJid ? { peerJid: identity.peerJid } : {}),
				candidates: update.candidates,
				errors: update.errors
			})
		} catch {
			this.logRelayFailure('failed to update private-call relay candidate state', identity.callId)
		}
	}

	private resolveRelayCallCreator(callId: string, callNode: BinaryNode): string | undefined {
		const explicit = callNode.attrs['call-creator']
		if (explicit !== undefined) return this.normalizeCallCreator(explicit)
		return this.relayCandidates.get(callId)?.identity.callCreator
	}

	private normalizeCallCreator(callCreator: string | undefined): string | undefined {
		if (!callCreator || !jidDecode(callCreator)?.user) return undefined
		return toBareJid(callCreator)
	}

	private registerRelayIdentity(
		identity: PrivateCallRelayIdentity,
		lifecycleStatus: 'offered' | 'accepted' = 'offered'
	): PrivateCallRelayIdentity | undefined {
		if (this.relayCandidates.register(identity, lifecycleStatus)) {
			return this.relayCandidates.get(identity.callId.trim())?.identity
		}

		this.logRelayFailure('ignored relay update with conflicting call identity', identity.callId)
		return undefined
	}

	private signalingCleanupReason(tag: string, callNode: BinaryNode): PrivateCallRelayCleanupReason | undefined {
		if (tag === 'reject') return 'rejected'
		if (tag === 'terminate') return callNode.attrs.reason === 'timeout' ? 'timeout' : 'terminated'
		return undefined
	}

	private logRelayFailure(message: string, callId: string) {
		try {
			this.log(message, { callId: diagnosticCallId(callId) })
		} catch {
			// Relay diagnostics must not alter signaling behavior.
		}
	}

	private async handleIncomingReceipt(node: BinaryNode) {
		const initialReceiptChild = getAllBinaryNodeChildren(node)[0]
		this.diagnoseRelayNode('incoming_receipt', node, childCallId(initialReceiptChild))
		this.assertActive()
		if (!this.engine.isInitialized()) return
		const receiptChild = initialReceiptChild
		if (!receiptChild) return
		const callId = childCallId(receiptChild)
		if (!callId || (!this.groupCallIds.has(callId) && !this.routeByCallId.has(callId))) return

		const peerJid = this.preferDeviceJid(
			this.routeByCallId.get(callId),
			node.attrs.from,
			receiptChild.attrs['call-creator']
		)
		this.routeByCallId.set(callId, peerJid)
		const tcToken = await this.getTrustedContactToken(peerJid)
		if (!this.engine.isInitialized()) return

		await this.controller.handleSignalingReceipt({
			callId,
			payload: encodeBinaryNode(node).toString('base64'),
			peerJid,
			tcToken
		})
	}

	private diagnoseRelayNode(event: string, node: BinaryNode, callId?: string) {
		if (!this.relayDiagnostics) return

		try {
			const summary = diagnosticNodeSummary(node)
			const correlationId = diagnosticCallId(callId ?? childCallId(node))
			if (summary.rootTag === 'accept' || summary.directChildTags.includes('accept')) {
				if (correlationId) {
					const state = this.diagnosticState.get(correlationId) ?? { accepted: false, relayUpdates: 0 }
					state.accepted = true
					this.diagnosticState.set(correlationId, state)
				}
			}

			let state: { accepted: boolean; relayUpdates: number } | undefined
			if (correlationId) {
				state = this.diagnosticState.get(correlationId) ?? { accepted: false, relayUpdates: 0 }
				if (summary.relayCount > 0) state.relayUpdates++
				this.diagnosticState.set(correlationId, state)
			}

			this.log('[VOIP RELAY DIAGNOSTIC]', {
				event,
				callRef: correlationId ?? 'unassociated',
				rootTag: summary.rootTag,
				relayCountInNode: summary.relayCount,
				relayUpdateNumber: state?.relayUpdates ?? 0,
				acceptObserved: state?.accepted ?? false,
				relayTiming: summary.relayCount === 0
					? 'no-relay-block'
					: state?.accepted
						? 'at-or-after-accept-observed'
						: 'before-accept-observed',
				summary
			})
		} catch {
			// Diagnostics are best-effort and must not affect signaling.
		}
	}

	private async encryptCallKey(targetJid: string, callKey: Uint8Array, count: string) {
		const primary = this.primaryDeviceJid(targetJid)
		const targets = primary && primary !== targetJid ? [primary, targetJid] : [targetJid]
		await this.ensureSessions(targets, false)

		const { type, ciphertext } = await this.socket.signalRepository.encryptMessage({
			jid: targetJid,
			data: encodeWAMessage({ call: { callKey: Buffer.from(callKey) } })
		})

		return {
			node: {
				tag: 'enc',
				attrs: { v: '2', type, count },
				content: Buffer.from(ciphertext)
			} satisfies BinaryNode,
			shouldIncludeDeviceIdentity: type === 'pkmsg'
		}
	}

	private async decryptCallKey(callNode: BinaryNode, peerJid: string, encryptedNode: BinaryNode) {
		const type = encryptedNode.attrs.type
		if ((type !== 'pkmsg' && type !== 'msg') || !(encryptedNode.content instanceof Uint8Array)) {
			throw new Error('Incoming VoIP call key uses an unsupported Signal message type.')
		}

		const candidates = [peerJid, ...(await this.peerJids(peerJid))]
		const deviceCandidates = [
			...new Set(
				candidates.map(jid => (jidDecode(jid)?.device === undefined ? toCallDeviceJid(jid) : jid))
			)
		]
		let lastError: unknown
		for (const jid of deviceCandidates) {
			try {
				const decrypted = await this.socket.signalRepository.decryptMessage({
					jid,
					type,
					ciphertext: encryptedNode.content
				})
				const message = proto.Message.decode(unpadRandomMax16(decrypted))
				const callKey = message.call?.callKey
				if (!callKey?.length) throw new Error('Decrypted VoIP signaling has no call key.')
				encryptedNode.content = Buffer.from(callKey)
				return callNode
			} catch (error) {
				lastError = error
			}
		}

		if (lastError instanceof Error) throw lastError
		throw new Error('Could not decrypt the incoming VoIP call key.')
	}

	private appendDeviceIdentity(node: BinaryNode) {
		if (getBinaryNodeChild(node, 'device-identity')) return
		const account = this.socket.authState.creds.account
		if (!account) throw new Error('Signal pre-key message requires the stored device identity.')

		const children = getAllBinaryNodeChildren(node)
		children.push({
			tag: 'device-identity',
			attrs: {},
			content: encodeSignedDeviceIdentity(account, true)
		})
		setChildren(node, children)
	}

	private async ensureSessions(jids: string[], force: boolean) {
		const targets = [...new Set(jids.map(toCallDeviceJid))]
		await this.socket.assertSessions(targets, force)
	}

	private async peerJids(jid: string) {
		const normalized = toBareJid(jid)
		const candidates = new Set([normalized])
		try {
			const lid = await this.getLidForPn(normalized)
			if (lid) candidates.add(toBareJid(lid))
		} catch {
			// The received JID remains usable when no mapping is available.
		}
		try {
			const pn = await this.socket.signalRepository.lidMapping.getPNForLID(normalized)
			if (pn) candidates.add(toBareJid(pn))
		} catch {
			// The received JID remains usable when no mapping is available.
		}
		return [...candidates]
	}

	private preferDeviceJid(...jids: Array<string | undefined>) {
		for (const candidate of jids) {
			if (!candidate) continue
			const decoded = jidDecode(candidate)
			if (decoded?.user && decoded.device !== undefined) return candidate
		}
		for (const candidate of jids) {
			if (candidate && jidDecode(candidate)?.user) return toCallDeviceJid(candidate)
		}
		throw new Error('VoIP signaling did not contain a valid peer JID.')
	}

	private primaryDeviceJid(jid: string) {
		const decoded = jidDecode(jid)
		if (!decoded?.user || decoded.device === undefined || decoded.device === 0) return undefined
		return `${decoded.user}:0@${decoded.server}`
	}

	private async getLidForPn(jid: string) {
		try {
			return await this.socket.signalRepository.lidMapping.getLIDForPN(jid)
		} catch {
			return null
		}
	}

	private async getTrustedContactToken(peerJid: string): Promise<Uint8Array | undefined> {
		this.assertActive()
		const peer = toBareJid(peerJid)
		const candidates = await this.peerJids(peer)
		for (const candidate of candidates) {
			const token = await this.readTrustedContactToken(candidate)
			if (token) return token
		}

		const storageJid = await resolveTcTokenJid(
			peer,
			jid => this.getLidForPn(jid)
		)
		const current = this.tokenRequests.get(storageJid)
		if (current) return current

		const request = this.requestTrustedContactToken(peer, storageJid)
		this.tokenRequests.set(storageJid, request)
		try {
			return await request
		} finally {
			this.tokenRequests.delete(storageJid)
		}
	}

	private async readTrustedContactToken(peerJid: string) {
		const content = await buildTcTokenFromJid({
			authState: { keys: this.socket.authState.keys },
			jid: peerJid,
			getLIDForPN: jid => this.getLidForPn(jid)
		})
		const tokenNode = content?.find(child => child.tag === 'tctoken')
		return tokenNode?.content instanceof Uint8Array ? Buffer.from(tokenNode.content) : undefined
	}

	private async requestTrustedContactToken(peerJid: string, fallbackJid: string) {
		try {
			const result = await this.socket.query(
				{
					tag: 'iq',
					attrs: { to: S_WHATSAPP_NET, type: 'set', xmlns: 'privacy' },
					content: [
						{
							tag: 'tokens',
							attrs: {},
							content: [
								{
									tag: 'token',
									attrs: {
										jid: peerJid,
										t: String(Math.floor(Date.now() / 1000)),
										type: 'trusted_contact'
									}
								}
							]
						}
					]
				},
				TC_TOKEN_REQUEST_TIMEOUT_MS
			)
			if (result) {
				const storedJids = new Set<string>()
				await storeTcTokensFromIqResult({
					result,
					fallbackJid,
					keys: this.socket.authState.keys,
					getLIDForPN: jid => this.getLidForPn(jid),
					onNewJidStored: jid => storedJids.add(jid)
				})
				if (storedJids.size) {
					const indexWrite = await buildMergedTcTokenIndexWrite(this.socket.authState.keys, storedJids)
					await this.socket.authState.keys.set({ tctoken: indexWrite })
				}
			}
			return await this.readTrustedContactToken(peerJid)
		} catch (error) {
			this.log('failed to request peer privacy token for VoIP signaling', error)
			return undefined
		}
	}

	private async decodeSignalingPayload(payload: Buffer) {
		try {
			return await decodeBinaryNode(Buffer.concat([Buffer.from([0]), payload]))
		} catch {
			return await decodeBinaryNode(payload)
		}
	}

	private assertActive() {
		if (this.disposed) throw new Error('Signaling bridge has been disposed.')
	}
}
