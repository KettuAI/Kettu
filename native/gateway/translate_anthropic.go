package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
)

// Anthropic Messages (/v1/messages) parser, request builder, SSE decoder/encoder,
// and non-streaming response codec.

type aImageSource struct {
	Type      string `json:"type"`
	MediaType string `json:"media_type,omitempty"`
	Data      string `json:"data,omitempty"`
	URL       string `json:"url,omitempty"`
}

type aBlock struct {
	Type         string            `json:"type"`
	Text         string            `json:"text,omitempty"`
	Source       *aImageSource     `json:"source,omitempty"`
	ID           string            `json:"id,omitempty"`
	Name         string            `json:"name,omitempty"`
	Input        json.RawMessage   `json:"input,omitempty"`
	ToolUseID    string            `json:"tool_use_id,omitempty"`
	Content      json.RawMessage   `json:"content,omitempty"`
	IsError      bool              `json:"is_error,omitempty"`
	Thinking     string            `json:"thinking,omitempty"`
	Signature    string            `json:"signature,omitempty"`
	CacheControl map[string]string `json:"cache_control,omitempty"`
	sealed       json.RawMessage
}

func (b aBlock) MarshalJSON() ([]byte, error) {
	type plain aBlock
	if len(b.sealed) > 0 {
		return b.sealed, nil
	}
	if b.Type != "thinking" {
		return json.Marshal(plain(b))
	}
	return json.Marshal(struct {
		plain
		Thinking  string `json:"thinking"`
		Signature string `json:"signature"`
	}{plain(b), b.Thinking, b.Signature})
}

type aMessage struct {
	Role    string   `json:"role"`
	Content []aBlock `json:"content"`
}

type aRequestPayload struct {
	Model    string          `json:"model"`
	System   json.RawMessage `json:"system,omitempty"`
	Messages []struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	} `json:"messages"`
	Tools []struct {
		Type        string          `json:"type,omitempty"`
		Name        string          `json:"name"`
		Description string          `json:"description,omitempty"`
		InputSchema json.RawMessage `json:"input_schema,omitempty"`
	} `json:"tools,omitempty"`
	ToolChoice *struct {
		Type                   string `json:"type"`
		Name                   string `json:"name,omitempty"`
		DisableParallelToolUse bool   `json:"disable_parallel_tool_use,omitempty"`
	} `json:"tool_choice,omitempty"`
	MaxTokens     int      `json:"max_tokens"`
	Temperature   *float64 `json:"temperature,omitempty"`
	TopP          *float64 `json:"top_p,omitempty"`
	StopSequences []string `json:"stop_sequences,omitempty"`
	Stream        bool     `json:"stream,omitempty"`
	Thinking      *struct {
		Type         string `json:"type"`
		BudgetTokens int    `json:"budget_tokens,omitempty"`
	} `json:"thinking,omitempty"`
	OutputConfig *struct {
		Effort string `json:"effort,omitempty"`
		Format *struct {
			Type   string          `json:"type"`
			Schema json.RawMessage `json:"schema"`
		} `json:"format,omitempty"`
	} `json:"output_config,omitempty"`
	Speed string `json:"speed,omitempty"`
}

