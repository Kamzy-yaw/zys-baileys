# ZysVoIP Media Protocol Audit

**Date:** 2026-12-05
**Scope:** Go media engine and IPC, Baileys/TypeScript call integration, legacy WASM references, and the plugin-facing private-call API. No WhatsApp media transport implementation was changed.

## Findings

| Finding | Class | Evidence | What the evidence does not establish |
| --- | --- | --- | --- |
| A stateful pure-Go MLow encoder and decoder exist. Each codec instance owns predictor/synthesis state; `MediaSession` owns separate encoder, decoder, and queue instances. | **VERIFIED** | `internal/media/codec.go`, `session.go`, `mlow/encoder.go`, `mlow/decoder.go`; `TestMediaSessionsAreIndependent`. | Live WhatsApp interoperability or correct negotiation for a particular call. |
| The implemented codec operating point accepts 960 mono float samples at 16 kHz (60 ms). The encoder config sets 16 kHz, 60 ms payloads, zero FEC bitrate, and DTX off. | **VERIFIED** | `internal/media/codec.go` constants and length checks; `mlow/encoder.go`; `mlow/analysis.go`. | That the connected audio device will produce this format, or that WhatsApp negotiates this profile for this account/call. |
| The decoder has a corpus test comparing output against `ref_usesmpl_expected.raw` at correlation greater than 0.95. | **VERIFIED** as a test result | `mlow/decoder_test.go`, `testdata/inbound_capture_frames.json`, `testdata/ref_usesmpl_expected.raw`. | The corpus provenance is not recorded with capture metadata, and this is not an end-to-end WhatsApp call test. |
| The local Go MLow implementation likely follows the referenced MLow implementations and corpus format. | **PROBABLE** | Numerous source comments pin `whatsapp-rust` code revisions; the decoder test describes captured frames and a `useSmpl` reference. A separate implementation describes a 0x92 multi-frame form. | These are implementation references, not an official WhatsApp media specification. They do not verify this project's generated packets against a live private call. |
| RED/SplitRed support is partial. A RED depacketizer and parser tests exist; decoder redundancy is opt-in through `SetRedundancy`, but no call negotiation reaches it through `CodecDecoder`/`MediaSession`. A separate 0x92 container path is parsed unconditionally. | **VERIFIED** for code; **UNKNOWN** for negotiated use | `mlow/red.go`, `red_test.go`, `mlow/decoder.go`, and the absence of a `SetRedundancy` call outside its definition. | Which format, redundancy count, or recovery policy a real 1:1 voice call negotiates. The 0x92 behavior is referenced to an external implementation and a video-call observation, not a local 1:1 capture. |
| The Go media package does not implement RTP parsing/assembly, packet pacing, a jitter buffer, or a network transport. | **VERIFIED** | Go code has codec/session/queue/worker packages; `AudioFrameSink` is an interface only. The executable has no RTP/UDP/SRTP implementation and no transport dependency in `go.mod`. | The exact RTP header extensions, timestamps, transport, or timing profile used in WhatsApp calls. |
| The current executable does not run the media worker or deliver audio. Session start calls `newSessionRuntime(nil)` and reports `codec_ready`, with `transportReady: false`, `mediaFlowing: false`, and `mediaActive: false`; only `AUDIO_IN` is consumed. No `AUDIO_OUT` frame is produced. | **VERIFIED** | `cmd/zysvoip-engine/main.go`, `session_runtime.go`, `internal/media/audio_worker.go`. The real-process integration asserts the explicit state fields. | Any audible media path. IPC acceptance of PCM or codec unit tests are not media-session activation. |
| IPC carries a sequence number plus 960 little-endian Float32 samples; the sequence is big-endian. | **VERIFIED** | `internal/ipc/audio.go`, `engine/ipc/protocol.ts`, and paired IPC tests. | Sample rate, channel count, capture clock, resampling, packet timestamp, or wire payload format. Those fields are not present in this IPC audio payload. |
| The Baileys bridge encrypts/decrypts the signaling call key through `SignalRepository`. The legacy WASM adapter also exposes opaque transport ingress/egress callbacks. | **VERIFIED** for signaling and callback wiring | `src/VoIP/signaling.ts` (`encryptCallKey`, `decryptCallKey`), `wasm-engine-adapter.ts`, and `wasm-runtime.ts` (`handleOnTransportMessage`). | The media packet protection scheme, media-key derivation, or whether the legacy relay transport is compatible with the Go MLow payloads. Signaling call-key encryption is not evidence of media encryption behavior. |
| Audio capture/playback is not connected to the native Go adapter. The adapter reports audio unsupported; IPC has a frame shape but no sample-rate metadata or device/resampler path. | **VERIFIED** | `native-go-engine-adapter.ts`, `engine-process.ts`, `engine/ipc/protocol.ts`; the TypeScript adapter reports audio unsupported when it receives native audio. | That a frame produced by the existing capture driver can be submitted to Go or rendered from Go. |
| Go now has a bounded, cancellation-aware PCM frame source interface and a test source; frames are copied, range-checked, and can be passed through `MediaSession` into the MLow encoder using the explicit 16 kHz mono float32 60 ms profile. | **VERIFIED** for local code/tests | `internal/media/source.go`, `source_test.go`, `session.go`. | A media file decoder, device capture, sample-rate conversion, or a WhatsApp-negotiated format. A decoder adapter must implement `AudioSource`; no music decoder dependency is included. |
| The existing Node `RelayRtcTransport` and Go MLow worker have no demonstrated compatible packet contract. | **UNKNOWN** | The Node group-call bridge and Go MLow sink are separate; no concrete Go sink adapts MLow frames to the relay. No live packet comparison or call test exists. | It would be speculative to send MLow bytes over the existing relay or assume standard WebRTC/SRTP framing applies. |
| The Baileys socket `call` event is not itself routed to the public normalized `onIncomingCall` API. The current handler emits raw events as `baileys-call`; normalized incoming calls are registered from `VoipEngineCallbacks.onIncomingPrivateCall` through the controller. | **VERIFIED** | `src/VoIP/call-client.ts` (`handleBaileysCalls`, `createEngineCallbacks`) and `src/VoIP/call-controller.ts` (`registerIncoming`). | Whether raw Baileys call nodes contain enough supported information for a private-call adapter, and how they should be answered, is not established by this event forwarding. |
| Raw Baileys call nodes are no longer written to the configured logger; only the event count is logged. | **VERIFIED** | `src/VoIP/call-client.ts` (`handleBaileysCalls`). | Consumers of the in-process `baileys-call` event remain responsible for handling the raw event safely. |
| The default Go-native runtime cannot receive normalized private-call offers or answer calls: it exposes no signaling or private-call lifecycle capability, and reports private calls unsupported. | **VERIFIED** | `src/VoIP/engine/native-go-engine-adapter.ts`; `VoipCallClient.connectOnce` only creates a `SignalingBridge` when the engine supplies signaling. | This says nothing about a future TypeScript/Baileys signaling adapter; no live incoming call was exercised. |
| The public private-call API now includes call lookup and active-call snapshots alongside incoming/state/error subscriptions and answer/reject/hangup operations. | **VERIFIED** for source contract | `src/VoIP/index.ts`, `src/VoIP/call-client.ts`, `src/__tests__/VoIP/private-call-client.test.ts`. | An injected adapter test does not establish that the default Go backend can deliver real events or operate calls. No `createAudioSession` is exposed while there is no call-scoped transport path. |

