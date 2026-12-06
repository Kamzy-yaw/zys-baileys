
import * as vm from 'node:vm'
import { webcrypto } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

import { inspectWasmResources, loadWasmAssets, type LoadedWasmAssets, type WasmResourceStatusReport } from './wasm-assets.js'
import type {
    GroupCallOptions,
    JoinGroupCallOptions,
    WasmEngineAdapter,
    WasmEngineOptions,
    VoipReadinessReport,
    VoipBackendCapabilityReport
} from './types.js'
import { PthreadWorkerManager } from './pthread-worker-manager.js'
import { AudioCaptureDriver } from './audio-capture-driver.js'
import type { AudioCaptureConfig } from './types.js'

type ModuleFactory = (
    globalObject: Record<string, unknown>,
    requireModule: (name: string) => unknown,
    importDefault: (name: string) => unknown,
    importAll: (name: string) => unknown,
    moduleObject: unknown,
    module: { exports: unknown },
    exports: unknown
) => void

interface ModuleDefinition {
    factory: ModuleFactory
    dependencies: string[]
    exports: unknown
    initialized: boolean
    initializing: boolean
}

interface RuntimeModule {
    exports: unknown
}

export type WasmRuntimeState =
    | 'created'
    | 'loading_assets'
    | 'compiling_wasm'
    | 'wasm_compiled'
    | 'resolving_loader'
    | 'initializing_pthread'
    | 'pthread_ready'
    | 'initializing_engine'
    | 'engine_initialized'
    | 'voip_stack_initializing'
    | 'voip_stack_ready'
    | 'failed'
    | 'shutdown'

type VoipStackState = 'not_started' | 'initializing' | 'ready' | 'failed'

interface DisposableBindingList {
    value: unknown
    dispose: () => void
}

export interface VoipIntegrationReadinessReport extends VoipReadinessReport {
    resources: WasmResourceStatusReport
}

export class WasmRuntime implements WasmEngineAdapter {
    private readonly options: WasmEngineOptions

    private assets: LoadedWasmAssets | null = null
    private wasmModule: WebAssembly.Module | null = null
    private wasmMemory: WebAssembly.Memory | null = null
    private context: vm.Context | null = null
    private pthreadWorkerManager: PthreadWorkerManager | null = null
    private runtimeInstance: unknown = null
    private audioCaptureDriver: AudioCaptureDriver | null = null
    private shutdownPromise?: Promise<void>
    private voipStackState: VoipStackState = 'not_started'
    private voipReadyPromise?: Promise<void>
    private resolveVoipReady?: () => void
    private rejectVoipReady?: (error: Error) => void
    private voipReadyTimer?: ReturnType<typeof setTimeout>
    private voipStackError?: Error
    private backendVerification?: { verified: true; scope: 'mock' | 'production'; backendVersion: string; evidence: string; capabilities: VoipBackendCapabilityReport } | { verified: false; reason: string }
    private state: WasmRuntimeState = 'created'

    private readonly moduleDefinitions = new Map<
        string,
        ModuleDefinition
    >()

    private initialized = false
    private initializing = false

    constructor(options: WasmEngineOptions = {}) {
        this.options = options
        const voipReadyTimeoutMs = options.voipReadyTimeoutMs ?? 15_000
        if (!Number.isFinite(voipReadyTimeoutMs) || voipReadyTimeoutMs < 1) {
            throw new RangeError('voipReadyTimeoutMs must be a positive finite number')
        }
    }

    async initialize(): Promise<void> {
        if (this.initialized) {
            throw new Error('WASM runtime already initialized')
        }
        if (this.initializing) {
            throw new Error('WASM runtime is already initializing')
        }
        if (this.shutdownPromise) {
            await this.shutdownPromise
        }
        if (this.initialized) {
            throw new Error('WASM runtime already initialized')
        }
        if (this.initializing) {
            throw new Error('WASM runtime is already initializing')
        }

        this.initializing = true
        this.state = 'loading_assets'

        this.options.logger?.('Loading WASM runtime assets')

        try {
            await this.initializeRuntime()
            this.initialized = true

            this.options.logger?.('WASM runtime initialized')
        } catch (error) {
            await this.shutdown()
            this.state = 'failed'

            const message = error instanceof Error
                ? error.message
                : String(error)

            throw new Error(
                `WASM runtime initialization failed: ${message}`
            )
        } finally {
            this.initializing = false
        }
    }