func parseAnthropicRequest(body []byte) (*IRRequest, error) {
	var a aRequestPayload
	if err := json.Unmarshal(body, &a); err != nil {
		return nil, fmt.Errorf("invalid Anthropic request: %w", err)
	}
	req := &IRRequest{
		Model:     a.Model,
		System:    stringOrText(a.System),
		MaxTokens: a.MaxTokens,
		Temp:      a.Temperature,
		TopP:      a.TopP,
		Stop:      a.StopSequences,
		Stream:    a.Stream,
	}
	if a.Speed == "fast" {
		req.Tier = "priority"
	}
	if a.Thinking != nil {
		switch strings.ToLower(strings.TrimSpace(a.Thinking.Type)) {
		case "enabled":
			req.Thinking = true
			req.Budget = a.Thinking.BudgetTokens
			if e := effortOfBudget(a.Thinking.BudgetTokens); e != "" {
				req.Effort = e
			}
		case "adaptive":
			req.Thinking = true
		case "disabled":
			req.ThinkOff = true
		}
	}
	if a.OutputConfig != nil {
		if e := effortOf(a.OutputConfig.Effort); e != "" {
			req.Effort = e
			if !req.ThinkOff {
				req.Thinking = true
			}
		}
		if a.OutputConfig.Format != nil && len(a.OutputConfig.Format.Schema) > 0 {
			req.Format = &IRFormat{
				Type:   "json_schema",
				Name:   "response",
				Schema: a.OutputConfig.Format.Schema,
			}
		}
	}

	for _, t := range a.Tools {
		// Skip Anthropic server-side built-in tools that have no input_schema (e.g. web_search_20250305).
		if t.Type != "" && t.Type != "custom" && len(t.InputSchema) == 0 {
			continue
		}
		if strings.TrimSpace(t.Name) == "" {
			continue
		}
		req.Tools = append(req.Tools, IRTool{
			Name:        t.Name,
			Description: t.Description,
			Schema:      objectSchema(t.InputSchema),
		})
	}

	if a.ToolChoice != nil {
		if a.ToolChoice.DisableParallelToolUse {
			f := false
			req.Parallel = &f
		}
		switch a.ToolChoice.Type {
		case "auto":
			req.ToolChoice = "auto"
		case "any":
			req.ToolChoice = "required"
		case "none":
			req.ToolChoice = "none"
		case "tool":
			if a.ToolChoice.Name != "" {
				req.ToolChoice = "name:" + a.ToolChoice.Name
			}
		}
	}

	for _, m := range a.Messages {
		role := m.Role
		if role != "assistant" {
			role = "user"
		}
		var parts []IRPart
		var plain string
		if json.Unmarshal(m.Content, &plain) == nil {
			if plain != "" {
				parts = append(parts, IRPart{Kind: KindText, Text: plain})
			}
		} else {
			var rawBlocks []json.RawMessage
			if json.Unmarshal(m.Content, &rawBlocks) == nil {
				for _, rb := range rawBlocks {
					var b aBlock
					if json.Unmarshal(rb, &b) != nil {
						continue
					}
					switch b.Type {
					case "text":
						if b.Text != "" {
							parts = append(parts, IRPart{Kind: KindText, Text: b.Text})
						}
					case "image":
						if b.Source != nil {
							if b.Source.Data != "" {
								parts = append(parts, IRPart{
									Kind:      KindImage,
									MediaType: b.Source.MediaType,
									Data:      b.Source.Data,
								})
							} else if b.Source.URL != "" {
								parts = append(parts, IRPart{Kind: KindImage, URL: b.Source.URL})
							}
						}
					case "document":
						if b.Source != nil {
							parts = append(parts, IRPart{
								Kind:      KindFile,
								MediaType: b.Source.MediaType,
								Data:      b.Source.Data,
								URL:       b.Source.URL,
							})
						}
					case "thinking":
						parts = append(parts, IRPart{
							Kind:      KindThinking,
							Text:      b.Thinking,
							Signature: b.Signature,
						})
					case "redacted_thinking":
						parts = append(parts, IRPart{
							Kind:     KindThinking,
							Sealed:   rb,
							SealedBy: sealAnthropic,
						})
					case "tool_use":
						parts = append(parts, IRPart{
							Kind: KindToolCall,
							ID:   anthropicInID(b.ID),
							Name: b.Name,
							Args: b.Input,
						})
					case "tool_result":
						txt, imgs := parseToolOutput(b.Content)
						parts = append(parts, IRPart{
							Kind:    KindToolResult,
							CallID:  anthropicInID(b.ToolUseID),
							Text:    txt,
							IsError: b.IsError,
							Images:  imgs,
						})
					}
				}
			}
		}
		if len(parts) > 0 {
			req.Messages = append(req.Messages, IRMessage{Role: role, Parts: parts})
		}
	}

	return req, nil
}

