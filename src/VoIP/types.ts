export const CallState = {
    Idle: 0,
    Calling: 1,
    PreacceptReceived: 2,
    ReceivedCall: 3,
    AcceptSent: 4,
    AcceptReceived: 5,
    Active: 6,
    ActiveElsewhere: 7,
    Ending: 13
} as const

export type CallStateValue =
    typeof CallState[keyof typeof CallState]

/** Backend-independent lifecycle exposed by the call client. */
export type VoipCallLifecycleState =
    | 'calling'
    | 'invite_received'
    | 'accepting'
    | 'active'
    | 'ending'
    | 'ended'
    | 'failed'

/** Normalized call-state notification emitted by any engine backend. */
export interface VoipEngineCallStateEvent {
    callId: string
    peerJid?: string
    state: VoipCallLifecycleState
    /** Optional backend-specific numeric state, retained for diagnostics. */
    engineState?: number
    /** Original backend event, retained for diagnostics only. */
    rawEvent?: unknown
}

export interface GroupCallOptions {
    callId: string
    groupJid: string
    pnUserJids: string[]
    lidUserJids: string[]
    deviceJidsCsv: string[]
    isVideo?: boolean
    isLightWeight?: boolean
    scheduleId?: string
    chatName?: string
    chatIcon?: string
    callFromUI?: number
    lobbyEntryType?: number
    username?: string
}

export interface JoinGroupCallOptions {
    callId: string
    callCreatorJid: string
    initialPeerJid?: string
    pnUserJids: string[]
    lidUserJids: string[]
    deviceJidsCsv: string[]
    isVideo?: boolean
    groupJid?: string
    initialGroupTransactionId?: number
    callCreatorIsNotContact?: boolean
    callLinkCode?: string
    isLightweight?: boolean
    scheduledId?: string
    joinAndAccept?: boolean
    chatName?: string
    lobbyEntryType?: number
    isDeviceSwitch?: boolean
}


/** @deprecated Legacy WASM backend options. Native backends should use their own factory closure. */
export interface WasmEngineOptions {
    /** External host-application WASM directory. Relative paths resolve from process.cwd(). */
    wasm?: {
        assetsPath?: string
    }
    /** Flat alias retained for callers that prefer direct resource configuration. */
    assetsPath?: string
    wasmPath?: string
    wasmBinary?: Uint8Array | Buffer
    resourcesPath?: string
    storageDir?: string

    loaderCode?: string
    workerModulesCode?: string
    loaderModuleName?: string
    initVoipStackMethodName?: string
    pthreadResourceModuleName?: string
    pthreadWorkerName?: string
    /** Explicit compatibility contract required before runtime operations are enabled. */
    verifyBackend?: (context: {
        loaderModuleName: string
        initVoipStackMethodName: string
        pthreadResourceModuleName: string
        pthreadWorkerName: string
        runtimeInstance: unknown
        wasmModule: WebAssembly.Module
    }) => Promise<({ verified: true; scope: 'mock' | 'production'; backendVersion: string; evidence: string; capabilities: VoipBackendCapabilityReport } | { verified: false; reason: string })> |
        ({ verified: true; scope: 'mock' | 'production'; backendVersion: string; evidence: string; capabilities: VoipBackendCapabilityReport } | { verified: false; reason: string })
    /** Caller-supplied signature mapping; there is intentionally no guessed default. */
    initVoipStackArgs?: (identity: { selfJid: string; meUserJid: string; selfLid: string }) => readonly unknown[]

    enableLogs?: boolean
    logger?: (...args: unknown[]) => void

    callbacks?: WasmEngineCallbacks

    pthreadPoolSize?: number
    wasmInitialMemoryPages?: number
    wasmMaximumMemoryPages?: number
    readyTimeoutMs?: number
    voipReadyTimeoutMs?: number
}


/** @deprecated WASM-only callbacks. New integrations should use VoipEngineCallbacks. */
export interface WasmEngineCallbacks {
    onVoipReady?: () => void

    onAudioCaptureInit?: (config: AudioCaptureConfig) => void
    onAudioCaptureStart?: () => void
    onAudioCaptureStop?: () => void

    onSignalingXmpp?: (data: {
        peerJid: string
        callId: string
        xmlPayload: unknown
    }) => void

    onCallEvent?: (data: {
        eventType?: number
        userData?: unknown
        eventDataJson?: string
    }) => void