    private async initializeRuntime(): Promise<void> {
        this.assets = await loadWasmAssets(this.options)

        if (!this.options.loaderModuleName?.trim()) {
            throw new Error('A loaderModuleName from the supplied resource bundle is required; loader names are not guessed')
        }
        if (!this.options.initVoipStackMethodName?.trim()) {
            throw new Error('An initVoipStackMethodName from the supplied resource bundle is required; runtime method names are not guessed')
        }
        if (!this.options.pthreadResourceModuleName?.trim() || !this.options.pthreadWorkerName?.trim()) {
            throw new Error('PTHREAD resource module name and worker name must be explicitly configured for the supplied bundle')
        }
        const workerCount = this.options.pthreadPoolSize
        if (workerCount === undefined || !Number.isInteger(workerCount) || workerCount < 1) {
            throw new Error('pthreadPoolSize must be explicitly configured for the supplied WASM bundle')
        }
        const initialPages = this.options.wasmInitialMemoryPages
        const maximumPages = this.options.wasmMaximumMemoryPages
        if (!Number.isInteger(initialPages) || !Number.isInteger(maximumPages) ||
            initialPages === undefined || maximumPages === undefined || initialPages < 1 || maximumPages < initialPages) {
            throw new Error('Shared WASM memory initial and maximum pages must be explicitly configured and valid for the supplied bundle')
        }

        if (
            !this.assets.loaderCode.trim() &&
            !this.assets.workerModulesCode.trim()
        ) {
            throw new Error('No WASM loader or worker modules available')
        }

        this.state = 'compiling_wasm'
        this.options.logger?.('Creating shared WASM memory')

        this.wasmMemory = new WebAssembly.Memory({
            initial: initialPages,
            maximum: maximumPages,
            shared: true
        })

        this.options.logger?.('Compiling WASM binary')


        const wasmBytes = new Uint8Array(this.assets.wasmBinary)

        const wasmBuffer = wasmBytes.buffer.slice(
            wasmBytes.byteOffset,
            wasmBytes.byteOffset + wasmBytes.byteLength
        ) as ArrayBuffer

        this.wasmModule = await WebAssembly.compile(wasmBuffer)
        this.state = 'wasm_compiled'


        this.options.logger?.('Creating VM context')

        this.createVMContext()

        this.runRuntimeCode(
            this.assets.workerModulesCode,
            'worker-modules.js'
        )

        this.runRuntimeCode(
            this.assets.loaderCode,
            'loader.js'
        )

        this.options.logger?.('Resolving WASM loader')
        this.state = 'resolving_loader'

        let rejectWorkerFailure!: (error: Error) => void
        const workerFailure = new Promise<never>((_, reject) => {
            rejectWorkerFailure = reject
        })
        void workerFailure.catch(() => undefined)

        const manager = new PthreadWorkerManager({
            workerCount,
            readyTimeoutMs: this.options.readyTimeoutMs,
            workerData: {
                loaderCode: this.assets.loaderCode,
                workerModulesCode: this.assets.workerModulesCode,
                resourcesPath: this.assets.resourcesPath,
                wasmPath: this.assets.wasmPath,
                storageDir: this.options.storageDir,
                enableLogs: this.options.enableLogs,
                loaderModuleName: this.options.loaderModuleName,
                pthreadResourceModuleName: this.options.pthreadResourceModuleName,
                pthreadWorkerName: this.options.pthreadWorkerName
            },
            onMessage: (_workerId, message) => this.forwardWorkerMessage(message),
            onError: (workerId, error) => {
                const workerError = new Error(
                    `PTHREAD worker ${workerId} failed: ${error.message}`
                )
                rejectWorkerFailure(workerError)
                this.options.logger?.(workerError.message)
                if (this.initialized) {
                    this.state = 'failed'
                    void this.shutdown().catch(cleanupError => {
                        this.options.logger?.('PTHREAD cleanup failed', cleanupError)
                    })
                }
            }
        })
        this.pthreadWorkerManager = manager

        if (
            !this.context ||
            !Reflect.set(this.context, '__NODE_PTHREAD', manager.getEmscriptenApi()) ||
            !Reflect.set(this.context, '__IS_NODE_PTHREAD_ENV', true)
        ) {
            throw new Error('Failed to expose the Emscripten PTHREAD adapter')
        }

        const loader = this.resolveLoader()
        if (typeof loader !== 'function') {
            throw new Error(`Configured loader module "${this.options.loaderModuleName}" is missing or does not export a loader function`)
        }

        this.options.logger?.('WASM loader successfully resolved')

        const wasmModule = this.wasmModule
        const wasmMemory = this.wasmMemory
        if (!wasmModule || !wasmMemory) {
            throw new Error('WASM module and shared memory must exist before PTHREAD startup')
        }

        this.state = 'initializing_pthread'
        await Promise.race([
            manager.initialize(wasmModule, wasmMemory),
            workerFailure
        ])

        if (!manager.isInitialized() || !this.context) {
            throw new Error('PTHREAD worker pool did not finish initialization')
        }
        this.state = 'pthread_ready'

        const loaderOptions = {
            wasmBinary: this.assets.wasmBinary,
            wasmMemory,
            locateFile: () => this.assets?.wasmPath ?? '',
            onRuntimeInitialized: () => undefined
        }

        this.state = 'initializing_engine'
        const loaderResult = Reflect.apply(loader, this.context, [loaderOptions])
        this.runtimeInstance = await Promise.race([
            Promise.resolve(loaderResult),
            workerFailure
        ])

        if (!isRecord(this.runtimeInstance)) {
            throw new Error('WASM loader completed without returning a runtime instance object')
        }

        if (typeof this.runtimeInstance[this.options.initVoipStackMethodName] !== 'function') {
            throw new Error(`Configured stack initializer "${this.options.initVoipStackMethodName}" is not exposed by the runtime`)
        }

        this.backendVerification = await this.options.verifyBackend?.({
            loaderModuleName: this.options.loaderModuleName,
            initVoipStackMethodName: this.options.initVoipStackMethodName,
            pthreadResourceModuleName: this.options.pthreadResourceModuleName,
            pthreadWorkerName: this.options.pthreadWorkerName,
            runtimeInstance: this.runtimeInstance,
            wasmModule: this.wasmModule
        })

        if (!manager.isInitialized()) {
            throw new Error('PTHREAD worker pool stopped during WASM initialization')
        }
        this.state = 'engine_initialized'
    }

