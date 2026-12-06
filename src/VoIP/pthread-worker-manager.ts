import { Worker, type TransferListItem } from 'node:worker_threads'

import {
  isPthreadWorkerError,
  isPthreadWorkerLoaded,
  isPthreadWorkerReady,
  type PthreadWorkerData,
  type PthreadWorkerMessage
} from './pthread-worker-protocol.js'

interface PthreadWorkerManagerOptions {
  workerCount: number
  readyTimeoutMs?: number
  workerUrl?: URL
  workerData: PthreadWorkerData
  onMessage?: (workerId: number, message: unknown) => void
  onError?: (workerId: number, error: Error) => void
}

type ManagerState = 'idle' | 'initializing' | 'ready' | 'failed' | 'shutting_down'
type WorkerState = 'starting' | 'ready' | 'loading' | 'loaded' | 'failed'

interface Deferred {
  promise: Promise<void>
  settled: boolean
  resolve: () => void
  reject: (error: Error) => void
}

interface WorkerRecord {
  id: number
  worker: Worker
  port: PthreadWorkerPort
  state: WorkerState
  ready: Deferred
  loaded: Deferred
  readyTimer?: ReturnType<typeof setTimeout>
  loadedTimer?: ReturnType<typeof setTimeout>
  exited: boolean
  terminating?: Promise<void>
  detachListeners: () => void
}

export interface PthreadRunParameters {
  pthread_ptr: number
  startRoutine: number
  arg: number
}

export interface EmscriptenPthreadApi {
  getUnusedWorker: () => PthreadWorkerPort | null
  returnWorkerToPool: (worker: PthreadWorkerPort) => void
  spawnThread: (params: PthreadRunParameters) => number
  unusedWorkersCount: () => number
  runningWorkersCount: () => number
}

export class PthreadWorkerPort {
  readonly workerID: number
  readonly name: string
  pthread_ptr = 0
  readonly fullyConnected: Promise<PthreadWorkerPort>

  private readonly worker: Worker
  private readonly listeners = new Map<string, Set<(message: unknown) => void>>()

  constructor(workerID: number, worker: Worker, name: string) {
    this.workerID = workerID
    this.worker = worker
    this.name = name
    this.fullyConnected = Promise.resolve(this)
  }

  postMessage(message: unknown, transferList?: readonly TransferListItem[]): void {
    const outgoing = isRecord(message) && typeof message.cmd === 'string' && !message.type
      ? { ...message, type: 'cmd' }
      : message

    this.worker.postMessage(outgoing, transferList)
  }

  addMessageListener(type: string, handler: (message: unknown) => void): (message: unknown) => void {
    let listeners = this.listeners.get(type)
    if (!listeners) {
      listeners = new Set()
      this.listeners.set(type, listeners)
    }

    listeners.add(handler)
    return handler
  }

  removeMessageListener(
    type: string,
    handler: (message: unknown) => void
  ): boolean {
    return this.listeners.get(type)?.delete(handler) ?? false
  }

  removeAllMessageListeners(type?: string): void {
    if (type) {
      this.listeners.get(type)?.clear()
    } else {
      this.listeners.clear()
    }
  }

  dispatch(message: unknown): void {
    if (!isRecord(message)) return

    if (typeof message.type === 'string') {
      this.dispatchTo(message.type, message)
    }

    if (
      typeof message.cmd === 'string' &&
      message.cmd !== message.type
    ) {
      this.dispatchTo(message.cmd, message)
    }
  }

  terminate(): void {
    void this.worker.terminate()
  }

  close(): void { }

  isWrappingVirtualMessagePort(): false {
    return false
  }

  getWorker(): Worker {
    return this.worker
  }

  private dispatchTo(type: string, message: unknown): void {
    for (const handler of this.listeners.get(type) ?? []) {
      handler(message)
    }
  }
}

export class PthreadWorkerManager {
  private readonly workerCount: number
  private readonly readyTimeoutMs: number
  private readonly workerUrl: URL
  private readonly workerData: PthreadWorkerData
  private readonly onMessage?: (workerId: number, message: unknown) => void
  private readonly onError?: (workerId: number, error: Error) => void

  private workers = new Map<number, WorkerRecord>()
  private availableWorkers: number[] = []
  private runningWorkers: number[] = []
  private threadWorkers = new Map<number, number>()
  private state: ManagerState = 'idle'
  private initializationPromise?: Promise<void>
  private shutdownPromise?: Promise<void>
  private wasmModule?: WebAssembly.Module
  private wasmMemory?: WebAssembly.Memory

