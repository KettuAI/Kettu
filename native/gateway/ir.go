package main

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"unicode/utf8"
)

// Canonical intermediate representation (IR) shared across Anthropic Messages,
// OpenAI Chat Completions, and OpenAI Responses protocol codecs.
// Aligned with Magpie's gateway IR architecture, using only the Go standard library.

type IRKind string

const (
	KindText       IRKind = "text"
	KindImage      IRKind = "image"
	KindFile       IRKind = "file"
	KindToolCall   IRKind = "tool_call"
	KindToolResult IRKind = "tool_result"
	KindThinking   IRKind = "thinking"
)

const (
	sealAnthropic = "anthropic"
	sealResponses = "responses"
)

type IRPart struct {
	Kind IRKind
	Text string

	// Image or file attachment
	MediaType string
	Data      string // base64 payload
	URL       string
	Detail    string

	// ToolCall
	ID   string
	Name string
	Args json.RawMessage // JSON object

	// ToolResult
	CallID  string
	IsError bool
	Images  []IRPart

	// Thinking
	Signature string
	Sealed    json.RawMessage
	SealedBy  string
}

func (p IRPart) sealedBy(api string) bool {
	return p.Kind == KindThinking && p.SealedBy == api && len(p.Sealed) > 0
}

type IRMessage struct {
	Role  string // "user" | "assistant" | "system" | "developer"
	Parts []IRPart
}

type IRTool struct {
	Name        string
	Description string
	Schema      json.RawMessage
	Strict      bool
	Custom      bool
}

// nsTool records how a flattened/wrapped Responses tool (custom or namespace)
// maps back to its original Responses wire item shape.
type nsTool struct {
	Namespace string
	Name      string
	Custom    bool
}

type IRFormat struct {
	Type   string // "json_object" | "json_schema"
	Name   string
	Schema json.RawMessage
	Strict *bool
}

type IRRequest struct {
	Model      string
	System     string
	Messages   []IRMessage
	Tools      []IRTool
	ToolChoice string // "" | "auto" | "none" | "required" | "name:<tool>"
	MaxTokens  int
	Temp       *float64
	TopP       *float64
	Stop       []string
	Stream     bool
	Effort     string // "" | "low" | "medium" | "high" | "xhigh" | "max"
	Thinking   bool
	ThinkOff   bool
	Budget     int
	Parallel   *bool
	CacheKey   string
	Tier       string
	Format     *IRFormat
	NamedTools map[string]nsTool
}

type IREventKind int

const (
	EvStart IREventKind = iota + 1
	EvText
	EvThinkStart
	EvThink
	EvSig
	EvSealed
	EvToolStart
	EvToolArgs
	EvUsage
	EvStop
	EvError
)

type IRUsage struct {
	Input      int64
	Output     int64
	CacheRead  int64
	CacheWrite int64
	Reasoning  int64
}

func (u IRUsage) empty() bool {
	return u.Input == 0 && u.Output == 0 && u.CacheRead == 0 && u.CacheWrite == 0 && u.Reasoning == 0
}

type IREvent struct {
	Kind     IREventKind
	MsgID    string
	Model    string
	Text     string
	ID       string // tool call id
	Name     string // tool name or seal API
	Stop     string // "stop" | "length" | "tool" | "filter"
	Usage    IRUsage
	Code     string
	Status   int
	HasFirst bool
}

type IRResult struct {
	ID    string
	Model string
	Parts []IRPart
	Stop  string
	Usage IRUsage
}

// eventCollector accumulates streamed IREvents into a canonical IRResult so
// encoders know the final stop reason and usage and non-streaming calls can
// render complete replies.
type eventCollector struct {
	id         string
	model      string
	parts      []IRPart
	stop       string
	usage      IRUsage
	openKind   IRKind
	textBuf    strings.Builder
	thinkBuf   strings.Builder
	sigBuf     strings.Builder
	toolID     string
	toolName   string
	argsBuf    strings.Builder
	hasToolUse bool
	errText    string
	errCode    string
}

func (c *eventCollector) flushOpen() {
	switch c.openKind {
	case KindText:
		if c.textBuf.Len() > 0 {
			c.parts = append(c.parts, IRPart{Kind: KindText, Text: c.textBuf.String()})
			c.textBuf.Reset()
		}
	case KindThinking:
		if c.thinkBuf.Len() > 0 || c.sigBuf.Len() > 0 {
			c.parts = append(c.parts, IRPart{
				Kind:      KindThinking,
				Text:      c.thinkBuf.String(),
				Signature: c.sigBuf.String(),
			})
			c.thinkBuf.Reset()
			c.sigBuf.Reset()
		}
	case KindToolCall:
		raw := strings.TrimSpace(c.argsBuf.String())
		if raw == "" || !json.Valid([]byte(raw)) {
			raw = "{}"
		}
		c.parts = append(c.parts, IRPart{
			Kind: KindToolCall,
			ID:   c.toolID,
			Name: c.toolName,
			Args: json.RawMessage(raw),
		})
		c.toolID, c.toolName = "", ""
		c.argsBuf.Reset()
	}
	c.openKind = ""
}

