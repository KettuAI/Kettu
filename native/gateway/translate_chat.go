package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
)

// OpenAI Chat Completions (/v1/chat/completions) parser, request builder,
// SSE decoder/encoder, and non-streaming response codec.

type cToolCall struct {
	Index    *int   `json:"index,omitempty"`
	ID       string `json:"id,omitempty"`
	Type     string `json:"type,omitempty"`
	Function struct {
		Name      string `json:"name,omitempty"`
		Arguments string `json:"arguments,omitempty"`
	} `json:"function"`
}

type cRequestPayload struct {
	Model    string `json:"model"`
	Messages []struct {
		Role             string          `json:"role"`
		Content          json.RawMessage `json:"content"`
		ReasoningContent json.RawMessage `json:"reasoning_content,omitempty"`
		Reasoning        json.RawMessage `json:"reasoning,omitempty"`
		ReasoningText    json.RawMessage `json:"reasoning_text,omitempty"`
		ToolCalls        []cToolCall     `json:"tool_calls,omitempty"`
		ToolCallID       string          `json:"tool_call_id,omitempty"`
		Name             string          `json:"name,omitempty"`
	} `json:"messages"`
	Tools []struct {
		Type     string `json:"type"`
		Function struct {
			Name        string          `json:"name"`
			Description string          `json:"description,omitempty"`
			Parameters  json.RawMessage `json:"parameters,omitempty"`
			Strict      *bool           `json:"strict,omitempty"`
		} `json:"function"`
	} `json:"tools,omitempty"`
	ToolChoice          json.RawMessage `json:"tool_choice,omitempty"`
	MaxTokens           int             `json:"max_tokens,omitempty"`
	MaxCompletionTokens int             `json:"max_completion_tokens,omitempty"`
	Temperature         *float64        `json:"temperature,omitempty"`
	TopP                *float64        `json:"top_p,omitempty"`
	Stop                json.RawMessage `json:"stop,omitempty"`
	Stream              bool            `json:"stream,omitempty"`
	ReasoningEffort     string          `json:"reasoning_effort,omitempty"`
	Reasoning           json.RawMessage `json:"reasoning,omitempty"`
	OutputConfig        json.RawMessage `json:"output_config,omitempty"`
	Thinking            json.RawMessage `json:"thinking,omitempty"`
	ParallelToolCalls   *bool           `json:"parallel_tool_calls,omitempty"`
	ServiceTier         string          `json:"service_tier,omitempty"`
	PromptCacheKey      string          `json:"prompt_cache_key,omitempty"`
	ResponseFormat      json.RawMessage `json:"response_format,omitempty"`
}

func extractChatEffort(c *cRequestPayload) string {
	if e := effortOf(c.ReasoningEffort); e != "" {
		return e
	}
	var obj struct {
		Effort string `json:"effort"`
	}
	for _, raw := range []json.RawMessage{c.Reasoning, c.OutputConfig} {
		if len(raw) > 0 && json.Unmarshal(raw, &obj) == nil {
			if e := effortOf(obj.Effort); e != "" {
				return e
			}
		}
	}
	var th struct {
		Type   string `json:"type"`
		Budget int    `json:"budget_tokens"`
	}
	if len(c.Thinking) > 0 && json.Unmarshal(c.Thinking, &th) == nil && th.Type == "enabled" {
		return effortOfBudget(th.Budget)
	}
	return ""
}

func parseOpenAIResponseFormat(raw json.RawMessage) *IRFormat {
	if len(raw) == 0 {
		return nil
	}
	var f struct {
		Type       string `json:"type"`
		JSONSchema *struct {
			Name   string          `json:"name"`
			Schema json.RawMessage `json:"schema"`
			Strict *bool           `json:"strict,omitempty"`
		} `json:"json_schema,omitempty"`
	}
	if json.Unmarshal(raw, &f) != nil {
		return nil
	}
	switch f.Type {
	case "json_object":
		return &IRFormat{Type: "json_object"}
	case "json_schema":
		if f.JSONSchema != nil && len(f.JSONSchema.Schema) > 0 {
			name := f.JSONSchema.Name
			if name == "" {
				name = "response"
			}
			return &IRFormat{
				Type:   "json_schema",
				Name:   name,
				Schema: f.JSONSchema.Schema,
				Strict: f.JSONSchema.Strict,
			}
		}
	}
	return nil
}

