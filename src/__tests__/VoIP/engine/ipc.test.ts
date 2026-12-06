import { Buffer } from 'node:buffer'
import {
	IpcFrameParser,
	IpcMessageType,
	IPC_AUDIO_PAYLOAD_BYTES,
	IPC_HEADER_BYTES,
	decodeControlPayload,
	encodeControlPayload,
	encodeFrame,
	makeAudioPayload,
	readAudioPayload
} from '../../../VoIP/engine/ipc/protocol.js'

describe('ZysVoIP IPC v1 framing', () => {
	it('round-trips a control frame split across arbitrary chunks', () => {
		const encoded = encodeFrame({
			type: IpcMessageType.HELLO,
			flags: 0,
			requestId: 42,
			sessionId: 0,
			payload: encodeControlPayload({ protocolVersion: 1 })
		})
		const parser = new IpcFrameParser()
		const first = parser.push(encoded.subarray(0, 7))
		const second = parser.push(encoded.subarray(7, IPC_HEADER_BYTES + 3))
		const third = parser.push(encoded.subarray(IPC_HEADER_BYTES + 3))

		expect(first).toHaveLength(0)
		expect(second).toHaveLength(0)
		expect(third).toHaveLength(1)
		const decodedFrame = third[0]
		expect(decodedFrame).toBeDefined()
		if (!decodedFrame) {
			throw new Error('Expected one decoded IPC frame.')
		}
		expect(decodedFrame.requestId).toBe(42)
		expect(decodeControlPayload(decodedFrame.payload)).toEqual({ protocolVersion: 1 })
		parser.finish()
	})

	it('parses multiple coalesced frames in order', () => {
		const one = encodeFrame({
			type: IpcMessageType.PING,
			flags: 0,
			requestId: 1,
			sessionId: 0,
			payload: encodeControlPayload({})
		})
		const two = encodeFrame({
			type: IpcMessageType.PING,
			flags: 0,
			requestId: 2,
			sessionId: 0,
			payload: encodeControlPayload({})
		})
		const frames = new IpcFrameParser().push(Buffer.concat([one, two]))
		expect(frames.map(frame => frame.requestId)).toEqual([1, 2])
	})

	it('rejects bad magic, unsupported flags, unknown message types and oversized payloads', () => {
		const valid = encodeFrame({ type: IpcMessageType.PING, flags: 0, requestId: 1, sessionId: 0, payload: encodeControlPayload({}) })
		const badMagic = Buffer.from(valid)
		badMagic[0] = 0
		expect(() => new IpcFrameParser().push(badMagic)).toThrow('magic')

		const badFlags = Buffer.from(valid)
		badFlags.writeUInt16BE(1, 6)
		expect(() => new IpcFrameParser().push(badFlags)).toThrow('flags')

		const badType = Buffer.from(valid)
		badType[5] = 0xff
		expect(() => new IpcFrameParser().push(badType)).toThrow('Unknown IPC message type')

		const tooLarge = Buffer.from(valid)
		tooLarge.writeUInt32BE(1024 * 1024 + 1, 16)
		expect(() => new IpcFrameParser().push(tooLarge)).toThrow('exceeds')
	})

	it('rejects truncated stream data at EOF', () => {
		const frame = encodeFrame({
			type: IpcMessageType.PING,
			flags: 0,
			requestId: 1,
			sessionId: 0,
			payload: encodeControlPayload({})
		})
		const parser = new IpcFrameParser()
		parser.push(frame.subarray(0, frame.length - 1))
		expect(() => parser.finish()).toThrow('incomplete frame')
	})

	it('encodes and decodes exactly 960 little-endian Float32 samples', () => {
		const samples = new Float32Array(960)
		samples[0] = -1
		samples[1] = 0.25
		samples[2] = 1.5
		const payload = makeAudioPayload(77, samples)
		const decoded = readAudioPayload(payload)
		expect(payload.byteLength).toBe(IPC_AUDIO_PAYLOAD_BYTES)
		expect(payload.readUInt32BE(0)).toBe(77)
		expect(decoded.sequence).toBe(77)
		expect(decoded.pcm[0]).toBe(-1)
		expect(decoded.pcm[1]).toBe(0.25)
		expect(decoded.pcm[2]).toBe(1)
		const invalid = Buffer.from(payload)
		invalid.writeFloatLE(Number.NaN, 4)
		expect(() => readAudioPayload(invalid)).toThrow('normalized Float32 range')
	})
})