func (c *eventCollector) add(ev IREvent) {
	switch ev.Kind {
	case EvStart:
		if ev.MsgID != "" && c.id == "" {
			c.id = ev.MsgID
		}
		if ev.Model != "" {
			c.model = ev.Model
		}
		c.mergeUsage(ev.Usage)
	case EvText:
		if ev.Text == "" {
			return
		}
		if c.openKind != KindText {
			c.flushOpen()
			c.openKind = KindText
		}
		c.textBuf.WriteString(ev.Text)
	case EvThinkStart:
		c.flushOpen()
		c.openKind = KindThinking
	case EvThink:
		if ev.Text == "" {
			return
		}
		if c.openKind != KindThinking {
			c.flushOpen()
			c.openKind = KindThinking
		}
		c.thinkBuf.WriteString(ev.Text)
	case EvSig:
		if ev.Text == "" {
			return
		}
		if c.openKind != KindThinking {
			c.flushOpen()
			c.openKind = KindThinking
		}
		c.sigBuf.WriteString(ev.Text)
	case EvSealed:
		c.flushOpen()
		c.parts = append(c.parts, IRPart{
			Kind:     KindThinking,
			Sealed:   json.RawMessage(ev.Text),
			SealedBy: ev.Name,
		})
	case EvToolStart:
		c.flushOpen()
		c.openKind = KindToolCall
		c.toolID = ev.ID
		c.toolName = ev.Name
		c.hasToolUse = true
	case EvToolArgs:
		if c.openKind == KindToolCall {
			c.argsBuf.WriteString(ev.Text)
		}
	case EvUsage:
		c.mergeUsage(ev.Usage)
	case EvStop:
		if ev.Stop != "" {
			c.stop = ev.Stop
		}
	case EvError:
		c.errText = ev.Text
		c.errCode = ev.Code
	}
}

func (c *eventCollector) mergeUsage(u IRUsage) {
	if u.Input > 0 {
		c.usage.Input = u.Input
	}
	if u.Output > 0 {
		c.usage.Output = u.Output
	}
	if u.CacheRead > 0 {
		c.usage.CacheRead = u.CacheRead
	}
	if u.CacheWrite > 0 {
		c.usage.CacheWrite = u.CacheWrite
	}
	if u.Reasoning > 0 {
		c.usage.Reasoning = u.Reasoning
	}
}

func (c *eventCollector) finish() IRResult {
	c.flushOpen()
	stop := c.stop
	if c.hasToolUse && (stop == "" || stop == "stop") {
		stop = "tool"
	}
	if stop == "" {
		stop = "stop"
	}
	return IRResult{
		ID:    c.id,
		Model: c.model,
		Parts: c.parts,
		Stop:  stop,
		Usage: c.usage,
	}
}

// sseWriter writes Server-Sent Events and flushes each event immediately.
type sseWriter struct {
	w       http.ResponseWriter
	flusher http.Flusher
	err     error
}

func newSSEWriter(w http.ResponseWriter) *sseWriter {
	f, _ := w.(http.Flusher)
	return &sseWriter{w: w, flusher: f}
}

func (s *sseWriter) event(name string, payload any) {
	if s.err != nil {
		return
	}
	var data string
	switch v := payload.(type) {
	case string:
		data = v
	default:
		b, err := json.Marshal(v)
		if err != nil {
			return
		}
		data = string(b)
	}
	var sb strings.Builder
	if name != "" {
		sb.WriteString("event: ")
		sb.WriteString(name)
		sb.WriteByte('\n')
	}
	sb.WriteString("data: ")
	sb.WriteString(data)
	sb.WriteString("\n\n")
	if _, err := s.w.Write([]byte(sb.String())); err != nil {
		s.err = err
		return
	}
	if s.flusher != nil {
		s.flusher.Flush()
	}
}

func (s *sseWriter) comment(text string) {
	if s.err != nil {
		return
	}
	if _, err := s.w.Write([]byte(": " + text + "\n\n")); err != nil {
		s.err = err
		return
	}
	if s.flusher != nil {
		s.flusher.Flush()
	}
}

// --- Shared IR utility helpers ---

