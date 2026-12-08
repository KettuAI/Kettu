package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// OpenAI Responses (/v1/responses) parser, request builder, SSE decoder/encoder,
// and non-streaming response codec, including Codex custom/namespace tools.

type rArgs string

func (a *rArgs) UnmarshalJSON(b []byte) error {
	var s string
	if json.Unmarshal(b, &s) == nil {
		*a = rArgs(s)
		return nil
	}
	if strings.TrimSpace(string(b)) != "null" {
		*a = rArgs(b)
	}
	return nil
}

type rText struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type rFormatSpec struct {
	Type       string `json:"type"`
	Syntax     string `json:"syntax,omitempty"`
	Definition string `json:"definition,omitempty"`
}

type rTool struct {
	Type        string          `json:"type"`
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	Parameters  json.RawMessage `json:"parameters,omitempty"`
	Strict      *bool           `json:"strict,omitempty"`
	Tools       []rTool         `json:"tools,omitempty"`
	Format      *rFormatSpec    `json:"format,omitempty"`
}

type rItem struct {
	Type             string          `json:"type,omitempty"`
	Role             string          `json:"role,omitempty"`
	Content          json.RawMessage `json:"content,omitempty"`
	ID               string          `json:"id,omitempty"`
	CallID           string          `json:"call_id,omitempty"`
	Name             string          `json:"name,omitempty"`
	Namespace        string          `json:"namespace,omitempty"`
	Arguments        rArgs           `json:"arguments,omitempty"`
	Input            string          `json:"input,omitempty"`
	Output           json.RawMessage `json:"output,omitempty"`
	Status           string          `json:"status,omitempty"`
	Summary          []rText         `json:"summary,omitempty"`
	EncryptedContent string          `json:"encrypted_content,omitempty"`
}

type rRequestPayload struct {
	Model           string          `json:"model"`
	Instructions    string          `json:"instructions,omitempty"`
	Input           json.RawMessage `json:"input,omitempty"`
	Tools           []rTool         `json:"tools,omitempty"`
	ToolChoice      json.RawMessage `json:"tool_choice,omitempty"`
	MaxOutputTokens int             `json:"max_output_tokens,omitempty"`
	Temperature     *float64        `json:"temperature,omitempty"`
	TopP            *float64        `json:"top_p,omitempty"`
	Stream          bool            `json:"stream,omitempty"`
	Reasoning       *struct {
		Effort string `json:"effort,omitempty"`
	} `json:"reasoning,omitempty"`
	ParallelToolCalls *bool           `json:"parallel_tool_calls,omitempty"`
	PromptCacheKey    string          `json:"prompt_cache_key,omitempty"`
	ServiceTier       string          `json:"service_tier,omitempty"`
	Text              json.RawMessage `json:"text,omitempty"`
}

var customToolSchema = json.RawMessage(`{"type":"object","properties":{"input":{"type":"string","description":"The tool's free-form input, the whole of it, exactly as it is to be run."}},"required":["input"],"additionalProperties":false}`)

func customToolDescription(t rTool) string {
	d := strings.TrimSpace(t.Description)
	if d != "" {
		d += "\n\n"
	}
	d += "Put the tool's whole free-form input, as it is to be run, in the `input` string; it is passed on as written, so it is not itself JSON."
	if t.Format != nil && t.Format.Type == "grammar" && strings.TrimSpace(t.Format.Definition) != "" {
		syntax := t.Format.Syntax
		if syntax == "" {
			syntax = "the"
		}
		d += "\n\nThe input follows this " + syntax + " grammar:\n" + strings.TrimSpace(t.Format.Definition)
	}
	return d
}

func extractCustomToolInput(args string) string {
	var a struct {
		Input *string `json:"input"`
	}
	if json.Unmarshal([]byte(args), &a) == nil && a.Input != nil {
		return *a.Input
	}
	var s string
	if json.Unmarshal([]byte(args), &s) == nil {
		return s
	}
	return args
}

func flatNamespaceToolName(ns, name string) string {
	if ns == "" {
		return name
	}
	return ns + "__" + name
}