func parseChatContentParts(raw json.RawMessage) []IRPart {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		if s == "" {
			return nil
		}
		return []IRPart{{Kind: KindText, Text: s}}
	}
	var blocks []struct {
		Type     string          `json:"type"`
		Text     string          `json:"text"`
		ImageURL json.RawMessage `json:"image_url"`
		File     *struct {
			FileData string `json:"file_data"`
			Filename string `json:"filename"`
		} `json:"file"`
	}
	if json.Unmarshal(raw, &blocks) != nil {
		return nil
	}
	var parts []IRPart
	for _, b := range blocks {
		switch b.Type {
		case "text", "input_text", "output_text":
			if b.Text != "" {
				parts = append(parts, IRPart{Kind: KindText, Text: b.Text})
			}
		case "image_url":
			var u, detail string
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
				parts = append(parts, im)
			}
		case "file":
			if b.File != nil && b.File.FileData != "" {
				mt := "application/pdf"
				data := b.File.FileData
				if strings.HasPrefix(data, "data:") {
					if semi := strings.Index(data, ";base64,"); semi > 5 {
						mt = data[5:semi]
						data = data[semi+8:]
					}
				}
				parts = append(parts, IRPart{Kind: KindFile, MediaType: mt, Data: data})
			}
		}
	}
	return parts
}

func parseChatRequest(body []byte) (*IRRequest, error) {
	var c cRequestPayload
	if err := json.Unmarshal(body, &c); err != nil {
		return nil, fmt.Errorf("invalid Chat Completions request: %w", err)
	}
	maxTok := c.MaxCompletionTokens
	if maxTok == 0 {
		maxTok = c.MaxTokens
	}
	req := &IRRequest{
		Model:     c.Model,
		MaxTokens: maxTok,
		Temp:      c.Temperature,
		TopP:      c.TopP,
		Stream:    c.Stream,
		Effort:    extractChatEffort(&c),
		Parallel:  c.ParallelToolCalls,
		CacheKey:  c.PromptCacheKey,
		Tier:      c.ServiceTier,
		Format:    parseOpenAIResponseFormat(c.ResponseFormat),
	}
	if req.Effort != "" {
		req.Thinking = true
	}
	if strings.EqualFold(strings.TrimSpace(c.ReasoningEffort), "none") {
		req.ThinkOff = true
	}

	var stopStr string
	if json.Unmarshal(c.Stop, &stopStr) == nil && stopStr != "" {
		req.Stop = []string{stopStr}
	} else {
		_ = json.Unmarshal(c.Stop, &req.Stop)
	}

	var sys []string
	replied := false
	for _, m := range c.Messages {
		switch m.Role {
		case "system", "developer":
			txt := stringOrText(m.Content)
			if txt == "" {
				continue
			}
			if replied {
				req.Messages = append(req.Messages, IRMessage{
					Role:  m.Role,
					Parts: []IRPart{{Kind: KindText, Text: txt}},
				})
			} else {
				sys = append(sys, txt)
			}
		case "user":
			parts := parseChatContentParts(m.Content)
			if len(parts) > 0 {
				req.Messages = append(req.Messages, IRMessage{Role: "user", Parts: parts})
			}
		case "assistant":
			replied = true
			var parts []IRPart
			think := stringOrText(m.ReasoningContent)
			if think == "" {
				think = stringOrText(m.Reasoning)
			}
			if think == "" {
				think = stringOrText(m.ReasoningText)
			}
			if think != "" {
				parts = append(parts, IRPart{Kind: KindThinking, Text: think})
			}
			parts = append(parts, parseChatContentParts(m.Content)...)
			for _, tc := range m.ToolCalls {
				if tc.Function.Name == "" {
					continue
				}
				args := strings.TrimSpace(tc.Function.Arguments)
				if args == "" || !json.Valid([]byte(args)) {
					args = "{}"
				}
				parts = append(parts, IRPart{
					Kind: KindToolCall,
					ID:   tc.ID,
					Name: tc.Function.Name,
					Args: json.RawMessage(args),
				})
			}
			if len(parts) > 0 {
				req.Messages = append(req.Messages, IRMessage{Role: "assistant", Parts: parts})
			}
		case "tool":
			txt, imgs := parseToolOutput(m.Content)
			req.Messages = append(req.Messages, IRMessage{
				Role: "user",
				Parts: []IRPart{{
					Kind:   KindToolResult,
					CallID: m.ToolCallID,
					Name:   m.Name,
					Text:   txt,
					Images: imgs,
				}},
			})
		}
	}
	req.System = strings.Join(sys, "\n\n")

	for _, t := range c.Tools {
		if t.Type != "function" && t.Type != "" {
			continue
		}
		if strings.TrimSpace(t.Function.Name) == "" {
			continue
		}
		strict := t.Function.Strict != nil && *t.Function.Strict
		req.Tools = append(req.Tools, IRTool{
			Name:        t.Function.Name,
			Description: t.Function.Description,
			Schema:      objectSchema(t.Function.Parameters),
			Strict:      strict,
		})
	}

	if len(c.ToolChoice) > 0 {
		var s string
		if json.Unmarshal(c.ToolChoice, &s) == nil {
			switch s {
			case "auto", "none", "required":
				req.ToolChoice = s
			}
		} else {
			var tc struct {
				Type     string `json:"type"`
				Function struct {
					Name string `json:"name"`
				} `json:"function"`
			}
			if json.Unmarshal(c.ToolChoice, &tc) == nil && tc.Function.Name != "" {
				req.ToolChoice = "name:" + tc.Function.Name
			}
		}
	}

	return req, nil
}

