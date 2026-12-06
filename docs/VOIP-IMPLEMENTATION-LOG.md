# ZysVoIP Implementation Log

## 2026-12-05 — P0 call controller stabilization

- **Files changed:** `src/VoIP/call-controller.ts`, `src/__tests__/VoIP/call-controller.test.ts`.
- **Changes:** Repaired malformed regression tests; added deferred-operation coverage for outgoing timeout/remote termination/failure, pending accept and reject under remote termination/timeout/disposal, and pending end under remote termination/timeout/disposal. Added an explicit guard against duplicate `endCall` requests while termination is pending.
- **Tests executed:** `node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand --runTestsByPath src/__tests__/VoIP/call-controller.test.ts` — 1 suite, 13 tests passed. `npx tsc --noEmit` — passed.
- **Known limitations:** This milestone validates controller bookkeeping only. It does not establish WhatsApp signaling, media setup, relay compatibility, or audible audio.
- **Next actionable task:** Trace P1 incoming/outgoing private signaling through `SignalingBridge`, `VoipCallController`, Baileys call events, and the call-enabled client; add tests for identity routing and terminal events during signaling operations.

## 2026-12-05 — P1 signaling integration verification

- **Files changed:** `src/__tests__/VoIP/signaling.test.ts`, `docs/VOIP-ROADMAP.md`, `docs/VOIP-IMPLEMENTATION-LOG.md`.
- **Changes:** Added an integrated bridge/controller regression proving that an incoming offer's `call-id` and device JID (`:2`) are retained in the call record, a remote `terminate` reaches the lifecycle adapter and cleans the record, and the route rejects later signaling for that call. Audited incoming/outgoing route selection, PN/LID lookup, SignalRepository call-key encrypt/decrypt, ACK forwarding, and legacy event type 16 normalization.
- **Tests executed:** `node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand --runTestsByPath src/__tests__/VoIP/signaling.test.ts` — 1 suite, 21 tests passed. `npx.cmd tsc --noEmit` — passed. `git diff --check` — passed.
- **Known limitations:** Signaling tests use mocked Baileys socket primitives. The default Go adapter does not expose the signaling capability, and reports private calls unsupported. No live account signaling or media was exercised.
- **Next actionable task:** Complete P2 process/IPC audit for startup/shutdown, request correlation, malformed protocol output, stderr isolation, unexpected exit, and call-scoped session isolation.

## 2026-12-05 — P2 Go process and IPC stability

- **Files changed:** `src/__tests__/VoIP/native-go-engine-adapter.test.ts`, `src/__tests__/VoIP/engine-process.integration.test.ts`, `docs/VOIP-ROADMAP.md`, `docs/VOIP-IMPLEMENTATION-LOG.md`.
- **Changes:** Added child-process fixtures that verify stderr diagnostics stay separate from framed stdout and unexpected stdout bytes reject pending requests and terminate the process. Extended the real Go process integration to correlate concurrent PING/session requests and exercise two independent call-scoped session IDs, stopping one while the other remains usable. Confirmed the adapter reports unexpected exits and does not silently restart.
- **Tests executed:** `go test ./...` — all Go packages passed. `node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand --runTestsByPath src/__tests__/VoIP/native-go-engine-adapter.test.ts src/__tests__/VoIP/engine-process.integration.test.ts src/__tests__/VoIP/engine/ipc.test.ts` — 3 suites, 11 tests passed. `npx.cmd tsc --noEmit` — passed.
- **Known limitations:** IPC session startup reports `control_ready` with `mediaActive: false`; no transport sink or media worker is connected in the Go process. A failed Go process is not automatically restarted; the owning VoIP client must be recreated. Tests validate process/control behavior, not WhatsApp call media.
- **Next actionable task:** Audit existing Go MLow/audio and legacy protocol references without changing either implementation; classify protocol facts and unknowns in `docs/VOIP-MEDIA-PROTOCOL-AUDIT.md`.

## 2026-12-05 — P3 media protocol and implementation audit

