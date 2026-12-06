import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

import type { WasmEngineOptions } from './types.js'

export type WasmAssetState = 'available' | 'missing' | 'invalid' | 'unreadable'
export type WasmResourceReadiness = 'missing-resources' | 'invalid-resources' | 'resources-available'

export type VoipResourceFileState = 'present' | 'missing' | 'unreadable' | 'invalid' | 'unexpected'

export interface VoipResourceFileReport {
	name: string
	path: string
	required: boolean
	state: VoipResourceFileState
	size?: number
	sha256?: string
	message?: string
}

export interface VoipResourceReport {
	directory: string
	paths: ResolvedWasmResourcePaths
	directoryState: 'present' | 'missing' | 'unreadable' | 'not-directory'
	state: WasmResourceReadiness
	files: VoipResourceFileReport[]
	runtimeReady: false
	runtimeCompatibility: 'unverified'
	issues: string[]
}

export interface VoipResourceSetupReport {
	directory: string
	directoryCreated: boolean
	directoryAlreadyExisted: boolean
}

export interface VoipResourceOptions {
	assetsPath?: string
	wasm?: { assetsPath?: string }
	/** Legacy host-root option retained for callers of the existing runtime. */
	resourcesPath?: string
	/** Legacy override for the effective WASM binary path, resolved from process.cwd(). */
	wasmPath?: string
}

export interface WasmAssetStatus {
	name: 'whatsapp.wasm' | 'loader.js' | 'worker-modules.js'
	state: WasmAssetState
	source: 'inline' | 'file'
	path?: string
	message?: string
	sha256?: string
}

export interface WasmResourceStatusReport {
	state: WasmResourceReadiness
	resources: WasmAssetStatus[]
}

export class WasmResourceError extends Error {
	constructor(
		readonly state: Exclude<WasmAssetState, 'available'>,
		readonly resource: WasmAssetStatus['name'],
		readonly resourcePath: string | undefined,
		detail: string
	) {
		const location = resourcePath ? ` at "${resourcePath}"` : ''
		const status = state === 'missing' ? 'Missing' : state === 'unreadable' ? 'Unreadable' : 'Invalid'
		super(`${status} WASM resource ${resource}${location}: ${detail}`)
		this.name = 'WasmResourceError'
	}
}

export interface LoadedWasmAssets {
	wasmBinary: Uint8Array
	loaderCode: string
	workerModulesCode: string
	wasmPath: string
	loaderPath: string
	workerModulesPath: string
	manifestPath: string
	resourcesPath: string
	wasmAssetsPath: string
}

export interface ResolvedWasmResourcePaths {
	resourcesPath: string
	wasmAssetsPath: string
	wasmPath: string
	loaderPath: string
	workerModulesPath: string
	manifestPath: string
}

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d]
const WASM_VERSION_1 = [0x01, 0x00, 0x00, 0x00]

function sha256(data: Uint8Array): string {
	return createHash('sha256').update(data).digest('hex')
}

export function resolveVoipResourceDirectory(options: WasmEngineOptions | VoipResourceOptions = {}): string {
	const engineOptions = options as WasmEngineOptions
	const explicitAssetsPath = engineOptions.wasm?.assetsPath ?? options.assetsPath
	if (explicitAssetsPath) return path.resolve(process.cwd(), explicitAssetsPath)

	const environmentPath = process.env.ZYSBAILEYS_WASM_DIR
	if (environmentPath) return path.resolve(process.cwd(), environmentPath)

	// Keep the original resourcesPath option as a host-root compatibility alias.
	const hostRoot = engineOptions.resourcesPath
		? path.resolve(engineOptions.resourcesPath)
		: process.cwd()
	return path.resolve(hostRoot, 'assets', 'wasm')
}

