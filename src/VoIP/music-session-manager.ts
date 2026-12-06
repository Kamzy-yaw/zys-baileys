import type { VoipCall, VoipCallOptions } from './index.js'
import { MusicStreamSession, type MusicResolverOptions } from './music.js'

interface MusicCallProvider {
	call(phoneNumber: string, options?: VoipCallOptions): Promise<VoipCall>
	callGroup(groupJid: string, options?: VoipCallOptions): Promise<VoipCall>
}

export interface VoipMusicSessionManagerOptions {
	/** Maximum lifetime for a call. Defaults to two hours. */
	maxDurationMs?: number
	/** Default lifetime when startPrivate/startGroup does not specify durationMs. */
	defaultDurationMs?: number
	resolver?: MusicResolverOptions
}

type ActiveSession = {
	target: string
	music: MusicStreamSession
	call: VoipCall
	timer?: NodeJS.Timeout
}

const DEFAULT_SESSION_DURATION_MS = 2 * 60 * 60 * 1000

/**
 * Manages one music call on a single WhatsApp socket.
 * The underlying VoIP provider also permits only one active call per client.
 */
export class VoipMusicSessionManager {
	private active?: ActiveSession
	private starting = false
	private readonly maxDurationMs: number
	private readonly defaultDurationMs: number
	private readonly resolverOptions: MusicResolverOptions

	constructor(
		private readonly voip: MusicCallProvider,
		options: VoipMusicSessionManagerOptions = {}
	) {
		this.maxDurationMs = options.maxDurationMs ?? DEFAULT_SESSION_DURATION_MS
		this.defaultDurationMs = options.defaultDurationMs ?? this.maxDurationMs
		this.resolverOptions = options.resolver ?? {}

		if (!Number.isFinite(this.maxDurationMs) || this.maxDurationMs <= 0) {
			throw new RangeError('maxDurationMs must be a positive finite number.')
		}

		if (!Number.isFinite(this.defaultDurationMs) || this.defaultDurationMs <= 0) {
			throw new RangeError('defaultDurationMs must be a positive finite number.')
		}
	}

	get isActive() {
		return !!this.active
	}

	get activeTarget() {
		return this.active?.target
	}

	async startPrivate(phoneNumber: string, options: VoipCallOptions = {}) {
		const normalizedNumber = phoneNumber.replace(/\D/g, '')
		if (!normalizedNumber) {
			throw new Error('A valid phone number is required to start a private call.')
		}

		const callOptions = this.createCallOptions(options)
		return this.startSession('private:' + normalizedNumber, callOptions.durationMs!, () =>
			this.voip.call(normalizedNumber, callOptions)
		)
	}

	async startGroup(groupJid: string, options: VoipCallOptions = {}) {
		if (!groupJid.endsWith('@g.us')) {
			throw new Error('startGroup() requires a WhatsApp group JID ending in @g.us.')
		}

		const callOptions = this.createCallOptions(options)
		return this.startSession('group:' + groupJid, callOptions.durationMs!, () =>
			this.voip.callGroup(groupJid, callOptions)
		)
	}

	play(input: string) {
		return this.requireActive().music.play(input)
	}

	enqueue(input: string) {
		return this.requireActive().music.enqueue(input)
	}

	skip() {
		return this.requireActive().music.skip()
	}

	queued() {
		return this.requireActive().music.queued()
	}

	nowPlaying() {
		return this.requireActive().music.nowPlaying()
	}

	leave() {
		const active = this.active
		if (!active) {
			return false
		}

		this.clearSession(active)
		try {
			active.call.end()
		} catch {
			// Cleanup must complete even if the underlying provider throws while hanging up.
		}
		return true
	}

	private createCallOptions(options: VoipCallOptions): VoipCallOptions {
		const requestedDuration = options.durationMs ?? this.defaultDurationMs
		if (!Number.isFinite(requestedDuration) || requestedDuration <= 0) {
			throw new RangeError('durationMs must be a positive finite number.')
		}

		return {
			...options,
			audioSource: options.audioSource ?? 'silence',
			endWhenQueueEmpty: false,
			durationMs: Math.min(Math.floor(requestedDuration), this.maxDurationMs)
		}
	}

	private async startSession(
		target: string,
		durationMs: number,
		startCall: () => ReturnType<MusicCallProvider['call']>
	) {
		if (this.active || this.starting) {
			throw new Error(
				this.active
					? 'This WhatsApp socket already has an active music call for ' + this.active.target + '.'
					: 'A music call is already being started for this WhatsApp socket.'
			)
		}

		this.starting = true
		try {
			const call = await startCall()
			const music = new MusicStreamSession(call, this.resolverOptions)
			const active: ActiveSession = { target, call, music }
			this.active = active

			call.once('ended', () => this.clearSession(active))
			active.timer = setTimeout(() => {
				if (this.active === active) {
					this.leave()
				}
			}, durationMs)

			return music
		} finally {
			this.starting = false
		}
	}

	private requireActive() {
		if (!this.active) {
			throw new Error('No active music call. Start a call before requesting music.')
		}
		return this.active
	}

	private clearSession(active: ActiveSession) {
		if (this.active !== active) {
			return
		}

		if (active.timer) {
			clearTimeout(active.timer)
		}

		active.music.close()
		this.active = undefined
	}
}