func parseResponsesContentParts(raw json.RawMessage) []IRPart {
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
		Detail   string          `json:"detail"`
		FileData string          `json:"file_data"`
	}
	if json.Unmarshal(raw, &blocks) != nil {
		return nil
	}
	var parts []IRPart
	for _, b := range blocks {
		switch b.Type {
		case "input_text", "output_text", "text", "summary_text", "reasoning_text":
			if b.Text != "" {
				parts = append(parts, IRPart{Kind: KindText, Text: b.Text})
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
				parts = append(parts, im)
			}
		case "input_file":
			if b.FileData != "" {
				mt := "application/pdf"
				data := b.FileData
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

func parseResponsesTextFormat(raw json.RawMessage) *IRFormat {
	if len(raw) == 0 {
		return nil
	}
	var wrap struct {
		Format *struct {
			Type   string          `json:"type"`
			Name   string          `json:"name"`
			Schema json.RawMessage `json:"schema"`
			Strict *bool           `json:"strict,omitempty"`
		} `json:"format,omitempty"`
	}
	if json.Unmarshal(raw, &wrap) != nil || wrap.Format == nil {
		return nil
	}
	switch wrap.Format.Type {
	case "json_object":
		return &IRFormat{Type: "json_object"}
	case "json_schema":
		if len(wrap.Format.Schema) > 0 {
			name := wrap.Format.Name
			if name == "" {
				name = "response"
			}
			return &IRFormat{
				Type:   "json_schema",
				Name:   name,
				Schema: wrap.Format.Schema,
				Strict: wrap.Format.Strict,
			}
		}
	}
	return nil
}

func parseResponsesRequest(body []byte) (*IRRequest, error) {
	var r rRequestPayload
	if err := json.Unmarshal(body, &r); err != nil {
		return nil, fmt.Errorf("invalid Responses request: %w", err)
	}
	req := &IRRequest{
		Model:      r.Model,
		System:     r.Instructions,
		MaxTokens:  r.MaxOutputTokens,
		Temp:       r.Temperature,
		TopP:       r.TopP,
		Stream:     r.Stream,
		Parallel:   r.ParallelToolCalls,
		CacheKey:   r.PromptCacheKey,
		Tier:       r.ServiceTier,
		Format:     parseResponsesTextFormat(r.Text),
		NamedTools: map[string]nsTool{},
	}
	if r.Reasoning != nil {
		if strings.EqualFold(strings.TrimSpace(r.Reasoning.Effort), "none") {
			req.ThinkOff = true
		} else if e := effortOf(r.Reasoning.Effort); e != "" {
			req.Effort = e
			req.Thinking = true
		}
	}

	addTool := func(t rTool, ns string) {
		switch t.Type {
		case "function":
			if strings.TrimSpace(t.Name) == "" {
				return
			}
			flat := flatNamespaceToolName(ns, t.Name)
			if ns != "" {
				req.NamedTools[flat] = nsTool{Namespace: ns, Name: t.Name}
			}
			strict := t.Strict != nil && *t.Strict
			req.Tools = append(req.Tools, IRTool{
				Name:        flat,
				Description: t.Description,
				Schema:      objectSchema(t.Parameters),
				Strict:      strict,
			})
		case "custom":
			if strings.TrimSpace(t.Name) == "" {
				return
			}
			flat := flatNamespaceToolName(ns, t.Name)
			req.NamedTools[flat] = nsTool{Namespace: ns, Name: t.Name, Custom: true}
			req.Tools = append(req.Tools, IRTool{
				Name:        flat,
				Description: customToolDescription(t),
				Schema:      customToolSchema,
				Custom:      true,
			})
		}
	}
	for _, t := range r.Tools {
		if t.Type == "namespace" {
			for _, nt := range t.Tools {
				addTool(nt, t.Name)
			}
			continue
		}
		addTool(t, "")
	}

	if len(r.ToolChoice) > 0 {
		var s string
		if json.Unmarshal(r.ToolChoice, &s) == nil {
			switch s {
			case "auto", "none", "required":
				req.ToolChoice = s
			}
		} else {
			var tc struct {
				Type string `json:"type"`
				Name string `json:"name"`
			}
			if json.Unmarshal(r.ToolChoice, &tc) == nil && tc.Name != "" {
				req.ToolChoice = "name:" + tc.Name
			}
		}
	}

	// Parse input: either a plain string or an array of input items.
	if len(r.Input) > 0 && string(r.Input) != "null" {
		var plain string
		if json.Unmarshal(r.Input, &plain) == nil {
			if plain != "" {
				req.Messages = append(req.Messages, IRMessage{
					Role:  "user",
					Parts: []IRPart{{Kind: KindText, Text: plain}},
				})
			}
		} else {
			var rawItems []json.RawMessage
			if json.Unmarshal(r.Input, &rawItems) == nil {
				pushMsg := func(role string, part IRPart) {
					if n := len(req.Messages); n > 0 && req.Messages[n-1].Role == role {
						req.Messages[n-1].Parts = append(req.Messages[n-1].Parts, part)
						return
					}
					req.Messages = append(req.Messages, IRMessage{Role: role, Parts: []IRPart{part}})
				}
				var extraSys []string
				for _, raw := range rawItems {
					var it rItem
					if json.Unmarshal(raw, &it) != nil {
						continue
					}
					switch it.Type {
					case "", "message":
						role := it.Role
						if role == "" {
							role = "user"
						}
						if role == "system" || role == "developer" {
							txt := stringOrText(it.Content)
							if txt != "" {
								if len(req.Messages) == 0 {
									extraSys = append(extraSys, txt)
								} else {
									req.Messages = append(req.Messages, IRMessage{
										Role:  role,
										Parts: []IRPart{{Kind: KindText, Text: txt}},
									})
								}
							}
							continue
						}
						parts := parseResponsesContentParts(it.Content)
						if len(parts) > 0 {
							req.Messages = append(req.Messages, IRMessage{Role: role, Parts: parts})
						}
					case "reasoning":
						var sb strings.Builder
						for _, s := range it.Summary {
							sb.WriteString(s.Text)
						}
						pushMsg("assistant", IRPart{
							Kind:     KindThinking,
							Text:     sb.String(),
							Sealed:   raw,
							SealedBy: sealResponses,
						})
					case "function_call":
						name := flatNamespaceToolName(it.Namespace, it.Name)
						args := strings.TrimSpace(string(it.Arguments))
						if args == "" || !json.Valid([]byte(args)) {
							args = "{}"
						}
						pushMsg("assistant", IRPart{
							Kind: KindToolCall,
							ID:   firstNonEmpty(it.CallID, it.ID),
							Name: name,
							Args: json.RawMessage(args),
						})
					case "custom_tool_call":
						name := flatNamespaceToolName(it.Namespace, it.Name)
						wrapped, _ := json.Marshal(map[string]string{"input": it.Input})
						pushMsg("assistant", IRPart{
							Kind: KindToolCall,
							ID:   firstNonEmpty(it.CallID, it.ID),
							Name: name,
							Args: wrapped,
						})
					case "function_call_output", "custom_tool_call_output":
						txt, imgs := parseToolOutput(it.Output)
						pushMsg("user", IRPart{
							Kind:   KindToolResult,
							CallID: firstNonEmpty(it.CallID, it.ID),
							Text:   txt,
							Images: imgs,
						})
					}
				}
				if len(extraSys) > 0 {
					if req.System != "" {
						req.System = req.System + "\n\n" + strings.Join(extraSys, "\n\n")
					} else {
						req.System = strings.Join(extraSys, "\n\n")
					}
				}
			}
		}
	}

	return req, nil
}

func buildResponsesRequest(req *IRRequest, model string) []byte {
	var input []any
	sysParts := []string{}
	if strings.TrimSpace(req.System) != "" {
		sysParts = append(sysParts, req.System)
	}

	for _, m := range joinSplitCalls(req.Messages) {
		if m.Role == "system" || m.Role == "developer" {
			if txt := strings.TrimSpace(joinPartsText(m.Parts)); txt != "" {
				if len(input) == 0 {
					sysParts = append(sysParts, txt)
				} else {
					input = append(input, map[string]any{
						"type":    "message",
						"role":    "developer",
						"content": []map[string]any{{"type": "input_text", "text": txt}},
					})
				}
			}
			continue
		}

		if m.Role == "assistant" {
			var textParts []map[string]any
			flushAssistantText := func() {
				if len(textParts) == 0 {
					return
				}
				input = append(input, map[string]any{
					"type":    "message",
					"role":    "assistant",
					"content": textParts,
				})
				textParts = nil
			}
			for _, p := range m.Parts {
				switch p.Kind {
				case KindThinking:
					if p.sealedBy(sealResponses) {
						flushAssistantText()
						input = append(input, p.Sealed)
					}
				case KindText:
					if p.Text != "" {
						textParts = append(textParts, map[string]any{"type": "output_text", "text": p.Text})
					}
				case KindToolCall:
					flushAssistantText()
					cid := p.ID
					if cid == "" {
						cid = "call_" + newShortID()
					}
					input = append(input, map[string]any{
						"type":      "function_call",
						"call_id":   cid,
						"name":      p.Name,
						"arguments": argsString(p),
					})
				}
			}
			flushAssistantText()
			continue
		}

		// User message (and any tool_result items).
		var userContent []map[string]any
		flushUser := func() {
			if len(userContent) == 0 {
				return
			}
			input = append(input, map[string]any{
				"type":    "message",
				"role":    "user",
				"content": userContent,
			})
			userContent = nil
		}
		for _, p := range m.Parts {
			switch p.Kind {
			case KindToolResult:
				flushUser()
				var outputVal any = p.Text
				if len(p.Images) > 0 {
					items := make([]map[string]any, 0, len(p.Images)+1)
					if p.Text != "" {
						items = append(items, map[string]any{"type": "input_text", "text": p.Text})
					}
					for _, im := range p.Images {
						entry := map[string]any{"type": "input_image", "image_url": dataURL(im)}
						if im.Detail != "" {
							entry["detail"] = im.Detail
						}
						items = append(items, entry)
					}
					outputVal = items
				}
				input = append(input, map[string]any{
					"type":    "function_call_output",
					"call_id": p.CallID,
					"output":  outputVal,
				})
			case KindText:
				if p.Text != "" {
					userContent = append(userContent, map[string]any{"type": "input_text", "text": p.Text})
				}
			case KindImage:
				entry := map[string]any{"type": "input_image", "image_url": dataURL(p)}
				if p.Detail != "" {
					entry["detail"] = p.Detail
				}
				userContent = append(userContent, entry)
			case KindFile:
				if p.Data != "" && p.MediaType == "application/pdf" {
					userContent = append(userContent, map[string]any{
						"type":      "input_file",
						"file_data": "data:application/pdf;base64," + p.Data,
						"filename":  "document.pdf",
					})
				} else {
					userContent = append(userContent, map[string]any{"type": "input_text", "text": attachmentText(p)})
				}
			}
		}
		flushUser()
	}

	if input == nil {
		input = []any{}
	}

	out := map[string]any{
		"model":  model,
		"input":  input,
		"stream": req.Stream,
		"store":  false,
	}
	if len(sysParts) > 0 {
		out["instructions"] = strings.Join(sysParts, "\n\n")
	}
	if req.MaxTokens > 0 {
		out["max_output_tokens"] = req.MaxTokens
	}
	if req.Temp != nil {
		out["temperature"] = *req.Temp
	}
	if req.TopP != nil {
		out["top_p"] = *req.TopP
	}
	if req.Effort != "" && !req.ThinkOff {
		out["reasoning"] = map[string]any{"effort": req.Effort, "summary": "auto"}
	}
	if req.CacheKey != "" {
		out["prompt_cache_key"] = req.CacheKey
	}

	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			entry := map[string]any{
				"type":       "function",
				"name":       t.Name,
				"parameters": objectSchema(t.Schema),
			}
			if t.Description != "" {
				entry["description"] = t.Description
			}
			if t.Strict {
				entry["strict"] = true
			}
			tools = append(tools, entry)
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
				"type": "function",
				"name": strings.TrimPrefix(req.ToolChoice, "name:"),
			}
		}
	}

	if req.Format != nil {
		switch req.Format.Type {
		case "json_object":
			out["text"] = map[string]any{"format": map[string]any{"type": "json_object"}}
		case "json_schema":
			fmtObj := map[string]any{
				"type":   "json_schema",
				"name":   req.Format.Name,
				"schema": req.Format.Schema,
			}
			if req.Format.Strict != nil {
				fmtObj["strict"] = *req.Format.Strict
			}
			out["text"] = map[string]any{"format": fmtObj}
		}
	}

	b, _ := json.Marshal(out)
	return b
}