## Existing Components and Missing Links

The Go codec can encode PCM into an MLow payload, decode supported MLow payloads into PCM, retain per-call state, and queue encoded frames. Queue capacity is three frames and the legacy push path drops the oldest frame on overflow. A generic worker can pass queued encoded frames to an `AudioFrameSink`, but the executable creates no sink and therefore starts no worker. The new `AudioSource` contract accepts decoded PCM frames; a file decoder must provide an adapter and must match an explicitly selected format before frames enter the codec.

The TypeScript IPC protocol can carry fixed-size PCM frames. The native adapter does not currently expose `submitAudioFrame`, does not emit decoded playback frames, and does not route MLow packets to a transport. The Go executable does not accept incoming media packets or write `AUDIO_OUT`. Existing session integration reports a control session only.

The WASM runtime is kept as a read-only reference. Its transport and audio callbacks show where the old runtime connected, but those opaque callbacks do not define a verified Go packet contract. The Node relay is currently used by the experimental group-call path; its tests do not demonstrate compatibility with WhatsApp private-call MLow media.

## Dependency Order for Any Future Media Work

1. Obtain a reproducible, authorized two-account private-call trace with signaling negotiation metadata and media packet boundaries. Record both call directions and whether the capture is before or after any packet decryption.
2. Confirm the actual codec profile, PCM rate/channels, payload duration, TOC/RED behavior, sequence/timestamp rules, and loss-recovery negotiation against that trace. Compare a known inbound payload with the checked-in MLow corpus and reference PCM.
3. Establish media authentication/encryption and transport semantics from implementation evidence or controlled interoperability. Do not select SRTP, the existing relay, or another transport by analogy.
4. Define a call-scoped Go transport sink and inbound packet path only after steps 1–3. Carry negotiated settings into each independent media session and make unsupported profiles fail visibly.
5. Connect real capture/resampling to 16 kHz mono frames, then decode to a real playback device. Validate output and reverse direction with two accounts before advertising support.

