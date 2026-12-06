# VoIP Architecture and WASM Integration Readiness

## Current status

The VoIP code is a set of lifecycle, socket-signaling, worker, relay, and media boundaries. It does not currently establish that a WhatsApp voice call works. No WhatsApp WASM resources are bundled. Unit tests use fixtures and mock backends; passing them does not indicate production readiness.

The existing socket is reused. `makeVoipClient(socket)` does not start a second login or QR workflow. The exposed call client currently has group-call methods only; it does not implement outgoing private `call()`.

## Architecture boundaries

- **Socket/signaling:** `SignalingBridge` uses the supplied authenticated Baileys socket, Signal repository, and existing call-node formats. Call routing state is keyed by call ID. Private-call state is not stored in group-call handles.
- **Engine:** backend-neutral capabilities separate runtime lifecycle, signaling, media, private-call lifecycle, and optional group-call behavior. The current `VoipEngineAdapter`/WASM bridge is a transitional combined group-oriented contract. Private-call engine actions remain unsupported until a compatible backend implements them.
- **Private lifecycle:** `PrivateCallRegistry` provides in-memory per-call state, peer context, timeout, transition validation, and idempotent cleanup. It is bookkeeping only; it does not start, accept, reject, or end a real call.
- **Workers and memory:** PTHREAD worker startup/shutdown is managed separately. The runtime requires an explicit pool size and starts workers only after WASM compilation and shared-memory creation. The actual bundle's required memory limits and pool sizing have not been verified.
- **Relay:** `RelayRtcTransport` is a WebRTC data-channel boundary. Mock peer-connection tests validate routing and cleanup, not WhatsApp relay negotiation or call connectivity.

## Resource directory and inspection

The default resource layout is:

```text
<host-bot-root>/assets/wasm/
  whatsapp.wasm
  loader.js
  worker-modules.js
  manifest.json (optional)
```

Resources are user-managed and remain outside the Baileys package. Baileys does not download, copy, or distribute WASM files. Use `setupVoipResources()` to create only the directory, or configure `wasm.assetsPath`, the flat `assetsPath` alias, or `ZYSBAILEYS_WASM_DIR`. Relative paths resolve from the host application's `process.cwd()`. The existing `resourcesPath` option remains a host-root compatibility alias; `wasmPath` can still override the WASM binary path.

```js
import {
  setupVoipResources,
  checkVoipResources,
  validateVoipResources,
  getVoipResourceStatus,
  makeVoipCallClient
} from '@whiskeysockets/baileys'

await setupVoipResources() // creates <bot-root>/assets/wasm only
const status = await getVoipResourceStatus({ assetsPath: './assets/wasm' })
// sock is the plugin's existing authenticated Baileys socket.
const voipClient = makeVoipCallClient(sock, {
  wasm: { assetsPath: './assets/wasm' },
  logger: (...args) => logger.info({ args }, 'VoIP')
})
```

`checkVoipResources()` reports presence, readability, missing resources, unexpected directory entries, and the effective paths it checked. `validateVoipResources()` and `getVoipResourceStatus()` use the same paths as runtime loading, including the legacy `wasmPath` override, and also check the WASM header/structure, non-empty text resources, SHA-256 values, and an optional JSON manifest. Static validation never evaluates JavaScript and never means the runtime is ready. The current runtime bootstrap requires all three files shown above, including `loader.js`; the separately supplied worker bundle is not a substitute for a verified main loader contract.

On Pterodactyl, the default resolves to `/home/container/assets/wasm` when `/home/container` is the process working directory. For a custom persistent path, set `ZYSBAILEYS_WASM_DIR` or pass `wasm.assetsPath`. Keep the existing authenticated Baileys socket and pass it to `makeVoipCallClient`; this resource manager does not create a connection or own auth state.

```text
my-bot/
├── assets/wasm/          # user-provided resources, not packaged with Baileys
├── auth_info/
├── plugins/
├── package.json
└── index.js
```

If the directory is missing, run `setupVoipResources()` or create it yourself. If required files are missing, check the returned `files` array for exact paths. A valid hash/header or readable loader script does not verify provenance, license, version compatibility, worker requirements, or successful runtime initialization. Use only resources whose source and terms you have independently verified.

`inspectWasmResources()` reads and reports each resource as available, missing, or invalid, including its SHA-256 when bytes are readable. It checks non-empty content, WebAssembly magic/version and structural validity, and UTF-8 readability of the JavaScript files. Inspection does not evaluate JavaScript. These checks do not establish provenance, licensing, loader compatibility, or support for a particular WhatsApp account/version.

`loadWasmAssets()` validates the bytes and text it returns. Missing resources are reported separately from invalid resources with the resource name and path where available. A readable JavaScript file is not proof that it is trusted. Runtime initialization evaluates the supplied scripts in a Node `vm` context; Node `vm` is not a security sandbox. Only use resources whose source and terms have been independently verified.

