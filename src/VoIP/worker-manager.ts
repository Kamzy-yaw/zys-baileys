import { Worker } from 'node:worker_threads'

import {
  isWasmWorkerMessage,
  type WasmWorkerData,
  type WasmWorkerMessage
} from './worker-protocol.js'

interface WorkerManagerOptions {
  workerCount?: number
  readyTimeoutMs?: number
  shutdownTimeoutMs?: number
  workerUrl?: URL
}

type ExpectedResponse = 'worker_pong' | 'worker_stopped'

interface PendingRequest {
  expectedResponse: ExpectedResponse
  resolve: () => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface StartupGate {
  promise: Promise<void>
  settled: boolean
  resolve: () => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

interface ManagedWorker {
  id: number
  worker: Worker
  ready: boolean
  stopping: boolean
  exited: boolean
  pending: Map<string, PendingRequest>
  startup: StartupGate
  terminationPromise?: Promise<void>
  detachListeners: () => void
}

type ManagerState = 'idle' | 'initializing' | 'ready' | 'shutting_down'

export class WasmWorkerManager {
  private readonly workerCount: number
  private readonly readyTimeoutMs: number
  private readonly shutdownTimeoutMs: number
  private readonly workerUrl: URL

  private workers = new Map<number, ManagedWorker>()
  private state: ManagerState = 'idle'
  private requestCounter = 0
  private initializationPromise?: Promise<void>
  private shutdownPromise?: Promise<void>

  constructor(options: WorkerManagerOptions = {}) {
    this.workerCount = options.workerCount ?? 1
    this.readyTimeoutMs = options.readyTimeoutMs ?? 15_000
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 3_000
    this.workerUrl = options.workerUrl
      ?? new URL('./wasm-worker.js', import.meta.url)

    if (!Number.isInteger(this.workerCount) || this.workerCount < 1) {
      throw new RangeError('workerCount must be a positive integer')
    }

    if (
      !Number.isFinite(this.readyTimeoutMs) ||
      !Number.isFinite(this.shutdownTimeoutMs) ||
      this.readyTimeoutMs < 1 ||
      this.shutdownTimeoutMs < 1
    ) {
      throw new RangeError('Worker timeouts must be positive finite numbers')
    }
  }

  initialize(): Promise<void> {
    if (this.state === 'ready' || this.state === 'shutting_down') {
      return Promise.reject(new Error('WasmWorkerManager already initialized'))
    }

    if (this.state === 'initializing' && this.initializationPromise) {
      return this.initializationPromise
    }

    this.state = 'initializing'
    const initialization = this.startWorkers()
    this.initializationPromise = initialization

    return initialization
  }

  isInitialized(): boolean {
    return this.state === 'ready' &&
      this.workers.size === this.workerCount &&
      [...this.workers.values()].every(worker => worker.ready && !worker.exited)
  }

  getWorkerCount(): number {
    return this.workers.size
  }

  ping(workerId: number): Promise<void> {
    const record = this.getReadyWorker(workerId)

    return this.sendRequest(
      record,
      'ping',
      'worker_pong',
      this.readyTimeoutMs,
      `Worker ${workerId} ping timed out`
    )
  }

  async pingAll(): Promise<void> {
    this.assertInitialized()

    await Promise.all(
      [...this.workers.keys()].map(id => this.ping(id))
    )
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise
    if (this.state === 'idle' && this.workers.size === 0) {
      return Promise.resolve()
    }

    const wasInitializing = this.state === 'initializing'
    const initialization = this.initializationPromise
    this.state = 'shutting_down'

    const startupError = new Error('WasmWorkerManager shutdown during startup')
    if (wasInitializing) {
      for (const record of this.workers.values()) {
        this.settleStartup(record, startupError)
      }
    }

    const shutdown = this.finishShutdown(wasInitializing, initialization)
    this.shutdownPromise = shutdown

    return shutdown
  }

  private async startWorkers(): Promise<void> {
    try {
      const startupTasks: Promise<void>[] = []

      for (let id = 0; id < this.workerCount; id++) {
        startupTasks.push(this.spawnWorker(id))
      }

      await Promise.all(startupTasks)

      if (this.state !== 'initializing') {
        throw new Error('WasmWorkerManager startup was interrupted')
      }

      this.state = 'ready'
    } catch (error) {
      const startupError = this.toError(error)
      await this.terminateWorkers([...this.workers.values()], startupError)

      if (this.state === 'initializing') {
        this.state = 'idle'
      }

      throw startupError
    } finally {
      this.initializationPromise = undefined
    }
  }

  private async spawnWorker(id: number): Promise<void> {
    const workerData: WasmWorkerData = { workerId: id }
    const worker = new Worker(this.workerUrl, { workerData })

    let resolveStartup!: () => void
    let rejectStartup!: (error: Error) => void
    const startupPromise = new Promise<void>((resolve, reject) => {
      resolveStartup = resolve
      rejectStartup = reject
    })

    const startup: StartupGate = {
      promise: startupPromise,
      settled: false,
      resolve: resolveStartup,
      reject: rejectStartup
    }

    const record: ManagedWorker = {
      id,
      worker,
      ready: false,
      stopping: false,
      exited: false,
      pending: new Map(),
      startup,
      detachListeners: () => undefined
    }

    const onMessage = (message: unknown) => {
      this.handleMessage(record, message)
    }
    const onMessageError = (error: Error) => {
      this.failWorker(record, new Error(
        `Worker ${id} message deserialization failed: ${error.message}`
      ))
    }
    const onError = (error: Error) => {
      this.failWorker(record, new Error(
        `Worker ${id} failed: ${error.message}`
      ))
    }
    const onExit = (code: number) => {
      this.finalizeWorker(
        record,
        new Error(`Worker ${id} exited with code ${code}`)
      )
    }

    record.detachListeners = () => {
      worker.off('message', onMessage)
      worker.off('messageerror', onMessageError)
      worker.off('error', onError)
      worker.off('exit', onExit)
    }

    this.workers.set(id, record)
    worker.on('message', onMessage)
    worker.on('messageerror', onMessageError)
    worker.on('error', onError)
    worker.on('exit', onExit)

    startup.timer = setTimeout(() => {
      this.failWorker(
        record,
        new Error(
          `Worker ${id} did not become ready within ${this.readyTimeoutMs}ms`
        )
      )
    }, this.readyTimeoutMs)

    await startup.promise
  }

  private handleMessage(record: ManagedWorker, rawMessage: unknown): void {
    if (!isWasmWorkerMessage(rawMessage)) {
      this.failWorker(record, new Error(
        `Worker ${record.id} sent an invalid message`
      ))
      return
    }

    const message: WasmWorkerMessage = rawMessage
    if (message.workerId !== record.id) {
      this.failWorker(record, new Error(
        `Worker ${record.id} sent a message for worker ${message.workerId}`
      ))
      return
    }

    switch (message.type) {
      case 'worker_ready': {
        if (record.startup.settled || record.exited || record.stopping) return
        if (this.state !== 'initializing') {
          this.failWorker(record, new Error(
            `Worker ${record.id} became ready outside initialization`
          ))
          return
        }

        record.ready = true
        this.settleStartup(record)
        return
      }

      case 'worker_error': {
        const error = new Error(message.message)
        if (!record.ready) {
          this.failWorker(record, error)
        } else if (message.requestId) {
          this.rejectRequest(record, message.requestId, error)
        } else {
          this.failWorker(record, error)
        }
        return
      }

      case 'worker_pong':
      case 'worker_stopped': {
        if (!message.requestId) return
        const pending = record.pending.get(message.requestId)
        if (!pending) return

        if (pending.expectedResponse !== message.type) {
          this.failWorker(record, new Error(
            `Worker ${record.id} returned ${message.type} for the wrong request`
          ))
          return
        }

        clearTimeout(pending.timer)
        record.pending.delete(message.requestId)
        pending.resolve()
        return
      }
    }
  }

  private sendRequest(
    record: ManagedWorker,
    type: 'ping' | 'shutdown',
    expectedResponse: ExpectedResponse,
    timeoutMs: number,
    timeoutMessage: string
  ): Promise<void> {
    const requestId = this.createRequestId()

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        record.pending.delete(requestId)
        reject(new Error(timeoutMessage))
      }, timeoutMs)

      record.pending.set(requestId, {
        expectedResponse,
        resolve,
        reject,
        timer
      })

      try {
        record.worker.postMessage({ type, requestId })
      } catch (error) {
        clearTimeout(timer)
        record.pending.delete(requestId)
        reject(this.toError(error))
      }
    })
  }

  private async finishShutdown(
    force: boolean,
    initialization?: Promise<void>
  ): Promise<void> {
    const records = [...this.workers.values()]
    const results = await Promise.allSettled(
      records.map(record => force
        ? this.terminateWorker(record, new Error('Worker startup was cancelled'))
        : this.stopWorker(record))
    )

    if (initialization) await initialization.catch(() => undefined)

    const remaining = [...this.workers.values()]
    const remainingResults = await Promise.allSettled(
      remaining.map(record => this.terminateWorker(
        record,
        new Error('Worker manager shutdown')
      ))
    )

    this.workers.clear()
    this.state = 'idle'
    this.initializationPromise = undefined
    this.shutdownPromise = undefined

    const failure = [...results, ...remainingResults].find(
      result => result.status === 'rejected'
    )
    if (failure?.status === 'rejected') {
      throw this.toError(failure.reason)
    }
  }

  private async stopWorker(record: ManagedWorker): Promise<void> {
    if (record.exited) return
    if (record.terminationPromise) return record.terminationPromise

    record.stopping = true
    record.ready = false

    try {
      await this.sendRequest(
        record,
        'shutdown',
        'worker_stopped',
        this.shutdownTimeoutMs,
        `Worker ${record.id} shutdown timed out`
      )
    } catch {
      // Force termination below if graceful shutdown fails.
    }

    await this.terminateWorker(
      record,
      new Error(`Worker ${record.id} has been stopped`)
    )
  }

  private failWorker(record: ManagedWorker, error: Error): void {
    if (record.exited) return

    record.ready = false
    this.settleStartup(record, error)
    void this.terminateWorker(record, error).catch(() => undefined)
  }

  private terminateWorker(
    record: ManagedWorker,
    reason: Error
  ): Promise<void> {
    if (record.terminationPromise) return record.terminationPromise
    if (record.exited) return Promise.resolve()

    record.stopping = true
    record.ready = false
    this.settleStartup(record, reason)
    this.rejectPending(record, reason)

    const termination = (async () => {
      try {
        await record.worker.terminate()
      } finally {
        this.finalizeWorker(record, reason)
      }
    })()

    record.terminationPromise = termination
    return termination
  }

  private finalizeWorker(record: ManagedWorker, reason: Error): void {
    if (record.exited) return

    record.exited = true
    record.ready = false
    this.settleStartup(record, reason)
    this.rejectPending(record, reason)
    clearTimeout(record.startup.timer)
    record.detachListeners()

    if (this.workers.get(record.id) === record) {
      this.workers.delete(record.id)
    }
  }

  private settleStartup(record: ManagedWorker, error?: Error): void {
    if (record.startup.settled) return

    record.startup.settled = true
    clearTimeout(record.startup.timer)

    if (error) {
      record.startup.reject(error)
    } else {
      record.startup.resolve()
    }
  }

  private getReadyWorker(id: number): ManagedWorker {
    this.assertInitialized()

    const record = this.workers.get(id)
    if (!record || !record.ready || record.exited) {
      throw new Error(`Worker ${id} is not ready`)
    }

    return record
  }

  private assertInitialized(): void {
    if (!this.isInitialized()) {
      throw new Error('WasmWorkerManager is not initialized')
    }
  }

  private createRequestId(): string {
    this.requestCounter++
    return `wasm-worker-${this.requestCounter}`
  }

  private rejectRequest(
    record: ManagedWorker,
    requestId: string,
    error: Error
  ): void {
    const pending = record.pending.get(requestId)
    if (!pending) return

    clearTimeout(pending.timer)
    record.pending.delete(requestId)
    pending.reject(error)
  }

  private rejectPending(record: ManagedWorker, error: Error): void {
    for (const pending of record.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }

    record.pending.clear()
  }

  private async terminateWorkers(
    records: ManagedWorker[],
    reason: Error
  ): Promise<void> {
    await Promise.allSettled(
      records.map(record => this.terminateWorker(record, reason))
    )
    for (const record of records) {
      this.finalizeWorker(record, reason)
    }
  }

  private toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error))
  }
}