    private forwardWorkerMessage(message: unknown): void {
        if (!isRecord(message)) return

        const callbackName = message.__name
        if (
            message.type !== 'waWasmWorkerCompatibleCallback' ||
            typeof callbackName !== 'string'
        ) {
            return
        }

        const callbacks = this.options.callbacks
        switch (callbackName) {
            case 'onSignalingXmpp':
                if (
                    typeof message.peerJid === 'string' &&
                    typeof message.callId === 'string'
                ) {
                    callbacks?.onSignalingXmpp?.({
                        peerJid: message.peerJid,
                        callId: message.callId,
                        xmlPayload: message.xmlPayload
                    })
                }
                return
            case 'onCallEvent':
                callbacks?.onCallEvent?.({
                    eventType: typeof message.eventType === 'number'
                        ? message.eventType
                        : undefined,
                    userData: message.userData,
                    eventDataJson: typeof message.eventDataJson === 'string'
                        ? message.eventDataJson
                        : undefined
                })
                return
            case 'sendDataToRelay': {
                const data = toUint8Array(message.data)
                if (
                    data &&
                    typeof message.ip === 'string' &&
                    typeof message.port === 'number'
                ) {
                    callbacks?.onSendDataToRelay?.({
                        data,
                        ip: message.ip,
                        port: message.port
                    })
                }
                return
            }
            case 'loggingCallback':
                if (this.options.enableLogs) {
                    this.options.logger?.('[WASM worker]', message)
                }
                return
            case 'initCaptureDriverJS':
                this.initializeAudioCapture(message as unknown as AudioCaptureConfig)
                return
            case 'startCaptureJS':
                this.startAudioCapture()
                return
            case 'stopCaptureJS':
                this.stopAudioCapture()
                return
        }
    }