- **Files changed:** `.gitignore`, `docs/VOIP-MEDIA-PROTOCOL-AUDIT.md`, `docs/VOIP-ROADMAP.md`, `docs/VOIP-IMPLEMENTATION-LOG.md`.
- **Changes:** Read-only audit of Go MLow, RED, IPC/audio, media sessions/workers, current native adapter, and legacy WASM/relay boundaries. Classified code facts separately from interoperability claims. Confirmed that the decoder corpus test is not a two-account call, Go starts no sink/worker, and no verified media transport or packet-security path connects Go to the call client. Added narrow `.gitignore` exceptions so the three required handoff docs are visible in Git review. Marked P4 blocked on concrete protocol and capture evidence.
- **Tests executed:** None for P3; this milestone changed documentation only. P2 verification immediately before the audit passed: `go test ./...`, 11 focused IPC Jest tests, and `npx.cmd tsc --noEmit`.
- **Known limitations:** The local corpus has no capture-provenance metadata. No official media protocol specification or authorized live private-call trace was available. The accessible external MLow reference is an independent implementation, not an official protocol source.
- **Next actionable task:** Supply an authorized two-account call trace with negotiation metadata and media packet boundaries, or reliable protocol evidence for those fields. Then validate transport/security/framing before implementing any Go sink or audio-output path. P5 still requires a real two-device audible-call session.

## 2026-12-05 — P4 independently testable media components

- **Files changed:** `zysvoip-engine/internal/media/source.go`, `source_test.go`, `session.go`, `audio_worker_test.go`, `zysvoip-engine/cmd/zysvoip-engine/main.go`, `main_test.go`, `src/__tests__/VoIP/engine-process.integration.test.ts`, and the three `docs/VOIP-*.md` handoff files.
- **Changes:** Reproduced and fixed a reset race where `MediaSession.Reset` replaced the queue underneath an active audio worker. Added a format-described `AudioSource`/bounded `PCMFrameSource` contract with copied frame ownership, normalized-float validation, cancellation, backpressure, and EOF draining. Added format-checked source-frame entry to `MediaSession` and tested it through the existing MLow encoder. Go session IPC now reports `codec_ready`, the local 16 kHz mono float32 60 ms codec input format, and separate false transport/media-flow flags; `mediaActive` remains false.
- **Tests executed:** `go test ./...` — all Go packages passed. `node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand --runTestsByPath src/__tests__/VoIP/engine-process.integration.test.ts src/__tests__/VoIP/engine/ipc.test.ts` — 2 suites, 7 tests passed against the rebuilt Go binary. `npx.cmd tsc --noEmit` — passed. `git diff --check` — passed (one existing CRLF notice for `documentation/voip-music.md`).
- **Known limitations:** No file decoder, device capture, resampler, Go-to-WhatsApp transport, media authentication, inbound playback, or audible output is connected. The local PCM profile is a codec build input, not evidence of call negotiation. P4 transport and P5 playback remain unverified.
- **Next actionable task:** Obtain the controlled one-way call trace described in the audit checklist and establish negotiated transport, protection, timing, and codec settings. Add a file-decoder adapter only after its output format is matched to verified session configuration; then implement a transport sink supported by the trace.

## 2026-12-05 — Plugin call lookup contract and live-call capability check

- **Files changed:** `src/VoIP/index.ts`, `src/VoIP/call-client.ts`, `src/__tests__/VoIP/private-call-client.test.ts`, and the three `docs/VOIP-*.md` handoff files.
- **Changes:** Added typed `getCall(callId)` and exposed the existing `activePrivateCalls` snapshots on `VoipPrivateCallClientApi`. This gives a separate plugin enough read access to confirm a pending incoming call by ID before invoking the already available accept/reject/end methods. The architecture boundary now explicitly reserves `createAudioSession` until Go can own a call-scoped media path. Inspected the actual Baileys event route: raw socket `call` events emit `baileys-call`; normalized `onIncomingCall` comes from an engine callback via the signaling bridge. The default Go adapter exposes no signaling or private-call lifecycle capability, so real incoming event handling and answering are unsupported in the current native runtime. Also removed raw Baileys call-node logging; only the event count reaches the configured logger.
- **Tests executed:** `node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand --runTestsByPath src/__tests__/VoIP/private-call-client.test.ts src/__tests__/VoIP/call-client.test.ts` — 2 suites, 22 tests passed, including a regression that verifies raw Baileys call payloads are not sent to the logger. `npx.cmd tsc --noEmit` — passed. `git diff --check` for changed files — passed.
- **Known limitations:** A mock/injected adapter test can establish the API behavior only. No real private call, call answer, media transport, or audible playback was tested. No StreamMusic commands, YouTube logic, queue, or guessed signaling behavior were added.
- **Next actionable task:** Implement an evidence-backed incoming private-call adapter for the Go-native architecture, preserving Baileys/TypeScript signaling ownership. Do not add `createAudioSession` until call lifecycle and a verified transport can support the four separate media readiness states.
