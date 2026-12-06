
import {
    parentPort,
    workerData
} from 'node:worker_threads'

import type {
    WasmWorkerCommand,
    WasmWorkerData,
    WasmWorkerMessage
} from './worker-protocol.js'

function reportError(
    workerId: number,
    error: unknown,
    requestId?: string
): void {
    const normalizedError = error instanceof Error
        ? error
        : new Error(String(error))

    const message: WasmWorkerMessage = {
        type: 'worker_error',
        workerId,
        message: normalizedError.message,
        stack: normalizedError.stack,
        requestId
    }

    parentPort?.postMessage(message)
}

function validateWorkerData(data: unknown): WasmWorkerData {
    if (!data || typeof data !== 'object') {
        throw new TypeError('Missing worker initialization data')
    }

    const workerId = (data as WasmWorkerData).workerId

    if (!Number.isInteger(workerId) || workerId < 0) {
        throw new TypeError('Invalid worker ID')
    }

    return { workerId }
}

function validateCommand(data: unknown): WasmWorkerCommand {
    if (!data || typeof data !== 'object') {
        throw new TypeError('Invalid worker command')
    }

    const command = data as Record<string, unknown>

    if (command.type === 'ping') {
        if (
            typeof command.requestId !== 'string' ||
            command.requestId.length === 0
        ) {
            throw new TypeError('Ping command requires requestId')
        }

        return {
            type: 'ping',
            requestId: command.requestId
        }
    }

    if (command.type === 'shutdown') {
        return {
            type: 'shutdown',
            requestId: typeof command.requestId === 'string'
                ? command.requestId
                : undefined
        }
    }

    throw new Error(
        `Unsupported worker command: ${String(command.type)}`
    )
}

function startWorker(): void {
    if (!parentPort) {
        throw new Error(
            'WASM worker must run inside a Node.js Worker thread'
        )
    }

    const port = parentPort
    const { workerId } = validateWorkerData(workerData)

    let stopped = false

    port.on('message', (rawMessage: unknown) => {
        if (stopped) return

        let command: WasmWorkerCommand

        try {
            command = validateCommand(rawMessage)
        } catch (error) {
            reportError(workerId, error)
            return
        }

        try {
            switch (command.type) {
                case 'ping': {
                    port.postMessage({
                        type: 'worker_pong',
                        workerId,
                        requestId: command.requestId
                    } satisfies WasmWorkerMessage)

                    break
                }

                case 'shutdown': {
                    stopped = true

                    port.postMessage({
                        type: 'worker_stopped',
                        workerId,
                        requestId: command.requestId
                    } satisfies WasmWorkerMessage)

                    port.close()
                    break
                }
            }
        } catch (error) {
            reportError(
                workerId,
                error,
                'requestId' in command ? command.requestId : undefined
            )
        }
    })

    parentPort.on('messageerror', error => {
        reportError(workerId, error)
    })

    parentPort.postMessage({
        type: 'worker_ready',
        workerId
    } satisfies WasmWorkerMessage)
}

try {
    startWorker()
} catch (error) {
    const workerId = (
        workerData &&
        typeof workerData.workerId === 'number'
    )
        ? workerData.workerId
        : -1

    reportError(workerId, error)
    throw error
}
