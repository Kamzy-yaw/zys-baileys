import { copyFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = path.join(projectRoot, 'src', 'VoIP', 'wasm-pthread-worker.js')
const destinationDirectory = path.join(projectRoot, 'lib', 'VoIP')
const destination = path.join(destinationDirectory, 'wasm-pthread-worker.js')
const relaySource = path.join(projectRoot, 'src', 'VoIP', 'relay-transport.js')
const relayDestination = path.join(destinationDirectory, 'relay-transport.js')

await mkdir(destinationDirectory, { recursive: true })
await copyFile(source, destination)
await copyFile(relaySource, relayDestination)
