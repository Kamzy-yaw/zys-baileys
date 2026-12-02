import type { EventEmitter } from 'node:events'

export interface VoipClientOptions {
	debug?: boolean
	logger?: (...args: unknown[]) => void
	ffmpegPath?: string
	wasmPath?: string
	wasmBinary?: Uint8Array | Buffer
	resourcesPath?: string
	storageDir?: string
}

export interface VoipCallOptions {
	durationMs?: number
	audioSource?: string
	playlist?: string[]
	endWhenQueueEmpty?: boolean
	idleGraceMs?: number
	audioStartDelayMs?: number
	video?: boolean
	isVideo?: boolean
	videoSource?: string
	videoPlaylist?: string[]
	screenShare?: boolean
	participants?: string[]
	metadata?: unknown
}

export interface VoipCallInvite {
	callId: string
	callCreatorJid: string
	groupJid?: string
	initialPeerJid?: string
	pnUserJids?: string[]
	lidUserJids?: string[]
	deviceJidsCsv?: string[]
	chatName?: string
}

export interface VoipCall extends EventEmitter {
	readonly callId: string
	readonly state: number
	readonly groupJid?: string
	end(): void
	mute(muted: boolean): void
	waitForEnd(): Promise<string>
	play(source: string): boolean
	enqueue(source: string | string[]): number
	skip(): boolean
	queued(): number
	nowPlaying(): string | null
}

export interface VoipClient {
	connect(): Promise<void>
	attach(socket: unknown): Promise<void>
	call(phoneNumber: string, options?: VoipCallOptions): Promise<VoipCall>
	callGroup(groupJid: string, options?: VoipCallOptions): Promise<VoipCall>
	joinGroupCall(invite: VoipCallInvite, options?: VoipCallOptions): Promise<VoipCall>
	disconnect(): void
	resetCallState(): void
}

type ProviderModule = {
	makeVoipClient?: (socket: unknown, options?: VoipClientOptions) => Promise<VoipClient>
}

let providerFactory: ProviderModule['makeVoipClient']

const loadProvider = async () => {
	if (providerFactory) {
		return providerFactory
	}

	const moduleName: string = '@yydz/baileys'
	let provider: ProviderModule

	try {
		provider = (await import(moduleName)) as ProviderModule
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error)
		throw new Error(
			'VoIP support needs the optional packages "@yydz/baileys" and "@roamhq/wrtc". ' +
				'Install them with: npm install @yydz/baileys @roamhq/wrtc. ' +
				'Provider load failed: ' +
				detail
		)
	}

	if (typeof provider.makeVoipClient !== 'function') {
		throw new Error('The installed @yydz/baileys package does not export makeVoipClient().')
	}

	providerFactory = provider.makeVoipClient.bind(provider)
	return providerFactory
}

/**
 * Attach the optional VoIP engine to an already-authenticated ZysBaileys socket.
 * This does not create another WhatsApp connection or request another pairing code.
 */
export const makeVoipClient = async (
	socket: unknown,
	options: VoipClientOptions = {}
): Promise<VoipClient> => {
	if (!socket || typeof socket !== 'object') {
		throw new TypeError('makeVoipClient() requires an existing authenticated Baileys socket.')
	}

	const factory = await loadProvider()
	return factory(socket, options)
}
