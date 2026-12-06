export interface RelayTransportConfig {
    onTransportMessage(data: Uint8Array, ip: string, port: number): void
    onIceRtt?(rttMs: number, ip: string, port: number): void
    onError?(error: unknown, ip: string, port: number): void
    onConnectionState?(state: 'connecting' | 'open' | 'failed' | 'closed', ip: string, port: number): void
    /** Injection seam for controlled tests; production lazily imports @roamhq/wrtc. */
    wrtc?: { RTCPeerConnection?: new () => unknown }
}

export interface RelayTransportStats {
    sentPackets: number
    receivedPackets: number
    sentBytes: number
    receivedBytes: number
    droppedPackets: number
    openConnections: number
}

export declare class RelayRtcTransport {
    constructor(config: RelayTransportConfig)
    updateRelayList(update: unknown): void
    send(data: Uint8Array, ip: string, port: number): number
    getStats(): RelayTransportStats
    closeAll(): Promise<void>
}
export default RelayRtcTransport
