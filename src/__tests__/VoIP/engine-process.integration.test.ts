import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { ZysVoipEngineProcess } from '../../VoIP/engine/ipc/engine-process.js'
import { NativeGoEngineAdapter } from '../../VoIP/engine/native-go-engine-adapter.js'

const defaultBinaryName = process.platform === 'win32' ? 'zysvoip-engine.exe' : 'zysvoip-engine'
const engineBinary = resolve(
	process.cwd(),
	process.env.ZYSVOIP_ENGINE_BIN ?? resolve('zysvoip-engine', 'dist', defaultBinaryName)
)

describe('ZysVoipEngineProcess ↔ Go engine integration', () => {
	it(
		'completes HELLO, responds to PING, and exits cleanly on SHUTDOWN',
		async () => {
			if (!existsSync(engineBinary) || !statSync(engineBinary).isFile()) {
				throw new Error(
					[
						`Go engine executable was not found: ${engineBinary}`,
						'Build it first with:',
					'  cd zysvoip-engine',
					process.platform === 'win32'
						? '  go build -o dist/zysvoip-engine.exe ./cmd/zysvoip-engine'
						: '  go build -o dist/zysvoip-engine ./cmd/zysvoip-engine'
					].join('\n')
				)
			}

			let engine: ZysVoipEngineProcess | undefined

			try {
				engine = await ZysVoipEngineProcess.launch({
					command: engineBinary,
					handshakeTimeoutMs: 5000,
					requestTimeoutMs: 5000,
					shutdownTimeoutMs: 3000
				})

				expect(engine.isReady).toBe(true)

				const [pong, session19, session20] = await Promise.all([
					engine.ping(),
					engine.startSession(19, { callId: 'fixture-call-19' }),
					engine.startSession(20, { callId: 'fixture-call-20' })
				])
				expect(pong.ok).toBe(true)
				expect(session19).toMatchObject({ state: 'codec_ready', codecReady: true, transportReady: false, mediaFlowing: false, mediaActive: false, pcmFormat: { sampleRateHz: 16000, channels: 1, sampleFormat: 'float32-normalized', frameDurationMs: 60, samplesPerChannel: 960 } })
				expect(session20).toMatchObject({ state: 'codec_ready', codecReady: true, transportReady: false, mediaFlowing: false, mediaActive: false })
				expect(engine.sendAudioFrame(19, 0x01020304, new Float32Array(960))).toBe(true)
				expect(engine.sendAudioFrame(20, 0x01020305, new Float32Array(960))).toBe(true)
				await expect(engine.updateSession(19, { sequence: 1 })).resolves.toMatchObject({ state: 'codec_ready', mediaActive: false })
				await expect(engine.stopSession(19)).resolves.toMatchObject({ state: 'stopped' })
				await expect(engine.updateSession(19, { sequence: 2 })).rejects.toThrow(/session/)
				await expect(engine.updateSession(20, { sequence: 1 })).resolves.toMatchObject({ state: 'codec_ready', mediaActive: false })
				await expect(engine.stopSession(20)).resolves.toMatchObject({ state: 'stopped' })

				const exitPromise = new Promise<{
					code: number | null
					signal: NodeJS.Signals | null
				}>(resolveExit => {
					engine?.once('engine.exit', resolveExit)
				})

				await engine.shutdown()

				const exit = await exitPromise
				expect(exit.code).toBe(0)
				expect(exit.signal).toBeNull()
				expect(engine.isReady).toBe(false)
			} finally {
				if (engine?.isReady) {
					await engine.shutdown()
				}
			}
		},
		15000
	)

	it('starts one native process for concurrent initialization and reports call features as unsupported', async () => {
		if (!existsSync(engineBinary) || !statSync(engineBinary).isFile()) {
			throw new Error(`Go engine executable was not found: ${engineBinary}`)
		}

		const engine = new NativeGoEngineAdapter({ binaryPath: engineBinary })
		try {
			await Promise.all([engine.initialize(), engine.initialize(), engine.initialize()])
			expect(engine.getCapabilities()).toMatchObject({
				engine: 'go-native',
				initialization: 'ready',
				privateCalls: 'unsupported',
				audioInput: 'unsupported',
				audioOutput: 'unsupported',
				groupCalls: 'unsupported'
			})
			await expect(engine.getReadinessReport()).resolves.toMatchObject({
				state: 'runtime-incompatible',
				backendVerified: false
			})
		} finally {
			await Promise.all([engine.shutdown(), engine.shutdown()])
		}
	}, 15000)
})