  constructor(options: PthreadWorkerManagerOptions) {
    this.workerCount = options.workerCount
    this.readyTimeoutMs = options.readyTimeoutMs ?? 15_000
    this.workerUrl = options.workerUrl
      ?? new URL('./wasm-pthread-worker.js', import.meta.url)
    this.workerData = options.workerData
    this.onMessage = options.onMessage
    this.onError = options.onError

    if (!Number.isInteger(this.workerCount) || this.workerCount < 1) {
      throw new RangeError('PTHREAD workerCount must be a positive integer')
    }

    if (!Number.isFinite(this.readyTimeoutMs) || this.readyTimeoutMs < 1) {
      throw new RangeError('PTHREAD readyTimeoutMs must be a positive finite number')
    }
    if (!this.workerData.loaderModuleName?.trim() ||
      !this.workerData.pthreadResourceModuleName?.trim() ||
      !this.workerData.pthreadWorkerName?.trim()) {
      throw new Error('PTHREAD loader module, resource module, and worker names must be explicitly configured')
    }
  }

  initialize(
    wasmModule: WebAssembly.Module,
    wasmMemory: WebAssembly.Memory
  ): Promise<void> {
    if (this.state === 'ready' || this.state === 'shutting_down') {
      return Promise.reject(new Error('PthreadWorkerManager is already initialized'))
    }

    if (this.state === 'initializing' && this.initializationPromise) {
      return this.initializationPromise
    }

    this.wasmModule = wasmModule
    this.wasmMemory = wasmMemory
    this.state = 'initializing'

    const initialization = this.startWorkers()
    this.initializationPromise = initialization
    return initialization
  }

  isInitialized(): boolean {
    return this.state === 'ready' &&
      this.workers.size === this.workerCount &&
      [...this.workers.values()].every(record =>
        record.state === 'loaded' && !record.exited
      )
  }

  getWorkerCount(): number {
    return this.workers.size
  }

  getUnusedWorker(): PthreadWorkerPort | null {
    this.assertInitialized()

    const workerId = this.availableWorkers.shift()
    if (workerId === undefined) return null

    const record = this.workers.get(workerId)
    if (!record || record.exited || record.state !== 'loaded') return null

    this.runningWorkers.push(workerId)
    return record.port
  }

  returnWorkerToPool(port: PthreadWorkerPort): void {
    const record = this.workers.get(port.workerID - 1)
    if (!record || record.port !== port || record.exited) return

    const runningIndex = this.runningWorkers.indexOf(record.id)
    if (runningIndex < 0) return

    this.runningWorkers.splice(runningIndex, 1)
    if (!this.availableWorkers.includes(record.id)) {
      this.availableWorkers.push(record.id)
    }

    if (port.pthread_ptr) {
      this.threadWorkers.delete(port.pthread_ptr)
      port.pthread_ptr = 0
    }
  }

  spawnThread(params: PthreadRunParameters): number {
    this.assertInitialized()

    if (
      !Number.isInteger(params.pthread_ptr) || params.pthread_ptr <= 0 ||
      !Number.isInteger(params.startRoutine) ||
      !Number.isInteger(params.arg)
    ) {
      throw new TypeError('Invalid Emscripten PTHREAD run parameters')
    }

    const port = this.getUnusedWorker()
    if (!port) return 6

    port.pthread_ptr = params.pthread_ptr
    this.threadWorkers.set(params.pthread_ptr, port.workerID)

    try {
      port.postMessage({
        type: 'cmd',
        cmd: 'run',
        start_routine: params.startRoutine,
        arg: params.arg,
        pthread_ptr: params.pthread_ptr
      })
    } catch (error) {
      this.returnWorkerToPool(port)
      const normalizedError = toError(error)
      this.failWorker(this.workers.get(port.workerID - 1), normalizedError)
      throw normalizedError
    }

    return 0
  }

  cancelThread(pthreadPointer: number): void {
    this.sendToThread(pthreadPointer, { type: 'cmd', cmd: 'cancel' })
  }

  checkMailbox(workerId: number): void {
    const record = this.workers.get(workerId - 1)
    if (!this.isInitialized() || !record || record.exited) {
      throw new Error(`PTHREAD worker ${workerId} is not loaded`)
    }

    record.port.postMessage({ type: 'cmd', cmd: 'checkMailbox' })
  }