func newShortID() string {
	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "000000000000000000000000"
	}
	return hex.EncodeToString(b[:])
}

func effortOf(s string) string {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "minimal":
		return "low"
	case "low", "medium", "high", "xhigh", "max":
		return strings.ToLower(strings.TrimSpace(s))
	case "ultra":
		return "max"
	}
	return ""
}

func budgetOf(effort string) int {
	switch effort {
	case "low":
		return 4096
	case "medium":
		return 10000
	case "high":
		return 24000
	case "xhigh", "max":
		return 32000
	}
	return 10000
}

func effortOfBudget(n int) string {
	switch {
	case n <= 0:
		return ""
	case n <= 4096:
		return "low"
	case n <= 12000:
		return "medium"
	case n <= 24000:
		return "high"
	}
	return "xhigh"
}

var safeAnthropicIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

const anthropicEncodedPrefix = "toolu_b64_"

// anthropicOutID turns any tool call id into an Anthropic-safe [A-Za-z0-9_-]+
// identifier, encoding unsafe characters reversibly.
func anthropicOutID(id string) string {
	if id == "" {
		return "toolu_" + newShortID()
	}
	if safeAnthropicIDRe.MatchString(id) && len(id) <= 128 {
		return id
	}
	return anthropicEncodedPrefix + base64.RawURLEncoding.EncodeToString([]byte(id))
}

// anthropicInID reverses anthropicOutID when a tool_result returns from an
// Anthropic client.
func anthropicInID(id string) string {
	if rest, ok := strings.CutPrefix(id, anthropicEncodedPrefix); ok {
		if raw, err := base64.RawURLEncoding.DecodeString(rest); err == nil && utf8.Valid(raw) {
			return string(raw)
		}
	}
	return id
}

// boundCallID caps tool call ids to 64 characters for OpenAI Chat Completions
// upstreams while staying deterministic across turns.
func boundCallID(id string) string {
	if id == "" {
		return "call_" + newShortID()
	}
	if len(id) <= 64 {
		return id
	}
	return id[:64]
}

// objectSchema ensures a tool's parameter schema is a valid JSON object schema.
func objectSchema(schema json.RawMessage) json.RawMessage {
	trimmed := strings.TrimSpace(string(schema))
	if trimmed == "" || trimmed == "null" {
		return json.RawMessage(`{"type":"object","properties":{}}`)
	}
	var obj map[string]any
	if err := json.Unmarshal(schema, &obj); err != nil || obj == nil {
		return json.RawMessage(`{"type":"object","properties":{}}`)
	}
	if _, ok := obj["type"]; !ok {
		obj["type"] = "object"
	}
	if obj["type"] == "object" {
		if _, ok := obj["properties"]; !ok {
			obj["properties"] = map[string]any{}
		}
	}
	out, err := json.Marshal(obj)
	if err != nil {
		return json.RawMessage(`{"type":"object","properties":{}}`)
	}
	return out
}

// argsOf returns a JSON object RawMessage for a tool call part.
func argsOf(p IRPart) json.RawMessage {
	raw := strings.TrimSpace(string(p.Args))
	if raw == "" || raw == "null" {
		return json.RawMessage(`{}`)
	}
	if raw[0] == '{' && json.Valid([]byte(raw)) {
		return json.RawMessage(raw)
	}
	// If the model produced a JSON-encoded string of an object, unwrap it once.
	var s string
	if json.Unmarshal([]byte(raw), &s) == nil {
		s = strings.TrimSpace(s)
		if strings.HasPrefix(s, "{") && json.Valid([]byte(s)) {
			return json.RawMessage(s)
		}
	}
	return json.RawMessage(`{}`)
}

// argsString returns a JSON string representation of a tool call's arguments.
func argsString(p IRPart) string {
	raw := strings.TrimSpace(string(p.Args))
	if raw == "" || raw == "null" {
		return "{}"
	}
	if json.Valid([]byte(raw)) {
		return raw
	}
	return "{}"
}

func stringOrText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) == nil {
		var parts []string
		for _, b := range blocks {
			if b.Text != "" {
				parts = append(parts, b.Text)
			}
		}
		return strings.Join(parts, "\n")
	}
	return ""
}

func dataURL(p IRPart) string {
	if p.URL != "" {
		return p.URL
	}
	mt := p.MediaType
	if mt == "" {
		mt = "image/png"
	}
	return "data:" + mt + ";base64," + p.Data
}

func parseImageURL(u string) IRPart {
	if strings.HasPrefix(u, "data:") {
		if semi := strings.Index(u, ";base64,"); semi > 5 {
			return IRPart{
				Kind:      KindImage,
				MediaType: u[5:semi],
				Data:      u[semi+8:],
			}
		}
	}
	return IRPart{Kind: KindImage, URL: u}
}