func aImageBlock(p IRPart) aBlock {
	if p.Data != "" {
		mt := p.MediaType
		if mt == "" {
			mt = "image/png"
		}
		return aBlock{
			Type: "image",
			Source: &aImageSource{
				Type:      "base64",
				MediaType: mt,
				Data:      p.Data,
			},
		}
	}
	return aBlock{
		Type: "image",
		Source: &aImageSource{
			Type: "url",
			URL:  p.URL,
		},
	}
}

func buildAnthropicRequest(req *IRRequest, model string) []byte {
	var msgs []aMessage
	push := func(role string, blocks []aBlock) {
		if len(blocks) == 0 {
			return
		}
		if n := len(msgs); n > 0 && msgs[n-1].Role == role {
			msgs[n-1].Content = append(msgs[n-1].Content, blocks...)
			return
		}
		msgs = append(msgs, aMessage{Role: role, Content: blocks})
	}

	sysParts := []string{}
	if strings.TrimSpace(req.System) != "" {
		sysParts = append(sysParts, req.System)
	}
	if req.Format != nil && req.Format.Type == "json_object" {
		sysParts = append(sysParts, "Respond with a valid JSON object only.")
	}

	for _, m := range joinSplitCalls(req.Messages) {
		if m.Role == "system" || m.Role == "developer" {
			if txt := strings.TrimSpace(joinPartsText(m.Parts)); txt != "" {
				if len(msgs) == 0 {
					sysParts = append(sysParts, txt)
				} else {
					push("user", []aBlock{{Type: "text", Text: txt}})
				}
			}
			continue
		}
		var results, rest []aBlock
		for _, p := range m.Parts {
			switch p.Kind {
			case KindText:
				if strings.TrimSpace(p.Text) != "" {
					rest = append(rest, aBlock{Type: "text", Text: p.Text})
				}
			case KindImage:
				rest = append(rest, aImageBlock(p))
			case KindFile:
				if p.MediaType == "application/pdf" && p.Data != "" {
					rest = append(rest, aBlock{
						Type: "document",
						Source: &aImageSource{
							Type:      "base64",
							MediaType: p.MediaType,
							Data:      p.Data,
						},
					})
				} else {
					rest = append(rest, aBlock{Type: "text", Text: attachmentText(p)})
				}
			case KindToolCall:
				rest = append(rest, aBlock{
					Type:  "tool_use",
					ID:    anthropicOutID(p.ID),
					Name:  p.Name,
					Input: argsOf(p),
				})
			case KindToolResult:
				var content json.RawMessage
				if len(p.Images) > 0 {
					var blocks []aBlock
					if strings.TrimSpace(p.Text) != "" {
						blocks = append(blocks, aBlock{Type: "text", Text: p.Text})
					}
					for _, im := range p.Images {
						blocks = append(blocks, aImageBlock(im))
					}
					content, _ = json.Marshal(blocks)
				} else {
					content, _ = json.Marshal(p.Text)
				}
				results = append(results, aBlock{
					Type:      "tool_result",
					ToolUseID: anthropicOutID(p.CallID),
					Content:   content,
					IsError:   p.IsError,
				})
			case KindThinking:
				if p.sealedBy(sealAnthropic) {
					rest = append(rest, aBlock{Type: "redacted_thinking", sealed: p.Sealed})
				} else if p.Signature != "" {
					rest = append(rest, aBlock{Type: "thinking", Thinking: p.Text, Signature: p.Signature})
				}
			}
		}
		role := m.Role
		if role != "assistant" {
			role = "user"
		}
		push(role, append(results, rest...))
	}

	msgs = pairAnthropicToolBlocks(msgs)
	if len(msgs) == 0 || msgs[0].Role != "user" {
		msgs = append([]aMessage{{Role: "user", Content: []aBlock{{Type: "text", Text: "Continue."}}}}, msgs...)
	}

	maxTokens := req.MaxTokens
	if maxTokens <= 0 {
		maxTokens = 16384
	}

	out := map[string]any{
		"model":      model,
		"messages":   msgs,
		"max_tokens": maxTokens,
		"stream":     req.Stream,
	}

	if len(sysParts) > 0 {
		out["system"] = []aBlock{{
			Type:         "text",
			Text:         strings.Join(sysParts, "\n\n"),
			CacheControl: map[string]string{"type": "ephemeral"},
		}}
	}
	if len(msgs) > 0 {
		last := &msgs[len(msgs)-1]
		for i := len(last.Content) - 1; i >= 0; i-- {
			t := last.Content[i].Type
			if t != "thinking" && t != "redacted_thinking" {
				last.Content[i].CacheControl = map[string]string{"type": "ephemeral"}
				break
			}
		}
	}

	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			entry := map[string]any{
				"name":         t.Name,
				"input_schema": objectSchema(t.Schema),
			}
			if t.Description != "" {
				entry["description"] = t.Description
			}
			tools = append(tools, entry)
		}
		out["tools"] = tools
	}

	if req.ToolChoice != "" && len(req.Tools) > 0 {
		var tc map[string]any
		switch {
		case req.ToolChoice == "auto":
			tc = map[string]any{"type": "auto"}
		case req.ToolChoice == "required":
			tc = map[string]any{"type": "any"}
		case req.ToolChoice == "none":
			tc = map[string]any{"type": "none"}
		case strings.HasPrefix(req.ToolChoice, "name:"):
			tc = map[string]any{"type": "tool", "name": strings.TrimPrefix(req.ToolChoice, "name:")}
		}
		if tc != nil {
			if req.Parallel != nil && !*req.Parallel && req.ToolChoice != "none" {
				tc["disable_parallel_tool_use"] = true
			}
			out["tool_choice"] = tc
		}
	}

	if req.Thinking && !req.ThinkOff {
		budget := req.Budget
		if budget <= 0 {
			budget = budgetOf(req.Effort)
		}
		if maxTokens <= budget {
			maxTokens = budget + 4096
			out["max_tokens"] = maxTokens
		}
		out["thinking"] = map[string]any{
			"type":          "enabled",
			"budget_tokens": budget,
		}
	} else {
		if req.Temp != nil {
			out["temperature"] = *req.Temp
		}
		if req.TopP != nil {
			out["top_p"] = *req.TopP
		}
	}

	if len(req.Stop) > 0 {
		out["stop_sequences"] = req.Stop
	}

	if req.Format != nil && req.Format.Type == "json_schema" && len(req.Format.Schema) > 0 {
		out["output_config"] = map[string]any{
			"format": map[string]any{
				"type":   "json_schema",
				"schema": req.Format.Schema,
			},
		}
	}

	b, _ := json.Marshal(out)
	return b
}