    onSendDataToRelay?: (data: {
        data: Uint8Array
        ip: string
        port: number
    }) => void

    onAudioPlaybackData?: (data: Float32Array) => void
}

export interface AudioCaptureConfig {
    sampleRate: number
    channels: number
    bitsPerSample?: number
    framesPerChunk: number
}


/** Backend-neutral engine capabilities and explicit support evidence. */
export interface VoipEngineCapabilityReport {
    engine: string
    initialization: 'uninitialized' | 'initializing' | 'ready' | 'failed' | 'shutdown'
    privateCalls: VoipCapabilityStatus
    audioInput: VoipCapabilityStatus
    audioOutput: VoipCapabilityStatus
    groupCalls: VoipCapabilityStatus
    groupCallsExperimental: true
    unverifiedOperations: readonly string[]
}

/** Core lifecycle shared by every engine backend. */
export interface VoipEngineLifecycleCapability {
    /** Native media engines do not initialize the legacy WhatsApp call stack. */
    lifecycleMode?: 'voip-stack' | 'media-engine'
    initialize(): Promise<void>
    shutdown(): Promise<void>
    isInitialized(): boolean
}

/** Legacy VoIP-stack lifecycle, primarily for the WASM backend. */
export interface VoipVoipStackLifecycleCapability {
    initVoipStack(
        selfJid: string,
        meUserJid: string,
        selfLid: string
    ): void
    waitForVoipStackReady(): Promise<void>
    isVoipStackReady(): boolean
}

/** WhatsApp signaling operations, kept separate from media-engine lifecycle. */
export interface VoipSignalingCapability {
    handleSignalingOffer(
        message: VoipInboundSignalingMessage
    ): Promise<void> | void

    handleSignalingMessage(
        message: VoipInboundSignalingMessage
    ): Promise<void> | void

    handleSignalingAck(
        message: VoipInboundSignalingAck
    ): Promise<void> | void

    handleSignalingReceipt(
        message: VoipInboundSignalingReceipt
    ): Promise<void> | void
}

/** TypeScript-owned private-call protocol, independent of the media backend. */
export interface VoipPrivateCallProtocolAdapter {
    readonly privateCalls: VoipCapabilityStatus
    readonly signaling: VoipSignalingCapability
    readonly lifecycle?: VoipPrivateCallLifecycleCapability
    setSignalingSender?(
        sender: (message: VoipOutboundSignalingMessage) => Promise<void>
    ): void
}

/**
 * Backend-independent WhatsApp signaling handler.
 * Implemented by the TypeScript call controller.
 */
export interface VoipSignalingController {
    onCallCleanup?(
        listener: (callId: string, reason: VoipCallCleanupReason) => void
    ): () => void

    handleSignalingOffer(
        message: VoipInboundSignalingMessage
    ): Promise<void> | void

    handleSignalingMessage(
        message: VoipInboundSignalingMessage
    ): Promise<void> | void

    handleSignalingAck(
        message: VoipInboundSignalingAck
    ): Promise<void> | void

    handleSignalingReceipt(
        message: VoipInboundSignalingReceipt
    ): Promise<void> | void
}

export type VoipCallCleanupReason = 'ended' | 'failed' | 'timeout'

/** Core adapter shared by the 1:1-first client. */
export interface VoipEngineAdapter extends VoipEngineLifecycleCapability {
    getCapabilities(): VoipEngineCapabilityReport

    /** Present only when the backend owns a legacy VoIP stack. */
    voipStack?: VoipVoipStackLifecycleCapability

    /** Temporary compatibility surface; removed from the media-engine path in B2. */
    signaling?: VoipSignalingCapability

    privateCall?: VoipPrivateCallLifecycleCapability
    media?: VoipMediaCapability

    /** Legacy transport ingress used by the experimental group adapter. */
    handleTransportMessage?(data: Uint8Array, ip: string, port: number): void

    groupCall?: VoipGroupCallCapability
    getReadinessReport?(): Promise<VoipReadinessReport>
}

/** Per-call operations are abstract capabilities, not verified WASM exports. */
export interface VoipCallPeerContext {
    callId: string
    peerJid: string
}

export interface VoipEngineErrorEvent {
    callId?: string
    peerJid?: string
    error: Error
}

