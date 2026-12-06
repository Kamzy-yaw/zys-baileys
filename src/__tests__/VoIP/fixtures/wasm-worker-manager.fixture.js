import { parentPort, workerData } from 'node:worker_threads'

export function runFixture(mode) {
  if (!parentPort) {
    throw new Error('Fixture must run inside a worker thread')
  }

  const workerId = workerData.workerId

  if (mode === 'throw-startup' || (mode === 'fail-worker-one' && workerId === 1)) {
    throw new Error('fixture startup crash')
  }

  if (mode === 'exit-before-ready') {
    parentPort.close()
  } else if (mode === 'malformed-ready') {
    parentPort.postMessage({ type: 'worker_ready' })
  } else if (mode === 'duplicate-ready') {
    parentPort.postMessage({ type: 'worker_ready', workerId })
    parentPort.postMessage({ type: 'worker_ready', workerId })
  } else if (mode !== 'never-ready') {
    parentPort.postMessage({ type: 'worker_ready', workerId })
  }

  parentPort.on('message', message => {
    if (message?.type === 'ping') {
      if (mode === 'ignore-ping') return

      if (mode === 'crash-on-ping') {
        throw new Error('fixture ping crash')
      }

      if (
        mode === 'worker-error-on-ping' ||
        (mode === 'worker-error-on-ping-zero' && workerId === 0)
      ) {
        parentPort.postMessage({
          type: 'worker_error',
          workerId,
          message: 'fixture ping request failed',
          requestId: message.requestId
        })
        return
      }

      parentPort.postMessage({
        type: 'worker_pong',
        workerId,
        requestId: message.requestId
      })
      return
    }

    if (message?.type === 'shutdown') {
      if (mode === 'ignore-shutdown') return

      parentPort.postMessage({
        type: 'worker_stopped',
        workerId,
        requestId: message.requestId
      })
      parentPort.close()
    }
  })
}