// pairAnthropicToolBlocks ensures every assistant tool_use is immediately followed
// by a matching user tool_result, and drops orphaned tool_results that Anthropic refuses.
func pairAnthropicToolBlocks(msgs []aMessage) []aMessage {
	if len(msgs) == 0 {
		return msgs
	}
	out := make([]aMessage, 0, len(msgs))
	for i := 0; i < len(msgs); i++ {
		m := msgs[i]
		if m.Role == "user" {
			// Collect tool_use IDs from the immediately preceding assistant message, if any.
			validIDs := map[string]struct{}{}
			if n := len(out); n > 0 && out[n-1].Role == "assistant" {
				for _, b := range out[n-1].Content {
					if b.Type == "tool_use" && b.ID != "" {
						validIDs[b.ID] = struct{}{}
					}
				}
			}
			var kept []aBlock
			for _, b := range m.Content {
				if b.Type == "tool_result" {
					if _, ok := validIDs[b.ToolUseID]; !ok {
						if txt := stringOrText(b.Content); txt != "" {
							kept = append(kept, aBlock{Type: "text", Text: txt})
						}
						continue
					}
				}
				kept = append(kept, b)
			}
			if len(kept) > 0 {
				if n := len(out); n > 0 && out[n-1].Role == "user" {
					out[n-1].Content = append(out[n-1].Content, kept...)
				} else {
					out = append(out, aMessage{Role: "user", Content: kept})
				}
			}
			continue
		}

		// Assistant message: ensure all its tool_use blocks are answered by the next user message.
		var callIDs []string
		for _, b := range m.Content {
			if b.Type == "tool_use" && b.ID != "" {
				callIDs = append(callIDs, b.ID)
			}
		}
		if len(m.Content) == 0 {
			continue
		}
		if n := len(out); n > 0 && out[n-1].Role == "assistant" {
			out[n-1].Content = append(out[n-1].Content, m.Content...)
		} else {
			out = append(out, m)
		}
		if len(callIDs) == 0 {
			continue
		}
		answered := map[string]struct{}{}
		if i+1 < len(msgs) && msgs[i+1].Role == "user" {
			for _, b := range msgs[i+1].Content {
				if b.Type == "tool_result" && b.ToolUseID != "" {
					answered[b.ToolUseID] = struct{}{}
				}
			}
		}
		var synthetic []aBlock
		for _, cid := range callIDs {
			if _, ok := answered[cid]; !ok {
				synthetic = append(synthetic, aBlock{
					Type:      "tool_result",
					ToolUseID: cid,
					Content:   json.RawMessage(`"Tool call interrupted."`),
					IsError:   true,
				})
			}
		}
		if len(synthetic) > 0 {
			if i+1 < len(msgs) && msgs[i+1].Role == "user" {
				msgs[i+1].Content = append(synthetic, msgs[i+1].Content...)
			} else {
				out = append(out, aMessage{Role: "user", Content: synthetic})
			}
		}
	}
	return out
}

