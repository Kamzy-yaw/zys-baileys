import { jest } from '@jest/globals'

import { WasmRuntime } from '../../VoIP/wasm-runtime.js'

const VALID_WASM = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d,
    0x01, 0x00, 0x00, 0x00
])

const MOCK_WORKER_MODULES = `
__d('WorkerBundleResource', [], function(g,r,i,a,mo,m) { m.exports = { createDedicatedWebWorker: () => null } })
__d('WorkerClient', [], function(g,r,i,a,mo,m) { m.exports = { init: () => undefined } })
__d('WorkerMessagePort', [], function(g,r,i,a,mo,m) { m.exports = { WorkerSyncedMessagePort: class {} } })
`

const LOADER_CODE = `
__d(
  'WAWebVoipWebWasmLoader',
  [],
  function(global, require, importDefault, importAll, moduleObject, module, exports) {
    module.exports = function wasmLoader(config) {
      if (config.wasmModule) {
        if (!(config.wasmModule instanceof WebAssembly.Module)) {
          throw new Error('PTHREAD module was not transferred')
        }
        if (!(config.wasmMemory.buffer instanceof SharedArrayBuffer)) {
          throw new Error('PTHREAD memory was not shared')
        }
        const workerInstance = config.instantiateWasm({}, instance => instance)
        if (!(workerInstance instanceof WebAssembly.Instance)) {
          throw new Error('worker did not instantiate the compiled module')
        }
        global.self.startWorker(config)
        return Promise.resolve(config)
      }

      if (!global.__NODE_PTHREAD || !global.__IS_NODE_PTHREAD_ENV) {
        throw new Error('PTHREAD API was not connected to the main loader')
      }
      if (!global.WAWebVoipWebWasmWorkerResource?.resourcePath) {
        throw new Error('PTHREAD worker resource path was not provided')
      }
      return WebAssembly.instantiate(config.wasmBinary, {}).then(result => ({
        wasmInstance: result.instance,
        initVoipStack() {
          global.WhatsAppVoipWasmCallbacks.onVoipReady()
          global.WhatsAppVoipWasmCallbacks.onAudioPlaybackData?.(new Float32Array([0.25, -0.5]))
        }
      }))
    }
  }
)
`

function createRuntime(
    overrides: Record<string, unknown> = {}
): WasmRuntime {
    return new WasmRuntime({
        wasmBinary: VALID_WASM,
        loaderCode: LOADER_CODE,
        workerModulesCode: MOCK_WORKER_MODULES,
        loaderModuleName: 'WAWebVoipWebWasmLoader',
        initVoipStackMethodName: 'initVoipStack',
        pthreadResourceModuleName: 'WAWebVoipWebWasmWorkerResource',
        pthreadWorkerName: 'WAWebVoipWebWasmWorker',
        verifyBackend: () => ({ verified: true, scope: 'mock', backendVersion: 'fixture-only', evidence: 'test loader contract', capabilities: { signaling: 'supported' as const, privateCalls: 'unsupported' as const, groupCalls: 'supported' as const, media: 'unsupported' as const, audio: 'unsupported' as const, relay: 'unsupported' as const } }),
        initVoipStackArgs: () => [],
        pthreadPoolSize: 1,
        wasmInitialMemoryPages: 256,
        wasmMaximumMemoryPages: 32768,
        readyTimeoutMs: 1000,
        ...overrides
    })
}

