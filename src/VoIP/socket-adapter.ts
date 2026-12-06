import type { AuthenticationState, BaileysEventEmitter, GroupMetadata, SignalRepositoryWithLIDStore } from '../Types'
import type { BinaryNode, JidWithDevice } from '../WABinary'

type SocketWebSocket = {
	isOpen: boolean
	on: (event: string, listener: (...args: unknown[]) => void) => unknown
	off: (event: string, listener: (...args: unknown[]) => void) => unknown
	emit: (event: string, ...args: unknown[]) => unknown
}

type VoipDeviceWithJid = JidWithDevice & {
	jid: string
}

type VoipSocketSource = {
	ev: BaileysEventEmitter
	ws: SocketWebSocket
	authState: AuthenticationState
	signalRepository: SignalRepositoryWithLIDStore
	assertSessions: (jids: string[], force?: boolean) => Promise<boolean>
	getUSyncDevices: (
		jids: string[],
		useCache: boolean,
		ignoreZeroDevices: boolean
	) => Promise<VoipDeviceWithJid[]>
	groupMetadata: (jid: string) => Promise<GroupMetadata>
	query: (node: BinaryNode, timeoutMs?: number) => Promise<BinaryNode | undefined>
	waitForMessage: <T>(msgId: string, timeoutMs?: number) => Promise<T | undefined>
	sendNode: (node: BinaryNode) => Promise<unknown>
	generateMessageTag: () => string
	registerSocketEndHandler: (handler: (error: Error | undefined) => void | Promise<void>) => void
}

export interface VoipSocketAdapter {
	readonly socket: VoipSocketSource
	readonly ev: BaileysEventEmitter
	readonly ws: SocketWebSocket
	readonly authState: AuthenticationState
	readonly signalRepository: SignalRepositoryWithLIDStore
	readonly assertSessions: VoipSocketSource['assertSessions']
	readonly getUSyncDevices: VoipSocketSource['getUSyncDevices']
	readonly groupMetadata: VoipSocketSource['groupMetadata']
	readonly query: VoipSocketSource['query']
	readonly waitForMessage: (msgId: string, timeoutMs?: number) => Promise<BinaryNode | undefined>
	readonly sendNode: VoipSocketSource['sendNode']
	readonly generateMessageTag: VoipSocketSource['generateMessageTag']
	onSocketEnd(handler: (error: Error | undefined) => void | Promise<void>): void
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null

const hasMethods = (
	value: unknown,
	methods: readonly string[]
): value is Record<string, (...args: unknown[]) => unknown> =>
	isObject(value) && methods.every(method => typeof value[method] === 'function')

/**
 * Validates the runtime dependencies used by VoIP and retains the existing socket.
 */
export const createVoipSocketAdapter = (socket: unknown): VoipSocketAdapter => {
	if (!isObject(socket)) {
		throw new TypeError('VoIP requires an existing authenticated Baileys socket.')
	}

	const source = socket as unknown as VoipSocketSource

	if (!hasMethods(source.ev, ['on', 'off', 'emit'])) {
		throw new TypeError('Invalid Baileys socket: event emitter is missing.')
	}

	if (
		!hasMethods(source.ws, ['on', 'off', 'emit']) ||
		typeof source.ws.isOpen !== 'boolean'
	) {
		throw new TypeError('Invalid Baileys socket: WebSocket is missing.')
	}

	if (
		!isObject(source.authState) ||
		!isObject(source.authState.creds) ||
		!isObject(source.authState.keys) ||
		typeof source.authState.keys.get !== 'function' ||
		typeof source.authState.keys.set !== 'function' ||
		!source.authState.creds.me?.id
	) {
		throw new TypeError('Invalid Baileys socket: authenticated state is incomplete.')
	}

	if (
		!isObject(source.signalRepository) ||
		!hasMethods(source.signalRepository, [
			'encryptMessage',
			'decryptMessage'
		]) ||
		!hasMethods(source.signalRepository.lidMapping, [
			'getLIDForPN',
			'getPNForLID',
			'storeLIDPNMappings'
		])
	) {
		throw new TypeError('Invalid Baileys socket: Signal repository is incomplete.')
	}

	if (
		typeof source.assertSessions !== 'function' ||
		typeof source.getUSyncDevices !== 'function' ||
		typeof source.groupMetadata !== 'function' ||
		typeof source.query !== 'function' ||
		typeof source.waitForMessage !== 'function' ||
		typeof source.sendNode !== 'function' ||
		typeof source.generateMessageTag !== 'function' ||
		typeof source.registerSocketEndHandler !== 'function'
	) {
		throw new TypeError('Invalid Baileys socket: required socket methods are missing.')
	}

	return {
		socket: source,
		ev: source.ev,
		ws: source.ws,
		authState: source.authState,
		signalRepository: source.signalRepository,
		assertSessions: source.assertSessions,
		getUSyncDevices: source.getUSyncDevices,
		groupMetadata: source.groupMetadata,
		query: source.query,
		waitForMessage: (msgId, timeoutMs) => source.waitForMessage<BinaryNode>(msgId, timeoutMs),
		sendNode: source.sendNode,
		generateMessageTag: source.generateMessageTag,
		onSocketEnd: handler => source.registerSocketEndHandler(handler)
	}
}
