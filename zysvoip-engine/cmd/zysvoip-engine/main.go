package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/Kamzy-yaw/zys-baileys/zysvoip-engine/internal/ipc"
	"github.com/Kamzy-yaw/zys-baileys/zysvoip-engine/internal/media"
	"github.com/Kamzy-yaw/zys-baileys/zysvoip-engine/internal/session"
)

type helloPayload struct {
	ProtocolVersion      int      `json:"protocolVersion"`
	Client               string   `json:"client"`
	ClientVersion        string   `json:"clientVersion"`
	RequiredCapabilities []string `json:"requiredCapabilities"`
}

type errorPayload struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func main() {
	if err := run(os.Stdin, os.Stdout); err != nil && !errors.Is(err, io.EOF) {
		fmt.Fprintln(os.Stderr, "zysvoip-engine:", err)
		os.Exit(1)
	}
}

func run(input io.Reader, output io.Writer) (runErr error) {
	first, err := ipc.ReadFrame(input)
	if err != nil {
		return err
	}

	if first.Type != ipc.Hello || first.RequestID == 0 || first.SessionID != 0 {
		return errors.New("first IPC frame must be a process-level HELLO request")
	}

	var hello helloPayload
	if err := json.Unmarshal(first.Payload, &hello); err != nil {
		return errors.New("HELLO payload must be a valid JSON object")
	}

	if hello.ProtocolVersion != int(ipc.Version) {
		return writeError(output, first.RequestID, 0, 1002, "unsupported protocol version")
	}

	for _, capability := range hello.RequiredCapabilities {
		if capability != "ipc.v1" {
			return writeError(output, first.RequestID, 0, 2001,
				"required capability is not available: "+capability)
		}
	}

	ack := map[string]any{
		"protocolVersion": 1,
		"engineVersion":   "0.1.0-dev",
		"capabilities":    []string{"ipc.v1", "control.json"},
		"maxPayloads": map[string]int{
			"control": ipc.MaxControlBytes,
			"audio":   ipc.MaxAudioBytes,
			"binary":  ipc.MaxControlBytes,
		},
	}

	if err := writeJSON(output, ipc.Frame{
		Version:   ipc.Version,
		Type:      ipc.HelloAck,
		RequestID: first.RequestID,
	}, ack); err != nil {
		return err
	}

	sessions := session.NewManager()
	registry := newSessionRegistry()

	defer func() {
		if err := sessions.StopAll(); err != nil && runErr == nil {
			runErr = fmt.Errorf("session cleanup failed: %w", err)
		}
	}()

	for {
		frame, readErr := ipc.ReadFrame(input)
		if readErr != nil {
			return readErr
		}

		if frame.RequestID == 0 &&
			frame.Type != ipc.EngineEvent &&
			frame.Type != ipc.AudioIn {
			return errors.New("command frames must have a non-zero request ID")
		}

		if frame.Type == ipc.AudioIn && frame.RequestID != 0 {
			return errors.New("AUDIO_IN must have a zero request ID")
		}

		switch frame.Type {

		case ipc.AudioIn:
			if frame.SessionID == 0 {
				if err := writeAudioEvent(output, 1001, 0,
					"AUDIO_IN requires a non-zero session ID"); err != nil {
					return err
				}
				continue
			}

			audioFrame, err := ipc.ParseAudioPayload(frame.Payload)
			if err != nil {
				if writeErr := writeAudioEvent(output, 1001, frame.SessionID,
					"invalid AUDIO_IN payload"); writeErr != nil {
					return writeErr
				}
				continue
			}

			runtime, exists := registry.Get(frame.SessionID)
			if !exists {
				if err := writeAudioEvent(output, 3001, frame.SessionID,
					"media session not found"); err != nil {
					return err
				}
				continue
			}

			_, err = runtime.media.ProcessAudioInQueued(
				audioFrame.Sequence,
				audioFrame.PCM,
			)
			if err != nil {
				if writeErr := writeAudioEvent(output, 3002, frame.SessionID,
					err.Error()); writeErr != nil {
					return writeErr
				}
				continue
			}

		case ipc.Ping:
			if frame.SessionID != 0 {
				if err := writeError(output, frame.RequestID, 0, 1001,
					"PING must use session ID zero"); err != nil {
					return err
				}
				continue
			}

			if err := validateJSONObject(frame.Payload); err != nil {
				if writeErr := writeError(output, frame.RequestID, 0, 1001,
					"PING payload must be a JSON object"); writeErr != nil {
					return writeErr
				}
				continue
			}

			if err := writeJSON(output, ipc.Frame{
				Version:   ipc.Version,
				Type:      ipc.Pong,
				RequestID: frame.RequestID,
			}, map[string]any{"ok": true}); err != nil {
				return err
			}

		case ipc.Shutdown:
			if frame.SessionID != 0 {
				if err := writeError(output, frame.RequestID, 0, 1001,
					"SHUTDOWN must use session ID zero"); err != nil {
					return err
				}
				continue
			}

			if err := sessions.StopAll(); err != nil {
				return fmt.Errorf("shutdown cleanup failed: %w", err)
			}

			return nil

		case ipc.SessionStart:
			if frame.SessionID == 0 {
				if err := writeError(output, frame.RequestID, 0, 1001,
					"session commands require a non-zero session ID"); err != nil {
					return err
				}
				continue
			}

			if err := validateJSONObject(frame.Payload); err != nil {
				if writeErr := writeError(output, frame.RequestID, frame.SessionID,
					1001, "SESSION_START payload must be a JSON object"); writeErr != nil {
					return writeErr
				}
				continue
			}

			runtime, err := newSessionRuntime(&ipcAudioSink{
				output:    output,
				sessionID: frame.SessionID,
			})
			if err != nil {
				if writeErr := writeError(output, frame.RequestID,
					frame.SessionID, 3002, err.Error()); writeErr != nil {
					return writeErr
				}
				continue
			}

			cleanup := func() error {
				registry.DeleteIfSame(frame.SessionID, runtime)
				return runtime.Close()
			}

			if err := sessions.StartWithCleanup(frame.SessionID, cleanup); err != nil {
				_ = runtime.Close()

				if errors.Is(err, session.ErrAlreadyExists) {
					if writeErr := writeError(output, frame.RequestID,
						frame.SessionID, 2002, "session ID already exists"); writeErr != nil {
						return writeErr
					}
					continue
				}

				if writeErr := writeError(output, frame.RequestID,
					frame.SessionID, 1001, err.Error()); writeErr != nil {
					return writeErr
				}
				continue
			}

			// Register hanya setelah Session Manager menerima session.
			registry.Add(frame.SessionID, runtime)

			if err := writeJSON(output, ipc.Frame{
				Version:   ipc.Version,
				Type:      ipc.SessionReady,
				RequestID: frame.RequestID,
				SessionID: frame.SessionID,
			}, map[string]any{
				"state":          "codec_ready",
				"sessionCreated": true,
				"codecReady":     true,
				"transportReady": false,
				"mediaFlowing":   false,
				"mediaActive":    false,
				"pcmFormat": map[string]any{
					"sampleRateHz":      media.AudioSampleRate,
					"channels":          media.AudioChannels,
					"sampleFormat":      "float32-normalized",
					"frameDurationMs":   media.AudioFrameMS,
					"samplesPerChannel": media.AudioFrameSize,
				},
			}); err != nil {
				return err
			}

		case ipc.SessionUpdate:
			if frame.SessionID == 0 {
				if err := writeError(output, frame.RequestID, 0, 1001,
					"session commands require a non-zero session ID"); err != nil {
					return err
				}
				continue
			}

			if err := validateJSONObject(frame.Payload); err != nil {
				if writeErr := writeError(output, frame.RequestID,
					frame.SessionID, 1001,
					"SESSION_UPDATE payload must be a JSON object"); writeErr != nil {
					return writeErr
				}
				continue
			}

			var update struct {
				Action string `json:"action"`
			}
			_ = json.Unmarshal(frame.Payload, &update)
			if update.Action == "skip" {
				runtime, exists := registry.Get(frame.SessionID)
				if !exists {
					if writeErr := writeError(output, frame.RequestID, frame.SessionID,
						3001, "session not found"); writeErr != nil {
						return writeErr
					}
					continue
				}
				if err := runtime.media.Skip(); err != nil {
					if writeErr := writeError(output, frame.RequestID, frame.SessionID,
						3002, err.Error()); writeErr != nil {
						return writeErr
					}
					continue
				}
			}

			if err := sessions.Update(frame.SessionID); err != nil {
				if writeErr := writeSessionError(output, frame, err); writeErr != nil {
					return writeErr
				}
				continue
			}

			if err := writeJSON(output, ipc.Frame{
				Version:   ipc.Version,
				Type:      ipc.SessionUpdate,
				RequestID: frame.RequestID,
				SessionID: frame.SessionID,
			}, map[string]any{
				"ok":             true,
				"state":          "codec_ready",
				"sessionCreated": true,
				"codecReady":     true,
				"transportReady": false,
				"mediaFlowing":   false,
				"mediaActive":    false,
			}); err != nil {
				return err
			}

		case ipc.SessionStop:
			if frame.SessionID == 0 {
				if err := writeError(output, frame.RequestID, 0, 1001,
					"session commands require a non-zero session ID"); err != nil {
					return err
				}
				continue
			}

			if err := validateJSONObject(frame.Payload); err != nil {
				if writeErr := writeError(output, frame.RequestID,
					frame.SessionID, 1001,
					"SESSION_STOP payload must be a JSON object"); writeErr != nil {
					return writeErr
				}
				continue
			}

			if err := sessions.Stop(frame.SessionID); err != nil {
				if writeErr := writeSessionError(output, frame, err); writeErr != nil {
					return writeErr
				}
				continue
			}

			if err := writeJSON(output, ipc.Frame{
				Version:   ipc.Version,
				Type:      ipc.SessionStopped,
				RequestID: frame.RequestID,
				SessionID: frame.SessionID,
			}, map[string]any{
				"ok":    true,
				"state": "stopped",
			}); err != nil {
				return err
			}

		case ipc.SessionMute:
			if frame.SessionID == 0 {
				if err := writeError(output, frame.RequestID, 0, 1001,
					"session commands require a non-zero session ID"); err != nil {
					return err
				}
				continue
			}

			var payload struct {
				Muted bool `json:"muted"`
			}
			if err := json.Unmarshal(frame.Payload, &payload); err != nil {
				if writeErr := writeError(output, frame.RequestID, frame.SessionID,
					1001, "SESSION_MUTE payload must be a JSON object"); writeErr != nil {
					return writeErr
				}
				continue
			}

			runtime, exists := registry.Get(frame.SessionID)
			if !exists {
				if writeErr := writeError(output, frame.RequestID, frame.SessionID,
					3001, "session not found"); writeErr != nil {
					return writeErr
				}
				continue
			}

			var controlErr error
			if payload.Muted {
				controlErr = runtime.media.Pause()
			} else {
				controlErr = runtime.media.Resume()
			}
			if controlErr != nil {
				if writeErr := writeError(output, frame.RequestID, frame.SessionID,
					3002, controlErr.Error()); writeErr != nil {
					return writeErr
				}
				continue
			}

			if err := writeJSON(output, ipc.Frame{
				Version:   ipc.Version,
				Type:      ipc.SessionMute,
				RequestID: frame.RequestID,
				SessionID: frame.SessionID,
			}, map[string]any{
				"ok":    true,
				"muted": payload.Muted,
			}); err != nil {
				return err
			}

		case ipc.Hello:
			if err := writeError(output, frame.RequestID, 0, 1001,
				"HELLO may only be sent once per process"); err != nil {
				return err
			}

		default:
			if err := writeError(output, frame.RequestID,
				frame.SessionID, 1001,
				fmt.Sprintf("message type %d is not accepted from the client", frame.Type)); err != nil {
				return err
			}

		}

	}
}