  getEmscriptenApi(): EmscriptenPthreadApi {
    return {
      getUnusedWorker: () => this.isInitialized()
        ? this.getUnusedWorker()
        : null,
      returnWorkerToPool: worker => this.returnWorkerToPool(worker),
      spawnThread: params => this.isInitialized()
        ? this.spawnThread(params)
        : 6,
      unusedWorkersCount: () => this.isInitialized()
        ? this.availableWorkers.length
        : 0,
      runningWorkersCount: () => this.isInitialized()
        ? this.runningWorkers.length
        : 0
    }
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise
    if (this.state === 'idle' && this.workers.size === 0) {
      return Promise.resolve()
    }

    const initialization = this.initializationPromise
    this.state = 'shutting_down'
    const cancellation = new Error('PTHREAD worker initialization was cancelled')

    for (const record of this.workers.values()) {
      settle(record.ready, cancellation)
      settle(record.loaded, cancellation)
    }

    const shutdown = this.finishShutdown(initialization)
    this.shutdownPromise = shutdown
    return shutdown
  }

  private async startWorkers(): Promise<void> {
    try {
      for (let id = 0; id < this.workerCount; id++) {
        this.spawnWorker(id)
      }

      const records = [...this.workers.values()]
      await Promise.all(records.map(record => record.ready.promise))

      if (this.state !== 'initializing') {
        throw new Error('PTHREAD worker startup was interrupted')
      }

      for (const record of records) {
        record.state = 'loading'
        record.loadedTimer = setTimeout(() => {
          this.failWorker(record, new Error(
            `PTHREAD worker ${record.id} did not load within ${this.readyTimeoutMs}ms`
          ))
        }, this.readyTimeoutMs)

        const command = this.createLoadCommand(record.id)
        try {
          record.port.postMessage(command)
        } catch (error) {
          this.failWorker(record, toError(error))
        }
      }

      await Promise.all(records.map(record => record.loaded.promise))

      if (this.state !== 'initializing') {
        throw new Error('PTHREAD worker loading was interrupted')
      }

      this.availableWorkers = records.map(record => record.id)
      this.state = 'ready'
    } catch (error) {
      const startupError = toError(error)
      if (this.state === 'initializing') this.state = 'failed'
      await this.terminateWorkers([...this.workers.values()], startupError)
      this.clearPoolState()
      if (this.state === 'failed') this.state = 'idle'
      throw startupError
    } finally {
      this.initializationPromise = undefined
    }
  }

  private spawnWorker(id: number): void {
    const worker = new Worker(this.workerUrl, {
      workerData: this.workerData
    })

    const record = this.createRecord(id, worker)
    const onMessage = (message: unknown) => this.handleMessage(record, message)
    const onMessageError = (error: Error) => this.failWorker(record, new Error(
      `PTHREAD worker ${id} message deserialization failed: ${error.message}`
    ))
    const onError = (error: Error) => this.failWorker(record, new Error(
      `PTHREAD worker ${id} failed: ${error.message}`
    ))
    const onExit = (code: number) => {
      if (
        this.state !== 'shutting_down' &&
        !record.exited &&
        !record.terminating
      ) {
        this.failWorker(record, new Error(
          `PTHREAD worker ${id} exited with code ${code}`
        ))
      }

      this.finalizeRecord(record)
    }

    record.detachListeners = () => {
      worker.off('message', onMessage)
      worker.off('messageerror', onMessageError)
      worker.off('error', onError)
      worker.off('exit', onExit)
      record.port.removeAllMessageListeners()
    }

    this.workers.set(id, record)
    worker.on('message', onMessage)
    worker.on('messageerror', onMessageError)
    worker.on('error', onError)
    worker.on('exit', onExit)

    record.readyTimer = setTimeout(() => {
      this.failWorker(record, new Error(
        `PTHREAD worker ${id} did not become ready within ${this.readyTimeoutMs}ms`
      ))
    }, this.readyTimeoutMs)
  }

  private createRecord(id: number, worker: Worker): WorkerRecord {
    return {
      id,
      worker,
      port: new PthreadWorkerPort(id + 1, worker, this.workerData.pthreadWorkerName!),
      state: 'starting',
      ready: createDeferred(),
      loaded: createDeferred(),
      exited: false,
      detachListeners: () => undefined
    }
  }

  private createLoadCommand(workerId: number) {
    if (!this.wasmModule || !this.wasmMemory) {
      throw new Error('PTHREAD WASM module and memory must be set before load')
    }

    return {
      type: 'cmd' as const,
      cmd: 'load' as const,
      wasmModule: this.wasmModule,
      wasmMemory: this.wasmMemory,
      workerID: workerId + 1,
      handlers: []
    }
  }