    private createVMContext(): void {
        const callbacks = this.options.callbacks ?? {}

        const wasmCallbacks = {
            onVoipReady: () => this.markVoipStackReady(),
            initCaptureDriverJS: (data: Record<string, unknown>) => {
                this.initializeAudioCapture({
                    sampleRate: Number(data.sample_rate ?? data.sampleRate),
                    channels: Number(data.channels),
                    bitsPerSample: typeof (data.bits_per_sample ?? data.bitsPerSample) === 'number'
                        ? Number(data.bits_per_sample ?? data.bitsPerSample)
                        : undefined,
                    framesPerChunk: Number(data.frames_per_chunk ?? data.framesPerChunk)
                })
                return 0
            },
            startCaptureJS: () => { this.startAudioCapture(); return 0 },
            stopCaptureJS: () => { this.stopAudioCapture(); return 0 },

            onSignalingXmpp: (data: {
                peerJid: string
                callId: string
                xmlPayload: unknown
            }) => callbacks.onSignalingXmpp?.(data),

            onCallEvent: (data: {
                eventType?: number
                userData?: unknown
                eventDataJson?: string
            }) => callbacks.onCallEvent?.(data),

            onAudioPlaybackData: (data: Float32Array) => callbacks.onAudioPlaybackData?.(data),

            sendDataToRelay: (data: {
                data: Uint8Array
                ip: string
                port: number
            }) => callbacks.onSendDataToRelay?.(data),

            loggingCallback: (data: unknown) => {
                if (this.options.enableLogs) {
                    this.options.logger?.('[WASM]', data)
                }
            }
        }

        const sandbox: Record<string, unknown> = {}

        const registerModule = (
            name: string,
            dependencies: string[] | ModuleFactory,
            factory?: ModuleFactory
        ): void => {
            if (!name || typeof name !== 'string') {
                throw new TypeError('Invalid WASM module name')
            }

            let resolvedDependencies: string[]
            let resolvedFactory: ModuleFactory

            if (typeof dependencies === 'function') {
                resolvedDependencies = []
                resolvedFactory = dependencies
            } else {
                if (typeof factory !== 'function') {
                    throw new TypeError(
                        `Invalid factory for WASM module "${name}"`
                    )
                }

                resolvedDependencies = dependencies
                resolvedFactory = factory
            }

            this.moduleDefinitions.set(name, {
                factory: resolvedFactory,
                dependencies: resolvedDependencies,
                exports: undefined,
                initialized: false,
                initializing: false
            })
        }

        const requireModule = (name: string): unknown => {
            const definition = this.moduleDefinitions.get(name)

            if (!definition) {
                throw new Error(`WASM module "${name}" not found`)
            }

            if (definition.initialized) {
                return definition.exports
            }

            if (definition.initializing) {
                return definition.exports
            }

            const module: RuntimeModule = {
                exports: {}
            }

            definition.exports = module.exports
            definition.initializing = true

            const importDefault = (moduleName: string): unknown => {
                const value = requireModule(moduleName)

                if (
                    value &&
                    typeof value === 'object' &&
                    '__esModule' in value &&
                    value.__esModule
                ) {
                    return (value as { default?: unknown }).default
                }

                return value
            }

            const importAll = (moduleName: string): unknown => {
                const value = requireModule(moduleName)

                if (value == null) {
                    return { default: value }
                }

                if (
                    typeof value === 'object' &&
                    '__esModule' in value &&
                    value.__esModule
                ) {
                    return value
                }

                return {
                    ...(typeof value === 'object' ? value : {}),
                    default: value
                }
            }

            try {
                definition.factory(
                    sandbox,
                    requireModule,
                    importDefault,
                    importAll,
                    null,
                    module,
                    module.exports
                )

                definition.exports = module.exports
                definition.initialized = true

                return definition.exports
            } catch (error) {
                definition.exports = undefined
                definition.initializing = false

                throw new Error(
                    `Failed to initialize WASM module "${name}": ${error instanceof Error ? error.message : String(error)
                    }`
                )
            } finally {
                definition.initializing = false
            }
        }

        Object.assign(sandbox, {
            console,
            setTimeout,
            setInterval,
            clearTimeout,
            clearInterval,
            queueMicrotask,
            performance,

            WebAssembly,
            SharedArrayBuffer,
            Atomics,

            Int8Array,
            Uint8Array,
            Int16Array,
            Uint16Array,
            Int32Array,
            Uint32Array,
            Float32Array,
            Float64Array,
            BigInt64Array,
            BigUint64Array,

            ArrayBuffer,
            DataView,

            Error,
            TypeError,
            RangeError,
            Promise,

            Map,
            Set,
            WeakMap,
            WeakSet,
            Symbol,
            Object,
            Array,
            String,
            Number,
            Boolean,
            Math,
            Date,
            JSON,
            RegExp,
            Function,
            Proxy,
            Reflect,

            TextEncoder,
            TextDecoder,
            URL,
            crypto: webcrypto,

            navigator: {
                userAgent: 'Node.js VoIP Runtime',
                hardwareConcurrency: 4
            },

            document: {
                currentScript: null
            },

            location: {
                href: 'file:///wasm',
                protocol: 'file:'
            },

            process: undefined,

            WhatsAppVoipWasmCallbacks: wasmCallbacks,
            WhatsAppVoipWasmWorkerCompatibleCallbacks: wasmCallbacks,

            babelHelpers: {
                extends: Object.assign,

                inheritsLoose: (sub: any, sup: any) => {
                    sub.prototype = Object.create(sup.prototype)
                    sub.prototype.constructor = sub
                    Object.setPrototypeOf(sub, sup)
                },

                taggedTemplateLiteralLoose: (
                    strings: TemplateStringsArray,
                    raw?: string[]
                ) => {
                    if (!raw) {
                        Object.defineProperty(strings, 'raw', {
                            value: strings.slice()
                        })
                    }

                    return strings
                }
            },

            __d: registerModule,
            __r: requireModule,
            require: requireModule
        })

        sandbox.self = sandbox
        sandbox.window = sandbox
        sandbox.global = sandbox
        sandbox.globalThis = sandbox

        const workerResourceModuleName = this.options.pthreadResourceModuleName
        const workerName = this.options.pthreadWorkerName
        if (workerResourceModuleName && workerName) {
            sandbox[workerResourceModuleName] = {
                resourcePath: fileURLToPath(new URL('./wasm-pthread-worker.js', import.meta.url)),
                name: workerName
            }
        }

        this.context = vm.createContext(sandbox)
    }

    private runRuntimeCode(
        code: string,
        filename: string
    ): void {
        if (!this.context) {
            throw new Error('VM context is not initialized')
        }

        if (!code.trim()) {
            return
        }

        const script = new vm.Script(code, {
            filename
        })

        script.runInContext(this.context, {
            timeout: 30000
        })
    }

    private resolveLoader(): unknown {
        const moduleName = this.options.loaderModuleName
        if (!moduleName || !this.moduleDefinitions.has(moduleName)) return null
        const candidate = this.requireModule(moduleName)
        return typeof candidate === 'function' ? candidate : null
    }

    private requireModule(name: string): unknown {
        if (name === this.options.pthreadResourceModuleName) {
            return {
                resourcePath: fileURLToPath(new URL('./wasm-pthread-worker.js', import.meta.url)),
                name: this.options.pthreadWorkerName
            }
        }

        if (!this.context) {
            throw new Error('VM context is not initialized')
        }

        const requireFn = this.context.__r
        if (typeof requireFn !== 'function') {
            throw new Error('WASM module registry is unavailable')
        }

        return Reflect.apply(requireFn, this.context, [name])
    }

    private getRuntimeInstance(): Record<string, unknown> {
        if (!isRecord(this.runtimeInstance)) {
            throw new Error('WASM engine instance is not initialized')
        }

        return this.runtimeInstance
    }