function resolveResourcePaths(options: WasmEngineOptions | VoipResourceOptions): ResolvedWasmResourcePaths {
	const wasmAssetsPath = resolveVoipResourceDirectory(options)
	const resourcesPath = options.resourcesPath
		? path.resolve(options.resourcesPath)
		: process.cwd()
	return {
		resourcesPath,
		wasmAssetsPath,
		wasmPath: options.wasmPath ? path.resolve(options.wasmPath) : path.join(wasmAssetsPath, 'whatsapp.wasm'),
		loaderPath: path.join(wasmAssetsPath, 'loader.js'),
		workerModulesPath: path.join(wasmAssetsPath, 'worker-modules.js'),
		manifestPath: path.join(wasmAssetsPath, 'manifest.json')
	}
}

function errorCode(error: unknown): string | undefined {
	return typeof error === 'object' && error !== null && 'code' in error
		? String((error as NodeJS.ErrnoException).code)
		: undefined
}

function isPermissionError(error: unknown): boolean {
	return ['EACCES', 'EPERM'].includes(errorCode(error) ?? '')
}

function reportState(files: VoipResourceFileReport[]): WasmResourceReadiness {
	if (files.some(file => file.required && file.state === 'missing')) return 'missing-resources'
	if (files.some(file => (file.required || file.name === 'manifest.json') && ['unreadable', 'invalid'].includes(file.state))) return 'invalid-resources'
	return 'resources-available'
}

/** Creates only the external directory; it never writes resource files. */
export async function setupVoipResources(options: VoipResourceOptions = {}): Promise<VoipResourceSetupReport> {
	const directory = resolveVoipResourceDirectory(options)
	try {
		const existing = await stat(directory)
		if (!existing.isDirectory()) throw new Error(`VoIP resource path is not a directory: ${directory}`)
		return { directory, directoryCreated: false, directoryAlreadyExisted: true }
	} catch (error) {
		if (errorCode(error) !== 'ENOENT') throw error
	}
	await mkdir(directory, { recursive: true })
	return { directory, directoryCreated: true, directoryAlreadyExisted: false }
}

/** Checks file presence/readability only; this report never indicates runtime readiness. */
export async function checkVoipResources(options: VoipResourceOptions = {}): Promise<VoipResourceReport> {
	const paths = resolveResourcePaths(options)
	const directory = paths.wasmAssetsPath
	const expectedFiles = [
		{ name: 'whatsapp.wasm', path: paths.wasmPath, required: true },
		{ name: 'loader.js', path: paths.loaderPath, required: true },
		{ name: 'worker-modules.js', path: paths.workerModulesPath, required: true },
		{ name: 'manifest.json', path: paths.manifestPath, required: false }
	]
	const knownNames = new Set(expectedFiles.map(file => file.name))
	const files: VoipResourceFileReport[] = []
	const issues: string[] = []
	let directoryState: VoipResourceReport['directoryState'] = 'present'
	let entries: string[] = []
	try {
		const info = await stat(directory)
		if (!info.isDirectory()) directoryState = 'not-directory'
		else entries = await readdir(directory)
	} catch (error) {
		directoryState = isPermissionError(error) ? 'unreadable' : errorCode(error) === 'ENOENT' ? 'missing' : 'unreadable'
	}

	if (directoryState !== 'present') issues.push(`Resource directory is ${directoryState}: ${directory}`)
	for (const { name, path: filePath, required } of expectedFiles) {
		try {
			const info = await stat(filePath)
			if (!info.isFile()) {
				files.push({ name, path: filePath, required, state: 'unreadable', message: 'Resource path is not a regular file' })
				if (required) issues.push(`Required resource is not a regular file: ${name}`)
				continue
			}
			await readFile(filePath)
			files.push({ name, path: filePath, required, state: 'present', size: info.size })
		} catch (error) {
			const state = errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR' ? 'missing' : 'unreadable'
			files.push({ name, path: filePath, required, state, message: error instanceof Error ? error.message : String(error) })
			if (required) issues.push(`${state === 'missing' ? 'Missing' : 'Unreadable'} required resource: ${name}`)
		}
	}
	for (const name of entries) {
		if (knownNames.has(name)) continue
		const filePath = path.join(directory, name)
		try {
			const info = await stat(filePath)
			files.push({ name, path: filePath, required: false, state: 'unexpected', size: info.isFile() ? info.size : undefined, message: 'Not part of the currently recognized runtime resource contract' })
			issues.push(`Unexpected resource entry: ${name}`)
		} catch (error) {
			files.push({ name, path: filePath, required: false, state: 'unreadable', message: error instanceof Error ? error.message : String(error) })
		}
	}
	return {
		directory,
		paths,
		directoryState,
		state: reportState(files),
		files,
		runtimeReady: false,
		runtimeCompatibility: 'unverified',
		issues
	}
}