  private handleMessage(record: WorkerRecord, message: unknown): void {
    if (isPthreadWorkerReady(message)) {
      if (record.state !== 'starting') return

      record.state = 'ready'
      clearTimeout(record.readyTimer)
      settle(record.ready)
      return
    }

    if (isPthreadWorkerLoaded(message)) {
      if (record.state !== 'loading') return

      record.state = 'loaded'
      clearTimeout(record.loadedTimer)
      settle(record.loaded)
      return
    }

    if (isPthreadWorkerError(message)) {
      if (message.workerID !== record.id + 1) {
        this.failWorker(record, new Error(
          `PTHREAD worker ${record.id} received error for worker ${message.workerID}: ${message.message}`
        ))
      } else {
        this.failWorker(record, new Error(
          `PTHREAD worker ${record.id} ${message.phase} failed: ${message.message}`
        ))
      }
      return
    }

    record.port.dispatch(message)
    this.onMessage?.(record.id, message)
  }

  private failWorker(record: WorkerRecord | undefined, error: Error): void {
    if (!record || record.exited) return

    record.state = 'failed'
    clearTimeout(record.readyTimer)
    clearTimeout(record.loadedTimer)
    settle(record.ready, error)
    settle(record.loaded, error)
    if (this.state === 'initializing' || this.state === 'ready') {
      this.state = 'failed'
    }

    this.onError?.(record.id, error)
    void this.terminateRecord(record, error).catch(() => undefined)
  }

  private terminateRecord(record: WorkerRecord, reason: Error): Promise<void> {
    if (record.terminating) return record.terminating
    if (record.exited) return Promise.resolve()

    clearTimeout(record.readyTimer)
    clearTimeout(record.loadedTimer)
    settle(record.ready, reason)
    settle(record.loaded, reason)

    const termination = (async () => {
      try {
        await record.worker.terminate()
      } finally {
        this.finalizeRecord(record)
      }
    })()

    record.terminating = termination
    return termination
  }

  private finalizeRecord(record: WorkerRecord): void {
    if (record.exited) return

    record.exited = true
    clearTimeout(record.readyTimer)
    clearTimeout(record.loadedTimer)
    record.detachListeners()
    this.workers.delete(record.id)
    this.availableWorkers = this.availableWorkers.filter(id => id !== record.id)
    this.runningWorkers = this.runningWorkers.filter(id => id !== record.id)

    for (const [pointer, workerId] of this.threadWorkers) {
      if (workerId === record.id + 1) this.threadWorkers.delete(pointer)
    }
  }

  private async finishShutdown(
    initialization?: Promise<void>
  ): Promise<void> {
    const records = [...this.workers.values()]
    await this.terminateWorkers(records, new Error('PTHREAD worker manager stopped'))
    if (initialization) await initialization.catch(() => undefined)

    const remaining = [...this.workers.values()]
    await this.terminateWorkers(remaining, new Error('PTHREAD worker manager stopped'))

    this.clearPoolState()
    this.wasmModule = undefined
    this.wasmMemory = undefined
    this.state = 'idle'
    this.initializationPromise = undefined
    this.shutdownPromise = undefined
  }

  private async terminateWorkers(
    records: WorkerRecord[],
    reason: Error
  ): Promise<void> {
    await Promise.allSettled(
      records.map(record => this.terminateRecord(record, reason))
    )
    for (const record of records) this.finalizeRecord(record)
  }

  private sendToThread(pthreadPointer: number, message: unknown): void {
    this.assertInitialized()
    const workerId = this.threadWorkers.get(pthreadPointer)
    const record = workerId === undefined ? undefined : this.workers.get(workerId - 1)
    if (!record || record.exited) {
      throw new Error(`No active PTHREAD worker for pointer ${pthreadPointer}`)
    }

    record.port.postMessage(message)
  }

  private assertInitialized(): void {
    if (!this.isInitialized()) {
      throw new Error('PthreadWorkerManager is not initialized')
    }
  }

  private clearPoolState(): void {
    this.workers.clear()
    this.availableWorkers = []
    this.runningWorkers = []
    this.threadWorkers.clear()
  }
}

function createDeferred(): Deferred {
  let resolvePromise!: () => void
  let rejectPromise!: (error: Error) => void
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  void promise.catch(() => undefined)

  return {
    promise,
    settled: false,
    resolve: resolvePromise,
    reject: rejectPromise
  }
}

function settle(deferred: Deferred, error?: Error): void {
  if (deferred.settled) return
  deferred.settled = true

  if (error) deferred.reject(error)
  else deferred.resolve()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