// --- OpenAI Responses SSE decoder ---

type responsesSSEDecoder struct {
	started    bool
	openCallID string
	streamArgs bool
	isCustom   bool
	customBuf  strings.Builder
}

func responsesUsageToIR(u *responsesUsage) IRUsage {
	if u == nil {
		return IRUsage{}
	}
	var p parsedResponse
	applyResponsesUsage(u, &p)
	return IRUsage{
		Input:      p.Input,
		Output:     p.Output,
		CacheRead:  p.CacheRead,
		CacheWrite: p.CacheWrite,
		Reasoning:  p.Reasoning,
	}
}

func (d *responsesSSEDecoder) decode(data string, emit func(IREvent)) {
	var ev struct {
		Type     string          `json:"type"`
		Delta    string          `json:"delta"`
		ItemID   string          `json:"item_id"`
		Args     string          `json:"arguments"`
		Input    string          `json:"input"`
		Item     json.RawMessage `json:"item"`
		Response *struct {
			ID                string          `json:"id"`
			Model             string          `json:"model"`
			Status            string          `json:"status"`
			Usage             *responsesUsage `json:"usage"`
			IncompleteDetails *struct {
				Reason string `json:"reason"`
			} `json:"incomplete_details"`
			Error *struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		} `json:"response"`
		Error *struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal([]byte(data), &ev) != nil {
		return
	}

	switch ev.Type {
	case "response.created", "response.in_progress":
		if !d.started {
			d.started = true
			var id, model string
			if ev.Response != nil {
				id = ev.Response.ID
				model = ev.Response.Model
			}
			emit(IREvent{Kind: EvStart, MsgID: id, Model: model})
		}
	case "response.output_item.added":
		var it rItem
		if json.Unmarshal(ev.Item, &it) != nil {
			return
		}
		switch it.Type {
		case "reasoning":
			emit(IREvent{Kind: EvThinkStart})
		case "function_call":
			cid := firstNonEmpty(it.CallID, it.ID, "call_"+newShortID())
			d.openCallID = cid
			d.streamArgs = false
			d.isCustom = false
			emit(IREvent{Kind: EvToolStart, ID: cid, Name: flatNamespaceToolName(it.Namespace, it.Name), HasFirst: true})
		case "custom_tool_call":
			cid := firstNonEmpty(it.CallID, it.ID, "call_"+newShortID())
			d.openCallID = cid
			d.streamArgs = false
			d.isCustom = true
			d.customBuf.Reset()
			emit(IREvent{Kind: EvToolStart, ID: cid, Name: flatNamespaceToolName(it.Namespace, it.Name), HasFirst: true})
		}
	case "response.output_text.delta":
		if ev.Delta != "" {
			emit(IREvent{Kind: EvText, Text: ev.Delta, HasFirst: true})
		}
	case "response.reasoning_summary_text.delta", "response.reasoning_text.delta":
		if ev.Delta != "" {
			emit(IREvent{Kind: EvThink, Text: ev.Delta, HasFirst: true})
		}
	case "response.function_call_arguments.delta":
		if ev.Delta != "" {
			d.streamArgs = true
			emit(IREvent{Kind: EvToolArgs, Text: ev.Delta, HasFirst: true})
		}
	case "response.function_call_arguments.done":
		if !d.streamArgs && ev.Args != "" {
			emit(IREvent{Kind: EvToolArgs, Text: ev.Args, HasFirst: true})
		}
		d.openCallID = ""
		d.streamArgs = false
	case "response.custom_tool_call_input.delta":
		d.customBuf.WriteString(ev.Delta)
	case "response.custom_tool_call_input.done":
		in := ev.Input
		if in == "" {
			in = d.customBuf.String()
		}
		wrapped, _ := json.Marshal(map[string]string{"input": in})
		emit(IREvent{Kind: EvToolArgs, Text: string(wrapped), HasFirst: true})
		d.customBuf.Reset()
		d.openCallID = ""
		d.isCustom = false
	case "response.output_item.done":
		var it rItem
		if json.Unmarshal(ev.Item, &it) == nil && it.Type == "reasoning" && it.EncryptedContent != "" {
			emit(IREvent{Kind: EvSealed, Name: sealResponses, Text: string(ev.Item)})
		}
	case "response.completed", "response.incomplete":
		if ev.Response != nil {
			if ev.Response.Usage != nil {
				emit(IREvent{Kind: EvUsage, Usage: responsesUsageToIR(ev.Response.Usage)})
			}
			stop := "stop"
			if ev.Response.Status == "incomplete" && ev.Response.IncompleteDetails != nil {
				switch ev.Response.IncompleteDetails.Reason {
				case "max_output_tokens":
					stop = "length"
				case "content_filter":
					stop = "filter"
				}
			}
			emit(IREvent{Kind: EvStop, Stop: stop})
		}
	case "response.failed":
		msg := "upstream response failed"
		code := "server_error"
		if ev.Response != nil && ev.Response.Error != nil {
			if ev.Response.Error.Message != "" {
				msg = ev.Response.Error.Message
			}
			if ev.Response.Error.Code != "" {
				code = ev.Response.Error.Code
			}
		}
		emit(IREvent{Kind: EvError, Code: code, Text: msg})
	case "error":
		msg := data
		code := "server_error"
		if ev.Error != nil {
			if ev.Error.Message != "" {
				msg = ev.Error.Message
			}
			if ev.Error.Code != "" {
				code = ev.Error.Code
			}
		}
		emit(IREvent{Kind: EvError, Code: code, Text: msg})
	}
}

func decodeResponsesResponse(body []byte) (IRResult, error) {
	var resp struct {
		ID                string            `json:"id"`
		Model             string            `json:"model"`
		Status            string            `json:"status"`
		Output            []json.RawMessage `json:"output"`
		Usage             *responsesUsage   `json:"usage"`
		IncompleteDetails *struct {
			Reason string `json:"reason"`
		} `json:"incomplete_details"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return IRResult{}, err
	}
	res := IRResult{
		ID:    resp.ID,
		Model: resp.Model,
		Usage: responsesUsageToIR(resp.Usage),
		Stop:  "stop",
	}
	if resp.Status == "incomplete" && resp.IncompleteDetails != nil {
		switch resp.IncompleteDetails.Reason {
		case "max_output_tokens":
			res.Stop = "length"
		case "content_filter":
			res.Stop = "filter"
		}
	}
	hasCalls := false
	for _, raw := range resp.Output {
		var it rItem
		if json.Unmarshal(raw, &it) != nil {
			continue
		}
		switch it.Type {
		case "message":
			res.Parts = append(res.Parts, parseResponsesContentParts(it.Content)...)
		case "reasoning":
			var sb strings.Builder
			for _, s := range it.Summary {
				sb.WriteString(s.Text)
			}
			part := IRPart{Kind: KindThinking, Text: sb.String()}
			if it.EncryptedContent != "" {
				part.Sealed = raw
				part.SealedBy = sealResponses
			}
			res.Parts = append(res.Parts, part)
		case "function_call":
			hasCalls = true
			args := strings.TrimSpace(string(it.Arguments))
			if args == "" || !json.Valid([]byte(args)) {
				args = "{}"
			}
			res.Parts = append(res.Parts, IRPart{
				Kind: KindToolCall,
				ID:   firstNonEmpty(it.CallID, it.ID),
				Name: flatNamespaceToolName(it.Namespace, it.Name),
				Args: json.RawMessage(args),
			})
		case "custom_tool_call":
			hasCalls = true
			wrapped, _ := json.Marshal(map[string]string{"input": it.Input})
			res.Parts = append(res.Parts, IRPart{
				Kind: KindToolCall,
				ID:   firstNonEmpty(it.CallID, it.ID),
				Name: flatNamespaceToolName(it.Namespace, it.Name),
				Args: wrapped,
			})
		}
	}
	if hasCalls && res.Stop == "stop" {
		res.Stop = "tool"
	}
	return res, nil
}

func (u IRUsage) responsesMap() map[string]any {
	inputTotal := u.Input + u.CacheRead + u.CacheWrite
	outputTotal := u.Output + u.Reasoning
	return map[string]any{
		"input_tokens": inputTotal,
		"input_tokens_details": map[string]any{
			"cached_tokens": u.CacheRead,
		},
		"output_tokens": outputTotal,
		"output_tokens_details": map[string]any{
			"reasoning_tokens": u.Reasoning,
		},
		"total_tokens": inputTotal + outputTotal,
	}
}

func responsesCallItem(item map[string]any, flatName string, named map[string]nsTool) map[string]any {
	if q, ok := named[flatName]; ok {
		if q.Custom {
			args, _ := item["arguments"].(string)
			out := map[string]any{
				"type":    "custom_tool_call",
				"status":  item["status"],
				"call_id": item["call_id"],
				"name":    q.Name,
				"input":   extractCustomToolInput(args),
			}
			if id, ok := item["id"]; ok {
				out["id"] = id
			}
			if q.Namespace != "" {
				out["namespace"] = q.Namespace
			}
			return out
		}
		item["name"] = q.Name
		if q.Namespace != "" {
			item["namespace"] = q.Namespace
		}
		return item
	}
	item["name"] = flatName
	return item
}

func responsesItemPrefix(flatName string, named map[string]nsTool) string {
	if q, ok := named[flatName]; ok && q.Custom {
		return "ctc_"
	}
	return "fc_"
}

// --- OpenAI Responses SSE encoder ---

type responsesSSEEncoder struct {
	w       *sseWriter
	model   string
	named   map[string]nsTool
	id      string
	created int64
	started bool
	seq     int
	itemIdx int
	open    IRKind
	itemID  string
	call    IRPart
	text    strings.Builder
	output  []any
	col     eventCollector
}

func newResponsesSSEEncoder(w *sseWriter, model string, named map[string]nsTool) *responsesSSEEncoder {
	return &responsesSSEEncoder{w: w, model: model, named: named, itemIdx: -1}
}

func (e *responsesSSEEncoder) write(typ string, fields map[string]any) {
	fields["type"] = typ
	fields["sequence_number"] = e.seq
	e.seq++
	e.w.event(typ, fields)
}

func (e *responsesSSEEncoder) responseObj(status string, extra map[string]any) map[string]any {
	output := e.output
	if output == nil {
		output = []any{}
	}
	out := map[string]any{
		"id":                  e.id,
		"object":              "response",
		"created_at":          e.created,
		"status":              status,
		"model":               e.model,
		"output":              output,
		"parallel_tool_calls": true,
		"tool_choice":         "auto",
		"tools":               []any{},
	}
	for k, v := range extra {
		out[k] = v
	}
	return out
}

func (e *responsesSSEEncoder) start(ev IREvent) {
	if e.started {
		return
	}
	e.started = true
	e.created = time.Now().Unix()
	e.id = ev.MsgID
	if e.id == "" {
		e.id = "resp_" + newShortID()
	} else if !strings.HasPrefix(e.id, "resp_") {
		e.id = "resp_" + e.id
	}
	if ev.Model != "" {
		e.model = ev.Model
	}
	e.write("response.created", map[string]any{"response": e.responseObj("in_progress", nil)})
	e.write("response.in_progress", map[string]any{"response": e.responseObj("in_progress", nil)})
}

func (e *responsesSSEEncoder) closeItem() {
	if e.open == "" {
		return
	}
	var item any
	switch e.open {
	case KindText:
		t := e.text.String()
		e.write("response.output_text.done", map[string]any{
			"item_id":       e.itemID,
			"output_index":  e.itemIdx,
			"content_index": 0,
			"text":          t,
			"logprobs":      []any{},
		})
		part := map[string]any{
			"type":        "output_text",
			"text":        t,
			"annotations": []any{},
			"logprobs":    []any{},
		}
		e.write("response.content_part.done", map[string]any{
			"item_id":       e.itemID,
			"output_index":  e.itemIdx,
			"content_index": 0,
			"part":          part,
		})
		item = map[string]any{
			"id":      e.itemID,
			"type":    "message",
			"role":    "assistant",
			"status":  "completed",
			"content": []map[string]any{part},
		}
	case KindThinking:
		t := e.text.String()
		e.write("response.reasoning_summary_text.done", map[string]any{
			"item_id":       e.itemID,
			"output_index":  e.itemIdx,
			"summary_index": 0,
			"text":          t,
		})
		part := map[string]any{"type": "summary_text", "text": t}
		e.write("response.reasoning_summary_part.done", map[string]any{
			"item_id":       e.itemID,
			"output_index":  e.itemIdx,
			"summary_index": 0,
			"part":          part,
		})
		item = map[string]any{
			"id":      e.itemID,
			"type":    "reasoning",
			"status":  "completed",
			"summary": []map[string]any{part},
		}
	case KindToolCall:
		args := strings.TrimSpace(e.text.String())
		if args == "" {
			args = "{}"
		}
		rawItem := map[string]any{
			"id":        e.itemID,
			"type":      "function_call",
			"status":    "completed",
			"call_id":   e.call.ID,
			"arguments": args,
		}
		built := responsesCallItem(rawItem, e.call.Name, e.named)
		item = built
		if q, ok := e.named[e.call.Name]; ok && q.Custom {
			in, _ := built["input"].(string)
			e.write("response.custom_tool_call_input.delta", map[string]any{
				"item_id":      e.itemID,
				"output_index": e.itemIdx,
				"delta":        in,
			})
			e.write("response.custom_tool_call_input.done", map[string]any{
				"item_id":      e.itemID,
				"output_index": e.itemIdx,
				"input":        in,
			})
		} else {
			e.write("response.function_call_arguments.done", map[string]any{
				"item_id":      e.itemID,
				"output_index": e.itemIdx,
				"call_id":      e.call.ID,
				"name":         built["name"],
				"arguments":    args,
			})
		}
	}
	e.write("response.output_item.done", map[string]any{
		"output_index": e.itemIdx,
		"item":         item,
	})
	e.output = append(e.output, item)
	e.open = ""
	e.itemID = ""
	e.text.Reset()
}

func (e *responsesSSEEncoder) openItem(k IRKind, prefix string, item map[string]any) {
	e.closeItem()
	e.itemIdx++
	e.open = k
	e.itemID = prefix + newShortID()
	item["id"] = e.itemID
	e.write("response.output_item.added", map[string]any{
		"output_index": e.itemIdx,
		"item":         item,
	})
}

func (e *responsesSSEEncoder) event(ev IREvent) {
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
		if e.open != KindText {
			e.openItem(KindText, "msg_", map[string]any{
				"type":    "message",
				"role":    "assistant",
				"status":  "in_progress",
				"content": []any{},
			})
			e.write("response.content_part.added", map[string]any{
				"item_id":       e.itemID,
				"output_index":  e.itemIdx,
				"content_index": 0,
				"part":          map[string]any{"type": "output_text", "text": "", "annotations": []any{}, "logprobs": []any{}},
			})
		}
		e.text.WriteString(ev.Text)
		e.write("response.output_text.delta", map[string]any{
			"item_id":       e.itemID,
			"output_index":  e.itemIdx,
			"content_index": 0,
			"delta":         ev.Text,
			"logprobs":      []any{},
		})
	case EvThinkStart:
		if e.open == KindThinking {
			e.closeItem()
		}
	case EvThink:
		if ev.Text == "" {
			return
		}
		if e.open != KindThinking {
			e.openItem(KindThinking, "rs_", map[string]any{
				"type":    "reasoning",
				"status":  "in_progress",
				"summary": []any{},
			})
			e.write("response.reasoning_summary_part.added", map[string]any{
				"item_id":       e.itemID,
				"output_index":  e.itemIdx,
				"summary_index": 0,
				"part":          map[string]any{"type": "summary_text", "text": ""},
			})
		}
		e.text.WriteString(ev.Text)
		e.write("response.reasoning_summary_text.delta", map[string]any{
			"item_id":       e.itemID,
			"output_index":  e.itemIdx,
			"summary_index": 0,
			"delta":         ev.Text,
		})
	case EvToolStart:
		cid := ev.ID
		if cid == "" {
			cid = "call_" + newShortID()
		}
		e.call = IRPart{Kind: KindToolCall, ID: cid, Name: ev.Name}
		prefix := responsesItemPrefix(ev.Name, e.named)
		raw := map[string]any{
			"type":      "function_call",
			"status":    "in_progress",
			"call_id":   cid,
			"arguments": "",
		}
		built := responsesCallItem(raw, ev.Name, e.named)
		e.openItem(KindToolCall, prefix, built)
	case EvToolArgs:
		if e.open == KindToolCall && ev.Text != "" {
			e.text.WriteString(ev.Text)
			// Custom tools unwrap their JSON {"input": "..."} string at closeItem.
			if q, ok := e.named[e.call.Name]; !ok || !q.Custom {
				e.write("response.function_call_arguments.delta", map[string]any{
					"item_id":      e.itemID,
					"output_index": e.itemIdx,
					"delta":        ev.Text,
				})
			}
		}
	case EvError:
		e.closeItem()
		code := ev.Code
		if code == "" {
			code = "server_error"
		}
		e.write("response.failed", map[string]any{
			"response": e.responseObj("failed", map[string]any{
				"error": map[string]any{"code": code, "message": ev.Text},
			}),
		})
	}
	e.col.add(ev)
}

func (e *responsesSSEEncoder) finish() IRResult {
	if !e.started {
		e.start(IREvent{})
	}
	e.closeItem()
	res := e.col.finish()
	status, typ := "completed", "response.completed"
	extra := map[string]any{
		"usage":              res.Usage.responsesMap(),
		"incomplete_details": nil,
	}
	if res.Stop == "length" || res.Stop == "filter" {
		status, typ = "incomplete", "response.incomplete"
		reason := "max_output_tokens"
		if res.Stop == "filter" {
			reason = "content_filter"
		}
		extra["incomplete_details"] = map[string]any{"reason": reason}
	}
	e.write(typ, map[string]any{"response": e.responseObj(status, extra)})
	return res
}

func renderResponsesResponse(res IRResult, model string, named map[string]nsTool) []byte {
	output := make([]any, 0, len(res.Parts))
	for _, p := range res.Parts {
		switch p.Kind {
		case KindText:
			output = append(output, map[string]any{
				"id":     "msg_" + newShortID(),
				"type":   "message",
				"role":   "assistant",
				"status": "completed",
				"content": []map[string]any{{
					"type":        "output_text",
					"text":        p.Text,
					"annotations": []any{},
				}},
			})
		case KindThinking:
			if p.sealedBy(sealResponses) {
				output = append(output, p.Sealed)
				continue
			}
			if p.Text == "" {
				continue
			}
			output = append(output, map[string]any{
				"id":      "rs_" + newShortID(),
				"type":    "reasoning",
				"status":  "completed",
				"summary": []map[string]any{{"type": "summary_text", "text": p.Text}},
			})
		case KindToolCall:
			cid := p.ID
			if cid == "" {
				cid = "call_" + newShortID()
			}
			raw := map[string]any{
				"id":        responsesItemPrefix(p.Name, named) + newShortID(),
				"type":      "function_call",
				"status":    "completed",
				"call_id":   cid,
				"arguments": argsString(p),
			}
			output = append(output, responsesCallItem(raw, p.Name, named))
		}
	}
	id := res.ID
	if id == "" {
		id = "resp_" + newShortID()
	} else if !strings.HasPrefix(id, "resp_") {
		id = "resp_" + id
	}
	if res.Model != "" {
		model = res.Model
	}
	status := "completed"
	var incomplete any
	if res.Stop == "length" {
		status = "incomplete"
		incomplete = map[string]any{"reason": "max_output_tokens"}
	} else if res.Stop == "filter" {
		status = "incomplete"
		incomplete = map[string]any{"reason": "content_filter"}
	}
	reply := map[string]any{
		"id":                 id,
		"object":             "response",
		"created_at":         time.Now().Unix(),
		"status":             status,
		"model":              model,
		"output":             output,
		"usage":              res.Usage.responsesMap(),
		"incomplete_details": incomplete,
	}
	b, _ := json.Marshal(reply)
	return b
}
