import { afterEach, describe, expect, it } from '@jest/globals'

import { PthreadWorkerManager } from '../../VoIP/pthread-worker-manager.js'

const workerUrl = new URL('../../VoIP/wasm-pthread-worker.js', import.meta.url)
const wasmFixture = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d,
  0x01, 0x00, 0x00, 0x00
])
const workerLoaderCode = `
__d(
  'WAWebVoipWebWasmLoader',
  [],
  function(global, require, importDefault, importAll, moduleObject, module) {
    module.exports = function(moduleConfig) {
      if (!(moduleConfig.wasmModule instanceof WebAssembly.Module)) {
        throw new Error('compiled module was not delivered to worker')
      }
      if (!(moduleConfig.wasmMemory.buffer instanceof SharedArrayBuffer)) {
        throw new Error('shared memory was not delivered to worker')
      }

      const words = new Int32Array(moduleConfig.wasmMemory.buffer)
      words[moduleConfig.workerID] = moduleConfig.workerID * 10
      moduleConfig.__emscripten_thread_init = (pointer) => { words[10] = pointer }
      moduleConfig.__emscripten_thread_mailbox_await = () => undefined
      moduleConfig.establishStackSpace = () => undefined
      moduleConfig.PThread = {
        receiveObjectTransfer: () => undefined,
        threadInitTLS: () => undefined
      }
      moduleConfig.__embind_initialize_bindings = () => { words[11] += 1 }
      moduleConfig.invokeEntryPoint = (routine, arg) => {
        words[12] = routine
        words[13] = arg
      }
      moduleConfig._pthread_self = () => 1
      moduleConfig.__emscripten_thread_exit = (code) => { words[14] = code }
      moduleConfig.checkMailbox = () => { words[15] += 1 }
      global.self.startWorker(moduleConfig)
      moduleConfig.WhatsAppVoipWasmWorkerCompatibleCallbacks.onCallEvent({
        eventType: 42,
        eventDataJson: '{"source":"worker"}'
      })
      return Promise.resolve(moduleConfig)
    }
  }
)
`
const mockWorkerModulesCode = `
__d('WorkerBundleResource', [], function(g,r,i,a,mo,m) { m.exports = { createDedicatedWebWorker: () => null } })
__d('WorkerClient', [], function(g,r,i,a,mo,m) { m.exports = { init: () => undefined } })
__d('WorkerMessagePort', [], function(g,r,i,a,mo,m) { m.exports = { WorkerSyncedMessagePort: class {} } })
`

function createManager(
  overrides: Partial<ConstructorParameters<typeof PthreadWorkerManager>[0]> = {}
): PthreadWorkerManager {
  const workerData = {
      loaderCode: workerLoaderCode,
      workerModulesCode: mockWorkerModulesCode,
      resourcesPath: process.cwd(),
      wasmPath: 'fixture.wasm',
      loaderModuleName: 'WAWebVoipWebWasmLoader',
      pthreadResourceModuleName: 'WAWebVoipWebWasmWorkerResource',
      pthreadWorkerName: 'WAWebVoipWebWasmWorker'
  }
  return new PthreadWorkerManager({
    workerCount: 1,
    readyTimeoutMs: 1000,
    workerUrl,
    ...overrides,
    workerData: {
      ...workerData,
      ...overrides.workerData,
      workerModulesCode: overrides.workerData?.workerModulesCode || mockWorkerModulesCode
    }
  })
}

