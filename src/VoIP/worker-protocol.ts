export interface WasmWorkerData {
  workerId: number
}

export type WasmWorkerCommand =
  | {
      type: 'ping'
      requestId: string
    }
  | {
      type: 'shutdown'
      requestId?: string
    }

export type WasmWorkerMessage =
  | {
      type: 'worker_ready'
      workerId: number
    }
  | {
      type: 'worker_pong'
      workerId: number
      requestId: string
    }
  | {
      type: 'worker_stopped'
      workerId: number
      requestId?: string
    }
  | {
      type: 'worker_error'
      workerId: number
      message: string
      stack?: string
      requestId?: string
    }

export function isWasmWorkerMessage(
  value: unknown
): value is WasmWorkerMessage {
  if (!value || typeof value !== 'object') return false

  const message = value as Record<string, unknown>
  if (
    typeof message.workerId !== 'number' ||
    !Number.isInteger(message.workerId) ||
    message.workerId < 0
  ) {
    return false
  }

  switch (message.type) {
    case 'worker_ready':
      return true
    case 'worker_pong':
      return typeof message.requestId === 'string' && message.requestId.length > 0
    case 'worker_stopped':
      return message.requestId === undefined ||
        (typeof message.requestId === 'string' && message.requestId.length > 0)
    case 'worker_error':
      return typeof message.message === 'string' &&
        (message.stack === undefined || typeof message.stack === 'string') &&
        (message.requestId === undefined ||
          (typeof message.requestId === 'string' && message.requestId.length > 0))
    default:
      return false
  }
}