// --- Anthropic SSE decoder ---

type anthropicSSEDecoder struct {
	inputTokens int64
	cacheRead   int64
	cacheWrite  int64
	outputToks  int64
}

func (d *anthropicSSEDecoder) decode(data string, emit func(IREvent)) {
	var ev struct {
		Type    string `json:"type"`
		Message *struct {
			ID    string          `json:"id"`
			Model string          `json:"model"`
			Usage *anthropicUsage `json:"usage"`
		} `json:"message"`
		ContentBlock json.RawMessage `json:"content_block"`
		Delta        *struct {
			Type        string `json:"type"`
			Text        string `json:"text"`
			Thinking    string `json:"thinking"`
			Signature   string `json:"signature"`
			PartialJSON string `json:"partial_json"`
			StopReason  string `json:"stop_reason"`
		} `json:"delta"`
		Usage *anthropicUsage `json:"usage"`
		Error *anthropicError `json:"error"`
	}
	if json.Unmarshal([]byte(data), &ev) != nil {
		return
	}
	switch ev.Type {
	case "message_start":
		var u IRUsage
		var id, model string
		if ev.Message != nil {
			id = ev.Message.ID
			model = ev.Message.Model
			if ev.Message.Usage != nil {
				d.applyUsage(ev.Message.Usage)
				u = d.currentUsage()
			}
		}
		emit(IREvent{Kind: EvStart, MsgID: id, Model: model, Usage: u})
	case "content_block_start":
		var cb struct {
			Type  string          `json:"type"`
			ID    string          `json:"id"`
			Name  string          `json:"name"`
			Input json.RawMessage `json:"input"`
		}
		if json.Unmarshal(ev.ContentBlock, &cb) != nil {
			return
		}
		switch cb.Type {
		case "thinking":
			emit(IREvent{Kind: EvThinkStart})
		case "redacted_thinking":
			emit(IREvent{Kind: EvSealed, Name: sealAnthropic, Text: string(ev.ContentBlock)})
		case "tool_use":
			emit(IREvent{Kind: EvToolStart, ID: anthropicInID(cb.ID), Name: cb.Name, HasFirst: true})
			trimmed := strings.TrimSpace(string(cb.Input))
			if trimmed != "" && trimmed != "{}" && trimmed != "null" {
				emit(IREvent{Kind: EvToolArgs, Text: trimmed})
			}
		}
	case "content_block_delta":
		if ev.Delta == nil {
			return
		}
		switch ev.Delta.Type {
		case "text_delta":
			if ev.Delta.Text != "" {
				emit(IREvent{Kind: EvText, Text: ev.Delta.Text, HasFirst: true})
			}
		case "thinking_delta":
			if ev.Delta.Thinking != "" {
				emit(IREvent{Kind: EvThink, Text: ev.Delta.Thinking, HasFirst: true})
			}
		case "signature_delta":
			if ev.Delta.Signature != "" {
				emit(IREvent{Kind: EvSig, Text: ev.Delta.Signature})
			}
		case "input_json_delta":
			if ev.Delta.PartialJSON != "" {
				emit(IREvent{Kind: EvToolArgs, Text: ev.Delta.PartialJSON, HasFirst: true})
			}
		}
	case "message_delta":
		if ev.Usage != nil {
			d.applyUsage(ev.Usage)
			emit(IREvent{Kind: EvUsage, Usage: d.currentUsage()})
		}
		if ev.Delta != nil && ev.Delta.StopReason != "" {
			emit(IREvent{Kind: EvStop, Stop: stopFromAnthropic(ev.Delta.StopReason)})
		}
	case "error":
		msg := string(data)
		code := "api_error"
		if ev.Error != nil {
			if ev.Error.Message != "" {
				msg = ev.Error.Message
			}
			if ev.Error.Type != "" {
				code = ev.Error.Type
			}
		}
		emit(IREvent{Kind: EvError, Code: code, Text: msg})
	}
}