/** Performs static checks and hashes only; JavaScript resources are never evaluated. */
export async function validateVoipResources(options: VoipResourceOptions = {}): Promise<VoipResourceReport> {
	const report = await checkVoipResources(options)
	const wasmFile = report.files.find(file => file.name === 'whatsapp.wasm')
	let wasmHash: string | undefined
	for (const file of report.files) {
		if (!['present', 'unexpected'].includes(file.state)) continue
		try {
			const bytes = await readFile(file.path)
			file.sha256 = sha256(bytes)
			file.size = bytes.byteLength
			if (bytes.byteLength === 0 && file.name !== 'manifest.json') {
				file.state = 'invalid'
				file.message = 'File is empty'
			}
			if (file.name === 'whatsapp.wasm') {
				wasmHash = file.sha256
				const problem = validateWasmBinary(bytes)
				if (problem) {
					file.state = 'invalid'
					file.message = problem
				}
			} else if (file.name === 'loader.js' || file.name === 'worker-modules.js') {
				try { decodeJavaScript(bytes) } catch { file.state = 'invalid'; file.message = 'File is not valid UTF-8 text' }
			}
		} catch (error) {
			file.state = isPermissionError(error) ? 'unreadable' : 'missing'
			file.message = error instanceof Error ? error.message : String(error)
		}
	}

	const manifest = report.files.find(file => file.name === 'manifest.json')
	if (manifest?.state === 'present') {
		try {
			const parsed: unknown = JSON.parse(await readFile(manifest.path, 'utf8'))
			if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
				throw new TypeError('Manifest must contain a JSON object')
			}
			const value = parsed as Record<string, unknown>
			if (value.sha256 !== undefined && (typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(value.sha256))) {
				throw new TypeError('Manifest sha256 must be a 64-character hexadecimal string')
			}
			if (value.sha256 !== undefined && wasmHash && value.sha256.toLowerCase() !== wasmHash) {
				throw new TypeError('Manifest sha256 does not match whatsapp.wasm')
			}
			if (value.compatibleWasmId !== undefined && typeof value.compatibleWasmId !== 'string' && typeof value.compatibleWasmId !== 'number') {
				throw new TypeError('Manifest compatibleWasmId must be a string or number when present')
			}
		} catch (error) {
			manifest.state = 'invalid'
			manifest.message = error instanceof Error ? error.message : String(error)
			if (!report.issues.includes(`Invalid manifest: ${manifest.message}`)) report.issues.push(`Invalid manifest: ${manifest.message}`)
		}
	}

	report.state = reportState(report.files)
	if (wasmFile?.state !== 'present') report.runtimeCompatibility = 'unverified'
	report.issues = report.files
		.filter(file => (file.required && file.state !== 'present') || (file.name === 'manifest.json' && ['unreadable', 'invalid'].includes(file.state)) || file.state === 'unexpected')
		.map(file => `${file.name}: ${file.state}${file.message ? ` (${file.message})` : ''}`)
	return report
}

export async function getVoipResourceStatus(options: VoipResourceOptions = {}): Promise<VoipResourceReport> {
	return validateVoipResources(options)
}

