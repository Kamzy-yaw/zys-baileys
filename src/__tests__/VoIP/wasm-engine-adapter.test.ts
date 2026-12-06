import { describe, expect, it } from '@jest/globals'
import { mapWasmCallEventToLifecycle } from '../../VoIP/engine/wasm-engine-adapter.js'

describe('legacy WASM call-state normalization', () => {
    it.each([
        [2, 'invite_received'],
        [3, 'invite_received'],
        [4, 'accepting'],
        [5, 'accepting'],
        [6, 'active'],
        [0, 'ended'],
        [13, 'ended']
    ] as const)('maps legacy state %i to %s', (engineState, state) => {
        expect(mapWasmCallEventToLifecycle({
            eventType: 16,
            eventDataJson: JSON.stringify({ call_info: { call_id: 'call-123', call_state: engineState } })
        })).toMatchObject({ callId: 'call-123', state, engineState })
    })

    it('ignores unrelated event types', () => {
        expect(mapWasmCallEventToLifecycle({
            eventType: 156,
            eventDataJson: JSON.stringify({ call_info: { call_id: 'call-123', call_state: 6 } })
        })).toBeUndefined()
    })

    it('ignores malformed and incomplete payloads without throwing', () => {
        expect(mapWasmCallEventToLifecycle({ eventType: 16, eventDataJson: '{' })).toBeUndefined()
        expect(mapWasmCallEventToLifecycle({ eventType: 16, eventDataJson: '{}' })).toBeUndefined()
        expect(mapWasmCallEventToLifecycle({
            eventType: 16,
            eventDataJson: JSON.stringify({ call_info: { call_id: '', call_state: 6 } })
        })).toBeUndefined()
    })

    it('ignores unrecognized backend states', () => {
        expect(mapWasmCallEventToLifecycle({
            eventType: 16,
            eventDataJson: JSON.stringify({ call_info: { call_id: 'call-123', call_state: 999 } })
        })).toBeUndefined()
    })
})
