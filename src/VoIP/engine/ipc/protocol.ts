import { Buffer } from 'node:buffer'

export const IPC_MAGIC = Buffer.from('ZVIO', 'ascii')
export const IPC_VERSION = 1
export const IPC_HEADER_BYTES = 20
export const IPC_AUDIO_PAYLOAD_BYTES = 3844
export const IPC_MAX_CONTROL_PAYLOAD_BYTES = 1024 * 1024
export const IPC_MAX_AUDIO_PAYLOAD_BYTES = 8 * 1024
export const IPC_MAX_BINARY_PAYLOAD_BYTES = 1024 * 1024

export const IpcMessageType = {
	HELLO: 0x01,
	HELLO_ACK: 0x02,
	PING: 0x03,
	PONG: 0x04,
	SHUTDOWN: 0x05,
	SESSION_START: 0x10,
	SESSION_READY: 0x11,
	SESSION_UPDATE: 0x12,
	SESSION_STOP: 0x13,
	SESSION_STOPPED: 0x14,
	SESSION_MUTE: 0x15,
	AUDIO_IN: 0x20,
	AUDIO_OUT: 0x21,
	ENGINE_EVENT: 0x30,
	ERROR: 0x31
} as const

export type IpcMessageType = (typeof IpcMessageType)[keyof typeof IpcMessageType]

export interface IpcFrame {
	version: number
	type: IpcMessageType
	flags: number
	requestId: number
	sessionId: number
	payload: Buffer
}

const knownMessageTypes = new Set<number>(
	Object.values(IpcMessageType).filter(value => typeof value === 'number')
)

export const maxPayloadForType = (type: IpcMessageType) => {
	if (type === IpcMessageType.AUDIO_IN || type === IpcMessageType.AUDIO_OUT) {
		return IPC_MAX_AUDIO_PAYLOAD_BYTES
	}

	return IPC_MAX_CONTROL_PAYLOAD_BYTES
}

export const encodeFrame = (frame: Omit<IpcFrame, 'version'> & { version?: number }) => {
	const version = frame.version ?? IPC_VERSION
	if (version !== IPC_VERSION) {
		throw new Error(`Unsupported IPC version: ${version}`)
	}
	if (!knownMessageTypes.has(frame.type)) {
		throw new Error(`Unknown IPC message type: ${frame.type}`)
	}
	if (!Number.isInteger(frame.flags) || frame.flags !== 0) {
		throw new Error('IPC v1 requires reserved flags to be zero.')
	}
	for (const [name, value] of [
		['requestId', frame.requestId],
		['sessionId', frame.sessionId]
	] as const) {
		if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
			throw new RangeError(`${name} must be an unsigned 32-bit integer.`)
		}
	}

	const payload = Buffer.from(frame.payload)
	if (payload.byteLength > maxPayloadForType(frame.type)) {
		throw new RangeError(`IPC payload exceeds the limit for message type ${frame.type}.`)
	}
	if (
		(frame.type === IpcMessageType.AUDIO_IN || frame.type === IpcMessageType.AUDIO_OUT) &&
		payload.byteLength !== IPC_AUDIO_PAYLOAD_BYTES
	) {
		throw new RangeError(`Audio payload must be exactly ${IPC_AUDIO_PAYLOAD_BYTES} bytes.`)
	}

	const header = Buffer.allocUnsafe(IPC_HEADER_BYTES)
	IPC_MAGIC.copy(header, 0)
	header.writeUInt8(version, 4)
	header.writeUInt8(frame.type, 5)
	header.writeUInt16BE(frame.flags, 6)
	header.writeUInt32BE(frame.requestId, 8)
	header.writeUInt32BE(frame.sessionId, 12)
	header.writeUInt32BE(payload.byteLength, 16)
	return Buffer.concat([header, payload], IPC_HEADER_BYTES + payload.byteLength)
}

export const encodeControlPayload = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8')

export const decodeControlPayload = (payload: Buffer): Record<string, unknown> => {
	let value: unknown
	try {
		const text = new TextDecoder('utf-8', { fatal: true }).decode(payload)
		value = JSON.parse(text)
	} catch {
		throw new Error('IPC control payload is not valid UTF-8 JSON.')
	}

	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('IPC control payload must be a JSON object.')
	}
	return value as Record<string, unknown>
}