export interface VoipPrivateCallLifecycleCapability {
    requestOutgoingPrivateCall(context: VoipCallPeerContext): Promise<void> | void
    acceptPrivateCall(context: VoipCallPeerContext): Promise<void> | void
    rejectPrivateCall(context: VoipCallPeerContext): Promise<void> | void
    endPrivateCall(context: VoipCallPeerContext): Promise<void> | void
    setPrivateCallMuted(context: VoipCallPeerContext, muted: boolean): Promise<void> | void
}

/** Media boundaries only; concrete capture, codecs and audio devices live elsewhere. */
export interface VoipMediaCapability {
    handleTransportMessage(data: Uint8Array, ip: string, port: number): void
    submitAudioFrame(frame: VoipAudioFrame): void
    pause?(callId: string): Promise<void> | void
    resume?(callId: string): Promise<void> | void
    skip?(callId: string): Promise<void> | void
    stop?(callId: string): Promise<void> | void
}

export interface VoipAudioFrameFormat {
    sampleFormat: 'f32-le'
    sampleRate: number
    channels: number
    framesPerChunk: number
}

export interface VoipAudioFrame {
    callId: string
    samples: Float32Array
    format: VoipAudioFrameFormat
    sequence?: number
}

/** Decoded playback frame with explicit private-call ownership context. */
export interface VoipAudioPlaybackFrame extends VoipAudioFrame {
    peerJid?: string
}

export interface VoipAudioCaptureDriver {
    start(format: VoipAudioFrameFormat, onFrame: (frame: Float32Array) => void): Promise<void> | void
    stop(): Promise<void> | void
}

export interface VoipAudioProcessor {
    process(callId: string, frame: Float32Array, format: VoipAudioFrameFormat): Promise<Float32Array> | Float32Array
}

export interface VoipAudioCodec {
    encode(callId: string, frame: Float32Array, format: VoipAudioFrameFormat): Promise<Uint8Array> | Uint8Array
    decode(callId: string, packet: Uint8Array, format: VoipAudioFrameFormat): Promise<Float32Array> | Float32Array
}

export interface VoipAudioPlaybackDriver {
    write(callId: string, frame: Float32Array, format: VoipAudioFrameFormat): Promise<void> | void
    close(callId: string): Promise<void> | void
}

export interface VoipAudioTransport {
    send(callId: string, packet: Uint8Array): Promise<void> | void
    close(callId: string): Promise<void> | void
}

/** Per-call ownership prevents audio driver state from leaking across calls. */
export interface VoipAudioCallResources {
    readonly callId: string
    close(): Promise<void> | void
}

export interface VoipAudioPipelineFactory {
    create(callId: string, format: VoipAudioFrameFormat): Promise<VoipAudioCallResources> | VoipAudioCallResources
}

export interface VoipGroupCallCapability {
    startGroupCall(options: GroupCallOptions): unknown
    joinOngoingCall(options: JoinGroupCallOptions): unknown
    leaveGroupCall(context: VoipGroupCallContext): Promise<void> | void
    setMuted(context: VoipGroupCallContext, muted: boolean): Promise<void> | void
    handleTransportMessage?(data: Uint8Array, ip: string, port: number): void
}

export interface VoipGroupCallContext {
    callId: string
    groupJid: string
}

/** Capability composition for future backends. */
export interface VoipBackendCapabilities extends VoipEngineLifecycleCapability {
    voipStack?: VoipVoipStackLifecycleCapability
    signaling?: VoipSignalingCapability

    privateCall?: VoipPrivateCallLifecycleCapability
    media?: VoipMediaCapability

    audio?: {
        capture?: VoipAudioCaptureDriver
        processor?: VoipAudioProcessor
        codec?: VoipAudioCodec
        playback?: VoipAudioPlaybackDriver
        transport?: VoipAudioTransport
        pipelineFactory?: VoipAudioPipelineFactory
    }

    groupCall?: VoipGroupCallCapability
}

/** Outbound call signaling produced by an engine and sent through Baileys. */
export interface VoipOutboundSignalingMessage {
    peerJid: string
    callId: string
    xmlPayload: unknown
}

/** Normalized inbound offer/message delivered by the Baileys signaling bridge.
 * The payload is the call BinaryNode serialized as base64; Baileys has already
 * handled the Signal call-key encryption/decryption required at this boundary.
 */
