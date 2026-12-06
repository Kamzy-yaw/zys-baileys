import { parentPort } from 'node:worker_threads'

parentPort?.on('message', () => undefined)
parentPort?.ref()
setInterval(() => undefined, 1000)
