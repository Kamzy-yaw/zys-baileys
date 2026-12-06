import { jest } from '@jest/globals'
import { NativeGoEngineAdapter } from '../../VoIP/engine/native-go-engine-adapter.js'
import { ZysVoipEngineProcess } from '../../VoIP/engine/ipc/engine-process.js'

const fakeEngineScript = (protocolVersion: number, exitAfterHandshake = false) => `
let buffered = Buffer.alloc(0)
process.stdin.on('data', chunk => {
  buffered = Buffer.concat([buffered, chunk])
  while (buffered.length >= 20) {
    const payloadLength = buffered.readUInt32BE(16)
    if (buffered.length < 20 + payloadLength) return
    const requestId = buffered.readUInt32BE(8)
    const messageType = buffered.readUInt8(5)
    buffered = buffered.subarray(20 + payloadLength)
    if (messageType !== 1) continue
    const payload = Buffer.from(JSON.stringify({
      protocolVersion: ${protocolVersion},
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
    ${exitAfterHandshake ? 'setTimeout(() => process.exit(23), 100)' : ''}
  }
})
`

const fakeProcessScript = (writeUnexpectedStdoutOnPing = false) => `
function send(type, requestId, payload) {
  const bytes = Buffer.from(JSON.stringify(payload))
  const header = Buffer.alloc(20)
  header.write('ZVIO', 0, 'ascii')
  header.writeUInt8(1, 4)
  header.writeUInt8(type, 5)
  header.writeUInt32BE(requestId, 8)
  header.writeUInt32BE(bytes.length, 16)
  process.stdout.write(Buffer.concat([header, bytes]))
}
let buffered = Buffer.alloc(0)
process.stdin.on('data', chunk => {
  buffered = Buffer.concat([buffered, chunk])
  while (buffered.length >= 20) {
    const payloadLength = buffered.readUInt32BE(16)
    if (buffered.length < 20 + payloadLength) return
    const requestId = buffered.readUInt32BE(8)
    const messageType = buffered.readUInt8(5)
    buffered = buffered.subarray(20 + payloadLength)
    if (messageType === 1) {
      process.stderr.write('fixture diagnostic\\n')
      send(2, requestId, {
        protocolVersion: 1,
        engineVersion: 'fixture',
        capabilities: ['ipc.v1', 'control.json'],
        maxPayloads: { control: 1048576, audio: 8192, binary: 1048576 }
      })
    } else if (messageType === 3) {
	      ${writeUnexpectedStdoutOnPing ? "process.stdout.write('unexpected stdout log noise\\n')" : "send(4, requestId, { ok: true })"}
    } else if (messageType === 5) {
      process.exit(0)
    }
  }
})
`