export type VoipInboundSignalingMessage = Record<string, unknown> & {
    callId: string
    payload: string
    tag?: string
    peerJid: string
    peerPlatform?: number
    peerAppVersion?: string
    epochId?: string
    timestamp?: string
    isOffline?: boolean
    isOfferNotContact?: boolean
    tcToken?: Uint8Array
}

/** Normalized signaling acknowledgement delivered by the Baileys bridge. */
export type VoipInboundSignalingAck = Record<string, unknown> & {
    callId: string
    payload: string
    ackError: string
    msgType: string
    peerJid: string
    extraData?: Uint8Array
}

/** Normalized call receipt delivered by the Baileys bridge. */
export type VoipInboundSignalingReceipt = Record<string, unknown> & {
    callId: string
    payload: string
    peerJid: string
    tcToken?: Uint8Array
}

export interface VoipEngineCallbacks {
    /** Normalized lifecycle event. Native backends should emit this directly. */
    onCallState?: (event: VoipEngineCallStateEvent) => void
    onError?: (event: VoipEngineErrorEvent) => void
    onSignalingError?: (event: VoipEngineErrorEvent) => void
    onIncomingPrivateCall?: (event: VoipCallPeerContext & { metadata?: Readonly<Record<string, unknown>> }) => void
    onGroupParticipants?: (event: VoipGroupCallContext & { participants: readonly string[] }) => void
    /** Playback boundary callback; wiring it does not provide an audio device. */
    onAudioPlayback?: (frame: Float32Array) => void
    /** Call-scoped playback callback for engines that can verify call ownership. */
    onAudioPlaybackFrame?: (frame: VoipAudioPlaybackFrame) => void
    onSignalingXmpp?: (message: VoipOutboundSignalingMessage) => void | Promise<void>
    onCallEvent?: (event: {
        eventType?: number
        userData?: unknown
        eventDataJson?: string
    }) => void
    /** Emits outbound relay/transport packets for the transport bridge. */
    onTransportSend?: (packet: {
        data: Uint8Array
        ip: string
        port: number
    }) => void
}

export type VoipReadinessState =
    | 'missing-resources'
    | 'invalid-resources'
    | 'runtime-unavailable'
    | 'runtime-incompatible'
    | 'ready'

export type VoipCapabilityStatus = 'supported' | 'unsupported' | 'unverified'

export interface VoipBackendCapabilityReport {
    signaling: VoipCapabilityStatus
    privateCalls: VoipCapabilityStatus
    groupCalls: VoipCapabilityStatus
    media: VoipCapabilityStatus
    audio: VoipCapabilityStatus
    relay: VoipCapabilityStatus
}

export interface VoipReadinessReport {
    state: VoipReadinessState
    stage: string
    backendVerified: boolean
    capabilities?: VoipBackendCapabilityReport
    resources?: {
        state: 'missing-resources' | 'invalid-resources' | 'resources-available'
        resources: Array<{
            name: string
            state: 'available' | 'missing' | 'invalid' | 'unreadable'
            source: 'inline' | 'file'
            path?: string
            message?: string
            sha256?: string
        }>
    }
    details?: string
}

export interface VoipReadinessCapability {
    getReadinessReport(): Promise<VoipReadinessReport>
}

export type VoipEngineFactory = (callbacks: VoipEngineCallbacks) => VoipEngineAdapter

/** @deprecated Legacy WASM runtime contract; use VoipEngineAdapter for new backends. */
export interface WasmEngineAdapter {
    initialize(): Promise<void>
    isInitialized(): boolean

    initVoipStack(
        selfJid: string,
        meUserJid: string,
        selfLid: string
    ): void

    waitForVoipStackReady(): Promise<void>
    isVoipStackReady(): boolean

    startGroupCall(options: GroupCallOptions): unknown
    joinOngoingCall(options: JoinGroupCallOptions): unknown

    acceptCall(
        isMicEnabled?: boolean,
        isCameraEnabled?: boolean
    ): unknown

    endCall(reason?: number, sendTerminate?: boolean): void
    setMute(muted: boolean): unknown

    submitAudioFrame(frame: Float32Array): void
    stopAudioCapture(): void

    handleSignalingOffer(message: Record<string, unknown>): void
    handleSignalingMessage(message: Record<string, unknown>): void
    handleSignalingAck(message: Record<string, unknown>): void
    handleSignalingReceipt(message: Record<string, unknown>): void

    handleOnTransportMessage(
        data: Uint8Array,
        ip: string,
        port: number
    ): void

    destroy(): void
}