    private callRuntimeMethod(
        name: string,
        args: unknown[],
        optional = false
    ): unknown {
        const instance = this.getRuntimeInstance()
        const method = instance[name]
        if (method === undefined && optional) return undefined
        if (typeof method !== 'function') {
            throw new Error(`WASM engine does not expose ${name}() required by this operation`)
        }

        return Reflect.apply(method, instance, args)
    }

    private createBindingList(
        className: 'StringList' | 'Uint8List',
        values: Iterable<string | number>
    ): DisposableBindingList {
        const instance = this.getRuntimeInstance()
        const constructor = instance[className]
        if (typeof constructor !== 'function') {
            throw new Error(`WASM engine does not expose ${className}`)
        }

        const listValue = Reflect.construct(constructor, [])
        if (!isRecord(listValue) || typeof listValue.push_back !== 'function') {
            throw new Error(`WASM ${className} binding does not expose push_back()`)
        }

        const list: DisposableBindingList = {
            value: listValue,
            dispose: () => {
                if (typeof listValue.delete === 'function') {
                    Reflect.apply(listValue.delete, listValue, [])
                }
            }
        }

        try {
            for (const value of values) {
                Reflect.apply(listValue.push_back, listValue, [value])
            }
        } catch (error) {
            list.dispose()
            throw error
        }

        return list
    }

    private createOptionalUint8List(value: unknown): DisposableBindingList | null {
        const instance = this.getRuntimeInstance()
        if (instance.Uint8List === undefined) return null

        const bytes = toUint8Array(value)
        if (!bytes && value !== undefined && value !== null) {
            throw new TypeError('WASM signaling byte field must be binary data')
        }

        return this.createBindingList('Uint8List', bytes ?? new Uint8Array())
    }

    private markVoipStackReady(): void {
        if (this.voipStackState !== 'initializing') return

        this.voipStackState = 'ready'
        this.state = 'voip_stack_ready'
        clearTimeout(this.voipReadyTimer)
        this.voipReadyTimer = undefined
        this.resolveVoipReady?.()
        this.resolveVoipReady = undefined
        this.rejectVoipReady = undefined

        try {
            this.options.callbacks?.onVoipReady?.()
        } catch (error) {
            this.options.logger?.('VoIP ready callback failed', error)
        }
    }

    private failVoipStack(error: Error): void {
        if (this.voipStackState !== 'initializing') return

        this.voipStackState = 'failed'
        this.state = 'failed'
        this.voipStackError = error
        clearTimeout(this.voipReadyTimer)
        this.voipReadyTimer = undefined
        this.rejectVoipReady?.(error)
        this.resolveVoipReady = undefined
        this.rejectVoipReady = undefined
    }

    private assertInitialized(): void {
        if (!this.isInitialized()) {
            throw new Error('WASM runtime is not initialized')
        }
    }

    private assertStackReady(): void {
        this.assertInitialized()
        if (!this.isVoipStackReady()) {
            throw new Error('VoIP stack is not ready')
        }
    }

    private assertCapability(capability: keyof VoipBackendCapabilityReport, operation: string, requiresStackReady = true): void {
        if (requiresStackReady) this.assertStackReady()
        else this.assertInitialized()
        if (this.backendVerification?.verified !== true) {
            throw new Error(`${operation} is unsupported because the backend is not verified`)
        }
        if (this.backendVerification.capabilities[capability] !== 'supported') {
            throw new Error(`${operation} is unsupported by this backend (${capability} capability is ${this.backendVerification.capabilities[capability]})`)
        }
    }

    getState(): WasmRuntimeState {
        return this.state
    }

    async getReadinessReport(): Promise<VoipIntegrationReadinessReport> {
        const resources = await inspectWasmResources(this.options)
        const base = {
            stage: this.state,
            resources,
            backendVerified: this.backendVerification?.verified === true && this.backendVerification.scope === 'production',
            capabilities: this.backendVerification?.verified === true ? this.backendVerification.capabilities : undefined
        }
        if (resources.state === 'missing-resources' || resources.state === 'invalid-resources') {
            return { ...base, state: resources.state }
        }
        if (this.state === 'failed') {
            return {
                ...base,
                state: 'runtime-incompatible',
                details: this.backendVerification?.verified === false
                    ? this.backendVerification.reason
                    : this.voipStackError?.message ?? 'Runtime initialization failed; inspect the stage and logs.'
            }
        }
        if (!this.initialized || this.voipStackState !== 'ready') {
            return {
                ...base,
                state: this.state === 'created' || this.state === 'shutdown' ? 'runtime-unavailable' : 'runtime-incompatible',
                details: this.state === 'created' || this.state === 'shutdown'
                    ? 'Runtime has not completed initialization and VoIP stack readiness.'
                    : 'Runtime or VoIP stack initialization is incomplete.'
            }
        }
        if (this.backendVerification?.verified !== true) {
            return {
                ...base,
                state: 'runtime-incompatible',
                details: this.backendVerification?.verified === false
                    ? this.backendVerification.reason
                    : 'No compatibility verifier confirmed this resource bundle.'
            }
        }
        if (this.backendVerification.scope !== 'production') {
            return {
                ...base,
                state: 'runtime-incompatible',
                backendVerified: false,
                details: 'A mock verifier can exercise the runtime but cannot mark the production integration ready.'
            }
        }
        if (Object.values(this.backendVerification.capabilities).some(status => status === 'unverified')) {
            return {
                ...base,
                state: 'runtime-incompatible',
                details: 'One or more backend capabilities remain unverified; report them as supported or unsupported before readiness.'
            }
        }
        return {
            ...base,
            state: 'ready',
            details: `Verified backend ${this.backendVerification.backendVersion}: ${this.backendVerification.evidence}`
        }
    }