func validateJSONObject(payload []byte) error {
	var value map[string]any

	if err := json.Unmarshal(payload, &value); err != nil {
		return err
	}

	if value == nil {
		return errors.New("payload must be a JSON object")
	}

	return nil
}

func writeSessionError(output io.Writer, frame ipc.Frame, err error) error {
	switch {
	case errors.Is(err, session.ErrNotFound):
		return writeError(output, frame.RequestID, frame.SessionID,
			3001, "session not found")

	case errors.Is(err, session.ErrNotActive):
		return writeError(output, frame.RequestID, frame.SessionID,
			3002, "session is not active")

	default:
		return writeError(output, frame.RequestID, frame.SessionID,
			3000, err.Error())
	}
}

func writeJSON(output io.Writer, frame ipc.Frame, value any) error {
	payload, err := json.Marshal(value)
	if err != nil {
		return err
	}

	frame.Payload = payload
	return ipc.WriteFrame(output, frame)
}

func writeError(output io.Writer, requestID uint32, sessionID uint32,
	code int, message string) error {
	return writeJSON(output, ipc.Frame{
		Version:   ipc.Version,
		Type:      ipc.Error,
		RequestID: requestID,
		SessionID: sessionID,
	}, errorPayload{
		Code:    code,
		Message: message,
	})
}

func writeAudioEvent(
	output io.Writer,
	code int,
	sessionID uint32,
	message string,
) error {
	return writeJSON(output, ipc.Frame{
		Version:   ipc.Version,
		Type:      ipc.EngineEvent,
		RequestID: 0,
		SessionID: sessionID,
	}, map[string]any{
		"event":   "audio_error",
		"code":    code,
		"message": message,
	})
}