func chatImagePart(p IRPart) map[string]any {
	img := map[string]any{"url": dataURL(p)}
	switch strings.ToLower(p.Detail) {
	case "low", "high", "auto":
		img["detail"] = strings.ToLower(p.Detail)
	}
	return map[string]any{"type": "image_url", "image_url": img}
}

func buildChatRequest(req *IRRequest, model string) []byte {
	var msgs []map[string]any
	if strings.TrimSpace(req.System) != "" {
		msgs = append(msgs, map[string]any{"role": "system", "content": req.System})
	}

	// OpenAI Chat tool messages hold text only, so any images returned by tools
	// are attached to the next user message (or emitted as a user message after the tool run).
	var pendingToolImages []map[string]any
	flushPendingImages := func() {
		if len(pendingToolImages) > 0 {
			msgs = append(msgs, map[string]any{"role": "user", "content": pendingToolImages})
			pendingToolImages = nil
		}
	}

	for _, m := range joinSplitCalls(req.Messages) {
		if m.Role == "system" || m.Role == "developer" {
			flushPendingImages()
			if txt := strings.TrimSpace(joinPartsText(m.Parts)); txt != "" {
				msgs = append(msgs, map[string]any{"role": m.Role, "content": txt})
			}
			continue
		}
		if m.Role == "assistant" {
			flushPendingImages()
			am := map[string]any{"role": "assistant"}
			var calls []map[string]any
			for _, p := range m.Parts {
				if p.Kind == KindToolCall {
					calls = append(calls, map[string]any{
						"id":   boundCallID(p.ID),
						"type": "function",
						"function": map[string]any{
							"name":      p.Name,
							"arguments": argsString(p),
						},
					})
				}
			}
			txt := joinPartsText(m.Parts)
			if txt != "" || len(calls) == 0 {
				am["content"] = txt
			}
			if len(calls) > 0 {
				am["tool_calls"] = calls
			}
			msgs = append(msgs, am)
			continue
		}

		// User message (may contain tool_result parts mixed with user text/images).
		var userParts []map[string]any
		plainTextOnly := true
		flushUser := func() {
			if len(userParts) == 0 {
				return
			}
			if len(pendingToolImages) > 0 {
				userParts = append(pendingToolImages, userParts...)
				pendingToolImages = nil
				plainTextOnly = false
			}
			if plainTextOnly {
				var sb strings.Builder
				for _, up := range userParts {
					if s, ok := up["text"].(string); ok {
						sb.WriteString(s)
					}
				}
				msgs = append(msgs, map[string]any{"role": "user", "content": sb.String()})
			} else {
				msgs = append(msgs, map[string]any{"role": "user", "content": userParts})
			}
			userParts = nil
			plainTextOnly = true
		}

		for _, p := range m.Parts {
			switch p.Kind {
			case KindToolResult:
				flushUser()
				msgs = append(msgs, map[string]any{
					"role":         "tool",
					"tool_call_id": boundCallID(p.CallID),
					"content":      p.Text,
				})
				if len(p.Images) > 0 {
					pendingToolImages = append(pendingToolImages, map[string]any{
						"type": "text",
						"text": fmt.Sprintf("[From the result of tool call %s:]", boundCallID(p.CallID)),
					})
					for _, im := range p.Images {
						pendingToolImages = append(pendingToolImages, chatImagePart(im))
					}
				}
			case KindText:
				if p.Text != "" {
					userParts = append(userParts, map[string]any{"type": "text", "text": p.Text})
				}
			case KindImage:
				plainTextOnly = false
				userParts = append(userParts, chatImagePart(p))
			case KindFile:
				userParts = append(userParts, map[string]any{"type": "text", "text": attachmentText(p)})
			}
		}
		flushUser()
	}
	flushPendingImages()

	msgs = pairChatToolMessages(msgs)

	out := map[string]any{
		"model":    model,
		"messages": msgs,
		"stream":   req.Stream,
	}
	if req.Stream {
		out["stream_options"] = map[string]any{"include_usage": true}
	}
	if req.MaxTokens > 0 {
		out["max_tokens"] = req.MaxTokens
	}
	if req.Temp != nil {
		out["temperature"] = *req.Temp
	}
	if req.TopP != nil {
		out["top_p"] = *req.TopP
	}
	if len(req.Stop) > 0 {
		out["stop"] = req.Stop
	}
	if req.Effort != "" && !req.ThinkOff {
		out["reasoning_effort"] = req.Effort
	}
	if req.CacheKey != "" {
		out["prompt_cache_key"] = req.CacheKey
	}

	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			fn := map[string]any{
				"name":       t.Name,
				"parameters": objectSchema(t.Schema),
			}
			if t.Description != "" {
				fn["description"] = t.Description
			}
			if t.Strict {
				fn["strict"] = true
			}
			tools = append(tools, map[string]any{"type": "function", "function": fn})
		}
		out["tools"] = tools
		if req.Parallel != nil {
			out["parallel_tool_calls"] = *req.Parallel
		}
		switch {
		case req.ToolChoice == "auto", req.ToolChoice == "none", req.ToolChoice == "required":
			out["tool_choice"] = req.ToolChoice
		case strings.HasPrefix(req.ToolChoice, "name:"):
			out["tool_choice"] = map[string]any{
				"type":     "function",
				"function": map[string]any{"name": strings.TrimPrefix(req.ToolChoice, "name:")},
			}
		}
	}

	if req.Format != nil {
		switch req.Format.Type {
		case "json_object":
			out["response_format"] = map[string]any{"type": "json_object"}
		case "json_schema":
			js := map[string]any{
				"name":   req.Format.Name,
				"schema": req.Format.Schema,
			}
			if req.Format.Strict != nil {
				js["strict"] = *req.Format.Strict
			}
			out["response_format"] = map[string]any{"type": "json_schema", "json_schema": js}
		}
	}

	b, _ := json.Marshal(out)
	return b
}