    initVoipStack(selfJid: string, meUserJid: string, selfLid: string): void {
        this.assertInitialized()
        if (this.backendVerification?.verified !== true) {
            const reason = this.backendVerification?.verified === false
                ? this.backendVerification.reason
                : 'No compatibility verifier confirmed this resource bundle.'
            throw new Error(`VoIP backend is not verified: ${reason}`)
        }
        if (!this.options.initVoipStackArgs || !this.options.initVoipStackMethodName) {
            throw new Error('Stack initialization is unsupported until its method name and argument mapping are verified against the supplied resource bundle')
        }
        if (this.voipStackState === 'ready' || this.voipStackState === 'initializing') return
        if (this.voipStackState === 'failed') {
            throw this.voipStackError ?? new Error('VoIP stack initialization previously failed')
        }

        this.voipStackState = 'initializing'
        this.state = 'voip_stack_initializing'
        this.voipStackError = undefined
        this.voipReadyPromise = new Promise<void>((resolve, reject) => {
            this.resolveVoipReady = resolve
            this.rejectVoipReady = reject
        })
        void this.voipReadyPromise.catch(() => undefined)
        this.voipReadyTimer = setTimeout(() => {
            this.failVoipStack(new Error(
                `VoIP stack did not become ready within ${this.options.voipReadyTimeoutMs ?? 15_000}ms`
            ))
        }, this.options.voipReadyTimeoutMs ?? 15_000)

        try {
            const args = this.options.initVoipStackArgs({ selfJid, meUserJid, selfLid })
            if (!Array.isArray(args)) throw new TypeError('initVoipStackArgs must return an argument array')
            this.callRuntimeMethod(this.options.initVoipStackMethodName, [...args])
        } catch (error) {
            this.failVoipStack(toError(error))
            throw error
        }
    }

    async waitForVoipStackReady(): Promise<void> {
        if (this.voipStackState === 'ready') return
        if (this.voipStackState === 'failed') {
            throw this.voipStackError ?? new Error('VoIP stack initialization failed')
        }
        if (this.voipStackState !== 'initializing' || !this.voipReadyPromise) {
            throw new Error('VoIP stack initialization has not started')
        }

        await this.voipReadyPromise
    }

    isVoipStackReady(): boolean {
        return this.isInitialized() && this.voipStackState === 'ready' && this.backendVerification?.verified === true
    }

    startGroupCall(options: GroupCallOptions): unknown {
        this.assertCapability('groupCalls', 'Group call start')
        const lists: DisposableBindingList[] = []
        try {
            const pnUserJids = this.createBindingList('StringList', options.pnUserJids)
            lists.push(pnUserJids)
            const lidUserJids = this.createBindingList('StringList', options.lidUserJids)
            lists.push(lidUserJids)
            const deviceJidsCsv = this.createBindingList('StringList', options.deviceJidsCsv)
            lists.push(deviceJidsCsv)

            return this.callRuntimeMethod('startVoipGroupCall', [
                pnUserJids.value,
                lidUserJids.value,
                deviceJidsCsv.value,
                options.callId,
                options.isVideo ?? false,
                options.groupJid,
                options.isLightWeight ?? false,
                options.scheduleId ?? '',
                options.chatName ?? '',
                options.chatIcon ?? '',
                options.callFromUI ?? 0,
                options.lobbyEntryType ?? 0,
                options.username ?? ''
            ])
        } finally {
            for (const list of lists.reverse()) list.dispose()
        }
    }

    joinOngoingCall(options: JoinGroupCallOptions): unknown {
        this.assertCapability('groupCalls', 'Group call join')
        const lists: DisposableBindingList[] = []
        try {
            const pnUserJids = this.createBindingList('StringList', options.pnUserJids)
            lists.push(pnUserJids)
            const lidUserJids = this.createBindingList('StringList', options.lidUserJids)
            lists.push(lidUserJids)
            const deviceJidsCsv = this.createBindingList('StringList', options.deviceJidsCsv)
            lists.push(deviceJidsCsv)

            return this.callRuntimeMethod('joinVoipOngoingCall', [
                options.callId,
                options.callCreatorJid,
                options.initialPeerJid ?? options.callCreatorJid,
                pnUserJids.value,
                lidUserJids.value,
                deviceJidsCsv.value,
                options.isVideo ?? false,
                options.groupJid ?? '',
                options.initialGroupTransactionId ?? 0,
                options.callCreatorIsNotContact ?? false,
                options.callLinkCode ?? '',
                options.isLightweight ?? false,
                options.scheduledId ?? '',
                options.joinAndAccept ?? true,
                options.chatName ?? '',
                options.lobbyEntryType ?? 0,
                options.isDeviceSwitch ?? false
            ])
        } finally {
            for (const list of lists.reverse()) list.dispose()
        }
    }