describe('NativeGoEngineAdapter', () => {
	it('does not interpret signaling ACKs as call lifecycle transitions', async () => {
		const callStates = jest.fn()
		const signalingErrors = jest.fn()
		const engine = new NativeGoEngineAdapter(
			{},
			{
				onCallState: callStates,
				onSignalingError: signalingErrors
			}
		)
		const states = new Map([
			['ack-invite-sent', 'invite_sent'],
			['ack-invite-received', 'invite_received'],
			['ack-accepting', 'accepting']
		])

		for (const callId of states.keys()) {
			await engine.signaling.handleSignalingAck({
				callId,
				payload: '',
				ackError: '0',
				msgType: 'offer',
				peerJid: '200@s.whatsapp.net'
			})
		}

		expect(callStates).not.toHaveBeenCalled()
		expect(states).toEqual(
			new Map([
				['ack-invite-sent', 'invite_sent'],
				['ack-invite-received', 'invite_received'],
				['ack-accepting', 'accepting']
			])
		)
		expect(signalingErrors).not.toHaveBeenCalled()
	})

	it('reports ACK errors by call ID without changing lifecycle state', async () => {
		const callStates = jest.fn()
		const signalingErrors = jest.fn()
		const engine = new NativeGoEngineAdapter(
			{},
			{
				onCallState: callStates,
				onSignalingError: signalingErrors
			}
		)

		await engine.signaling.handleSignalingAck({
			callId: 'ack-error-call',
			payload: '',
			ackError: '487',
			msgType: 'offer',
			peerJid: '200@s.whatsapp.net'
		})

		expect(callStates).not.toHaveBeenCalled()
		expect(signalingErrors).toHaveBeenCalledWith(
			expect.objectContaining({
				callId: 'ack-error-call',
				peerJid: '200@s.whatsapp.net',
				error: expect.objectContaining({ message: expect.stringContaining('487') })
			})
		)
	})

	it('keeps terminate as a lifecycle signal', async () => {
		const callStates = jest.fn()
		const engine = new NativeGoEngineAdapter({}, { onCallState: callStates })

		await engine.signaling.handleSignalingMessage({
			callId: 'terminate-call',
			payload: '',
			peerJid: '200@s.whatsapp.net',
			tag: 'terminate'
		})

		expect(callStates).toHaveBeenCalledWith({
			callId: 'terminate-call',
			peerJid: '200@s.whatsapp.net',
			state: 'ended'
		})
	})

	it('reports signaling separately from unsupported private-call and audio delivery', async () => {
		const engine = new NativeGoEngineAdapter()
		const publicCapabilities = engine.getCapabilities()

		expect(publicCapabilities).toMatchObject({
			privateCalls: 'unsupported',
			audioInput: 'unsupported',
			audioOutput: 'unsupported',
			groupCalls: 'unsupported'
		})

		const readiness = await engine.getReadinessReport()
		expect(readiness.capabilities).toMatchObject({
			signaling: 'supported',
			privateCalls: publicCapabilities.privateCalls,
			groupCalls: publicCapabilities.groupCalls,
			media: 'unverified',
			audio: 'unsupported',
			relay: 'unsupported'
		})
	})

	it('keeps stderr diagnostics separate from IPC stdout', async () => {
		const diagnostics: string[] = []
		let resolveDiagnostic: (() => void) | undefined
		const diagnosticReceived = new Promise<void>(resolve => {
			resolveDiagnostic = resolve
		})
		const engine = await ZysVoipEngineProcess.launch({
			command: process.execPath,
			args: ['-e', fakeProcessScript()],
			stderr: line => {
				diagnostics.push(line)
				if (line === 'fixture diagnostic') resolveDiagnostic?.()
			}
		})

		try {
			await expect(engine.ping()).resolves.toEqual({ ok: true })
			await diagnosticReceived
			expect(diagnostics).toContain('fixture diagnostic')
			expect(engine.isReady).toBe(true)
		} finally {
			await engine.shutdown()
		}
	}, 10000)

	it('rejects pending commands and terminates the child on unexpected stdout bytes', async () => {
		const engine = await ZysVoipEngineProcess.launch({
			command: process.execPath,
			args: ['-e', fakeProcessScript(true)]
		})
		const processError = new Promise<Error>(resolve => {
			engine.once('engine.error', resolve)
		})
		const processExit = new Promise<void>(resolve => {
			engine.once('engine.exit', () => resolve())
		})

		try {
			await expect(engine.ping()).rejects.toThrow('Invalid IPC frame magic')
			await expect(processError).resolves.toThrow('Invalid IPC frame magic')
			await processExit
			expect(engine.isReady).toBe(false)
		} finally {
			await engine.shutdown()
		}
	}, 10000)

	it('rejects an incompatible HELLO_ACK without trying the WASM engine', async () => {
		const engine = new NativeGoEngineAdapter({
			command: process.execPath,
			args: ['-e', fakeEngineScript(2)]
		})
		await expect(engine.initialize()).rejects.toThrow('incompatible HELLO_ACK')
		expect(engine.getCapabilities().engine).toBe('go-native')
		await engine.shutdown()
	})

	it('reports unexpected exit and does not restart the failed process', async () => {
		let resolveFailure: ((error: Error) => void) | undefined
		const failed = new Promise<Error>(resolve => {
			resolveFailure = resolve
		})
		const engine = new NativeGoEngineAdapter(
			{
				command: process.execPath,
				args: ['-e', fakeEngineScript(1, true)]
			},
			{ onError: event => resolveFailure?.(event.error) }
		)

		await engine.initialize()
		const error = await failed
		expect(error.message).toContain('exited')
		expect(engine.getCapabilities().initialization).toBe('failed')
		await expect(engine.initialize()).rejects.toThrow('exited')
		await engine.shutdown()
	}, 10000)
})