async function createWasmModule(): Promise<WebAssembly.Module> {
  return WebAssembly.compile(wasmFixture)
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for worker command')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('PthreadWorkerManager', () => {
  let manager: PthreadWorkerManager | undefined

  afterEach(async () => {
    await manager?.shutdown()
    manager = undefined
  })

  it('transfers a compiled module and shared memory, then waits for loaded', async () => {
    manager = createManager()
    const wasmMemory = new WebAssembly.Memory({
      initial: 1,
      maximum: 2,
      shared: true
    })

    await manager.initialize(await createWasmModule(), wasmMemory)

    expect(manager.isInitialized()).toBe(true)
    expect(new Int32Array(wasmMemory.buffer)[1]).toBe(10)
  })

  it('exposes a safe Emscripten adapter before worker readiness', () => {
    manager = createManager()
    const api = manager.getEmscriptenApi()

    expect(api.getUnusedWorker()).toBeNull()
    expect(api.spawnThread({ pthread_ptr: 1, startRoutine: 2, arg: 3 })).toBe(6)
    expect(api.unusedWorkersCount()).toBe(0)
    expect(api.runningWorkersCount()).toBe(0)
  })

  it('forwards compatible callbacks from a loaded worker', async () => {
    let onCallEvent: unknown
    manager = createManager({
      onMessage: (_workerId, message) => {
        if (isRecord(message) && message.__name === 'onCallEvent') {
          onCallEvent = message
        }
      }
    })

    await manager.initialize(
      await createWasmModule(),
      new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })
    )

    await waitFor(() => onCallEvent !== undefined)
    expect(onCallEvent).toMatchObject({
      type: 'waWasmWorkerCompatibleCallback',
      __name: 'onCallEvent',
      eventType: 42
    })
  })

  it('dispatches run, checkMailbox, and cancel commands to the matching worker', async () => {
    manager = createManager()
    const wasmMemory = new WebAssembly.Memory({
      initial: 1,
      maximum: 2,
      shared: true
    })
    await manager.initialize(await createWasmModule(), wasmMemory)

    expect(manager.spawnThread({
      pthread_ptr: 7,
      startRoutine: 101,
      arg: 202
    })).toBe(0)

    await waitFor(() => new Int32Array(wasmMemory.buffer)[13] === 202)
    expect(new Int32Array(wasmMemory.buffer)[10]).toBe(7)
    expect(new Int32Array(wasmMemory.buffer)[12]).toBe(101)

    manager.checkMailbox(1)
    manager.cancelThread(7)
    await waitFor(() => new Int32Array(wasmMemory.buffer)[15] === 1)
    await waitFor(() => new Int32Array(wasmMemory.buffer)[14] === -1)
    expect(new Int32Array(wasmMemory.buffer)[14]).toBe(-1)
    expect(manager.getUnusedWorker()).toBeNull()
  })

  it('forwards a worker command failure to the manager error callback', async () => {
    let reportError: ((error: Error) => void) | undefined
    const workerError = new Promise<Error>(resolve => {
      reportError = resolve
    })
    manager = createManager({
      onError: (_workerId, error) => reportError?.(error),
      workerData: {
        loaderCode: `
__d('WAWebVoipWebWasmLoader', [], function(global, require, importDefault, importAll, moduleObject, module) {
  module.exports = function(config) {
    config.invokeEntryPoint = () => { throw new Error('fixture command failure') }
    global.self.startWorker(config)
    return Promise.resolve(config)
  }
})
`,
        workerModulesCode: '',
        resourcesPath: process.cwd(),
        wasmPath: 'fixture.wasm'
      }
    })

    await manager.initialize(
      await createWasmModule(),
      new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })
    )
    expect(manager.spawnThread({
      pthread_ptr: 9,
      startRoutine: 100,
      arg: 200
    })).toBe(0)

    const receivedError = await workerError
    expect(receivedError.message).toContain('fixture command failure')
    expect(manager.isInitialized()).toBe(false)
    await manager.shutdown()
    expect(manager.getWorkerCount()).toBe(0)
  })

  it('rejects when the Emscripten loader fails and terminates the pool', async () => {
    manager = createManager({
      workerData: {
        loaderCode: `__d('WAWebVoipWebWasmLoader', [], function(global, require, importDefault, importAll, moduleObject, module) { module.exports = function() { throw new Error('fixture loader failure') } })`,
        workerModulesCode: '',
        resourcesPath: process.cwd(),
        wasmPath: 'fixture.wasm'
      }
    })

    await expect(manager.initialize(
      await createWasmModule(),
      new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })
    )).rejects.toThrow('fixture loader failure')
    expect(manager.getWorkerCount()).toBe(0)
    expect(manager.isInitialized()).toBe(false)
    await expect(manager.shutdown()).resolves.toBeUndefined()
  })

  it('does not guess a worker loader module name', async () => {
    manager = createManager({
      workerData: {
        loaderModuleName: 'UnverifiedWorkerLoader',
        loaderCode: workerLoaderCode,
        workerModulesCode: mockWorkerModulesCode,
        resourcesPath: process.cwd(),
        wasmPath: 'fixture.wasm'
      }
    })
    await expect(manager.initialize(
      await createWasmModule(),
      new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })
    )).rejects.toThrow('Configured Emscripten worker loader "UnverifiedWorkerLoader" was not registered')
    expect(manager.getWorkerCount()).toBe(0)
  })

  it('rejects when a worker exits before readiness', async () => {
    manager = createManager({
      workerUrl: new URL('./fixtures/wasm-pthread-exit-before-ready.js', import.meta.url)
    })

    await expect(manager.initialize(
      await createWasmModule(),
      new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })
    )).rejects.toThrow('exited with code 0')
    expect(manager.getWorkerCount()).toBe(0)
  })

  it('rejects a readiness timeout and cleans up the worker', async () => {
    manager = createManager({
      readyTimeoutMs: 75,
      workerUrl: new URL('./fixtures/wasm-pthread-never-ready.js', import.meta.url)
    })

    await expect(manager.initialize(
      await createWasmModule(),
      new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })
    )).rejects.toThrow('did not become ready')
    expect(manager.getWorkerCount()).toBe(0)
  })

  it('rejects when a ready worker never completes Emscripten load', async () => {
    manager = createManager({
      readyTimeoutMs: 500,
      workerData: {
        loaderCode: `__d('WAWebVoipWebWasmLoader', [], function(global, require, importDefault, importAll, moduleObject, module) { module.exports = function() { return new Promise(() => undefined) } })`,
        workerModulesCode: '',
        resourcesPath: process.cwd(),
        wasmPath: 'fixture.wasm'
      }
    })

    await expect(manager.initialize(
      await createWasmModule(),
      new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })
    )).rejects.toThrow('did not load')
    expect(manager.getWorkerCount()).toBe(0)
  })

  it('cleans up every worker after one worker fails in a multi-worker pool', async () => {
    manager = createManager({
      workerCount: 2,
      workerData: {
        loaderCode: `__d('WAWebVoipWebWasmLoader', [], function(global, require, importDefault, importAll, moduleObject, module) { module.exports = function(config) { if (config.workerID === 2) throw new Error('second worker failed'); global.self.startWorker(config); return Promise.resolve(config) } })`,
        workerModulesCode: '',
        resourcesPath: process.cwd(),
        wasmPath: 'fixture.wasm'
      }
    })

    await expect(manager.initialize(
      await createWasmModule(),
      new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })
    )).rejects.toThrow('second worker failed')
    expect(manager.getWorkerCount()).toBe(0)
    await expect(manager.shutdown()).resolves.toBeUndefined()
  })

  it('supports repeated shutdown after successful startup', async () => {
    manager = createManager()
    await manager.initialize(
      await createWasmModule(),
      new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })
    )

    await manager.shutdown()
    await manager.shutdown()
    expect(manager.getWorkerCount()).toBe(0)
    expect(manager.isInitialized()).toBe(false)
  })

  it('loads and shuts down multiple PTHREAD workers', async () => {
    manager = createManager({ workerCount: 3 })
    const wasmMemory = new WebAssembly.Memory({
      initial: 1,
      maximum: 2,
      shared: true
    })

    await manager.initialize(await createWasmModule(), wasmMemory)

    expect(manager.isInitialized()).toBe(true)
    expect(manager.getWorkerCount()).toBe(3)
    expect([...new Int32Array(wasmMemory.buffer).slice(1, 4)]).toEqual([10, 20, 30])

    await manager.shutdown()
    expect(manager.getWorkerCount()).toBe(0)
  })
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