    acceptCall(isMicEnabled = true, isCameraEnabled = false): unknown {
        this.assertCapability('groupCalls', 'Group call accept')
        return this.callRuntimeMethod('acceptCall', [isMicEnabled, isCameraEnabled])
    }

    endCall(reason = 0, sendTerminate = true): void {
        this.assertCapability('groupCalls', 'Group call end')
        this.callRuntimeMethod('endCall', [reason, sendTerminate])
    }

    setMute(muted: boolean): unknown {
        this.assertCapability('groupCalls', 'Group call mute')
        return this.callRuntimeMethod('setCallMute', [muted])
    }

    initializeAudioCapture(config: AudioCaptureConfig): void {
        this.assertCapability('audio', 'Audio capture')
        this.stopAudioCapture()
        const instance = this.getRuntimeInstance()
        const exports = {
            _malloc: (size: number) => {
                const pointer = this.callRuntimeMethod('_malloc', [size])
                if (typeof pointer !== 'number') throw new Error('WASM allocator returned a non-numeric pointer')
                return pointer
            },
            _free: (pointer: number) => { this.callRuntimeMethod('_free', [pointer]) },
            GROWABLE_HEAP_F32: () => this.callRuntimeMethod('GROWABLE_HEAP_F32', []) as Float32Array,
            onAudioDataFromJs: (pointer: number, count: number) => {
                this.callRuntimeMethod('onAudioDataFromJs', [pointer, count])
            }
        }
        if (!isRecord(instance) || typeof instance.GROWABLE_HEAP_F32 !== 'function' ||
            typeof instance.onAudioDataFromJs !== 'function') {
            throw new Error('WASM runtime does not expose the verified audio capture exports')
        }
        const driver = new AudioCaptureDriver(exports)
        driver.initialize(config)
        this.audioCaptureDriver = driver
        try {
            this.options.callbacks?.onAudioCaptureInit?.(config)
        } catch (error) {
            this.audioCaptureDriver = null
            driver.stop()
            throw error
        }
    }

    startAudioCapture(): void {
        this.assertCapability('audio', 'Audio capture')
        if (!this.audioCaptureDriver) throw new Error('Audio capture driver is not initialized')
        const driver = this.audioCaptureDriver
        driver.start()
        try {
            this.options.callbacks?.onAudioCaptureStart?.()
        } catch (error) {
            this.audioCaptureDriver = null
            driver.stop()
            try { this.options.callbacks?.onAudioCaptureStop?.() } catch { /* cleanup callback cannot retain the allocation */ }
            throw error
        }
    }

    submitAudioFrame(frame: Float32Array): void {
        this.assertCapability('audio', 'Audio frame submission')
        if (!this.audioCaptureDriver) throw new Error('Audio capture driver is not initialized')
        this.audioCaptureDriver.submit(frame)
    }

    stopAudioCapture(): void {
        const driver = this.audioCaptureDriver
        this.audioCaptureDriver = null
        if (driver) {
            let failure: unknown
            try { driver.stop() } catch (error) { failure = error }
            try { this.options.callbacks?.onAudioCaptureStop?.() } catch (error) { failure ??= error }
            if (failure) throw failure
        }
    }

    handleSignalingOffer(message: Record<string, unknown>): void {
        this.assertCapability('signaling', 'Offer signaling', false)
        const tcToken = this.createOptionalUint8List(message.tcToken)
        try {
            this.callRuntimeMethod('handleIncomingSignalingOffer', [
                decodePayload(message.payload),
                String(message.peerPlatform ?? 0),
                String(message.peerAppVersion ?? '0'),
                String(message.epochId ?? '0'),
                String(message.timestamp ?? '0'),
                message.isOffline ?? false,
                message.isOfferNotContact ?? false,
                String(message.peerJid ?? ''),
                tcToken?.value ?? null
            ])
        } finally {
            tcToken?.dispose()
        }
    }

    handleSignalingMessage(message: Record<string, unknown>): void {
        this.assertCapability('signaling', 'Call signaling', false)
        const tcToken = this.createOptionalUint8List(message.tcToken)
        try {
            this.callRuntimeMethod('handleIncomingSignalingMessage', [
                decodePayload(message.payload),
                String(message.peerPlatform ?? '0'),
                String(message.peerAppVersion ?? '0'),
                String(message.epochId ?? '0'),
                String(message.timestamp ?? '0'),
                message.isOffline ?? false,
                String(message.peerJid ?? ''),
                tcToken?.value ?? null
            ])
        } finally {
            tcToken?.dispose()
        }
    }

