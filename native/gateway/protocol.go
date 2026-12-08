package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"strings"
	"sync"
	"time"
)

const (
	ProtocolAnthropic = "anthropic"
	ProtocolChat      = "chat"
	ProtocolResponses = "responses"
)

var allProtocols = []string{ProtocolAnthropic, ProtocolChat, ProtocolResponses}

type Endpoints struct {
	Anthropic string `json:"anthropic,omitempty"`
	Chat      string `json:"chat,omitempty"`
	Responses string `json:"responses,omitempty"`
}

func (e Endpoints) ForProtocol(protocol string) string {
	switch protocol {
	case ProtocolAnthropic:
		return strings.TrimSpace(e.Anthropic)
	case ProtocolChat:
		return strings.TrimSpace(e.Chat)
	case ProtocolResponses:
		return strings.TrimSpace(e.Responses)
	default:
		return ""
	}
}

func (e Endpoints) SupportedProtocols() []string {
	var out []string
	for _, p := range allProtocols {
		if e.ForProtocol(p) != "" {
			out = append(out, p)
		}
	}
	return out
}

// ModelSpec accepts either a plain model id string or {"id": "...", "protocols": [...]}.
type ModelSpec struct {
	ID        string   `json:"id"`
	Protocols []string `json:"protocols,omitempty"`
}

func (m *ModelSpec) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	if trimmed[0] == '"' {
		var id string
		if err := json.Unmarshal(data, &id); err != nil {
			return err
		}
		m.ID = id
		return nil
	}
	type rawModelSpec ModelSpec
	var raw rawModelSpec
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	*m = ModelSpec(raw)
	return nil
}

type ProviderConfig struct {
	ID        string            `json:"id"`
	Endpoints Endpoints         `json:"endpoints"`
	Key       string            `json:"key"`
	Auth      string            `json:"auth,omitempty"`
	Headers   map[string]string `json:"headers"`
	Local     bool              `json:"local"`
	// Optional list of models served by /v1/models without hitting upstream.
	Models []ModelSpec `json:"models,omitempty"`
}

type Source struct {
	Kind    string `json:"kind"`
	Agent   string `json:"agent,omitempty"`
	Session string `json:"session,omitempty"`
	Project string `json:"project,omitempty"`
	Key     string `json:"key,omitempty"`
}

// BlockedFlag accepts a boolean or a non-empty reason string from the host.
type BlockedFlag struct {
	Blocked bool
	Reason  string
}

func (b *BlockedFlag) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		b.Blocked = false
		b.Reason = ""
		return nil
	}
	if trimmed[0] == '"' {
		var reason string
		if err := json.Unmarshal(data, &reason); err != nil {
			return err
		}
		reason = strings.TrimSpace(reason)
		b.Blocked = reason != ""
		b.Reason = reason
		return nil
	}
	var flag bool
	if err := json.Unmarshal(data, &flag); err != nil {
		return err
	}
	b.Blocked = flag
	b.Reason = ""
	return nil
}

// ExpiryTime accepts null, 0, Unix milliseconds, Unix seconds, or an ISO-8601 timestamp/date.
type ExpiryTime struct {
	Time time.Time
}

func (e *ExpiryTime) IsSet() bool {
	return !e.Time.IsZero()
}

func (e *ExpiryTime) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		e.Time = time.Time{}
		return nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(data, &s); err != nil {
			return err
		}
		s = strings.TrimSpace(s)
		if s == "" {
			e.Time = time.Time{}
			return nil
		}
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			e.Time = t
			return nil
		}
		if t, err := time.Parse(time.RFC3339, s); err == nil {
			e.Time = t
			return nil
		}
		if t, err := time.Parse("2006-01-02", s); err == nil {
			// A date-only expiry holds through the end of that UTC day.
			e.Time = t.Add(24*time.Hour - time.Nanosecond)
			return nil
		}
		return fmt.Errorf("invalid expiry timestamp: %q", s)
	}
	var num float64
	if err := json.Unmarshal(data, &num); err != nil {
		return err
	}
	if math.IsNaN(num) || math.IsInf(num, 0) || num <= 0 {
		e.Time = time.Time{}
		return nil
	}
	// Values below 1e11 are Unix seconds; larger values are Unix milliseconds.
	if num < 1e11 {
		e.Time = time.Unix(int64(num), 0).UTC()
	} else {
		e.Time = time.UnixMilli(int64(num)).UTC()
	}
	return nil
}

