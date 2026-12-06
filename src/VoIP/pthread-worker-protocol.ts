export interface PthreadLoadCommand {
  type: 'cmd'
  cmd: 'load'
  wasmModule: WebAssembly.Module
  wasmMemory: WebAssembly.Memory
  workerID: number
  handlers: string[]
}

export interface PthreadRunCommand {
  type: 'cmd'
  cmd: 'run'
  start_routine: number
  arg: number
  pthread_ptr: number
}

export interface PthreadControlCommand {
  type: 'cmd'
  cmd: 'cancel' | 'checkMailbox'
}

export type PthreadWorkerCommand =
  | PthreadLoadCommand
  | PthreadRunCommand
  | PthreadControlCommand

export interface PthreadWorkerReadyMessage {
  type: 'worker_ready'
}

export interface PthreadWorkerLoadedMessage {
  type: 'cmd'
  cmd: 'loaded'
}

export interface PthreadWorkerErrorMessage {
  type: 'worker_error'
  workerID: number
  phase: 'bootstrap' | 'load' | 'command'
  message: string
  stack?: string
}

export type PthreadWorkerMessage =
  | PthreadWorkerReadyMessage
  | PthreadWorkerLoadedMessage
  | PthreadWorkerErrorMessage
  | Record<string, unknown>

export interface PthreadWorkerData {
  loaderCode: string
  workerModulesCode: string
  resourcesPath: string
  wasmPath: string
  storageDir?: string
  enableLogs?: boolean
  loaderModuleName?: string
  pthreadResourceModuleName?: string
  pthreadWorkerName?: string
}

export function isPthreadWorkerReady(
  value: unknown
): value is PthreadWorkerReadyMessage {
  return isRecord(value) && value.type === 'worker_ready'
}

export function isPthreadWorkerLoaded(
  value: unknown
): value is PthreadWorkerLoadedMessage {
  return isRecord(value) && value.type === 'cmd' && value.cmd === 'loaded'
}

export function isPthreadWorkerError(
  value: unknown
): value is PthreadWorkerErrorMessage {
  return isRecord(value) &&
    value.type === 'worker_error' &&
    typeof value.workerID === 'number' &&
    Number.isInteger(value.workerID) &&
    typeof value.message === 'string' &&
    (value.phase === 'bootstrap' || value.phase === 'load' || value.phase === 'command') &&
    (value.stack === undefined || typeof value.stack === 'string')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
