import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams, SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { type Buffer } from 'node:buffer'
import {
	IpcFrameParser,
	IpcMessageType,
	decodeControlPayload,
	encodeControlPayload,
	encodeFrame,
	makeAudioPayload,
	IPC_HEADER_BYTES,
	IPC_AUDIO_PAYLOAD_BYTES,
	IPC_MAX_AUDIO_PAYLOAD_BYTES,
	IPC_MAX_BINARY_PAYLOAD_BYTES,
	IPC_MAX_CONTROL_PAYLOAD_BYTES,
	type IpcFrame
} from './protocol.js'

export interface EngineProcessOptions {
	command: string
	args?: string[]
	cwd?: string
	env?: NodeJS.ProcessEnv
	handshakeTimeoutMs?: number
	requestTimeoutMs?: number
	shutdownTimeoutMs?: number
	stderr?: (chunk: string) => void
}

export interface EngineHelloAck {
	protocolVersion: number
	engineVersion: string
	capabilities: string[]
	maxPayloads: {
		control: number
		audio: number
		binary: number
	}
}

interface PendingRequest {
	expectedType: IpcMessageType
	sessionId: number
	resolve: (value: Record<string, unknown>) => void
	reject: (error: Error) => void
	timer: NodeJS.Timeout
}

const MAX_PENDING_REQUESTS = 1024
const MAX_QUEUED_AUDIO_BYTES = (IPC_HEADER_BYTES + IPC_AUDIO_PAYLOAD_BYTES) * 3

export class ZysVoipEngineProcess extends EventEmitter {
	private readonly parser = new IpcFrameParser()
	private readonly pending = new Map<number, PendingRequest>()
	private nextRequestId = 1
	private ready = false
	private closed = false
	private shuttingDown = false
	private stderrBuffer = ''
	private readonly requestTimeoutMs: number
	private readonly shutdownTimeoutMs: number

	private constructor(
		private readonly child: ChildProcessWithoutNullStreams,
		private readonly options: EngineProcessOptions
	) {
		super()
		this.requestTimeoutMs = options.requestTimeoutMs ?? 5000
		this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 1500

		child.stdout.on('data', (chunk: Buffer) => this.handleStdout(chunk))
		child.stderr.on('data', (chunk: Buffer) => this.handleStderr(chunk))
		child.once('error', error => this.fail(error))
		child.once('exit', (code, signal) => {
			try {
				this.parser.finish()
			} catch (error) {
				this.emit('engine.error', error instanceof Error ? error : new Error(String(error)))
			}
			if (this.stderrBuffer) {
				this.options.stderr?.(this.stderrBuffer)
				this.emit('engine.stderr', this.stderrBuffer)
				this.stderrBuffer = ''
			}
			this.closed = true
			this.ready = false
			const exitError = new Error(
				`VoIP engine exited (code=${String(code)}, signal=${String(signal)}).`
			)
			this.fail(exitError, !this.shuttingDown)
			this.emit('engine.exit', { code, signal })
		})
	}

	static async launch(options: EngineProcessOptions): Promise<ZysVoipEngineProcess> {
		const spawnOptions: SpawnOptions = {
			cwd: options.cwd,
			env: options.env ?? process.env,
			windowsHide: true,
			stdio: ['pipe', 'pipe', 'pipe']
		}
		const child = spawn(options.command, options.args ?? [], spawnOptions)
		if (!child.stdin || !child.stdout || !child.stderr) {
			child.kill()
			throw new Error('Failed to create private stdio pipes for the VoIP engine.')
		}

		const engine = new ZysVoipEngineProcess(child as ChildProcessWithoutNullStreams, options)
		await new Promise<void>((resolve, reject) => {
			const onSpawn = () => {
				child.off('error', onError)
				resolve()
			}
			const onError = (error: Error) => {
				child.off('spawn', onSpawn)
				reject(error)
			}
			child.once('spawn', onSpawn)
			child.once('error', onError)
		})

		try {
			const response = await engine.request(
				IpcMessageType.HELLO,
				{
					protocolVersion: 1,
					client: 'zys-baileys',
					clientVersion: '7.0.0',
					requiredCapabilities: ['ipc.v1']
				},
				IpcMessageType.HELLO_ACK,
				options.handshakeTimeoutMs ?? 5000
			)
			const ack = response as unknown as EngineHelloAck
			if (
				ack.protocolVersion !== 1 ||
				typeof ack.engineVersion !== 'string' ||
				ack.engineVersion.length === 0 ||
				!Array.isArray(ack.capabilities) ||
				!ack.capabilities.every(capability => typeof capability === 'string') ||
				!ack.capabilities.includes('ipc.v1') ||
				!ack.capabilities.includes('control.json') ||
				!ack.maxPayloads ||
				!Number.isInteger(ack.maxPayloads.control) ||
				!Number.isInteger(ack.maxPayloads.audio) ||
				!Number.isInteger(ack.maxPayloads.binary) ||
				ack.maxPayloads.control < 1 || ack.maxPayloads.control > IPC_MAX_CONTROL_PAYLOAD_BYTES ||
				ack.maxPayloads.audio < IPC_AUDIO_PAYLOAD_BYTES || ack.maxPayloads.audio > IPC_MAX_AUDIO_PAYLOAD_BYTES ||
				ack.maxPayloads.binary < 0 || ack.maxPayloads.binary > IPC_MAX_BINARY_PAYLOAD_BYTES
			) {
				throw new Error('VoIP engine returned an incompatible HELLO_ACK.')
			}
			engine.ready = true
			return engine
		} catch (error) {
			await engine.terminate()
			throw error
		}
	}

