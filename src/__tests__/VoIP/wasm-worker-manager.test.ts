
import { afterEach, describe, expect, it } from '@jest/globals'

import { WasmWorkerManager } from '../../VoIP/worker-manager.js'

const workerUrl = new URL(
  '../../../lib/VoIP/wasm-worker.js',
  import.meta.url
)

const fixtureUrl = (mode: string) => new URL(
  `./fixtures/wasm-worker-manager-${mode}.js`,
  import.meta.url
)

describe('WasmWorkerManager', () => {
  let manager: WasmWorkerManager | undefined

  afterEach(async () => {
    if (manager) {
      await manager.shutdown()
      manager = undefined
    }
  })

  it('starts a worker and waits until it is ready', async () => {
    manager = new WasmWorkerManager({
      workerCount: 1,
      readyTimeoutMs: 3000,
      workerUrl
    })

    await manager.initialize()

    expect(manager.isInitialized()).toBe(true)
    expect(manager.getWorkerCount()).toBe(1)
  })

  it('responds to ping with pong', async () => {
    manager = new WasmWorkerManager({
      workerCount: 1,
      readyTimeoutMs: 3000,
      workerUrl
    })

    await manager.initialize()

    await expect(manager.ping(0)).resolves.toBeUndefined()
  })

  it('pings all workers successfully', async () => {
    manager = new WasmWorkerManager({
      workerCount: 3,
      readyTimeoutMs: 3000,
      workerUrl
    })

    await manager.initialize()

    expect(manager.getWorkerCount()).toBe(3)

    await expect(manager.pingAll()).resolves.toBeUndefined()
  })

  it('shuts down all workers', async () => {
    manager = new WasmWorkerManager({
      workerCount: 2,
      readyTimeoutMs: 3000,
      workerUrl
    })

    await manager.initialize()

    expect(manager.isInitialized()).toBe(true)

    await manager.shutdown()

    expect(manager.isInitialized()).toBe(false)
    expect(manager.getWorkerCount()).toBe(0)
  })

  it('rejects a second initialization', async () => {
    manager = new WasmWorkerManager({
      workerCount: 1,
      workerUrl
    })

    await manager.initialize()

    await expect(
      manager.initialize()
    ).rejects.toThrow('already initialized')
  })

  it('rejects an invalid worker count', () => {
    expect(() => {
      new WasmWorkerManager({
        workerCount: 0,
        workerUrl
      })
    }).toThrow('workerCount must be a positive integer')
  })

  it('rejects immediately and terminates a worker that errors during startup', async () => {
    manager = new WasmWorkerManager({
      workerUrl: fixtureUrl('throw-startup'),
      readyTimeoutMs: 3000
    })

    await expect(manager.initialize()).rejects.toThrow('fixture startup crash')
    expect(manager.isInitialized()).toBe(false)
    expect(manager.getWorkerCount()).toBe(0)
  })

  it('rejects when a worker exits before readiness', async () => {
    manager = new WasmWorkerManager({
      workerUrl: fixtureUrl('exit-before-ready'),
      readyTimeoutMs: 3000
    })

    await expect(manager.initialize()).rejects.toThrow('exited with code 0')
    expect(manager.getWorkerCount()).toBe(0)
  })

  it('cleans up a worker that does not become ready before timeout', async () => {
    manager = new WasmWorkerManager({
      workerUrl: fixtureUrl('never-ready'),
      readyTimeoutMs: 75,
      shutdownTimeoutMs: 75
    })

    await expect(manager.initialize()).rejects.toThrow('did not become ready')
    expect(manager.isInitialized()).toBe(false)
    expect(manager.getWorkerCount()).toBe(0)
  })

  it('rejects a pending ping immediately when the worker crashes', async () => {
    manager = new WasmWorkerManager({
      workerUrl: fixtureUrl('crash-on-ping'),
      readyTimeoutMs: 3000
    })

    await manager.initialize()
    await expect(manager.ping(0)).rejects.toThrow('fixture ping crash')
    expect(manager.isInitialized()).toBe(false)
    await manager.shutdown()
    expect(manager.getWorkerCount()).toBe(0)
  })

  it('allows shutdown after startup failure', async () => {
    manager = new WasmWorkerManager({
      workerUrl: fixtureUrl('throw-startup'),
      readyTimeoutMs: 3000
    })

    await expect(manager.initialize()).rejects.toThrow('fixture startup crash')
    await expect(manager.shutdown()).resolves.toBeUndefined()
    expect(manager.getWorkerCount()).toBe(0)
  })

  it('cancels and cleans up startup when shutdown is requested in progress', async () => {
    manager = new WasmWorkerManager({
      workerUrl: fixtureUrl('never-ready'),
      readyTimeoutMs: 3000
    })

    const initialization = manager.initialize()
    await expect(manager.shutdown()).resolves.toBeUndefined()
    await expect(initialization).rejects.toThrow('shutdown during startup')
    expect(manager.isInitialized()).toBe(false)
    expect(manager.getWorkerCount()).toBe(0)
  })

  it('allows shutdown to be called repeatedly', async () => {
    manager = new WasmWorkerManager({
      workerUrl,
      workerCount: 2,
      readyTimeoutMs: 3000
    })

    await manager.initialize()
    await expect(manager.shutdown()).resolves.toBeUndefined()
    await expect(manager.shutdown()).resolves.toBeUndefined()
    expect(manager.isInitialized()).toBe(false)
    expect(manager.getWorkerCount()).toBe(0)
  })

  it('cleans up every worker when one worker in a multi-worker startup fails', async () => {
    manager = new WasmWorkerManager({
      workerCount: 3,
      workerUrl: fixtureUrl('fail-worker-one'),
      readyTimeoutMs: 3000
    })

    await expect(manager.initialize()).rejects.toThrow('fixture startup crash')
    expect(manager.isInitialized()).toBe(false)
    expect(manager.getWorkerCount()).toBe(0)
    await expect(manager.shutdown()).resolves.toBeUndefined()
  })

  it('leaves no managed workers after initialization fails', async () => {
    manager = new WasmWorkerManager({
      workerCount: 2,
      workerUrl: fixtureUrl('exit-before-ready'),
      readyTimeoutMs: 3000
    })

    await expect(manager.initialize()).rejects.toThrow('exited with code 0')
    await manager.shutdown()

    expect(manager.getWorkerCount()).toBe(0)
    expect(manager.isInitialized()).toBe(false)
  })

  it('rejects malformed worker messages instead of waiting for startup timeout', async () => {
    manager = new WasmWorkerManager({
      workerUrl: fixtureUrl('malformed-ready'),
      readyTimeoutMs: 3000
    })

    await expect(manager.initialize()).rejects.toThrow('sent an invalid message')
    expect(manager.getWorkerCount()).toBe(0)
  })

  it('does not let one worker request error settle another worker request', async () => {
    manager = new WasmWorkerManager({
      workerCount: 2,
      workerUrl: fixtureUrl('worker-error-on-ping-zero'),
      readyTimeoutMs: 3000
    })

    await manager.initialize()
    const results = await Promise.allSettled([
      manager.ping(0),
      manager.ping(1)
    ])

    expect(results[0]?.status).toBe('rejected')
    expect(results[1]?.status).toBe('fulfilled')
    expect(manager.isInitialized()).toBe(true)
  })

  it('ignores duplicate worker readiness messages after the first one', async () => {
    manager = new WasmWorkerManager({
      workerUrl: fixtureUrl('duplicate-ready'),
      readyTimeoutMs: 3000
    })

    await manager.initialize()
    await expect(manager.ping(0)).resolves.toBeUndefined()
    expect(manager.isInitialized()).toBe(true)
  })

  it('force terminates a worker if graceful shutdown times out', async () => {
    manager = new WasmWorkerManager({
      workerUrl: fixtureUrl('ignore-shutdown'),
      readyTimeoutMs: 3000,
      shutdownTimeoutMs: 75
    })

    await manager.initialize()
    await expect(manager.shutdown()).resolves.toBeUndefined()
    expect(manager.getWorkerCount()).toBe(0)
  })

  it('rejects pending requests when shutting down', async () => {
    manager = new WasmWorkerManager({
      workerUrl: fixtureUrl('ignore-ping'),
      readyTimeoutMs: 3000,
      shutdownTimeoutMs: 3000
    })

    await manager.initialize()
    const pendingPing = manager.ping(0)
    const rejectedPing = expect(pendingPing).rejects.toThrow('has been stopped')

    await manager.shutdown()
    await rejectedPing
  })

  it('shares a concurrent initialization instead of spawning duplicate workers', async () => {
    manager = new WasmWorkerManager({
      workerUrl,
      workerCount: 2,
      readyTimeoutMs: 3000
    })

    const firstInitialization = manager.initialize()
    const secondInitialization = manager.initialize()

    await Promise.all([firstInitialization, secondInitialization])
    expect(manager.getWorkerCount()).toBe(2)
    expect(manager.isInitialized()).toBe(true)
  })
})