## P4 Blockers

- No authorized live private-call media trace or source metadata is present in the workspace.
- The negotiated transport, media packet protection/key derivation, packet timestamps, and loss-recovery settings are unknown.
- The Go process has no transport sink or inbound media command path; sessions remain `mediaActive: false`.
- The TypeScript native adapter has no call-scoped audio input/output integration, and IPC audio omits format metadata.
- The new PCM source contract supports test frames and external decoder adapters, but no file decoder is bundled. The local codec profile is explicit and must not be treated as negotiated call parameters.
- The pinned `whatsapp-rust` source URLs in comments could not be independently opened during this audit. The accessible WaCalls source is an independent implementation, not an official protocol specification.
- The default Go backend cannot establish private-call signaling/lifecycle, so there is currently no live incoming call for a plugin to answer; the exposed plugin API contract is verified only with injected adapters.

**Decision:** P4 is blocked on protocol and live-capture evidence. No speculative transport, security, or packetization code was added. P5 remains unstarted until two real accounts/devices and a controlled call session are available.

## P5 Capture Checklist

For the one-way music target, collect only a short controlled test signal and call/media metadata:

1. Record the call ID, call direction, timestamped lifecycle changes, and which account/device is caller versus receiver. Do not record credentials, tokens, or private messages.
2. Record the negotiated codec/config and declared PCM profile before streaming. The engine's `codec_ready` response describes its local fixed input profile only.
3. At the media boundary, record packet arrival/send timestamps, packet length, sequence/timestamp fields when actually present, direction, and whether the payload is encrypted. Do not retain payload contents unless the authorized test explicitly needs a short codec fixture.
4. Record `session_created`, `codec_ready`, `transport_ready`, and `media_flowing` changes independently, with frame and packet counters.
5. Ask the remote tester to confirm audible reception of the controlled tone, then stop playback and hang up. Record success by direction and cleanup outcome, not the private audio.
6. Only after the outbound path is demonstrated, run the reverse direction as a separate test.

## References Inspected

- Local Go sources: `internal/media/codec.go`, `session.go`, `audio_worker.go`, `audio_queue.go`, `mlow/encoder.go`, `mlow/decoder.go`, `mlow/red.go`, `mlow/toc.go`, `cmd/zysvoip-engine/main.go`, `session_runtime.go`, and `internal/ipc/audio.go`.
- Local tests/fixtures: `internal/media/codec_test.go`, `session_test.go`, `mlow/decoder_test.go`, `mlow/red_test.go`, `mlow/decoder_operating_point_test.go`, `mlow/testdata/inbound_capture_frames.json`, and `ref_usesmpl_expected.raw`.
- TypeScript boundaries: `src/VoIP/signaling.ts`, `src/VoIP/wasm-engine-adapter.ts`, `src/VoIP/wasm-runtime.ts`, `src/VoIP/engine/native-go-engine-adapter.ts`, `src/VoIP/engine/ipc/protocol.ts`, and `src/VoIP/call-client.ts`.
- External implementation reference mentioned by the local decoder: [WaCalls pinned MLow decoder](https://github.com/JotaDev66/WaCalls/blob/2d6a1f666426049a89ef9541414e771acdcf8a16/internal/voip/media/mlow/decoder.go). This is corroborating implementation code, not an authoritative WhatsApp specification.