    handleSignalingAck(message: Record<string, unknown>): void {
        this.assertCapability('signaling', 'ACK signaling', false)
        const extraData = this.createOptionalUint8List(message.extraData)
        try {
            this.callRuntimeMethod('handleIncomingSignalingAck', [
                decodePayload(message.payload),
                String(message.ackError ?? '0'),
                String(message.msgType ?? ''),
                String(message.peerJid ?? ''),
                extraData?.value ?? null
            ])
        } finally {
            extraData?.dispose()
        }
    }

    handleSignalingReceipt(message: Record<string, unknown>): void {
        this.assertCapability('signaling', 'Receipt signaling', false)
        const tcToken = this.createOptionalUint8List(message.tcToken)
        try {
            this.callRuntimeMethod('handleIncomingSignalingReceipt', [
                decodePayload(message.payload),
                message.peerJid,
                tcToken?.value ?? null
            ], true)
        } finally {
            tcToken?.dispose()
        }
    }

    handleOnTransportMessage(data: Uint8Array, ip: string, port: number): void {
        this.assertCapability('relay', 'Relay transport')
        const instance = this.getRuntimeInstance()
        const onHeapMessage = instance.handleOnMessageFromHeap
        if (typeof onHeapMessage === 'function') {
            const pointer = this.callRuntimeMethod('_malloc', [data.byteLength])
            if (typeof pointer !== 'number' || pointer <= 0) {
                throw new Error('WASM allocator could not reserve transport memory')
            }

            try {
                const heapValue = typeof instance.GROWABLE_HEAP_U8 === 'function'
                    ? Reflect.apply(instance.GROWABLE_HEAP_U8, instance, [])
                    : instance.HEAPU8
                const heap = toUint8Array(heapValue)
                if (!heap || pointer + data.byteLength > heap.byteLength) {
                    throw new Error('WASM byte heap is unavailable for transport data')
                }
                heap.set(data, pointer)
                Reflect.apply(onHeapMessage, instance, [pointer, data.byteLength, ip, port])
            } finally {
                this.callRuntimeMethod('_free', [pointer])
            }
            return
        }

        const dataList = this.createOptionalUint8List(data)
        if (typeof instance.handleOnMessage !== 'function') {
            dataList?.dispose()
            throw new Error('WASM runtime does not expose a transport message handler')
        }
        try {
            Reflect.apply(instance.handleOnMessage, instance, [dataList?.value ?? null, ip, port])
        } finally {
            dataList?.dispose()
        }
    }

    isInitialized(): boolean {
        return this.initialized &&
            this.pthreadWorkerManager?.isInitialized() === true
    }

    getWasmModule(): WebAssembly.Module {
        if (!this.wasmModule) {
            throw new Error('WASM module is not compiled')
        }

        return this.wasmModule
    }

    getWasmMemory(): WebAssembly.Memory {
        if (!this.wasmMemory) {
            throw new Error('WASM memory is not initialized')
        }

        return this.wasmMemory
    }

    getAssets(): LoadedWasmAssets {
        if (!this.assets) {
            throw new Error('WASM assets are not loaded')
        }

        return this.assets
    }

    destroy(): void {
        void this.shutdown().catch(error => {
            this.options.logger?.('WASM runtime cleanup failed', error)
        })
    }

    shutdown(): Promise<void> {
        if (this.shutdownPromise) return this.shutdownPromise

        if (this.voipStackState === 'initializing') {
            this.failVoipStack(new Error('WASM runtime shut down before the VoIP stack became ready'))
        }
        clearTimeout(this.voipReadyTimer)
        this.voipReadyTimer = undefined
        try { this.stopAudioCapture() } catch (error) { this.options.logger?.('Audio capture cleanup failed', error) }
        this.initialized = false
        this.initializing = false
        this.voipStackState = 'not_started'
        this.voipReadyPromise = undefined
        this.resolveVoipReady = undefined
        this.rejectVoipReady = undefined
        this.voipStackError = undefined
        this.backendVerification = undefined
        this.state = 'shutdown'
        const manager = this.pthreadWorkerManager
        this.pthreadWorkerManager = null
        this.runtimeInstance = null
        this.moduleDefinitions.clear()
        this.context = null
        this.wasmModule = null
        this.wasmMemory = null
        this.assets = null

        const shutdown = manager?.shutdown() ?? Promise.resolve()
        this.shutdownPromise = shutdown.finally(() => {
            this.shutdownPromise = undefined
        })
        this.options.logger?.('WASM runtime destroyed')
        return this.shutdownPromise
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null
}

function toUint8Array(value: unknown): Uint8Array | null {
    if (value instanceof Uint8Array) return value
    if (value instanceof ArrayBuffer) return new Uint8Array(value)
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    }

    return null
}

function decodePayload(value: unknown): Uint8Array {
    if (typeof value === 'string') {
        return Buffer.from(value, 'base64')
    }
    const bytes = toUint8Array(value)
    if (bytes) return bytes
    if (Array.isArray(value)) {
        const bytes = new Uint8Array(value.length)
        for (let index = 0; index < value.length; index += 1) {
            const byte = value[index]
            if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255) {
                throw new TypeError('WASM signaling payload contains an invalid byte')
            }
            bytes[index] = byte
        }
        return bytes
    }

    throw new TypeError('WASM signaling payload must be base64 or binary data')
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error))
}
