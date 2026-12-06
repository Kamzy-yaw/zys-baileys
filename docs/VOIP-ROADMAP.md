# ZysVoIP Roadmap

## Objective

Establish a real private WhatsApp voice call between two accounts and verify audible media. Controller tests, IPC handshakes, and mock transports are intermediate evidence only.

## Architecture

- Baileys/TypeScript owns the authenticated socket, WhatsApp signaling, SignalRepository use, PN/LID resolution, call state, public API, and process supervision.
- Go owns native media sessions, MLow processing, and only media transport paths supported by protocol evidence.
- One Go process belongs to a VoIP client; sessions are scoped to calls.
- The existing Node relay stays in place until compatibility with WhatsApp is demonstrated.
- WASM is the private incoming-call runtime candidate. Native Go remains the default media engine and group-call behavior stays on its existing path.
- WASM private-call support remains unverified until the external runtime bundle, exact embind contract, and acceptance/rejection behavior are verified. It is not an automatic fallback.
- A separate music plugin may own commands, search/download/decoding adapters, and queue policy; core should expose only call lifecycle, call lookup/observation, and a call-scoped audio input once a verified media path exists.

## WASM private-call runtime audit — 2026-12-06

- No production `whatsapp.wasm`, `loader.js`, or `worker-modules.js` bundle is present in the repository or installed dependencies. The runtime accepts an externally supplied resource directory or inline assets.
- The resource directory comes from `wasm.assetsPath`, `assetsPath`, or `ZYSBAILEYS_WASM_DIR`; the default is `<cwd>/assets/wasm`. The build copies the local PTHREAD worker bootstrap, not the WhatsApp WASM bundle.
- Runtime startup also requires explicit loader, stack initializer, PTHREAD resource/worker names, pool size, shared-memory limits, and an initializer argument mapping. The configured loader name is never guessed.
- The runtime starts Node `worker_threads` and compiles with shared WebAssembly memory. The supplied loader and worker modules must match that Emscripten PTHREAD setup.
- The local `WasmRuntime` calls the embind `handleIncomingSignalingOffer` method for inbound signaling. Its legacy `acceptCall`, `endCall`, and mute operations remain gated as group-call operations. No local code invokes `commitAccept`, `acceptMediaOnly`, or `rejectCallWithEndReason`.
- The worker-dispatcher method names listed in the investigation request are candidates only. The exact acceptance sequence and rejection reason mapping remain unverified, so `WasmEngineAdapterBridge` continues to report private calls as unverified.
- Mock tests verify TypeScript registration ordering/deduplication and that private capability does not open group-call runtime methods. They do not establish the WASM dispatcher contract or WhatsApp interoperability.

## Plugin-facing core boundary

The existing private-call API now exposes `onIncomingCall`, `getCall`, `activePrivateCalls`, `acceptCall`, `rejectCall`, `endCall(callId)`, `onCallStateChange`, and `onCallError`. The incoming event includes a call ID and peer JID, and the controller deduplicates repeated offers by call ID. `getCall` lets a command handler verify that the targeted call is still pending before answering. There is intentionally no `createAudioSession` API yet: the native Go adapter has no call lifecycle or verified transport to own such a session. Add call-scoped audio input only when a session can report `session_created`, `codec_ready`, `transport_ready`, and `media_flowing` independently.

This API contract is currently testable through injected private-call adapters. It does not mean the default Go/Baileys runtime receives or answers real private calls.

- [x] Expose plugin-readable call lookup and active-call snapshots.
- [ ] Route live incoming private calls through the Baileys/TypeScript signaling owner and verify answer/hangup against authorized accounts.
- [ ] Add a call-scoped audio input/session API after verified call lifecycle and media transport exist.

## Milestones

| Milestone | Status | Exit evidence |
| --- | --- | --- |
| P0: stabilize call controller | Complete | 13 deferred-operation/race tests and TypeScript compilation pass; duplicate end requests are rejected |
| P1: verify signaling integration | Complete | 21 signaling tests and TypeScript compilation pass; controller integration regression verifies device identity, remote termination cleanup, and stale-route rejection |
| P2: stabilize Go process and IPC | Complete | Go suite and 11 focused IPC tests pass; concurrent request IDs, two process sessions, stderr isolation, invalid stdout, crash reporting, and shutdown are covered |
| P3: audit media protocol | Complete | `docs/VOIP-MEDIA-PROTOCOL-AUDIT.md` classifies code facts and protocol unknowns; no speculative implementation changes made |
| P4: implement media pipeline | In progress; transport blocked on protocol evidence | PCM source and MLow codec session work independently; Go now reports `codec_ready` while transport/media flow stay false |
| P5: validate with two accounts | Not started | First prove one-way Go/PC music playback on the remote phone; later test reverse direction and controls |

## P4 checklist

- [x] Fix queue replacement during media-session reset so active workers continue receiving frames.
- [x] Add format-described PCM source frames, bounded buffering, ownership copying, validation, cancellation, EOF, and source-to-MLow session tests.
- [x] Report codec input format and separate `codec_ready` from `transportReady` and `mediaFlowing` in session IPC responses.
- [x] Test PCM source frame ownership, bounded backpressure, cancellation, EOF, format validation, and one-frame MLow integration.
- [ ] Add a concrete file-decoder adapter that supplies PCM through `AudioSource`.
- [ ] Verify private-call transport, protection, timing, and negotiation from an authorized trace.
- [ ] Connect an evidence-backed transport sink and playback event path; keep media inactive until data actually flows.

## P5 one-way playback preparation

Initial direction: **Go media engine / PC → WhatsApp private call → remote testing phone**. The first signal should be a short controlled tone; a music-file source remains an adapter layered over decoded PCM. This is not human conversation or bidirectional-call validation.

## Current blockers

- The Go process currently creates a codec-ready session with `mediaActive: false` and no transport sink.
- WhatsApp private-call signaling and lifecycle operations are not implemented in Go.
- The native Go adapter does not expose the signaling capability used by `SignalingBridge`; private-call signaling remains unsupported on the default backend.
- The Baileys socket's raw `call` event is currently surfaced as the separate `baileys-call` event. `onIncomingCall` is driven by normalized incoming-call callbacks from an engine/signaling adapter. The default Go adapter has no such adapter, so this API is not wired to live incoming private calls and `acceptCall` cannot answer them.
- Media transport, encryption/authentication, packet timing, and negotiation evidence for a real private call are missing; transport integration is blocked until verified.
- MLow encode/decode unit coverage does not establish WhatsApp packetization or relay compatibility.
- No two-account live call has been performed.
- The supplied test setup has two authorized accounts and devices, but the repository still lacks the negotiated private-call media contract and no controlled playback run has been performed.

P1 verifies the TypeScript/Baileys bridge and legacy state normalization using mocks and unit fixtures. It does not verify a live WhatsApp call or enable calls on the Go backend.

P2 supervision is fail-closed: an unexpected process exit marks the Go adapter failed and does not restart it automatically. The Baileys socket remains owned by TypeScript; recreating the VoIP client is currently required after a Go process failure.