// pairChatToolMessages ensures every assistant tool_calls entry has matching
// tool messages right after it and drops orphaned tool messages.
func pairChatToolMessages(msgs []map[string]any) []map[string]any {
	out := make([]map[string]any, 0, len(msgs))
	i := 0
	for i < len(msgs) {
		m := msgs[i]
		role, _ := m["role"].(string)
		if role == "tool" {
			// Orphaned tool message without a preceding assistant tool_calls turn.
			i++
			continue
		}
		out = append(out, m)
		if role != "assistant" {
			i++
			continue
		}
		calls, _ := m["tool_calls"].([]map[string]any)
		if len(calls) == 0 {
			i++
			continue
		}
		expected := make([]string, 0, len(calls))
		expectedSet := make(map[string]struct{}, len(calls))
		for _, tc := range calls {
			if id, _ := tc["id"].(string); id != "" {
				expected = append(expected, id)
				expectedSet[id] = struct{}{}
			}
		}
		i++
		seen := map[string]struct{}{}
		for i < len(msgs) {
			if r, _ := msgs[i]["role"].(string); r != "tool" {
				break
			}
			cid, _ := msgs[i]["tool_call_id"].(string)
			if _, ok := expectedSet[cid]; ok {
				if _, dup := seen[cid]; !dup {
					out = append(out, msgs[i])
					seen[cid] = struct{}{}
				}
			}
			i++
		}
		for _, cid := range expected {
			if _, ok := seen[cid]; !ok {
				out = append(out, map[string]any{
					"role":         "tool",
					"tool_call_id": cid,
					"content":      "Tool call interrupted.",
				})
			}
		}
	}
	return out
}