function validateWasmBinary(binary: Uint8Array): string | undefined {
	if (binary.length === 0) return 'file is empty'
	if (binary.length < 8) return 'binary is shorter than the eight-byte WebAssembly header'
	if (!WASM_MAGIC.every((byte, index) => binary[index] === byte)) return 'invalid WebAssembly magic bytes'
	if (!WASM_VERSION_1.every((byte, index) => binary[index + 4] === byte)) return 'unsupported or invalid WebAssembly version header'
	if (!WebAssembly.validate(binary)) return 'binary does not pass WebAssembly structural validation'
	return undefined
}

function decodeJavaScript(data: Buffer): string {
	return new TextDecoder('utf-8', { fatal: true }).decode(data)
}

async function inspectFile(
	name: WasmAssetStatus['name'],
	filePath: string,
	validate: (data: Buffer) => string | undefined
): Promise<WasmAssetStatus> {
	try {
		const info = await stat(filePath)
		if (!info.isFile()) {
			return { name, state: 'unreadable', source: 'file', path: filePath, message: 'Resource path is not a regular file' }
		}
		const data = await readFile(filePath)
		const problem = validate(data)
		return problem
			? { name, state: 'invalid', source: 'file', path: filePath, message: problem, sha256: sha256(data) }
			: { name, state: 'available', source: 'file', path: filePath, sha256: sha256(data) }
	} catch (error) {
		const code = typeof error === 'object' && error !== null && 'code' in error
			? String((error as NodeJS.ErrnoException).code)
			: undefined
		const missing = code === 'ENOENT' || code === 'ENOTDIR'
		const state = missing ? 'missing' : isPermissionError(error) ? 'unreadable' : 'invalid'
		return {
			name,
			state,
			source: 'file',
			path: filePath,
			message: error instanceof Error ? error.message : String(error)
		}
	}
}

function inspectInlineWasm(value: Uint8Array): WasmAssetStatus {
	const problem = validateWasmBinary(value)
	return problem
		? { name: 'whatsapp.wasm', state: 'invalid', source: 'inline', message: problem, sha256: sha256(value) }
		: { name: 'whatsapp.wasm', state: 'available', source: 'inline', sha256: sha256(value) }
}

function inspectInlineText(name: 'loader.js' | 'worker-modules.js', value: string): WasmAssetStatus {
	const digest = sha256(Buffer.from(value, 'utf8'))
	if (!value.trim()) return { name, state: 'invalid', source: 'inline', message: 'content is empty', sha256: digest }
	return { name, state: 'available', source: 'inline', sha256: digest }
}

function combineStatuses(resources: WasmAssetStatus[]): WasmResourceStatusReport {
	const state = resources.some(resource => resource.state === 'missing')
		? 'missing-resources'
		: resources.some(resource => resource.state === 'invalid' || resource.state === 'unreadable')
			? 'invalid-resources'
			: 'resources-available'
	return { state, resources }
}

/** Inspect files and basic formats only. This function never evaluates JavaScript. */
export async function inspectWasmResources(options: WasmEngineOptions): Promise<WasmResourceStatusReport> {
	const paths = resolveResourcePaths(options)
	const wasm = options.wasmBinary
		? inspectInlineWasm(new Uint8Array(options.wasmBinary))
		: await inspectFile('whatsapp.wasm', paths.wasmPath, data => validateWasmBinary(data))
	const loader = options.loaderCode !== undefined
		? inspectInlineText('loader.js', options.loaderCode)
		: await inspectFile('loader.js', paths.loaderPath, data => {
			try {
				return decodeJavaScript(data).trim() ? undefined : 'file is empty'
			} catch {
				return 'file is not valid UTF-8 text'
			}
		})
	const workers = options.workerModulesCode !== undefined
		? inspectInlineText('worker-modules.js', options.workerModulesCode)
		: await inspectFile('worker-modules.js', paths.workerModulesPath, data => {
			try {
				return decodeJavaScript(data).trim() ? undefined : 'file is empty'
			} catch {
				return 'file is not valid UTF-8 text'
			}
		})
	return combineStatuses([wasm, loader, workers])
}