## Runtime lifecycle and readiness

The runtime stages are separated in diagnostics:

1. Resolve and validate the three resources.
2. Compile the WASM module and create shared memory.
3. Evaluate the supplied worker and loader scripts during explicit runtime initialization.
4. Resolve only the exact `loaderModuleName` supplied by the integration; there is no fallback list of guessed names. The PTHREAD resource module alias and worker name must also be supplied explicitly.
5. Start the configured PTHREAD pool and initialize the loader. Worker loader/resource names, worker count, and shared-memory initial/maximum pages are explicit inputs; no default names, count, or memory limits are inferred. Worker startup does not silently register no-op resource modules or retry alternate loader names.
6. Run the supplied `verifyBackend` compatibility verifier.
7. Invoke stack initialization only through the supplied `initVoipStackArgs` mapping, then wait for the ready callback.
8. Shut down audio allocation and worker/runtime resources.

The `getReadinessReport()` states are `missing-resources`, `invalid-resources`, `runtime-unavailable`, `runtime-incompatible`, and `ready`. The report can say `ready` only after resource validation, a verifier explicitly marks a production backend compatible, every capability is marked supported or unsupported, and the VoIP-ready callback arrives. A verifier scoped to a mock can exercise runtime tests but can never mark production readiness. The verifier and argument mapping are integration-supplied contracts; setting them without evidence does not make an unknown bundle compatible.

Initialization errors include the failing stage and do not silently fall back to a different loader name or `initVoipStack` signature. The runtime still contains legacy operation mappings for group/signaling methods; those WASM operation names and argument layouts are not confirmed against a supplied official bundle and must be reviewed before use.

## Backend capabilities

`VoipBackendCapabilities` composes lifecycle and signaling with optional `privateCall`, `media`, `audio`, and `groupCall` capabilities. This permits a future backend to omit unsupported features explicitly. Unknown operations must remain unsupported; do not adapt them by guessing native exports.

The current socket signaling bridge is implemented against existing Baileys primitives. Engine-level call actions and full call negotiation are not verified. In particular, no backend-neutral private-call request has been connected to a real outgoing-call operation.

## Audio boundaries

The public audio boundary describes `f32-le` frames with sample rate, channel count, and frames per chunk. Injectable interfaces are defined for capture, processing, codec, playback, and transport, with call IDs on processing/playback/transport operations and per-call resource ownership. `VoipAudioResourceRegistry` closes each call's injected resource set once, continues cleanup if one resource fails, and does not implement audio itself.

These interfaces do not supply a microphone, codec, audio device, or working playback path. The legacy `AudioCaptureDriver` copies a supplied `Float32Array` into an allocator-backed buffer; it does not capture microphone audio. Playback callback forwarding is tested only with a fixture. Capture allocation is released by driver/runtime cleanup, but multi-call audio resource ownership is not implemented in the legacy WASM runtime.

## Mock testing

Mock backends can be injected through `engineFactory` without loading WASM files. Tests cover resource validation/status, mocked loader and worker initialization/failure cleanup, signaling, private-call registry transitions, audio buffer boundaries, and relay routing. They do not require a WhatsApp session or real WASM resources and do not prove live-call interoperability.

## Future integration procedure

Before integrating separately supplied resources:

1. Confirm the resource source, license/usage terms, version, and cryptographic hashes. Do not source or extract WhatsApp Web resources through this repository.
2. Place the three files under the configured resource directory or provide the existing inline options.
3. Inspect the resource report and preserve its hashes/version with the integration notes.
4. From the supplied bundle, confirm the exact loader module name, expected worker count, shared-memory initial/maximum pages, and runtime initialization contract.
5. Implement `verifyBackend` and `initVoipStackArgs` from that verified contract. Do not infer an API from a mock fixture or function name alone.
6. Map each operation the backend actually supports. Report unsupported private/group/media features explicitly.
7. Verify signaling, PN/LID/device routing, lifecycle, worker shutdown, allocation cleanup, audio format, and relay behavior with a compatible test backend first.
8. Only then run a controlled integration test using a legitimate compatible backend and an authenticated existing socket. Do not publish a `client.call()` method until an outgoing operation and cleanup behavior are verified end to end.

## Known limitations

- The three external WASM resources are absent and their source/version/checksums are not established here.
- The default runtime cannot initialize without an explicit loader name, PTHREAD count, compatibility verifier, and stack argument mapping.
- Several legacy WASM method names and argument layouts remain unverified; successful mock tests do not validate them.
- The worker's persistent-filesystem hook does not mount durable storage and must not be treated as persistence support.
- Private-call lifecycle registry state is not yet connected to verified native call operations.
- Microphone capture, codecs, actual playback, multi-call audio, relay negotiation, and real call state semantics remain unverified or unsupported.
- No second authentication flow, dependency installation, resource download, commit, or push is part of this integration path.