// --- Chat Completions SSE decoder ---

type heldChatCall struct {
	index int
	id    string
	name  string
	args  strings.Builder
}

type chatSSEDecoder struct {
	started    bool
	activeIdx  int
	activeID   string
	held       []*heldChatCall
	inThinkTag bool
	sawField   bool
	tagBuf     strings.Builder
}

func newChatSSEDecoder() *chatSSEDecoder {
	return &chatSSEDecoder{activeIdx: -1}
}

func (d *chatSSEDecoder) flushTextTag(emit func(IREvent)) {
	if d.tagBuf.Len() == 0 {
		return
	}
	s := d.tagBuf.String()
	d.tagBuf.Reset()
	if d.inThinkTag {
		emit(IREvent{Kind: EvThink, Text: s, HasFirst: true})
	} else {
		emit(IREvent{Kind: EvText, Text: s, HasFirst: true})
	}
}

// feedText handles inline <think>...</think> tags emitted in content by some
// OpenAI-compatible models when no dedicated reasoning_content field is used.
func (d *chatSSEDecoder) feedText(s string, emit func(IREvent)) {
	if s == "" {
		return
	}
	if d.sawField {
		emit(IREvent{Kind: EvText, Text: s, HasFirst: true})
		return
	}
	d.tagBuf.WriteString(s)
	for {
		cur := d.tagBuf.String()
		if cur == "" {
			return
		}
		if d.inThinkTag {
			const closeTag = "</think>"
			if idx := strings.Index(cur, closeTag); idx >= 0 {
				if idx > 0 {
					emit(IREvent{Kind: EvThink, Text: cur[:idx], HasFirst: true})
				}
				d.inThinkTag = false
				d.tagBuf.Reset()
				d.tagBuf.WriteString(cur[idx+len(closeTag):])
				continue
			}
			// Keep up to len(closeTag)-1 trailing bytes in case the closing tag is split across chunks.
			keep := partialTagTail(cur, closeTag)
			if len(cur) > keep {
				emit(IREvent{Kind: EvThink, Text: cur[:len(cur)-keep], HasFirst: true})
				d.tagBuf.Reset()
				d.tagBuf.WriteString(cur[len(cur)-keep:])
			}
			return
		}
		const openTag = "<think>"
		if idx := strings.Index(cur, openTag); idx >= 0 {
			if idx > 0 {
				emit(IREvent{Kind: EvText, Text: cur[:idx], HasFirst: true})
			}
			d.inThinkTag = true
			d.tagBuf.Reset()
			d.tagBuf.WriteString(cur[idx+len(openTag):])
			continue
		}
		keep := partialTagTail(cur, openTag)
		if len(cur) > keep {
			emit(IREvent{Kind: EvText, Text: cur[:len(cur)-keep], HasFirst: true})
			d.tagBuf.Reset()
			d.tagBuf.WriteString(cur[len(cur)-keep:])
		}
		return
	}
}

func partialTagTail(s, tag string) int {
	max := len(tag) - 1
	if len(s) < max {
		max = len(s)
	}
	for n := max; n > 0; n-- {
		if strings.HasSuffix(s, tag[:n]) {
			return n
		}
	}
	return 0
}

func (d *chatSSEDecoder) flushHeld(emit func(IREvent)) {
	d.flushTextTag(emit)
	if len(d.held) == 0 {
		return
	}
	for _, h := range d.held {
		id := h.id
		if id == "" {
			id = "call_" + newShortID()
		}
		emit(IREvent{Kind: EvToolStart, ID: id, Name: h.name, HasFirst: true})
		if h.args.Len() > 0 {
			emit(IREvent{Kind: EvToolArgs, Text: h.args.String(), HasFirst: true})
		}
	}
	d.held = nil
}

