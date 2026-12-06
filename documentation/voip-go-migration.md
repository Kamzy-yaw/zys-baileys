# ZysVoIP Go Engine Migration

## Architecture audit

The repository contains a Go module at `zysvoip-engine/` with an MLow encoder/decoder, bounded encoded-audio queue, audio worker, session manager, and a versioned 20-byte stdin/stdout IPC protocol. The Go executable implements HELLO, PING, session start/update/stop, and shutdown. A started session reports `control_ready` and `mediaActive: false`; the current executable creates no transport sink and does not send audio output.

TypeScript already owns the authenticated Baileys socket, the signaling bridge, SignalRepository calls, PN/LID resolution, and `RelayRtcTransport`. The existing `ZysVoipEngineProcess` handles framing and request correlation, but no native engine adapter connected it to `VoipCallClient`. The call client used the WASM adapter by default. Its signaling bridge also relies on engine operations that parse WhatsApp offers and drive call state; the Go project does not implement those operations.

The audio IPC layout is 4 bytes of sequence followed by 960 Float32 little-endian samples. The TypeScript sequence field was little-endian while Go reads it big-endian; this migration fixes the TypeScript side to match Go. The MLow codec has Go unit coverage, but neither it nor the bounded queue is connected to WhatsApp relay media.

## Implementation plan and status

### Phase A: native process adapter

- Connect the default call client to a prebuilt Go executable through the existing IPC manager.
- Require a compatible HELLO_ACK, protocol version, capabilities, and payload limits.
- Preserve `engineFactory` injection and provide an explicit WASM factory for a transition period.
- Keep Go process and call-stack lifecycle distinct; never send Baileys authentication or SignalRepository state to Go.
- Keep relay transport in Node and report call/media features as unsupported or unverified.
- Verify framing, process startup/shutdown, session control, MLow unit processing, and no-fallback behavior.

**Status:** Adapter and wiring implemented. IPC session start/update/stop works. Session readiness explicitly says `mediaActive: false`. Repeated initialization on one adapter shares one process launch; failures do not restart that engine instance.

The call client can also receive an optional TypeScript-owned `privateCallProtocol` independently of the media engine. When supplied, its signaling handler is connected to the existing Baileys `SignalingBridge`, and outbound messages can use the bridge sender. Its explicit `privateCalls` status gates client call operations; it does not change the native Go adapter's engine capability report. No default private-call protocol implementation is included.

### Phase B: real private-call audio

Connect per-call audio to a verified WhatsApp call lifecycle and relay path, with cleanup and controlled interoperability tests.

**Status:** Not implemented. The current native adapter does not expose audio or private-call capabilities.

### Phase C: group calls and native relay

Validate group signaling independently, then investigate a Go relay implementation only after it reproduces the Node transport behavior.

**Status:** Not implemented. `RelayRtcTransport` remains in Node. Mock transport tests do not prove WhatsApp relay compatibility.

### Phase D: remove WASM

Remove obsolete WASM runtime code only after native call signaling, media, and compatibility are verified.

**Status:** Deferred. Legacy WASM code and exports remain available as an explicit adapter for compatibility.

## Capability report

| Capability | Status | Evidence |
| --- | --- | --- |
| Go IPC v1 process lifecycle | Supported | HELLO_ACK, PING, session control, shutdown integration tests |
| MLow encode/decode | Supported at Go codec boundary | Go codec and media unit tests; not linked to a call transport |
| Baileys socket reuse and signaling bridge | Existing TypeScript boundary retained | Uses the caller's socket; native engine receives no auth or SignalRepository internals |
| WhatsApp private-call signaling and lifecycle | Unsupported | No matching native call-stack operations |
| Group-call signaling and lifecycle | Unsupported | No native group-call operations |
| Call-scoped audio input/output | Unsupported | IPC PCM framing exists, but Go has no active transport sink/output path |
| WhatsApp relay compatibility | Unverified | Node `RelayRtcTransport` remains; mock peer-connection tests only |
| Live WhatsApp calling | Unverified | No controlled live-call interoperability test has been run |

`runtime-incompatible` after a successful HELLO handshake means the process is running, but its call capabilities are not verified. It does not mean a call is ready.

## Deployment and compatibility

Build the executable in the repository with:

```powershell
cd zysvoip-engine
go build -o dist/zysvoip-engine.exe ./cmd/zysvoip-engine
```

On non-Windows platforms, build `dist/zysvoip-engine` without the `.exe` suffix. At runtime, the default lookup is `<process.cwd()>/zysvoip-engine/dist/`; set `ZYSVOIP_ENGINE_BIN` or `nativeEngine.binaryPath` to use another location. The package does not download the executable or embed a prebuilt binary. A missing/incompatible executable fails initialization; it never triggers a WASM fallback.

`makeVoipClient(socket, options)` and `makeVoipCallClient(socket, options)` retain their signatures, and `engineFactory` remains available. To explicitly retain a legacy WASM integration during migration, use the exported factory:

```ts
import { createWasmEngineAdapter, makeVoipClient } from '@whiskeysockets/baileys'

const voip = await makeVoipClient(sock, {
  ...wasmOptions,
  engineFactory: callbacks => createWasmEngineAdapter(wasmOptions, callbacks)
})
```

The default is now the native Go process. Its current unsupported capability report prevents the call client from presenting the process handshake as proof that private calls, group calls, or audio work.

## Remaining blockers

- Define and validate how the TypeScript signaling bridge hands verified relay media to the native codec without transferring socket, auth, or SignalRepository ownership.
- Connect Go MLow output to a compatible transport sink and route incoming media through MLow decode into call-scoped playback.
- Implement and independently verify private and group call lifecycle handling.
- Add real relay compatibility and controlled WhatsApp call tests before advertising call/audio capabilities or removing WASM code.
