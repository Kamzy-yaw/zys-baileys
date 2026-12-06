import type { AudioCaptureConfig } from './types.js'

export interface AudioCaptureWasmExports {
    _malloc(size: number): number
    _free(pointer: number): void
    GROWABLE_HEAP_F32(): Float32Array
    onAudioDataFromJs(pointer: number, sampleCount: number): void
}

export class AudioCaptureDriver {
    private pointer = 0
    private frameSamples = 0
    private active = false
    private writing = false

    constructor(private readonly exports: AudioCaptureWasmExports) {}

    initialize(config: AudioCaptureConfig): void {
        this.stop()
        if (!Number.isInteger(config.sampleRate) || config.sampleRate <= 0 ||
            !Number.isInteger(config.channels) || config.channels <= 0 ||
            (config.bitsPerSample !== undefined &&
                (!Number.isInteger(config.bitsPerSample) || config.bitsPerSample <= 0)) ||
            !Number.isInteger(config.framesPerChunk) || config.framesPerChunk <= 0) {
            throw new RangeError('Invalid Float32 audio capture configuration')
        }
        this.frameSamples = config.channels * config.framesPerChunk
        const bytes = this.frameSamples * Float32Array.BYTES_PER_ELEMENT
        const pointer = this.exports._malloc(bytes)
        if (!Number.isSafeInteger(pointer) || pointer <= 0 || pointer % Float32Array.BYTES_PER_ELEMENT !== 0) {
            throw new Error('WASM allocator returned an invalid audio buffer pointer')
        }
        this.pointer = pointer
    }

    start(): void {
        if (!this.pointer) throw new Error('Audio capture driver is not initialized')
        this.active = true
    }

    submit(frame: Float32Array): void {
        if (!this.active) throw new Error('Audio capture is stopped')
        if (!(frame instanceof Float32Array)) throw new TypeError('Audio frame must be Float32Array')
        if (frame.length !== this.frameSamples) {
            throw new RangeError(`Audio frame must contain ${this.frameSamples} Float32 samples`)
        }
        if (this.writing) throw new Error('Concurrent audio frame submission is not allowed')
        this.writing = true
        try {
            const heap = this.exports.GROWABLE_HEAP_F32()
            const index = this.pointer / Float32Array.BYTES_PER_ELEMENT
            if (!(heap instanceof Float32Array) || index + frame.length > heap.length) {
                throw new RangeError('WASM audio heap does not contain the allocated frame buffer')
            }
            heap.set(frame, index)
            this.exports.onAudioDataFromJs(this.pointer, frame.length)
        } finally {
            this.writing = false
        }
    }

    stop(): void {
        this.active = false
        if (this.pointer) {
            const pointer = this.pointer
            this.pointer = 0
            this.frameSamples = 0
            this.exports._free(pointer)
        }
    }
}