func (d *chatSSEDecoder) handleToolCall(idx int, tc cToolCall, emit func(IREvent)) {
	// First tool call starts streaming immediately.
	if d.activeIdx < 0 {
		d.activeIdx = idx
		id := tc.ID
		if id == "" {
			id = "call_" + newShortID()
		}
		d.activeID = id
		emit(IREvent{Kind: EvToolStart, ID: id, Name: tc.Function.Name, HasFirst: true})
		if tc.Function.Arguments != "" {
			emit(IREvent{Kind: EvToolArgs, Text: tc.Function.Arguments, HasFirst: true})
		}
		return
	}
	// Continuing the active streamed call?
	if d.activeIdx == idx && (tc.ID == "" || tc.ID == d.activeID) {
		if tc.Function.Arguments != "" {
			emit(IREvent{Kind: EvToolArgs, Text: tc.Function.Arguments, HasFirst: true})
		}
		return
	}
	// Any other call index (or a new call id on the same index) is held in order
	// and flushed on finish_reason / [DONE] so interleaved parallel calls never split or duplicate.
	for _, h := range d.held {
		if h.index == idx && (tc.ID == "" || tc.ID == h.id) {
			if tc.Function.Name != "" && h.name == "" {
				h.name = tc.Function.Name
			}
			if tc.Function.Arguments != "" {
				h.args.WriteString(tc.Function.Arguments)
			}
			return
		}
	}
	h := &heldChatCall{index: idx, id: tc.ID, name: tc.Function.Name}
	h.args.WriteString(tc.Function.Arguments)
	d.held = append(d.held, h)
}