function throwResourceError(resource: WasmAssetStatus): never {
	throw new WasmResourceError(
		resource.state as Exclude<WasmAssetState, 'available'>,
		resource.name,
		resource.path,
		resource.message ?? 'resource validation failed'
	)
}

async function readForLoad(name: WasmAssetStatus['name'], filePath: string): Promise<Buffer> {
	try {
		const info = await stat(filePath)
		if (!info.isFile()) {
			throw new WasmResourceError('unreadable', name, filePath, 'resource path is not a regular file')
		}
		return await readFile(filePath)
	} catch (error) {
		if (error instanceof WasmResourceError) throw error
		const code = typeof error === 'object' && error !== null && 'code' in error
			? String((error as NodeJS.ErrnoException).code)
			: undefined
		const state = code === 'ENOENT' || code === 'ENOTDIR'
			? 'missing'
			: isPermissionError(error)
				? 'unreadable'
				: 'invalid'
		throw new WasmResourceError(
			state,
			name,
			filePath,
			error instanceof Error ? error.message : String(error)
		)
	}
}

function statusFromData(
	name: WasmAssetStatus['name'],
	source: WasmAssetStatus['source'],
	filePath: string | undefined,
	data: Buffer,
	validate: (data: Buffer) => string | undefined
): WasmAssetStatus {
	const message = validate(data)
	return message
		? { name, state: 'invalid', source, path: filePath, message, sha256: sha256(data) }
		: { name, state: 'available', source, path: filePath, sha256: sha256(data) }
}

/** Validate all resources before returning data to the runtime bootstrap. */
export async function loadWasmAssets(options: WasmEngineOptions): Promise<LoadedWasmAssets> {
	const paths = resolveResourcePaths(options)
	const wasmBuffer = options.wasmBinary
		? Buffer.from(options.wasmBinary)
		: await readForLoad('whatsapp.wasm', paths.wasmPath)
	const loaderBuffer = options.loaderCode !== undefined
		? Buffer.from(options.loaderCode, 'utf8')
		: await readForLoad('loader.js', paths.loaderPath)
	const workerBuffer = options.workerModulesCode !== undefined
		? Buffer.from(options.workerModulesCode, 'utf8')
		: await readForLoad('worker-modules.js', paths.workerModulesPath)
	const wasmStatus = statusFromData('whatsapp.wasm', options.wasmBinary ? 'inline' : 'file', options.wasmBinary ? undefined : paths.wasmPath, wasmBuffer, validateWasmBinary)
	const textValidator = (data: Buffer) => {
		try { return decodeJavaScript(data).trim() ? undefined : 'file is empty' }
		catch { return 'file is not valid UTF-8 text' }
	}
	const loaderStatus = statusFromData('loader.js', options.loaderCode !== undefined ? 'inline' : 'file', options.loaderCode !== undefined ? undefined : paths.loaderPath, loaderBuffer, textValidator)
	const workerStatus = statusFromData('worker-modules.js', options.workerModulesCode !== undefined ? 'inline' : 'file', options.workerModulesCode !== undefined ? undefined : paths.workerModulesPath, workerBuffer, textValidator)
	for (const resource of [wasmStatus, loaderStatus, workerStatus]) {
		if (resource.state !== 'available') throwResourceError(resource)
	}
	const loaderCode = decodeJavaScript(loaderBuffer)
	const workerModulesCode = decodeJavaScript(workerBuffer)
	return {
		wasmBinary: wasmBuffer,
		loaderCode,
		workerModulesCode,
		wasmPath: paths.wasmPath,
		loaderPath: paths.loaderPath,
		workerModulesPath: paths.workerModulesPath,
		manifestPath: paths.manifestPath,
		resourcesPath: paths.resourcesPath,
		wasmAssetsPath: paths.wasmAssetsPath
	}
}
