# ZysVoIP media engine (development scaffold)

This directory contains the Go subprocess for ZysVoIP. It is deliberately independent of WhatsApp signaling and does not open a WhatsApp connection.

## Current milestone

Private WhatsApp calls are the only supported call scope. The Go engine provides PCM
validation, MLow encoding, bounded queues, pause/resume/skip controls, IPC output,
and session cleanup for private-call media sessions.

Group-call media transport is deferred. The group-call implementation in
experimental WhatsApp protocol stacks is not used or claimed by this engine.
Video and screen sharing are deferred.

## Build

```sh
go test ./...
go build -o dist/zysvoip-engine ./cmd/zysvoip-engine
```

The current scaffold implements IPC v1 framing, the HELLO/HELLO_ACK handshake, PING/PONG, and graceful SHUTDOWN. Session commands return `ENGINE_NOT_READY` (2001) until the media pipeline is integrated. It does not claim that WhatsApp relay connectivity or audio calls work yet.

## IPC v1 wire format

All messages use a 20-byte header followed by the payload:

| Offset | Size | Field | Encoding |
|---:|---:|---|---|
| 0 | 4 | Magic `ZVIO` | ASCII |
| 4 | 1 | Protocol version | `uint8`, currently 1 |
| 5 | 1 | Message type | `uint8` |
| 6 | 2 | Flags | big-endian `uint16`, must be zero in v1 |
| 8 | 4 | Request ID | big-endian `uint32` |
| 12 | 4 | Session ID | big-endian `uint32` |
| 16 | 4 | Payload length | big-endian `uint32` |

Control payloads are UTF-8 JSON objects. Binary secrets added to a control schema must use Base64 fields with explicit names and strict decoding; they must never be logged or persisted by the engine. Audio payloads are binary: a little-endian `uint32` sequence number followed by 960 little-endian Float32 samples (mono, 16 kHz, 60 ms), for 3,844 bytes total.

Control payloads are limited to 1 MiB. Audio payloads are limited to 8 KiB and must be exactly 3,844 bytes in v1. Unknown message types, non-zero reserved flags, unsupported versions, and oversized frames are rejected.

Request IDs are non-zero for commands and correlated responses. Unsolicited engine events use request ID zero. Session ID zero is reserved for process-level messages. The Node process manager owns request correlation and the TypeScript call lifecycle; this Go process must not own WhatsApp call signaling.