	get isReady() {
		return this.ready && !this.closed
	}

	request(
		type: IpcMessageType,
		payload: Record<string, unknown>,
		expectedType: IpcMessageType,
		timeoutMs = this.requestTimeoutMs,
		sessionId = 0
	) {
		if (this.closed) {
			return Promise.reject(new Error('VoIP engine process is closed.'))
		}
		const processCommand =
			type === IpcMessageType.HELLO ||
			type === IpcMessageType.PING ||
			type === IpcMessageType.SHUTDOWN
		const sessionCommand =
			type === IpcMessageType.SESSION_START ||
			type === IpcMessageType.SESSION_UPDATE ||
			type === IpcMessageType.SESSION_STOP ||
			type === IpcMessageType.SESSION_MUTE
		if (!processCommand && !sessionCommand) {
			return Promise.reject(new Error(`IPC message type ${type} is not a client command.`))
		}
		if (type === IpcMessageType.HELLO && this.ready) {
			return Promise.reject(new Error('VoIP engine handshake has already completed.'))
		}
		if (type !== IpcMessageType.HELLO && !this.ready) {
			return Promise.reject(new Error('VoIP engine handshake has not completed.'))
		}
		if ((processCommand && sessionId !== 0) || (sessionCommand && sessionId === 0)) {
			return Promise.reject(new Error('IPC command has an invalid session ID.'))
		}

		if (this.pending.size >= MAX_PENDING_REQUESTS) {
			return Promise.reject(new Error('Too many outstanding VoIP engine requests.'))
		}
		const requestId = this.allocateRequestId()
		return new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(requestId)
				reject(new Error(`VoIP engine request ${requestId} timed out.`))
			}, timeoutMs)
			this.pending.set(requestId, { expectedType, sessionId, resolve, reject, timer })

			void this.writeFrame({
				type,
				flags: 0,
				requestId,
				sessionId,
				payload: encodeControlPayload(payload)
			}).catch(error => {
				const pending = this.pending.get(requestId)
				if (pending) {
					clearTimeout(pending.timer)
					this.pending.delete(requestId)
					pending.reject(error instanceof Error ? error : new Error(String(error)))
				}
			})
		})
	}

	async ping() {
		return this.request(IpcMessageType.PING, { sentAt: Date.now() }, IpcMessageType.PONG)
	}

	startSession(sessionId: number, payload: Record<string, unknown> = {}) {
		return this.request(
			IpcMessageType.SESSION_START,
			payload,
			IpcMessageType.SESSION_READY,
			this.requestTimeoutMs,
			sessionId
		)
	}

	updateSession(sessionId: number, payload: Record<string, unknown> = {}) {
		return this.request(
			IpcMessageType.SESSION_UPDATE,
			payload,
			IpcMessageType.SESSION_UPDATE,
			this.requestTimeoutMs,
			sessionId
		)
	}

	stopSession(sessionId: number, payload: Record<string, unknown> = {}) {
		return this.request(
			IpcMessageType.SESSION_STOP,
			payload,
			IpcMessageType.SESSION_STOPPED,
			this.requestTimeoutMs,
			sessionId
		)
	}

	setSessionMuted(sessionId: number, muted: boolean) {
		return this.request(
			IpcMessageType.SESSION_MUTE,
			{ muted },
			IpcMessageType.SESSION_MUTE,
			this.requestTimeoutMs,
			sessionId
		)
	}

	/** Returns false when the bounded child-process input buffer is full. */
	sendAudioFrame(sessionId: number, sequence: number, pcm: Float32Array) {
		if (!this.isReady || !Number.isInteger(sessionId) || sessionId < 1 || sessionId > 0xffffffff) {
			throw new Error('Audio input requires a ready engine and a non-zero session ID.')
		}
		const payload = makeAudioPayload(sequence, pcm)
		const encoded = encodeFrame({
			type: IpcMessageType.AUDIO_IN,
			flags: 0,
			requestId: 0,
			sessionId,
			payload
		})
		if (
			this.child.stdin.writableNeedDrain ||
			this.child.stdin.writableLength + encoded.byteLength > MAX_QUEUED_AUDIO_BYTES
		) return false
		this.child.stdin.write(encoded)
		return true
	}

	async shutdown() {
		if (this.closed) return
		this.shuttingDown = true
		this.ready = false
		this.fail(new Error('VoIP engine is shutting down.'), false)
		try {
			await this.writeFrame({
				type: IpcMessageType.SHUTDOWN,
				flags: 0,
				requestId: this.allocateRequestId(),
				sessionId: 0,
				payload: encodeControlPayload({ reason: 'client_shutdown' })
			})
		} catch {
			// The process may have exited between the state check and the write.
		}
		await this.waitForExit(this.shutdownTimeoutMs)
		if (!this.closed) {
			this.child.kill()
		}
	}

	private allocateRequestId() {
		for (let attempt = 0; attempt <= MAX_PENDING_REQUESTS; attempt++) {
			const id = this.nextRequestId
			this.nextRequestId = this.nextRequestId >= 0xffffffff ? 1 : this.nextRequestId + 1
			if (!this.pending.has(id)) {
				return id
			}
		}
		throw new Error('VoIP engine request ID space is exhausted.')
	}

	private async writeFrame(frame: Parameters<typeof encodeFrame>[0]) {
		if (this.closed || this.child.stdin.destroyed) {
			throw new Error('Cannot write to a closed VoIP engine process.')
		}
		const encoded = encodeFrame(frame)
		if (!this.child.stdin.write(encoded)) {
			await new Promise<void>((resolve, reject) => {
				const onDrain = () => {
					this.child.stdin.off('error', onError)
					resolve()
				}
				const onError = (error: Error) => {
					this.child.stdin.off('drain', onDrain)
					reject(error)
				}
				this.child.stdin.once('drain', onDrain)
				this.child.stdin.once('error', onError)
			})
		}
	}

	private handleStdout(chunk: Buffer) {
		try {
			for (const frame of this.parser.push(chunk)) {
				this.handleFrame(frame)
			}
		} catch (error) {
			this.fail(error instanceof Error ? error : new Error(String(error)))
			this.child.kill()
		}
	}

	private handleFrame(frame: IpcFrame) {
		if (frame.type === IpcMessageType.AUDIO_OUT || frame.type === IpcMessageType.AUDIO_IN) {
			this.emit('engine.audio', frame)
			return
		}

		const payload = decodeControlPayload(frame.payload)
		if (frame.type === IpcMessageType.ENGINE_EVENT) {
			if (frame.requestId !== 0) {
				throw new Error('Unsolicited ENGINE_EVENT frames must use request ID zero.')
			}
			this.emit('engine.event', { sessionId: frame.sessionId, payload })
			return
		}

		const pending = this.pending.get(frame.requestId)
		if (!pending || frame.requestId === 0) {
			this.emit('engine.unmatched-response', frame)
			return
		}
		clearTimeout(pending.timer)
		this.pending.delete(frame.requestId)
		if (frame.sessionId !== pending.sessionId) {
			pending.reject(new Error(`IPC response session mismatch for request ${frame.requestId}.`))
			return
		}

		if (frame.type === IpcMessageType.ERROR) {
			const code = String(payload.code ?? 'UNKNOWN')
			const message = String(payload.message ?? 'unknown error')
			pending.reject(new Error(`VoIP engine error ${code}: ${message}`))
			return
		}
		if (frame.type !== pending.expectedType) {
			pending.reject(
				new Error(`Unexpected IPC response type ${frame.type}; expected ${pending.expectedType}.`)
			)
			return
		}
		pending.resolve(payload)
	}

	private handleStderr(chunk: Buffer) {
		this.stderrBuffer += chunk.toString('utf8')
		const lines = this.stderrBuffer.split(/\r?\n/)
		this.stderrBuffer = lines.pop() ?? ''
		for (const line of lines) {
			if (line) {
				this.options.stderr?.(line)
				this.emit('engine.stderr', line)
			}
		}
		if (this.stderrBuffer.length > 16 * 1024) {
			this.stderrBuffer = this.stderrBuffer.slice(-4096)
		}
	}

	private fail(error: Error, emit = true) {
		for (const [requestId, pending] of this.pending) {
			clearTimeout(pending.timer)
			pending.reject(error)
			this.pending.delete(requestId)
		}
		if (emit) {
			this.emit('engine.error', error)
		}
	}

	private waitForExit(timeoutMs: number) {
		if (this.closed) return Promise.resolve()
		return new Promise<void>(resolve => {
			const timer = setTimeout(() => {
				this.child.off('exit', onExit)
				resolve()
			}, timeoutMs)
			const onExit = () => {
				clearTimeout(timer)
				resolve()
			}
			this.child.once('exit', onExit)
		})
	}

	private async terminate() {
		this.closed = true
		this.ready = false
		this.child.kill()
		this.fail(new Error('VoIP engine startup failed.'))
	}
}
