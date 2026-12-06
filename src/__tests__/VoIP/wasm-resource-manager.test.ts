import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
	checkVoipResources,
	getVoipResourceStatus,
	resolveVoipResourceDirectory,
	setupVoipResources,
	validateVoipResources
} from '../../VoIP/wasm-assets.js'
import { inspectWasmResources, loadWasmAssets } from '../../VoIP/wasm-assets.js'

describe('external VoIP WASM resource manager', () => {
	let tempDir: string
	let assetsPath: string
	const previousEnvironmentPath = process.env.ZYSBAILEYS_WASM_DIR
	const wasmFixture = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0])

	beforeEach(async () => {
		tempDir = await mkdtemp(path.join(tmpdir(), 'zys-voip-resources-'))
		assetsPath = path.join(tempDir, 'assets', 'wasm')
		delete process.env.ZYSBAILEYS_WASM_DIR
	})

	afterEach(async () => {
		if (previousEnvironmentPath === undefined) delete process.env.ZYSBAILEYS_WASM_DIR
		else process.env.ZYSBAILEYS_WASM_DIR = previousEnvironmentPath
		await rm(tempDir, { recursive: true, force: true })
	})

	async function writeRuntimeResources() {
		await mkdir(assetsPath, { recursive: true })
		await writeFile(path.join(assetsPath, 'whatsapp.wasm'), wasmFixture)
		await writeFile(path.join(assetsPath, 'loader.js'), 'globalThis.__voipResourceExecuted = true; throw new Error("resource must not execute during validation")')
		await writeFile(path.join(assetsPath, 'worker-modules.js'), 'worker module fixture')
	}

	it('uses host cwd by default and prioritizes explicit then environment paths', () => {
		expect(resolveVoipResourceDirectory()).toBe(path.resolve(process.cwd(), 'assets', 'wasm'))
		process.env.ZYSBAILEYS_WASM_DIR = path.join(tempDir, 'env-wasm')
		expect(resolveVoipResourceDirectory()).toBe(path.resolve(tempDir, 'env-wasm'))
		expect(resolveVoipResourceDirectory({ assetsPath: './explicit-wasm' })).toBe(path.resolve(process.cwd(), 'explicit-wasm'))
		expect(resolveVoipResourceDirectory({ assetsPath: assetsPath })).toBe(path.resolve(assetsPath))
		expect(resolveVoipResourceDirectory({ wasm: { assetsPath: './nested-wasm' } })).toBe(path.resolve(process.cwd(), 'nested-wasm'))
	})

	it('creates only the external directory and is idempotent', async () => {
		const created = await setupVoipResources({ assetsPath })
		expect(created).toEqual({ directory: path.resolve(assetsPath), directoryCreated: true, directoryAlreadyExisted: false })
		expect(await readdir(assetsPath)).toEqual([])
		const existing = await setupVoipResources({ assetsPath })
		expect(existing).toEqual({ directory: path.resolve(assetsPath), directoryCreated: false, directoryAlreadyExisted: true })
	})

	it('reports missing, present, and unexpected files without claiming runtime readiness', async () => {
		await writeRuntimeResources()
		await writeFile(path.join(assetsPath, 'notes.txt'), 'user file')
		const report = await checkVoipResources({ assetsPath })
		expect(report.directoryState).toBe('present')
		expect(report.files).toEqual(expect.arrayContaining([
			expect.objectContaining({ name: 'whatsapp.wasm', state: 'present', required: true }),
			expect.objectContaining({ name: 'loader.js', state: 'present', required: true }),
			expect.objectContaining({ name: 'worker-modules.js', state: 'present', required: true }),
			expect.objectContaining({ name: 'manifest.json', state: 'missing', required: false }),
			expect.objectContaining({ name: 'notes.txt', state: 'unexpected', required: false })
		]))
		expect(report.runtimeReady).toBe(false)
		expect(report.runtimeCompatibility).toBe('unverified')
	})

	it('validates headers, non-empty files, hashes, and a matching manifest without executing JavaScript', async () => {
		await writeRuntimeResources()
		const wasmHash = createHash('sha256').update(wasmFixture).digest('hex')
		await writeFile(path.join(assetsPath, 'manifest.json'), JSON.stringify({ compatibleWasmId: 'user-provided', sha256: wasmHash }))
		Reflect.deleteProperty(globalThis, '__voipResourceExecuted')
		const report = await validateVoipResources({ assetsPath })
		expect(report.state).toBe('resources-available')
		expect(report.runtimeReady).toBe(false)
		expect(report.files.find(file => file.name === 'whatsapp.wasm')?.sha256).toBe(wasmHash)
		expect(report.files.find(file => file.name === 'manifest.json')?.state).toBe('present')
		expect(Reflect.get(globalThis, '__voipResourceExecuted')).toBeUndefined()
	})

	it('reports invalid WASM and manifest hashes as invalid resources', async () => {
		await writeRuntimeResources()
		await writeFile(path.join(assetsPath, 'whatsapp.wasm'), Buffer.from([1, 2, 3, 4, 1, 0, 0, 0]))
		await writeFile(path.join(assetsPath, 'manifest.json'), JSON.stringify({ sha256: '0'.repeat(64) }))
		const report = await getVoipResourceStatus({ assetsPath })
		expect(report.state).toBe('invalid-resources')
		expect(report.files.find(file => file.name === 'whatsapp.wasm')).toMatchObject({ state: 'invalid' })
		expect(report.files.find(file => file.name === 'manifest.json')).toMatchObject({ state: 'invalid' })
	})

	it('resolves WASM, loader, and worker code from one external directory', async () => {
		await writeRuntimeResources()
		const loaded = await loadWasmAssets({ wasm: { assetsPath } })
		expect(loaded.wasmAssetsPath).toBe(path.resolve(assetsPath))
		expect(loaded.wasmPath).toBe(path.join(path.resolve(assetsPath), 'whatsapp.wasm'))
		expect(loaded.loaderPath).toBe(path.join(path.resolve(assetsPath), 'loader.js'))
		expect(loaded.workerModulesPath).toBe(path.join(path.resolve(assetsPath), 'worker-modules.js'))
		expect(loaded.loaderCode).toContain('resource must not execute')
		expect(loaded.workerModulesCode).toBe('worker module fixture')
	})

	it.each(['inside', 'outside'] as const)('uses the same legacy wasmPath override in checks and runtime loading (%s)', async location => {
		await writeRuntimeResources()
		const overriddenWasmPath = location === 'inside'
			? path.join(assetsPath, 'alternate.wasm')
			: path.join(tempDir, 'alternate.wasm')
		await writeFile(overriddenWasmPath, wasmFixture)
		const options = { assetsPath, wasmPath: overriddenWasmPath }

		const checked = await checkVoipResources(options)
		const validated = await validateVoipResources(options)
		const status = await getVoipResourceStatus(options)
		const inspected = await inspectWasmResources(options)
		const loaded = await loadWasmAssets(options)

		expect(checked.paths.wasmPath).toBe(path.resolve(overriddenWasmPath))
		expect(checked.paths.loaderPath).toBe(path.join(path.resolve(assetsPath), 'loader.js'))
		expect(checked.paths.workerModulesPath).toBe(path.join(path.resolve(assetsPath), 'worker-modules.js'))
		expect(validated.files.find(file => file.name === 'whatsapp.wasm')).toMatchObject({ path: path.resolve(overriddenWasmPath), state: 'present' })
		expect(status.paths).toEqual(checked.paths)
		expect(inspected.resources[0]).toMatchObject({ name: 'whatsapp.wasm', path: path.resolve(overriddenWasmPath), state: 'available' })
		expect(loaded.wasmPath).toBe(checked.paths.wasmPath)
		expect(loaded.loaderPath).toBe(checked.paths.loaderPath)
		expect(loaded.workerModulesPath).toBe(checked.paths.workerModulesPath)
	})

	it('reports missing and non-file WASM overrides as missing or unreadable', async () => {
		await writeRuntimeResources()
		const missingWasmPath = path.join(tempDir, 'missing-wasm.wasm')
		const missing = await checkVoipResources({ assetsPath, wasmPath: missingWasmPath })
		expect(missing.paths.wasmPath).toBe(path.resolve(missingWasmPath))
		expect(missing.files.find(file => file.name === 'whatsapp.wasm')).toMatchObject({ state: 'missing', path: path.resolve(missingWasmPath) })
		await expect(loadWasmAssets({ assetsPath, wasmPath: missingWasmPath })).rejects.toMatchObject({ state: 'missing', resource: 'whatsapp.wasm', resourcePath: path.resolve(missingWasmPath) })

		const nonFileWasmPath = path.join(tempDir, 'wasm-directory')
		await mkdir(nonFileWasmPath)
		const unreadable = await validateVoipResources({ assetsPath, wasmPath: nonFileWasmPath })
		expect(unreadable.files.find(file => file.name === 'whatsapp.wasm')).toMatchObject({ state: 'unreadable', path: path.resolve(nonFileWasmPath) })
		await expect(loadWasmAssets({ assetsPath, wasmPath: nonFileWasmPath })).rejects.toMatchObject({ state: 'unreadable', resource: 'whatsapp.wasm', resourcePath: path.resolve(nonFileWasmPath) })
	})

	it('reports all required files missing when the external directory is absent', async () => {
		const report = await checkVoipResources({ assetsPath })
		expect(report.directoryState).toBe('missing')
		expect(report.state).toBe('missing-resources')
		expect(report.files.filter(file => file.required).every(file => file.state === 'missing')).toBe(true)
	})
})