type KeyConfig struct {
	ID            string      `json:"id"`
	Name          string      `json:"name"`
	Hash          string      `json:"hash"`
	Providers     []string    `json:"providers"`
	Blocked       BlockedFlag `json:"blocked"`
	BlockedReason string      `json:"blocked_reason,omitempty"`
	Reason        string      `json:"reason,omitempty"`
	Expires       ExpiryTime  `json:"expires"`
}

type ControlMessage struct {
	Type      string           `json:"type"`
	Providers []ProviderConfig `json:"providers,omitempty"`
	Token     string           `json:"token,omitempty"`
	Source    Source           `json:"source,omitempty"`
	Provider  string           `json:"provider,omitempty"`
	Keys      []KeyConfig      `json:"keys,omitempty"`
}

type ReadyEvent struct {
	Type    string `json:"type"`
	Port    int    `json:"port"`
	Version string `json:"version"`
}

type ErrorEvent struct {
	Type    string `json:"type"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

type RequestStartEvent struct {
	Type     string `json:"type"`
	ID       string `json:"id"`
	Start    int64  `json:"start"`
	Source   Source `json:"source"`
	Provider string `json:"provider"`
	Model    string `json:"model"`
}

type RequestRecord struct {
	ID          string `json:"id"`
	Start       int64  `json:"start"`
	TTFTMs      *int64 `json:"ttft_ms"`
	TotalMs     int64  `json:"total_ms"`
	Source      Source `json:"source"`
	Provider    string `json:"provider"`
	Protocol    string `json:"protocol"`
	Model       string `json:"model"`
	ServedModel string `json:"served_model,omitempty"`
	Status      int    `json:"status"`
	ErrorKind   string `json:"error_kind,omitempty"`
	ErrorText   string `json:"error_text,omitempty"`
	ResponseID  string `json:"response_id,omitempty"`
	Input       int64  `json:"input"`
	Output      int64  `json:"output"`
	CacheRead   int64  `json:"cache_read"`
	CacheWrite  int64  `json:"cache_write"`
	Reasoning   int64  `json:"reasoning"`
}

type RequestEndEvent struct {
	Type string `json:"type"`
	RequestRecord
}

type EventWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func NewEventWriter(w io.Writer) *EventWriter {
	return &EventWriter{w: w}
}

func (ew *EventWriter) Emit(v any) error {
	if ew == nil || ew.w == nil {
		return nil
	}
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	ew.mu.Lock()
	defer ew.mu.Unlock()
	_, err = ew.w.Write(b)
	return err
}

// ReadControlStream reads newline-delimited JSON control messages until EOF or a shutdown message.
func ReadControlStream(r io.Reader, state *State, events *EventWriter, onShutdown func()) error {
	br := bufio.NewReaderSize(r, 64*1024)
	for {
		line, err := readLineLimited(br, 16<<20)
		if len(line) > 0 {
			trimmed := strings.TrimSpace(string(line))
			if trimmed != "" {
				var msg ControlMessage
				if uerr := json.Unmarshal([]byte(trimmed), &msg); uerr != nil {
					_ = events.Emit(ErrorEvent{
						Type:    "error",
						Code:    "invalid_message",
						Message: fmt.Sprintf("invalid control message: %v", uerr),
					})
				} else if handleControlMessage(&msg, state, events) {
					if onShutdown != nil {
						onShutdown()
					}
					return nil
				}
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				if onShutdown != nil {
					onShutdown()
				}
				return nil
			}
			if onShutdown != nil {
				onShutdown()
			}
			return err
		}
	}
}

func handleControlMessage(msg *ControlMessage, state *State, events *EventWriter) (shutdown bool) {
	switch msg.Type {
	case "config":
		state.SetProviders(msg.Providers)
	case "session.add":
		src := msg.Source
		if src.Kind == "" {
			src.Kind = "session"
		}
		state.AddSession(msg.Token, src, msg.Provider)
	case "session.remove":
		state.RemoveSession(msg.Token)
	case "keys":
		state.SetKeys(msg.Keys)
	case "shutdown":
		return true
	default:
		_ = events.Emit(ErrorEvent{
			Type:    "error",
			Code:    "unknown_message",
			Message: fmt.Sprintf("unknown control message type: %q", msg.Type),
		})
	}
	return false
}

func readLineLimited(br *bufio.Reader, maxBytes int) ([]byte, error) {
	var out []byte
	for {
		frag, err := br.ReadSlice('\n')
		if len(out)+len(frag) > maxBytes {
			return nil, fmt.Errorf("control line exceeds %d bytes", maxBytes)
		}
		out = append(out, frag...)
		if err == bufio.ErrBufferFull {
			continue
		}
		return out, err
	}
}
