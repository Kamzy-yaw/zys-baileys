
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { loadWasmAssets } from '../../VoIP/wasm-assets.js'
import { inspectWasmResources, WasmResourceError } from '../../VoIP/wasm-assets.js'

describe('VoIP WASM asset loader', () => {
  let tempDir: string
  let wasmDir: string

  const wasmFixture = Buffer.from([
    0, 97, 115, 109, 1, 0, 0, 0
  ])

  beforeEach(async () => {
    tempDir = await mkdtemp(
      path.join(tmpdir(), 'zys-voip-')
    )

    wasmDir = path.join(
      tempDir,
      'assets',
      'wasm'
    )

    await mkdir(wasmDir, { recursive: true })
  })

  afterEach(async () => {
    await rm(tempDir, {
      recursive: true,
      force: true
    })
  })

  async function createExternalAssets() {
    await writeFile(
      path.join(wasmDir, 'whatsapp.wasm'),
      wasmFixture
    )

    await writeFile(
      path.join(wasmDir, 'loader.js'),
      'loader code'
    )

    await writeFile(
      path.join(wasmDir, 'worker-modules.js'),
      'worker code'
    )
  }

  it('loads WASM binary and runtime files from external paths', async () => {
    await createExternalAssets()

    const assets = await loadWasmAssets({
      resourcesPath: tempDir
    })

    expect(Buffer.from(assets.wasmBinary)).toEqual(
      wasmFixture
    )

    expect(assets.loaderCode).toBe('loader code')
    expect(assets.workerModulesCode).toBe('worker code')

    expect(assets.wasmPath).toBe(
      path.join(wasmDir, 'whatsapp.wasm')
    )

    expect(assets.resourcesPath).toBe(tempDir)
    expect(assets.wasmAssetsPath).toBe(wasmDir)
    expect(WebAssembly.validate(assets.wasmBinary)).toBe(true)
    expect((await inspectWasmResources({ resourcesPath: tempDir })).state).toBe('resources-available')
  })

  it('accepts binary and runtime code directly through options', async () => {
    const assets = await loadWasmAssets({
      wasmBinary: wasmFixture,
      loaderCode: 'inline loader',
      workerModulesCode: 'inline workers'
    })

    expect(Buffer.from(assets.wasmBinary)).toEqual(
      wasmFixture
    )

    expect(assets.loaderCode).toBe('inline loader')
    expect(assets.workerModulesCode).toBe('inline workers')
  })

  it('allows inline code to override external runtime files', async () => {
    await createExternalAssets()

    const assets = await loadWasmAssets({
      resourcesPath: tempDir,
      loaderCode: 'inline loader',
      workerModulesCode: 'inline workers'
    })

    expect(assets.loaderCode).toBe('inline loader')
    expect(assets.workerModulesCode).toBe('inline workers')
  })

  it('supports a custom WASM binary path', async () => {
    const customWasmPath = path.join(
      tempDir,
      'custom',
      'custom.wasm'
    )

    await mkdir(path.dirname(customWasmPath), {
      recursive: true
    })

    await writeFile(customWasmPath, wasmFixture)

    const assets = await loadWasmAssets({
      wasmPath: customWasmPath,
      loaderCode: 'loader',
      workerModulesCode: 'workers'
    })

    expect(Buffer.from(assets.wasmBinary)).toEqual(
      wasmFixture
    )

    expect(assets.wasmPath).toBe(customWasmPath)
  })

  it('rejects missing WASM binary', async () => {
    await expect(
      loadWasmAssets({
        resourcesPath: tempDir,
        loaderCode: 'loader',
        workerModulesCode: 'workers'
      })
    ).rejects.toMatchObject({ state: 'missing', resource: 'whatsapp.wasm' })
  })

  it('rejects empty inline runtime code', async () => {
    await expect(
      loadWasmAssets({
        wasmBinary: wasmFixture,
        loaderCode: '   ',
        workerModulesCode: 'workers'
      })
    ).rejects.toThrow('Invalid WASM resource loader.js: file is empty')
  })

  it('rejects missing external runtime files', async () => {
    await writeFile(
      path.join(wasmDir, 'whatsapp.wasm'),
      wasmFixture
    )

    await expect(
      loadWasmAssets({
        resourcesPath: tempDir
      })
    ).rejects.toMatchObject({ state: 'missing', resource: 'loader.js' })
  })

  it('rejects bad WebAssembly magic and structurally invalid binaries', async () => {
    await expect(loadWasmAssets({
      wasmBinary: new Uint8Array([1, 2, 3, 4, 1, 0, 0, 0]),
      loaderCode: 'loader',
      workerModulesCode: 'workers'
    })).rejects.toMatchObject({ state: 'invalid', resource: 'whatsapp.wasm' })
    await expect(loadWasmAssets({
      wasmBinary: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 0xff]),
      loaderCode: 'loader',
      workerModulesCode: 'workers'
    })).rejects.toThrow('structural validation')
  })

  it('reports all missing resource names without evaluating JavaScript', async () => {
    const report = await inspectWasmResources({ resourcesPath: tempDir })
    expect(report.state).toBe('missing-resources')
    expect(report.resources.map(resource => [resource.name, resource.state])).toEqual([
      ['whatsapp.wasm', 'missing'],
      ['loader.js', 'missing'],
      ['worker-modules.js', 'missing']
    ])
  })

  it('reports unreadable JavaScript as invalid and never executes it during inspection', async () => {
    await writeFile(path.join(wasmDir, 'whatsapp.wasm'), wasmFixture)
    await writeFile(path.join(wasmDir, 'loader.js'), 'throw new Error("must not run")')
    await writeFile(path.join(wasmDir, 'worker-modules.js'), Buffer.from([0xff, 0xfe]))
    const report = await inspectWasmResources({ resourcesPath: tempDir })
    expect(report.state).toBe('invalid-resources')
    expect(report.resources[1]).toMatchObject({ name: 'loader.js', state: 'available' })
    expect(report.resources[2]).toMatchObject({ name: 'worker-modules.js', state: 'invalid' })
    expect(report.resources[2]?.message).toContain('UTF-8')
  })

  it('reports empty external resources as invalid', async () => {
    await writeFile(path.join(wasmDir, 'whatsapp.wasm'), Buffer.alloc(0))
    await writeFile(path.join(wasmDir, 'loader.js'), '  ')
    await writeFile(path.join(wasmDir, 'worker-modules.js'), '')
    const report = await inspectWasmResources({ resourcesPath: tempDir })
    expect(report.state).toBe('invalid-resources')
    expect(report.resources.every(resource => resource.state === 'invalid')).toBe(true)
  })

  it('identifies a missing worker module independently from the loader', async () => {
    await writeFile(path.join(wasmDir, 'whatsapp.wasm'), wasmFixture)
    await writeFile(path.join(wasmDir, 'loader.js'), 'loader')
    const report = await inspectWasmResources({ resourcesPath: tempDir })
    expect(report.resources).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'loader.js', state: 'available' }),
      expect.objectContaining({ name: 'worker-modules.js', state: 'missing' })
    ]))
  })

  it('distinguishes missing files from invalid files with actionable errors', async () => {
    await expect(loadWasmAssets({ resourcesPath: tempDir })).rejects.toBeInstanceOf(WasmResourceError)
    await expect(loadWasmAssets({
      wasmBinary: new Uint8Array(),
      loaderCode: 'loader',
      workerModulesCode: 'workers'
    })).rejects.toMatchObject({ state: 'invalid', resource: 'whatsapp.wasm' })
  })
})
