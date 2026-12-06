import { jest } from '@jest/globals'
import { AudioCaptureDriver } from '../../VoIP/audio-capture-driver.js'

describe('AudioCaptureDriver', () => {
    const heap = new Float32Array(256)
    const onAudioDataFromJs = jest.fn()
    const free = jest.fn()
    const driver = () => new AudioCaptureDriver({
        _malloc: jest.fn(() => 16), _free: free,
        GROWABLE_HEAP_F32: () => heap, onAudioDataFromJs
    })
    const config = { sampleRate: 16000, channels: 1, bitsPerSample: 32, framesPerChunk: 4 }

    beforeEach(() => { heap.fill(0); onAudioDataFromJs.mockClear(); free.mockClear() })

    test('allocates a frame buffer, writes samples and calls the WASM input export', () => {
        const capture = driver()
        capture.initialize(config)
        capture.start()
        capture.submit(new Float32Array([0.25, -0.5, 0.75, 1]))
        expect([...heap.slice(4, 8)]).toEqual([0.25, -0.5, 0.75, 1])
        expect(onAudioDataFromJs).toHaveBeenCalledWith(16, 4)
        capture.stop()
        expect(free).toHaveBeenCalledWith(16)
    })

    test('rejects invalid configuration and wrong frame shape', () => {
        const capture = driver()
        expect(() => capture.initialize({ ...config, sampleRate: 0 })).toThrow()
        capture.initialize(config)
        capture.start()
        expect(() => capture.submit(new Float32Array(3))).toThrow(/contain 4/)
        capture.stop()
    })

    test('does not submit after stop and releases allocation only once', () => {
        const capture = driver()
        capture.initialize(config)
        capture.start()
        capture.stop()
        expect(() => capture.submit(new Float32Array(4))).toThrow(/stopped/)
        capture.stop()
        expect(free).toHaveBeenCalledTimes(1)
        expect(onAudioDataFromJs).not.toHaveBeenCalled()
    })

    test('rejects invalid pointers and out of bounds heap copies', () => {
        const invalid = new AudioCaptureDriver({ _malloc: () => 0, _free: jest.fn(), GROWABLE_HEAP_F32: () => heap, onAudioDataFromJs })
        expect(() => invalid.initialize(config)).toThrow(/pointer/)
        const tooSmall = new AudioCaptureDriver({ _malloc: () => 1020, _free: jest.fn(), GROWABLE_HEAP_F32: () => heap, onAudioDataFromJs })
        tooSmall.initialize(config)
        tooSmall.start()
        expect(() => tooSmall.submit(new Float32Array(4))).toThrow(/heap/)
        tooSmall.stop()
    })
})