export class IpcFrameParser {
	private buffered = Buffer.alloc(0)

	push(chunk: Buffer | Uint8Array): IpcFrame[] {
		if (chunk.byteLength === 0) {
			return []
		}

		this.buffered =
			this.buffered.length === 0
				? Buffer.from(chunk)
				: Buffer.concat([this.buffered, Buffer.from(chunk)])

		const frames: IpcFrame[] = []
		while (this.buffered.byteLength >= IPC_HEADER_BYTES) {
			const header = this.buffered.subarray(0, IPC_HEADER_BYTES)
			if (!header.subarray(0, 4).equals(IPC_MAGIC)) {
				throw new Error('Invalid IPC frame magic.')
			}

			const version = header.readUInt8(4)
			if (version !== IPC_VERSION) {
				throw new Error(`Unsupported IPC protocol version: ${version}`)
			}

			const typeValue = header.readUInt8(5)
			if (!knownMessageTypes.has(typeValue)) {
				throw new Error(`Unknown IPC message type: ${typeValue}`)
			}
			const type = typeValue as IpcMessageType
			const flags = header.readUInt16BE(6)
			if (flags !== 0) {
				throw new Error(`Unsupported IPC flags: ${flags}`)
			}

			const payloadLength = header.readUInt32BE(16)
			if (payloadLength > maxPayloadForType(type)) {
				throw new Error(`IPC payload length ${payloadLength} exceeds the configured limit.`)
			}
			if (
				(type === IpcMessageType.AUDIO_IN || type === IpcMessageType.AUDIO_OUT) &&
				payloadLength !== IPC_AUDIO_PAYLOAD_BYTES
			) {
				throw new Error(`Audio payload length must be exactly ${IPC_AUDIO_PAYLOAD_BYTES} bytes.`)
			}

			const frameLength = IPC_HEADER_BYTES + payloadLength
			if (this.buffered.byteLength < frameLength) {
				break
			}

			frames.push({
				version,
				type,
				flags,
				requestId: header.readUInt32BE(8),
				sessionId: header.readUInt32BE(12),
				payload: Buffer.from(this.buffered.subarray(IPC_HEADER_BYTES, frameLength))
			})
			this.buffered = this.buffered.subarray(frameLength)
		}

		return frames
	}

	finish() {
		if (this.buffered.byteLength !== 0) {
			throw new Error('IPC stream ended with an incomplete frame.')
		}
	}
}

export const makeAudioPayload = (sequence: number, pcm: Float32Array) => {
	if (!Number.isInteger(sequence) || sequence < 0 || sequence > 0xffffffff) {
		throw new RangeError('Audio sequence must be an unsigned 32-bit integer.')
	}
	if (pcm.length !== 960) {
		throw new RangeError('IPC v1 audio frames must contain exactly 960 samples.')
	}

	const payload = Buffer.allocUnsafe(IPC_AUDIO_PAYLOAD_BYTES)
	payload.writeUInt32BE(sequence, 0)
	for (let index = 0; index < pcm.length; index++) {
		const sample = pcm[index]
		if (sample === undefined || !Number.isFinite(sample)) {
			throw new TypeError(`Audio sample ${index} is not a finite number.`)
		}
		payload.writeFloatLE(Math.max(-1, Math.min(1, sample)), 4 + index * 4)
	}
	return payload
}

export const readAudioPayload = (payload: Buffer) => {
	if (payload.byteLength !== IPC_AUDIO_PAYLOAD_BYTES) {
		throw new RangeError(`Audio payload must be exactly ${IPC_AUDIO_PAYLOAD_BYTES} bytes.`)
	}

	const sequence = payload.readUInt32BE(0)
	const pcm = new Float32Array(960)
	for (let index = 0; index < pcm.length; index++) {
		const sample = payload.readFloatLE(4 + index * 4)
		if (!Number.isFinite(sample) || sample < -1 || sample > 1) {
			throw new TypeError(`Audio sample ${index} is outside the normalized Float32 range.`)
		}
		pcm[index] = sample
	}
	return { sequence, pcm }
}
