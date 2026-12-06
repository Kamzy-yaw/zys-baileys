
import type {
  GroupCallOptions,
  JoinGroupCallOptions,
  WasmEngineAdapter,
  WasmEngineOptions
} from './types.js'

type EngineImplementation = WasmEngineAdapter

export class WasmEngine implements WasmEngineAdapter {
  private engine: EngineImplementation
  private initialized = false

  constructor(
    engine: EngineImplementation,
    private readonly options: WasmEngineOptions = {}
  ) {
    if (!engine || typeof engine !== 'object') {
      throw new TypeError('A valid WASM engine implementation is required')
    }

    this.engine = engine
  }

  async initialize(): Promise<void> {
    if (this.initialized) {
      throw new Error('WasmEngine already initialized')
    }

    this.options.logger?.('Initializing VoIP WASM engine')

    await this.engine.initialize()

    if (!this.engine.isInitialized()) {
      throw new Error('VoIP WASM engine failed to initialize')
    }

    this.initialized = true
    this.options.logger?.('VoIP WASM engine initialized')
  }

  isInitialized(): boolean {
    return this.initialized && this.engine.isInitialized()
  }

  initVoipStack(
    selfJid: string,
    meUserJid: string,
    selfLid: string
  ): void {
    this.assertInitialized()
    this.engine.initVoipStack(selfJid, meUserJid, selfLid)
  }

  async waitForVoipStackReady(): Promise<void> {
    this.assertInitialized()
    await this.engine.waitForVoipStackReady()
  }

  isVoipStackReady(): boolean {
    return this.initialized && this.engine.isVoipStackReady()
  }

  startGroupCall(options: GroupCallOptions): unknown {
    this.assertReady()
    return this.engine.startGroupCall(options)
  }

  joinOngoingCall(options: JoinGroupCallOptions): unknown {
    this.assertReady()
    return this.engine.joinOngoingCall(options)
  }

  acceptCall(
    isMicEnabled = true,
    isCameraEnabled = false
  ): unknown {
    this.assertReady()
    return this.engine.acceptCall(isMicEnabled, isCameraEnabled)
  }

  endCall(reason = 0, sendTerminate = true): void {
    this.assertInitialized()
    this.engine.endCall(reason, sendTerminate)
  }

  setMute(muted: boolean): unknown {
    this.assertReady()
    return this.engine.setMute(muted)
  }

  submitAudioFrame(frame: Float32Array): void {
    this.assertReady()
    this.engine.submitAudioFrame(frame)
  }

  stopAudioCapture(): void {
    if (this.initialized) this.engine.stopAudioCapture()
  }

  handleSignalingOffer(message: Record<string, unknown>): void {
    this.assertInitialized()
    this.engine.handleSignalingOffer(message)
  }

  handleSignalingMessage(message: Record<string, unknown>): void {
    this.assertInitialized()
    this.engine.handleSignalingMessage(message)
  }

  handleSignalingAck(message: Record<string, unknown>): void {
    this.assertInitialized()
    this.engine.handleSignalingAck(message)
  }

  handleSignalingReceipt(message: Record<string, unknown>): void {
    this.assertInitialized()
    this.engine.handleSignalingReceipt(message)
  }

  handleOnTransportMessage(
    data: Uint8Array,
    ip: string,
    port: number
  ): void {
    this.assertInitialized()
    this.engine.handleOnTransportMessage(data, ip, port)
  }

  destroy(): void {
    if (!this.initialized) return

    this.engine.destroy()
    this.initialized = false

    this.options.logger?.('VoIP WASM engine destroyed')
  }

  private assertInitialized(): void {
    if (!this.isInitialized()) {
      throw new Error('WasmEngine is not initialized')
    }
  }

  private assertReady(): void {
    this.assertInitialized()

    if (!this.engine.isVoipStackReady()) {
      throw new Error('VoIP stack is not ready')
    }
  }
}
