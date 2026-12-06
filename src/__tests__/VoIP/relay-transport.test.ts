import { jest } from '@jest/globals'
import { RelayRtcTransport } from '../../VoIP/relay-transport.js'

const channels: any[] = []
class MockDataChannel {
    binaryType = ''
    readyState = 'connecting'
    onopen: (() => void) | null = null
    onclose: (() => void) | null = null
    onerror: ((error: unknown) => void) | null = null
    onmessage: ((event: { data: ArrayBuffer }) => void) | null = null
    send = jest.fn()
    close = jest.fn(() => { this.readyState = 'closed'; this.onclose?.() })
    open() { this.readyState = 'open'; this.onopen?.() }
    receive(data: Uint8Array) { this.onmessage?.({ data: data.slice().buffer }) }
}
class MockPeerConnection {
    iceConnectionState = 'connected'
    onicecandidate: ((event: { candidate?: { candidate: string } }) => void) | null = null
    oniceconnectionstatechange: (() => void) | null = null
    channel = new MockDataChannel()
    constructor() { channels.push(this.channel) }
    createDataChannel() { return this.channel }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\na=setup:actpass\r\na=ice-ufrag:u\r\na=ice-pwd:p\r\na=fingerprint:sha-256 old\r\n' } }
    async setLocalDescription() {}
    async setRemoteDescription() { this.channel.open() }
    async getStats() { return new Map() }
    close() {}
}

const relayUpdate = { relay_tokens: ['token'], auth_tokens: ['auth'], relay_key: 'key', relays: [{ relay_id: 1, relay_name: 'fixture', token_id: 0, auth_token_id: 0, addresses: [{ protocol: 0, ipv4: '127.0.0.1', port: 47000 }] }] }

describe('RelayRtcTransport', () => {
    beforeEach(() => { channels.length = 0 })

    test('buffers and sends WASM packets through the negotiated WebRTC data channel and forwards received datagrams', async () => {
        const incoming = jest.fn()
        const transport = new RelayRtcTransport({ wrtc: { RTCPeerConnection: MockPeerConnection }, onTransportMessage: incoming })
        transport.updateRelayList(relayUpdate)
        const outbound = new Uint8Array([0, 1, 2, 3])
        expect(transport.send(outbound, '127.0.0.1', 47000)).toBe(outbound.length)
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(channels).toHaveLength(1)
        expect(channels[0].send).toHaveBeenCalledWith(expect.any(ArrayBuffer))
        const inbound = new Uint8Array([4, 5, 6])
        channels[0].receive(inbound)
        expect(incoming).toHaveBeenCalledWith(expect.any(Uint8Array), '127.0.0.1', 47000)
        expect([...(incoming.mock.calls[0]![0] as Uint8Array)]).toEqual([...inbound])
        expect(transport.getStats().sentPackets).toBe(1)
        expect(transport.getStats().receivedPackets).toBe(1)
        await transport.closeAll()
        await transport.closeAll()
        expect(channels[0].close).toHaveBeenCalledTimes(1)
    })

    test('reports connection failure and rejects malformed route or empty packets', async () => {
        const onError = jest.fn()
        class BrokenPeer extends MockPeerConnection { async createOffer(): Promise<any> { throw new Error('offer failed') } }
        const transport = new RelayRtcTransport({ wrtc: { RTCPeerConnection: BrokenPeer }, onTransportMessage: () => undefined, onError })
        expect(transport.send(new Uint8Array(), '127.0.0.1', 47000)).toBe(0)
        expect(transport.send(new Uint8Array([1]), '127.0.0.1', 70000)).toBe(0)
        transport.updateRelayList(relayUpdate)
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(onError).toHaveBeenCalledWith(expect.any(Error), '127.0.0.1', 47000)
        await transport.closeAll()
    })

    test('reports an unexpected data channel close', async () => {
        const onError = jest.fn()
        const transport = new RelayRtcTransport({ wrtc: { RTCPeerConnection: MockPeerConnection }, onTransportMessage: () => undefined, onError })
        transport.updateRelayList(relayUpdate)
        transport.send(new Uint8Array([1]), '127.0.0.1', 47000)
        await new Promise(resolve => setTimeout(resolve, 0))
        channels[0].readyState = 'closed'
        channels[0].onclose?.()
        expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/closed unexpectedly/) }), '127.0.0.1', 47000)
        await transport.closeAll()
    })
})