func attachmentText(p IRPart) string {
	mt := p.MediaType
	if mt == "" {
		mt = "application/octet-stream"
	}
	if p.URL != "" {
		return fmt.Sprintf("[attachment %s: %s]", mt, p.URL)
	}
	return fmt.Sprintf("[attachment %s]", mt)
}

func joinPartsText(parts []IRPart) string {
	var sb strings.Builder
	for _, p := range parts {
		if p.Kind == KindText {
			sb.WriteString(p.Text)
		}
	}
	return sb.String()
}

// joinSplitCalls merges consecutive assistant messages when the first contains tool calls.
func joinSplitCalls(ms []IRMessage) []IRMessage {
	out := make([]IRMessage, 0, len(ms))
	for _, m := range ms {
		if n := len(out); n > 0 && m.Role == "assistant" && out[n-1].Role == "assistant" && hasToolCalls(out[n-1].Parts) {
			out[n-1].Parts = append(out[n-1].Parts, m.Parts...)
			continue
		}
		out = append(out, IRMessage{Role: m.Role, Parts: append([]IRPart(nil), m.Parts...)})
	}
	return out
}

func hasToolCalls(parts []IRPart) bool {
	for _, p := range parts {
		if p.Kind == KindToolCall {
			return true
		}
	}
	return false
}

// parseToolOutput extracts text and inline images from a tool_result or function_call_output payload.
func parseToolOutput(raw json.RawMessage) (string, []IRPart) {
	if len(raw) == 0 {
		return "", nil
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s, nil
	}
	var blocks []struct {
		Type   string `json:"type"`
		Text   string `json:"text"`
		Source *struct {
			Type      string `json:"type"`
			MediaType string `json:"media_type"`
			Data      string `json:"data"`
			URL       string `json:"url"`
		} `json:"source"`
		ImageURL json.RawMessage `json:"image_url"`
		Detail   string          `json:"detail"`
	}
	if json.Unmarshal(raw, &blocks) != nil {
		return string(raw), nil
	}
	var texts []string
	var images []IRPart
	for _, b := range blocks {
		switch b.Type {
		case "text", "input_text", "output_text":
			if b.Text != "" {
				texts = append(texts, b.Text)
			}
		case "image":
			if b.Source != nil {
				if b.Source.Data != "" {
					images = append(images, IRPart{Kind: KindImage, MediaType: b.Source.MediaType, Data: b.Source.Data})
				} else if b.Source.URL != "" {
					images = append(images, IRPart{Kind: KindImage, URL: b.Source.URL})
				}
			}
		case "input_image", "image_url":
			var u string
			detail := b.Detail
			if json.Unmarshal(b.ImageURL, &u) != nil {
				var o struct {
					URL    string `json:"url"`
					Detail string `json:"detail"`
				}
				if json.Unmarshal(b.ImageURL, &o) == nil {
					u, detail = o.URL, o.Detail
				}
			}
			if u != "" {
				im := parseImageURL(u)
				im.Detail = detail
				images = append(images, im)
			}
		default:
			if b.Text != "" {
				texts = append(texts, b.Text)
			}
		}
	}
	return strings.Join(texts, "\n"), images
}

// estimateInputTokens approximates Anthropic input token counts locally when the
// upstream provider does not expose /v1/messages/count_tokens.
func estimateInputTokens(req *IRRequest) int64 {
	if req == nil {
		return 0
	}
	var total int64
	addText := func(s string) {
		if s == "" {
			return
		}
		var ascii, nonASCII int64
		for _, r := range s {
			if r < 128 {
				ascii++
			} else {
				nonASCII++
			}
		}
		// ~4 ASCII chars per token, ~1.5 CJK/non-ASCII runes per token.
		total += (ascii+3)/4 + (nonASCII*2+2)/3
	}
	addText(req.System)
	for _, t := range req.Tools {
		addText(t.Name)
		addText(t.Description)
		addText(string(t.Schema))
		total += 12
	}
	for _, m := range req.Messages {
		total += 4
		for _, p := range m.Parts {
			switch p.Kind {
			case KindText, KindThinking:
				addText(p.Text)
			case KindToolCall:
				addText(p.Name)
				addText(string(p.Args))
				total += 10
			case KindToolResult:
				addText(p.Text)
				total += int64(len(p.Images)) * 1000
				total += 6
			case KindImage:
				total += 1000
			case KindFile:
				total += 500
			}
		}
	}
	if total < 1 {
		total = 1
	}
	return total
}