func (d *anthropicSSEDecoder) applyUsage(u *anthropicUsage) {
	if u == nil {
		return
	}
	if u.InputTokens != nil {
		d.inputTokens = nonNeg(*u.InputTokens)
	}
	if u.OutputTokens != nil {
		d.outputToks = nonNeg(*u.OutputTokens)
	}
	if u.CacheReadInputTokens != nil {
		d.cacheRead = nonNeg(*u.CacheReadInputTokens)
	}
	if u.CacheCreationInputTokens != nil {
		d.cacheWrite = nonNeg(*u.CacheCreationInputTokens)
	}
}

func (d *anthropicSSEDecoder) currentUsage() IRUsage {
	return IRUsage{
		Input:      d.inputTokens,
		Output:     d.outputToks,
		CacheRead:  d.cacheRead,
		CacheWrite: d.cacheWrite,
	}
}

func decodeAnthropicResponse(body []byte) (IRResult, error) {
	var resp struct {
		ID         string            `json:"id"`
		Model      string            `json:"model"`
		Content    []json.RawMessage `json:"content"`
		StopReason string            `json:"stop_reason"`
		Usage      *anthropicUsage   `json:"usage"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return IRResult{}, err
	}
	res := IRResult{
		ID:    resp.ID,
		Model: resp.Model,
		Stop:  stopFromAnthropic(resp.StopReason),
	}
	if resp.Usage != nil {
		var dec anthropicSSEDecoder
		dec.applyUsage(resp.Usage)
		res.Usage = dec.currentUsage()
	}
	for _, rb := range resp.Content {
		var b aBlock
		if json.Unmarshal(rb, &b) != nil {
			continue
		}
		switch b.Type {
		case "text":
			res.Parts = append(res.Parts, IRPart{Kind: KindText, Text: b.Text})
		case "thinking":
			res.Parts = append(res.Parts, IRPart{Kind: KindThinking, Text: b.Thinking, Signature: b.Signature})
		case "redacted_thinking":
			res.Parts = append(res.Parts, IRPart{Kind: KindThinking, Sealed: rb, SealedBy: sealAnthropic})
		case "tool_use":
			res.Parts = append(res.Parts, IRPart{
				Kind: KindToolCall,
				ID:   anthropicInID(b.ID),
				Name: b.Name,
				Args: b.Input,
			})
		}
	}
	return res, nil
}

func stopFromAnthropic(s string) string {
	switch s {
	case "max_tokens":
		return "length"
	case "tool_use":
		return "tool"
	case "refusal":
		return "filter"
	default:
		return "stop"
	}
}

func stopToAnthropic(s string) string {
	switch s {
	case "length":
		return "max_tokens"
	case "tool":
		return "tool_use"
	case "filter":
		return "refusal"
	default:
		return "end_turn"
	}
}

func anthropicMsgID(id string) string {
	if id == "" {
		return "msg_" + newShortID()
	}
	if strings.HasPrefix(id, "msg_") {
		return id
	}
	return "msg_" + id
}

func (u IRUsage) anthropicMap() map[string]any {
	out := map[string]any{
		"input_tokens":  u.Input,
		"output_tokens": u.Output + u.Reasoning,
	}
	if u.CacheRead > 0 {
		out["cache_read_input_tokens"] = u.CacheRead
	}
	if u.CacheWrite > 0 {
		out["cache_creation_input_tokens"] = u.CacheWrite
	}
	return out
}

// --- Anthropic SSE encoder ---

type anthropicSSEEncoder struct {
	w       *sseWriter
	model   string
	id      string
	started bool
	index   int
	open    IRKind
	args    bool
	fresh   bool
	pinged  time.Time
	col     eventCollector
}

func newAnthropicSSEEncoder(w *sseWriter, model string) *anthropicSSEEncoder {
	return &anthropicSSEEncoder{w: w, model: model}
}

func (e *anthropicSSEEncoder) start(ev IREvent) {
	if e.started {
		return
	}
	e.started = true
	e.id = anthropicMsgID(ev.MsgID)
	model := ev.Model
	if model == "" {
		model = e.model
	}
	e.model = model
	e.w.event("message_start", map[string]any{
		"type": "message_start",
		"message": map[string]any{
			"id":            e.id,
			"type":          "message",
			"role":          "assistant",
			"model":         model,
			"content":       []any{},
			"stop_reason":   nil,
			"stop_sequence": nil,
			"usage":         ev.Usage.anthropicMap(),
		},
	})
}

func (e *anthropicSSEEncoder) closeBlock() {
	if e.open == "" {
		return
	}
	if e.open == KindToolCall && !e.args {
		e.w.event("content_block_delta", map[string]any{
			"type":  "content_block_delta",
			"index": e.index,
			"delta": map[string]any{"type": "input_json_delta", "partial_json": "{}"},
		})
	}
	e.w.event("content_block_stop", map[string]any{
		"type":  "content_block_stop",
		"index": e.index,
	})
	e.index++
	e.open = ""
	e.args = false
}

func (e *anthropicSSEEncoder) openBlock(k IRKind, block map[string]any) {
	if e.open == k && k != KindToolCall {
		return
	}
	e.closeBlock()
	e.args = false
	e.fresh = false
	switch k {
	case KindText:
		block["type"] = "text"
	case KindThinking:
		block["type"] = "thinking"
	case KindToolCall:
		block["type"] = "tool_use"
	}
	e.w.event("content_block_start", map[string]any{
		"type":          "content_block_start",
		"index":         e.index,
		"content_block": block,
	})
	e.open = k
}

func (e *anthropicSSEEncoder) ensureThinking() {
	if e.fresh {
		e.closeBlock()
		e.fresh = false
	}
	e.openBlock(KindThinking, map[string]any{"thinking": "", "signature": ""})
}

func (e *anthropicSSEEncoder) delta(d map[string]any) {
	e.w.event("content_block_delta", map[string]any{
		"type":  "content_block_delta",
		"index": e.index,
		"delta": d,
	})
}

func (e *anthropicSSEEncoder) event(ev IREvent) {
	if ev.Kind != EvStart && !e.started {
		e.start(IREvent{})
	}
	switch ev.Kind {
	case EvStart:
		e.start(ev)
	case EvText:
		if ev.Text == "" {
			return
		}
		e.openBlock(KindText, map[string]any{"text": ""})
		e.delta(map[string]any{"type": "text_delta", "text": ev.Text})
	case EvThinkStart:
		e.fresh = true
		e.col.add(ev)
		return
	case EvThink:
		if ev.Text == "" {
			return
		}
		e.ensureThinking()
		e.delta(map[string]any{"type": "thinking_delta", "thinking": ev.Text})
	case EvSig:
		if ev.Text == "" {
			return
		}
		if e.open == KindThinking || e.fresh {
			e.ensureThinking()
			e.delta(map[string]any{"type": "signature_delta", "signature": ev.Text})
		}
	case EvSealed:
		if ev.Name == sealAnthropic {
			e.closeBlock()
			e.fresh = false
			e.w.event("content_block_start", map[string]any{
				"type":          "content_block_start",
				"index":         e.index,
				"content_block": json.RawMessage(ev.Text),
			})
			e.w.event("content_block_stop", map[string]any{
				"type":  "content_block_stop",
				"index": e.index,
			})
			e.index++
		}
	case EvToolStart:
		e.openBlock(KindToolCall, map[string]any{
			"id":    anthropicOutID(ev.ID),
			"name":  ev.Name,
			"input": map[string]any{},
		})
	case EvToolArgs:
		if e.open == KindToolCall && ev.Text != "" {
			e.args = true
			e.delta(map[string]any{"type": "input_json_delta", "partial_json": ev.Text})
		}
	case EvError:
		e.closeBlock()
		typ := "api_error"
		if ev.Status == http.StatusRequestEntityTooLarge {
			typ = "request_too_large"
		}
		errObj := map[string]any{"type": typ, "message": ev.Text}
		if ev.Code != "" {
			errObj["code"] = ev.Code
		}
		e.w.event("error", map[string]any{"type": "error", "error": errObj})
	}
	e.col.add(ev)
}

func (e *anthropicSSEEncoder) finish() IRResult {
	if !e.started {
		e.start(IREvent{})
	}
	e.closeBlock()
	res := e.col.finish()
	e.w.event("message_delta", map[string]any{
		"type": "message_delta",
		"delta": map[string]any{
			"stop_reason":   stopToAnthropic(res.Stop),
			"stop_sequence": nil,
		},
		"usage": res.Usage.anthropicMap(),
	})
	e.w.event("message_stop", map[string]any{"type": "message_stop"})
	return res
}

func renderAnthropicResponse(res IRResult, model string) []byte {
	content := make([]any, 0, len(res.Parts))
	for _, p := range res.Parts {
		switch p.Kind {
		case KindText:
			content = append(content, map[string]any{"type": "text", "text": p.Text})
		case KindThinking:
			if p.sealedBy(sealAnthropic) {
				content = append(content, p.Sealed)
			} else if p.Text != "" || p.Signature != "" {
				content = append(content, map[string]any{
					"type":      "thinking",
					"thinking":  p.Text,
					"signature": p.Signature,
				})
			}
		case KindToolCall:
			content = append(content, map[string]any{
				"type":  "tool_use",
				"id":    anthropicOutID(p.ID),
				"name":  p.Name,
				"input": argsOf(p),
			})
		}
	}
	if res.Model != "" {
		model = res.Model
	}
	reply := map[string]any{
		"id":            anthropicMsgID(res.ID),
		"type":          "message",
		"role":          "assistant",
		"model":         model,
		"content":       content,
		"stop_reason":   stopToAnthropic(res.Stop),
		"stop_sequence": nil,
		"usage":         res.Usage.anthropicMap(),
	}
	b, _ := json.Marshal(reply)
	return b
}