describe('WasmRuntime', () => {
    test('compiles a valid WASM binary', async () => {
        const runtime = createRuntime()

        await runtime.initialize()

        expect(runtime.isInitialized()).toBe(true)
        expect(runtime.getWasmModule()).toBeInstanceOf(WebAssembly.Module)

        await runtime.shutdown()
    })

    test('creates shared WASM memory', async () => {
        const runtime = createRuntime()

        await runtime.initialize()

        const memory = runtime.getWasmMemory()

        expect(memory).toBeInstanceOf(WebAssembly.Memory)
        expect(memory.buffer).toBeInstanceOf(SharedArrayBuffer)

        await runtime.shutdown()
    })

    test('resolves and invokes the registered loader module', async () => {
        const runtime = createRuntime()

        await expect(runtime.initialize()).resolves.toBeUndefined()

        expect(runtime.isInitialized()).toBe(true)
        expect(runtime.getState()).toBe('engine_initialized')

        await runtime.shutdown()
    })

    test('forwards mock playback frames through the declared callback seam', async () => {
        const onAudioPlaybackData = jest.fn()
        const runtime = createRuntime({ callbacks: { onAudioPlaybackData } })
        await runtime.initialize()
        runtime.initVoipStack('self@s.whatsapp.net', 'self@s.whatsapp.net', '')
        expect(onAudioPlaybackData).toHaveBeenCalledWith(new Float32Array([0.25, -0.5]))
        await runtime.shutdown()
    })

    test('rejects invalid WASM binary', async () => {
        const runtime = createRuntime({
            wasmBinary: new Uint8Array([1, 2, 3, 4])
        })

        await expect(runtime.initialize()).rejects.toThrow(
            'WASM runtime initialization failed'
        )

        expect(runtime.isInitialized()).toBe(false)
        await runtime.shutdown()
    })

    test('rejects when no loader module exists', async () => {
        const runtime = createRuntime({
            loaderCode: `
      __d(
        'unrelated-module',
        [],
        function(global, require, importDefault, importAll, moduleObject, module, exports) {
          module.exports = {}
        }
      )
    `
        })

        await expect(runtime.initialize()).rejects.toThrow(
            'Configured loader module "WAWebVoipWebWasmLoader" is missing'
        )

        expect(runtime.isInitialized()).toBe(false)
        await runtime.shutdown()
    })

    test('requires an explicit loader name and PTHREAD pool size', async () => {
        const noLoaderName = createRuntime({ loaderModuleName: undefined })
        await expect(noLoaderName.initialize()).rejects.toThrow('loaderModuleName from the supplied resource bundle is required')
        expect(noLoaderName.getState()).toBe('failed')
        await noLoaderName.shutdown()

        const noWorkerCount = createRuntime({ pthreadPoolSize: undefined })
        await expect(noWorkerCount.initialize()).rejects.toThrow('pthreadPoolSize must be explicitly configured')
        expect(noWorkerCount.getState()).toBe('failed')
        await noWorkerCount.shutdown()

        const noMemoryLimits = createRuntime({ wasmMaximumMemoryPages: undefined })
        await expect(noMemoryLimits.initialize()).rejects.toThrow('memory initial and maximum pages must be explicitly configured')
        expect(noMemoryLimits.getState()).toBe('failed')
        await noMemoryLimits.shutdown()
    })

    test('does not report readiness without an explicit compatibility verifier', async () => {
        const runtime = createRuntime({ verifyBackend: undefined })
        await runtime.initialize()
        const report = await runtime.getReadinessReport()
        expect(report.state).toBe('runtime-incompatible')
        expect(report.backendVerified).toBe(false)
        expect(() => runtime.initVoipStack('self@s.whatsapp.net', 'me@s.whatsapp.net', 'self@lid')).toThrow('VoIP backend is not verified')
        await runtime.shutdown()
    })

    test('reports resource absence before runtime initialization', async () => {
        const runtime = new WasmRuntime({ resourcesPath: 'missing-test-resource-root' })
        const report = await runtime.getReadinessReport()
        expect(report.state).toBe('missing-resources')
        expect(report.resources.resources.map(resource => resource.name)).toEqual([
            'whatsapp.wasm', 'loader.js', 'worker-modules.js'
        ])
    })

    test('blocks operations that the verified capability report marks unsupported', async () => {
        const runtime = createRuntime({
            verifyBackend: () => ({
                verified: true,
                scope: 'mock',
                backendVersion: 'fixture-only',
                evidence: 'test verifier',
                capabilities: {
                    signaling: 'supported', privateCalls: 'unsupported', groupCalls: 'unsupported',
                    media: 'unsupported', audio: 'unsupported', relay: 'unsupported'
                }
            })
        })
        await runtime.initialize()
        runtime.initVoipStack('self@s.whatsapp.net', 'me@s.whatsapp.net', 'self@lid')
        await runtime.waitForVoipStackReady()
        expect(() => runtime.startGroupCall({
            callId: 'fixture-call', groupJid: '123@g.us', pnUserJids: [], lidUserJids: [], deviceJidsCsv: []
        })).toThrow('Group call start is unsupported by this backend')
        await runtime.shutdown()
    })

    test('requires caller-supplied init argument mapping even after verification', async () => {
        const runtime = createRuntime({ initVoipStackArgs: undefined })
        await runtime.initialize()
        expect(() => runtime.initVoipStack('self@s.whatsapp.net', 'me@s.whatsapp.net', 'self@lid')).toThrow('Stack initialization is unsupported')
        const report = await runtime.getReadinessReport()
        expect(report.state).toBe('runtime-incompatible')
        await runtime.shutdown()
    })

    test('rejects a resolved loader that returns no VoIP engine instance', async () => {
        const runtime = createRuntime({
            loaderCode: `
      __d('WAWebVoipWebWasmLoader', [], function(global, require, importDefault, importAll, moduleObject, module) {
        module.exports = function(config) {
          if (config.wasmModule) {
            global.self.startWorker(config)
            return Promise.resolve(config)
          }
          return Promise.resolve({})
        }
      })
    `
        })

        await expect(runtime.initialize()).rejects.toThrow(
            'Configured stack initializer "initVoipStack" is not exposed by the runtime'
        )
        expect(runtime.getState()).toBe('failed')
        expect(runtime.isInitialized()).toBe(false)
        await runtime.shutdown()
    })

    test('rejects a second initialization', async () => {
        const runtime = createRuntime()

        await runtime.initialize()

        await expect(runtime.initialize()).rejects.toThrow(
            'WASM runtime already initialized'
        )

        await runtime.shutdown()
    })

    test('cleans up runtime resources', async () => {
        const runtime = createRuntime()

        await runtime.initialize()

        await runtime.shutdown()

        expect(runtime.isInitialized()).toBe(false)
        expect(() => runtime.getWasmModule()).toThrow(
            'WASM module is not compiled'
        )
        expect(() => runtime.getWasmMemory()).toThrow(
            'WASM memory is not initialized'
        )
    })

    test('cleans up PTHREAD workers when the worker loader fails', async () => {
        const runtime = createRuntime({
            loaderCode: `
      __d('WAWebVoipWebWasmLoader', [], function(global, require, importDefault, importAll, moduleObject, module) {
        module.exports = function(config) {
          if (config.wasmModule) throw new Error('worker fixture failure')
          return Promise.resolve({ initialized: true })
        }
      })
    `
        })

        await expect(runtime.initialize()).rejects.toThrow(
            'WASM runtime initialization failed'
        )
        expect(runtime.isInitialized()).toBe(false)
        expect(() => runtime.getWasmMemory()).toThrow(
            'WASM memory is not initialized'
        )
        await runtime.shutdown()
    })

    test('waits for the actual VoIP ready callback', async () => {
        const onVoipReady = jest.fn()
        const runtime = createRuntime({
            callbacks: { onVoipReady }
        })

        await runtime.initialize()
        expect(runtime.isVoipStackReady()).toBe(false)
        expect(runtime.getState()).toBe('engine_initialized')

        runtime.initVoipStack('self@s.whatsapp.net', 'me@s.whatsapp.net', 'self@lid')
        await runtime.waitForVoipStackReady()

        expect(runtime.isVoipStackReady()).toBe(true)
        expect(runtime.getState()).toBe('voip_stack_ready')
        expect(await runtime.getReadinessReport()).toMatchObject({ state: 'runtime-incompatible', backendVerified: false })
        expect(onVoipReady).toHaveBeenCalledTimes(1)
        await runtime.shutdown()
    })

    test('fails readiness timeout without marking the VoIP stack ready', async () => {
        const runtime = createRuntime({
            voipReadyTimeoutMs: 25,
            loaderCode: `
      __d('WAWebVoipWebWasmLoader', [], function(global, require, importDefault, importAll, moduleObject, module) {
        module.exports = function(config) {
          if (config.wasmModule) {
            global.self.startWorker(config)
            return Promise.resolve(config)
          }
          return Promise.resolve({ initVoipStack() {} })
        }
      })
    `
        })

        await runtime.initialize()
        runtime.initVoipStack('self@s.whatsapp.net', 'me@s.whatsapp.net', 'self@lid')

        await expect(runtime.waitForVoipStackReady()).rejects.toThrow(
            'VoIP stack did not become ready'
        )
        expect(runtime.isVoipStackReady()).toBe(false)
        expect(runtime.getState()).toBe('failed')
        await runtime.shutdown()
    })

    test('forwards runtime signaling and relay callbacks', async () => {
        const onSignalingXmpp = jest.fn()
        const onCallEvent = jest.fn()
        const onSendDataToRelay = jest.fn()
        const runtime = createRuntime({
            callbacks: { onSignalingXmpp, onCallEvent, onSendDataToRelay },
            loaderCode: `
      __d('WAWebVoipWebWasmLoader', [], function(global, require, importDefault, importAll, moduleObject, module) {
        module.exports = function(config) {
          if (config.wasmModule) {
            global.self.startWorker(config)
            return Promise.resolve(config)
          }
          global.WhatsAppVoipWasmCallbacks.onSignalingXmpp({ peerJid: 'peer@s.whatsapp.net', callId: 'call-1', xmlPayload: new Uint8Array([1, 2]) })
          global.WhatsAppVoipWasmCallbacks.onCallEvent({ eventType: 6, eventDataJson: '{"state":"active"}' })
          global.WhatsAppVoipWasmCallbacks.sendDataToRelay({ data: new Uint8Array([3, 4]), ip: '127.0.0.1', port: 1000 })
          return Promise.resolve({ initVoipStack() { global.WhatsAppVoipWasmCallbacks.onVoipReady() } })
        }
      })
    `
        })

        await runtime.initialize()

        expect(onSignalingXmpp).toHaveBeenCalledWith({
            peerJid: 'peer@s.whatsapp.net',
            callId: 'call-1',
            xmlPayload: expect.any(Uint8Array)
        })
        expect(onCallEvent).toHaveBeenCalledWith({
            eventType: 6,
            userData: undefined,
            eventDataJson: '{"state":"active"}'
        })
        expect(onSendDataToRelay).toHaveBeenCalledWith({
            data: expect.any(Uint8Array),
            ip: '127.0.0.1',
            port: 1000
        })
        await runtime.shutdown()
    })

    test('adapts signaling payloads to the initialized Emscripten bindings', async () => {
        const onCallEvent = jest.fn()
        const runtime = createRuntime({
            callbacks: { onCallEvent },
            loaderCode: `
      __d('WAWebVoipWebWasmLoader', [], function(global, require, importDefault, importAll, moduleObject, module) {
        module.exports = function(config) {
          if (config.wasmModule) {
            config.instantiateWasm({}, instance => instance)
            global.self.startWorker(config)
            return Promise.resolve(config)
          }
          class Uint8List {
            constructor() { this.values = [] }
            push_back(value) { this.values.push(value) }
            delete() {
              global.WhatsAppVoipWasmCallbacks.onCallEvent({ eventType: 99, eventDataJson: 'tctoken disposed' })
            }
          }
          return WebAssembly.instantiate(config.wasmBinary, {}).then(result => ({
            wasmInstance: result.instance,
            Uint8List,
            initVoipStack() { global.WhatsAppVoipWasmCallbacks.onVoipReady() },
            handleIncomingSignalingOffer(payload, platform, appVersion, epochId, timestamp, offline, notContact, peerJid, token) {
              global.WhatsAppVoipWasmCallbacks.onCallEvent({
                eventType: payload[0],
                eventDataJson: [platform, appVersion, epochId, timestamp, offline, notContact, peerJid, token.values.join(',')].join('|')
              })
            }
          }))
        }
      })
    `
        })

        await runtime.initialize()
        runtime.handleSignalingOffer({
            payload: Buffer.from([9, 8]).toString('base64'),
            peerPlatform: 8,
            peerAppVersion: '2.3',
            epochId: '3',
            timestamp: '4',
            isOffline: false,
            isOfferNotContact: false,
            peerJid: 'peer@s.whatsapp.net',
            tcToken: new Uint8Array([1, 2])
        })

        expect(onCallEvent).toHaveBeenNthCalledWith(1, {
            eventType: 9,
            userData: undefined,
            eventDataJson: '8|2.3|3|4|false|false|peer@s.whatsapp.net|1,2'
        })
        expect(onCallEvent).toHaveBeenNthCalledWith(2, {
            eventType: 99,
            userData: undefined,
            eventDataJson: 'tctoken disposed'
        })
        await runtime.shutdown()
    })

    test('forwards PTHREAD callbacks to the configured runtime callback', async () => {
        let resolveCallback!: () => void
        const callbackReceived = new Promise<void>(resolve => {
            resolveCallback = resolve
        })
        const onCallEvent = jest.fn(() => resolveCallback())
        const runtime = createRuntime({
            callbacks: { onCallEvent },
            loaderCode: `
      __d('WAWebVoipWebWasmLoader', [], function(global, require, importDefault, importAll, moduleObject, module) {
        module.exports = function(config) {
          if (config.wasmModule) {
            config.instantiateWasm({}, instance => instance)
            global.self.startWorker(config)
            config.WhatsAppVoipWasmWorkerCompatibleCallbacks.onCallEvent({
              eventType: 12,
              eventDataJson: '{"origin":"pthread"}'
            })
            return Promise.resolve(config)
          }
          return WebAssembly.instantiate(config.wasmBinary, {}).then(result => ({
            wasmInstance: result.instance,
            initVoipStack() { global.WhatsAppVoipWasmCallbacks.onVoipReady() }
          }))
        }
      })
    `
        })

        await runtime.initialize()
        await callbackReceived

        expect(onCallEvent).toHaveBeenCalledWith({
            eventType: 12,
            userData: undefined,
            eventDataJson: '{"origin":"pthread"}'
        })
        await runtime.shutdown()
    })

    test('resolves a custom loader module registered by worker-modules.js', async () => {
        const runtime = createRuntime({
            loaderModuleName: 'CustomVoipLoader',
            loaderCode: '// loader factory is in worker-modules.js',
            workerModulesCode: `
      __d('LoaderSupport', [], function(global, require, importDefault, importAll, moduleObject, module) {
        module.exports = {
          createEngine(wasmInstance) {
            return {
              wasmInstance,
              initVoipStack() { global.WhatsAppVoipWasmCallbacks.onVoipReady() }
            }
          }
        }
      })
      __d('CustomVoipLoader', ['LoaderSupport'], function(global, require, importDefault, importAll, moduleObject, module) {
        const support = require('LoaderSupport')
        module.exports = function(config) {
          if (config.wasmModule) {
            config.instantiateWasm({}, instance => instance)
            global.self.startWorker(config)
            return Promise.resolve(config)
          }
          return WebAssembly.instantiate(config.wasmBinary, {}).then(result => support.createEngine(result.instance))
        }
      })
    `
        })

        await runtime.initialize()
        runtime.initVoipStack('self@s.whatsapp.net', 'me@s.whatsapp.net', 'self@lid')
        await runtime.waitForVoipStackReady()

        expect(runtime.isInitialized()).toBe(true)
        expect(runtime.isVoipStackReady()).toBe(true)
        await runtime.shutdown()
    })
})