func (d *chatSSEDecoder) decode(data string, emit func(IREvent)) {
	if strings.TrimSpace(data) == "[DONE]" {
		d.flushHeld(emit)
		return
	}
	var ch struct {
		ID      string `json:"id"`
		Model   string `json:"model"`
		Choices []struct {
			Index int `json:"index"`
			Delta struct {
				Content          json.RawMessage `json:"content"`
				ReasoningContent string          `json:"reasoning_content"`
				Reasoning        string          `json:"reasoning"`
				ReasoningText    string          `json:"reasoning_text"`
				ToolCalls        []cToolCall     `json:"tool_calls"`
			} `json:"delta"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
		Usage *chatUsage       `json:"usage"`
		Error *chatStreamError `json:"error"`
	}
	if json.Unmarshal([]byte(data), &ch) != nil {
		return
	}
	if ch.Error != nil {
		msg := ch.Error.Message
		if msg == "" {
			msg = data
		}
		code := ch.Error.Code
		if code == "" {
			code = ch.Error.Type
		}
		emit(IREvent{Kind: EvError, Code: code, Text: msg})
		return
	}
	if !d.started {
		d.started = true
		var startUsage IRUsage
		if ch.Usage != nil {
			startUsage = chatUsageToIR(ch.Usage)
		}
		emit(IREvent{Kind: EvStart, MsgID: ch.ID, Model: ch.Model, Usage: startUsage})
	}
	for _, c := range ch.Choices {
		if c.Index != 0 {
			continue
		}
		think := c.Delta.ReasoningContent
		if think == "" {
			think = c.Delta.Reasoning
		}
		if think == "" {
			think = c.Delta.ReasoningText
		}
		if think != "" {
			d.sawField = true
			emit(IREvent{Kind: EvThink, Text: think, HasFirst: true})
		}
		var content string
		if len(c.Delta.Content) > 0 && string(c.Delta.Content) != "null" {
			if json.Unmarshal(c.Delta.Content, &content) != nil {
				content = stringOrText(c.Delta.Content)
			}
		}
		if content != "" {
			d.feedText(content, emit)
		}
		if len(c.Delta.ToolCalls) > 0 {
			d.flushTextTag(emit)
			for i, tc := range c.Delta.ToolCalls {
				idx := i
				if tc.Index != nil {
					idx = *tc.Index
				}
				d.handleToolCall(idx, tc, emit)
			}
		}
		if c.FinishReason != "" {
			d.flushHeld(emit)
			emit(IREvent{Kind: EvStop, Stop: stopFromChat(c.FinishReason)})
		}
	}
	if ch.Usage != nil {
		u := chatUsageToIR(ch.Usage)
		if !u.empty() {
			emit(IREvent{Kind: EvUsage, Usage: u})
		}
	}
}

func chatUsageToIR(u *chatUsage) IRUsage {
	if u == nil {
		return IRUsage{}
	}
	var p parsedResponse
	applyChatUsage(u, &p)
	return IRUsage{
		Input:      p.Input,
		Output:     p.Output,
		CacheRead:  p.CacheRead,
		CacheWrite: p.CacheWrite,
		Reasoning:  p.Reasoning,
	}
}

func decodeChatResponse(body []byte) (IRResult, error) {
	var resp struct {
		ID      string `json:"id"`
		Model   string `json:"model"`
		Choices []struct {
			Message struct {
				Content          json.RawMessage `json:"content"`
				ReasoningContent string          `json:"reasoning_content"`
				Reasoning        string          `json:"reasoning"`
				ReasoningText    string          `json:"reasoning_text"`
				ToolCalls        []cToolCall     `json:"tool_calls"`
			} `json:"message"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
		Usage *chatUsage `json:"usage"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return IRResult{}, err
	}
	res := IRResult{
		ID:    resp.ID,
		Model: resp.Model,
		Usage: chatUsageToIR(resp.Usage),
	}
	if len(resp.Choices) > 0 {
		ch := resp.Choices[0]
		res.Stop = stopFromChat(ch.FinishReason)
		think := ch.Message.ReasoningContent
		if think == "" {
			think = ch.Message.Reasoning
		}
		if think == "" {
			think = ch.Message.ReasoningText
		}
		if think != "" {
			res.Parts = append(res.Parts, IRPart{Kind: KindThinking, Text: think})
		}
		txt := stringOrText(ch.Message.Content)
		if txt != "" {
			// Split inline <think>...</think> blocks if present and no reasoning field was set.
			if think == "" && strings.Contains(txt, "<think>") {
				dec := newChatSSEDecoder()
				var col eventCollector
				dec.feedText(txt, col.add)
				dec.flushTextTag(col.add)
				split := col.finish()
				res.Parts = append(res.Parts, split.Parts...)
			} else {
				res.Parts = append(res.Parts, IRPart{Kind: KindText, Text: txt})
			}
		}
		for _, tc := range ch.Message.ToolCalls {
			args := strings.TrimSpace(tc.Function.Arguments)
			if args == "" || !json.Valid([]byte(args)) {
				args = "{}"
			}
			res.Parts = append(res.Parts, IRPart{
				Kind: KindToolCall,
				ID:   tc.ID,
				Name: tc.Function.Name,
				Args: json.RawMessage(args),
			})
		}
	}
	if res.Stop == "" {
		res.Stop = "stop"
	}
	return res, nil
}

func stopFromChat(s string) string {
	switch s {
	case "length":
		return "length"
	case "tool_calls", "function_call":
		return "tool"
	case "content_filter", "sensitive":
		return "filter"
	default:
		return "stop"
	}
}

func stopToChat(s string) string {
	switch s {
	case "length":
		return "length"
	case "tool":
		return "tool_calls"
	case "filter":
		return "content_filter"
	default:
		return "stop"
	}
}

func (u IRUsage) chatMap() map[string]any {
	promptTotal := u.Input + u.CacheRead + u.CacheWrite
	completionTotal := u.Output + u.Reasoning
	out := map[string]any{
		"prompt_tokens":     promptTotal,
		"completion_tokens": completionTotal,
		"total_tokens":      promptTotal + completionTotal,
	}
	if u.CacheRead > 0 || u.CacheWrite > 0 {
		details := map[string]any{"cached_tokens": u.CacheRead}
		if u.CacheWrite > 0 {
			details["cache_creation_tokens"] = u.CacheWrite
		}
		out["prompt_tokens_details"] = details
	}
	if u.Reasoning > 0 {
		out["completion_tokens_details"] = map[string]any{"reasoning_tokens": u.Reasoning}
	}
	return out
}

// --- Chat Completions SSE encoder ---

type chatSSEEncoder struct {
	w       *sseWriter
	model   string
	id      string
	created int64
	started bool
	tool    int
	col     eventCollector
}

func newChatSSEEncoder(w *sseWriter, model string) *chatSSEEncoder {
	return &chatSSEEncoder{w: w, model: model, tool: -1}
}

func (e *chatSSEEncoder) chunk(delta map[string]any, finish any, usage any) {
	choices := []map[string]any{}
	if delta != nil || finish != nil {
		if delta == nil {
			delta = map[string]any{}
		}
		choices = append(choices, map[string]any{
			"index":         0,
			"delta":         delta,
			"finish_reason": finish,
		})
	}
	e.w.event("", map[string]any{
		"id":      e.id,
		"object":  "chat.completion.chunk",
		"created": e.created,
		"model":   e.model,
		"choices": choices,
		"usage":   usage,
	})
}

func (e *chatSSEEncoder) start(ev IREvent) {
	if e.started {
		return
	}
	e.started = true
	e.created = time.Now().Unix()
	e.id = ev.MsgID
	if e.id == "" {
		e.id = "chatcmpl-" + newShortID()
	} else if !strings.HasPrefix(e.id, "chatcmpl-") {
		e.id = "chatcmpl-" + e.id
	}
	if ev.Model != "" {
		e.model = ev.Model
	}
	e.chunk(map[string]any{"role": "assistant", "content": ""}, nil, nil)
}

func (e *chatSSEEncoder) event(ev IREvent) {
	if ev.Kind != EvStart && !e.started {
		e.start(IREvent{})
	}
	switch ev.Kind {
	case EvStart:
		e.start(ev)
	case EvText:
		if ev.Text != "" {
			e.chunk(map[string]any{"content": ev.Text}, nil, nil)
		}
	case EvThink:
		if ev.Text != "" {
			e.chunk(map[string]any{"reasoning_content": ev.Text}, nil, nil)
		}
	case EvToolStart:
		e.tool++
		id := ev.ID
		if id == "" {
			id = "call_" + newShortID()
		}
		e.chunk(map[string]any{
			"tool_calls": []map[string]any{{
				"index": e.tool,
				"id":    id,
				"type":  "function",
				"function": map[string]any{
					"name":      ev.Name,
					"arguments": "",
				},
			}},
		}, nil, nil)
	case EvToolArgs:
		if e.tool >= 0 && ev.Text != "" {
			e.chunk(map[string]any{
				"tool_calls": []map[string]any{{
					"index":    e.tool,
					"function": map[string]any{"arguments": ev.Text},
				}},
			}, nil, nil)
		}
	case EvError:
		typ := "api_error"
		if ev.Status == http.StatusRequestEntityTooLarge {
			typ = "request_too_large"
		}
		errObj := map[string]any{"message": ev.Text, "type": typ}
		if ev.Code != "" {
			errObj["code"] = ev.Code
		}
		e.w.event("", map[string]any{"error": errObj})
	}
	e.col.add(ev)
}

func (e *chatSSEEncoder) finish() IRResult {
	if !e.started {
		e.start(IREvent{})
	}
	res := e.col.finish()
	e.chunk(nil, stopToChat(res.Stop), nil)
	e.chunk(nil, nil, res.Usage.chatMap())
	e.w.event("", "[DONE]")
	return res
}

func renderChatResponse(res IRResult, model string) []byte {
	msg := map[string]any{"role": "assistant", "content": nil}
	var calls []map[string]any
	var think strings.Builder
	var text strings.Builder
	hasText := false
	for _, p := range res.Parts {
		switch p.Kind {
		case KindText:
			text.WriteString(p.Text)
			hasText = true
		case KindThinking:
			think.WriteString(p.Text)
		case KindToolCall:
			id := p.ID
			if id == "" {
				id = "call_" + newShortID()
			}
			calls = append(calls, map[string]any{
				"id":   id,
				"type": "function",
				"function": map[string]any{
					"name":      p.Name,
					"arguments": argsString(p),
				},
			})
		}
	}
	if hasText {
		msg["content"] = text.String()
	}
	if len(calls) > 0 {
		msg["tool_calls"] = calls
	}
	if think.Len() > 0 {
		msg["reasoning_content"] = think.String()
	}
	id := res.ID
	if id == "" {
		id = "chatcmpl-" + newShortID()
	} else if !strings.HasPrefix(id, "chatcmpl-") {
		id = "chatcmpl-" + id
	}
	if res.Model != "" {
		model = res.Model
	}
	reply := map[string]any{
		"id":      id,
		"object":  "chat.completion",
		"created": time.Now().Unix(),
		"model":   model,
		"choices": []map[string]any{{
			"index":         0,
			"message":       msg,
			"finish_reason": stopToChat(res.Stop),
		}},
		"usage": res.Usage.chatMap(),
	}
	b, _ := json.Marshal(reply)
	return b
}
