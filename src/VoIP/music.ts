import { spawn } from 'node:child_process'
import type { VoipCall } from './index.js'

export interface MusicResolverOptions {
	ytDlpPath?: string
	timeoutMs?: number
}

const MAX_INPUT_LENGTH = 2048
const MAX_OUTPUT_LENGTH = 64 * 1024

export const isYouTubeUrl = (value: string) => {
	try {
		const hostname = new URL(value).hostname.toLowerCase()
		return (
			hostname === 'youtu.be' ||
			hostname === 'youtube.com' ||
			hostname.endsWith('.youtube.com') ||
			hostname === 'youtube-nocookie.com' ||
			hostname.endsWith('.youtube-nocookie.com')
		)
	} catch {
		return false
	}
}

const parseHttpUrl = (value: string) => {
	try {
		const url = new URL(value)
		return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined
	} catch {
		return undefined
	}
}

const resolveWithYtDlp = (target: string, options: MusicResolverOptions): Promise<string> => {
	const executable = options.ytDlpPath || process.env.YT_DLP_PATH || 'yt-dlp'
	const timeoutMs = options.timeoutMs ?? 30_000

	return new Promise((resolve, reject) => {
		const child = spawn(
			executable,
			['--no-playlist', '--no-warnings', '--quiet', '--get-url', '--format', 'bestaudio/best', '--', target],
			{
				stdio: ['ignore', 'pipe', 'pipe'],
				windowsHide: true
			}
		)

		let stdout = ''
		let stderr = ''
		let outputTooLarge = false
		let settled = false

		const finish = (error?: Error, result?: string) => {
			if (settled) {
				return
			}

			settled = true
			clearTimeout(timer)

			if (error) {
				reject(error)
			} else {
				resolve(result!)
			}
		}

		const timer = setTimeout(() => {
			child.kill()
			finish(new Error('yt-dlp timed out while resolving the music source.'))
		}, timeoutMs)

		child.stdout.setEncoding('utf8')
		child.stderr.setEncoding('utf8')

		child.stdout.on('data', chunk => {
			stdout += String(chunk)
			if (stdout.length > MAX_OUTPUT_LENGTH) {
				outputTooLarge = true
				child.kill()
			}
		})

		child.stderr.on('data', chunk => {
			stderr = (stderr + String(chunk)).slice(-4096)
		})

		child.once('error', error => {
			finish(
				new Error(
					'Could not start yt-dlp. Install yt-dlp and make sure it is available on PATH. ' +
						error.message
				)
			)
		})

		child.once('close', code => {
			if (outputTooLarge) {
				finish(new Error('yt-dlp returned too much output; the request was stopped.'))
				return
			}

			const resolvedUrl = stdout
				.split(/\r?\n/)
				.map(line => line.trim())
				.find(Boolean)

			if (code !== 0 || !resolvedUrl) {
				finish(
					new Error(
						'yt-dlp could not resolve this music request. ' +
							(stderr.trim() || 'Check the query, URL, and yt-dlp installation.')
					)
				)
				return
			}

			const parsed = parseHttpUrl(resolvedUrl)
			if (!parsed) {
				finish(new Error('yt-dlp returned an unsupported media URL.'))
				return
			}

			finish(undefined, parsed.toString())
		})
	})
}

/**
 * Resolve a YouTube URL or search query with yt-dlp.
 * Direct HTTP(S) audio URLs are passed to FFmpeg unchanged.
 */
export const resolveMusicSource = async (
	input: string,
	options: MusicResolverOptions = {}
): Promise<string> => {
	const value = input.trim()

	if (!value) {
		throw new Error('Music query or URL cannot be empty.')
	}

	if (value.length > MAX_INPUT_LENGTH) {
		throw new Error('Music query or URL is too long.')
	}

	const url = parseHttpUrl(value)
	if (url) {
		return isYouTubeUrl(value) ? resolveWithYtDlp(url.toString(), options) : url.toString()
	}

	if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
		throw new Error('Only HTTP(S) URLs are supported as direct music sources.')
	}

	return resolveWithYtDlp('ytsearch1:' + value, options)
}

export class MusicStreamSession {
	private pending: Promise<void> = Promise.resolve()
	private closed = false

	constructor(
		private readonly call: VoipCall,
		private readonly resolverOptions: MusicResolverOptions = {}
	) {}

	play(input: string): Promise<boolean> {
		return this.run(async () => {
			const source = await resolveMusicSource(input, this.resolverOptions)
			this.assertOpen()
			return this.call.play(source)
		})
	}

	enqueue(input: string): Promise<number> {
		return this.run(async () => {
			const source = await resolveMusicSource(input, this.resolverOptions)
			this.assertOpen()
			return this.call.enqueue(source)
		})
	}

	skip() {
		this.assertOpen()
		return this.call.skip()
	}

	queued() {
		return this.call.queued()
	}

	nowPlaying() {
		return this.call.nowPlaying()
	}

	close() {
		this.closed = true
	}

	private assertOpen() {
		if (this.closed) {
			throw new Error('This music streaming session has already ended.')
		}
	}

	private run<T>(task: () => Promise<T>): Promise<T> {
		const result = this.pending.then(task)
		this.pending = result.then(
			() => undefined,
			() => undefined
		)
		return result
	}
}
