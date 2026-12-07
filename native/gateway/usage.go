package main

import (
	"bytes"
	"encoding/json"
	"strings"
)

type parsedResponse struct {
	ResponseID      string
	ServedModel     string
	Input           int64
	Output          int64
	CacheRead       int64
	CacheWrite      int64
	Reasoning       int64
	HasFirstToken   bool
	StreamErrorType string
	StreamErrorText string
}

type anthropicUsage struct {
	InputTokens              *int64 `json:"input_tokens"`
	OutputTokens             *int64 `json:"output_tokens"`
	CacheReadInputTokens     *int64 `json:"cache_read_input_tokens"`
	CacheCreationInputTokens *int64 `json:"cache_creation_input_tokens"`
}

type anthropicError struct {
	Type    string `json:"type"`
	Message string `json:"message"`
}

type anthropicEvent struct {
	Type    string `json:"type"`
	Message *struct {
		ID    string          `json:"id"`
		Model string          `json:"model"`
		Usage *anthropicUsage `json:"usage"`
	} `json:"message"`
	Usage *anthropicUsage `json:"usage"`
	Error *anthropicError `json:"error"`
}

type anthropicMessageResponse struct {
	ID    string          `json:"id"`
	Model string          `json:"model"`
	Usage *anthropicUsage `json:"usage"`
}

func applyAnthropicUsage(u *anthropicUsage, out *parsedResponse) {
	if u == nil {
		return
	}
	if u.InputTokens != nil {
		out.Input = nonNeg(*u.InputTokens)
	}
	if u.OutputTokens != nil {
		out.Output = nonNeg(*u.OutputTokens)
	}
	if u.CacheReadInputTokens != nil {
		out.CacheRead = nonNeg(*u.CacheReadInputTokens)
	}
	if u.CacheCreationInputTokens != nil {
		out.CacheWrite = nonNeg(*u.CacheCreationInputTokens)
	}
}

func parseAnthropicSSE(payload []byte, out *parsedResponse) {
	var ev anthropicEvent
	if err := json.Unmarshal(payload, &ev); err != nil {
		return
	}
	switch ev.Type {
	case "message_start":
		if ev.Message != nil {
			if ev.Message.ID != "" {
				out.ResponseID = ev.Message.ID
			}
			if ev.Message.Model != "" {
				out.ServedModel = ev.Message.Model
			}
			applyAnthropicUsage(ev.Message.Usage, out)
		}
	case "content_block_delta":
		out.HasFirstToken = true
	case "message_delta":
		applyAnthropicUsage(ev.Usage, out)
	case "error":
		if ev.Error != nil {
			out.StreamErrorType = ev.Error.Type
			out.StreamErrorText = ev.Error.Message
		}
		if out.StreamErrorText == "" {
			out.StreamErrorText = string(payload)
		}
	}
}

func parseAnthropicJSON(body []byte, out *parsedResponse) {
	var resp anthropicMessageResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		return
	}
	if resp.ID != "" {
		out.ResponseID = resp.ID
	}
	if resp.Model != "" {
		out.ServedModel = resp.Model
	}
	applyAnthropicUsage(resp.Usage, out)
}

type chatUsage struct {
	PromptTokens             int64 `json:"prompt_tokens"`
	CompletionTokens         int64 `json:"completion_tokens"`
	InputTokens              int64 `json:"input_tokens"`
	OutputTokens             int64 `json:"output_tokens"`
	TotalTokens              int64 `json:"total_tokens"`
	PromptCacheHitTokens     int64 `json:"prompt_cache_hit_tokens"`
	CachedTokens             int64 `json:"cached_tokens"`
	CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
	CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
	ReasoningTokens          int64 `json:"reasoning_tokens"`
	PromptTokensDetails      *struct {
		CachedTokens        int64 `json:"cached_tokens"`
		CacheCreationTokens int64 `json:"cache_creation_tokens"`
		CacheWriteTokens    int64 `json:"cache_write_tokens"`
	} `json:"prompt_tokens_details"`
	CompletionTokensDetails *struct {
		ReasoningTokens int64 `json:"reasoning_tokens"`
	} `json:"completion_tokens_details"`
}

type chatDelta struct {
	Content          string            `json:"content"`
	ReasoningContent string            `json:"reasoning_content"`
	Reasoning        string            `json:"reasoning"`
	Refusal          string            `json:"refusal"`
	ToolCalls        []json.RawMessage `json:"tool_calls"`
}

type chatStreamError struct {
	Type    string `json:"type"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

type chatChunk struct {
	ID      string `json:"id"`
	Model   string `json:"model"`
	Choices []struct {
		Delta *chatDelta `json:"delta"`
	} `json:"choices"`
	Usage *chatUsage       `json:"usage"`
	Error *chatStreamError `json:"error"`
}

type chatResponse struct {
	ID    string     `json:"id"`
	Model string     `json:"model"`
	Usage *chatUsage `json:"usage"`
}

func applyChatUsage(u *chatUsage, out *parsedResponse) {
	if u == nil {
		return
	}
	rawInput := nonNeg(u.PromptTokens)
	if rawInput == 0 && u.InputTokens > 0 {
		rawInput = u.InputTokens
	}
	rawOutput := nonNeg(u.CompletionTokens)
	if rawOutput == 0 && u.OutputTokens > 0 {
		rawOutput = u.OutputTokens
	}
	total := nonNeg(u.TotalTokens)

	var cacheRead int64
	if u.PromptTokensDetails != nil && u.PromptTokensDetails.CachedTokens > 0 {
		cacheRead = u.PromptTokensDetails.CachedTokens
	} else if u.PromptCacheHitTokens > 0 {
		cacheRead = u.PromptCacheHitTokens
	} else if u.CachedTokens > 0 {
		cacheRead = u.CachedTokens
	} else if u.CacheReadInputTokens > 0 {
		cacheRead = u.CacheReadInputTokens
	}

	var cacheWrite int64
	if u.PromptTokensDetails != nil && u.PromptTokensDetails.CacheWriteTokens > 0 {
		cacheWrite = u.PromptTokensDetails.CacheWriteTokens
	} else if u.PromptTokensDetails != nil && u.PromptTokensDetails.CacheCreationTokens > 0 {
		cacheWrite = u.PromptTokensDetails.CacheCreationTokens
	} else if u.CacheCreationInputTokens > 0 {
		cacheWrite = u.CacheCreationInputTokens
	}

	var reasoning int64
	if u.CompletionTokensDetails != nil && u.CompletionTokensDetails.ReasoningTokens > 0 {
		reasoning = u.CompletionTokensDetails.ReasoningTokens
	} else if u.ReasoningTokens > 0 {
		reasoning = u.ReasoningTokens
	}

	input := splitNonCachedInput(rawInput, rawOutput, cacheRead, cacheWrite, total)
	output := splitOutputFromReasoning(rawInput, input, rawOutput, cacheRead, cacheWrite, reasoning, total)

	out.Input = input
	out.Output = output
	out.CacheRead = cacheRead
	out.CacheWrite = cacheWrite
	out.Reasoning = reasoning
}

func parseChatSSE(payload []byte, out *parsedResponse) {
	if bytes.Equal(payload, []byte("[DONE]")) {
		return
	}
	var chunk chatChunk
	if err := json.Unmarshal(payload, &chunk); err != nil {
		return
	}
	if chunk.ID != "" && out.ResponseID == "" {
		out.ResponseID = chunk.ID
	}
	if chunk.Model != "" {
		out.ServedModel = chunk.Model
	}
	if !out.HasFirstToken {
		for _, ch := range chunk.Choices {
			if ch.Delta == nil {
				continue
			}
			if ch.Delta.Content != "" || ch.Delta.ReasoningContent != "" || ch.Delta.Reasoning != "" || ch.Delta.Refusal != "" || len(ch.Delta.ToolCalls) > 0 {
				out.HasFirstToken = true
				break
			}
		}
	}
	if chunk.Usage != nil {
		applyChatUsage(chunk.Usage, out)
	}
	if chunk.Error != nil {
		out.StreamErrorType = firstNonEmpty(chunk.Error.Code, chunk.Error.Type)
		out.StreamErrorText = chunk.Error.Message
		if out.StreamErrorText == "" {
			out.StreamErrorText = string(payload)
		}
	}
}

func parseChatJSON(body []byte, out *parsedResponse) {
	var resp chatResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		return
	}
	if resp.ID != "" {
		out.ResponseID = resp.ID
	}
	if resp.Model != "" {
		out.ServedModel = resp.Model
	}
	applyChatUsage(resp.Usage, out)
}

type responsesUsage struct {
	InputTokens              int64 `json:"input_tokens"`
	OutputTokens             int64 `json:"output_tokens"`
	TotalTokens              int64 `json:"total_tokens"`
	CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
	CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
	InputTokensDetails       *struct {
		CachedTokens        int64 `json:"cached_tokens"`
		CacheCreationTokens int64 `json:"cache_creation_tokens"`
		CacheWriteTokens    int64 `json:"cache_write_tokens"`
	} `json:"input_tokens_details"`
	OutputTokensDetails *struct {
		ReasoningTokens int64 `json:"reasoning_tokens"`
	} `json:"output_tokens_details"`
}

type responsesError struct {
	Code    string `json:"code"`
	Type    string `json:"type"`
	Message string `json:"message"`
}

type responsesBody struct {
	ID    string          `json:"id"`
	Model string          `json:"model"`
	Usage *responsesUsage `json:"usage"`
	Error *responsesError `json:"error"`
}

type responsesEvent struct {
	Type     string          `json:"type"`
	Response *responsesBody  `json:"response"`
	Error    *responsesError `json:"error"`
}

func applyResponsesUsage(u *responsesUsage, out *parsedResponse) {
	if u == nil {
		return
	}
	rawInput := nonNeg(u.InputTokens)
	rawOutput := nonNeg(u.OutputTokens)
	total := nonNeg(u.TotalTokens)

	var cacheRead int64
	if u.InputTokensDetails != nil && u.InputTokensDetails.CachedTokens > 0 {
		cacheRead = u.InputTokensDetails.CachedTokens
	} else if u.CacheReadInputTokens > 0 {
		cacheRead = u.CacheReadInputTokens
	}

	var cacheWrite int64
	if u.InputTokensDetails != nil && u.InputTokensDetails.CacheWriteTokens > 0 {
		cacheWrite = u.InputTokensDetails.CacheWriteTokens
	} else if u.InputTokensDetails != nil && u.InputTokensDetails.CacheCreationTokens > 0 {
		cacheWrite = u.InputTokensDetails.CacheCreationTokens
	} else if u.CacheCreationInputTokens > 0 {
		cacheWrite = u.CacheCreationInputTokens
	}

	var reasoning int64
	if u.OutputTokensDetails != nil && u.OutputTokensDetails.ReasoningTokens > 0 {
		reasoning = u.OutputTokensDetails.ReasoningTokens
	}

	input := splitNonCachedInput(rawInput, rawOutput, cacheRead, cacheWrite, total)
	output := splitOutputFromReasoning(rawInput, input, rawOutput, cacheRead, cacheWrite, reasoning, total)

	out.Input = input
	out.Output = output
	out.CacheRead = cacheRead
	out.CacheWrite = cacheWrite
	out.Reasoning = reasoning
}

func parseResponsesSSE(payload []byte, out *parsedResponse) {
	if bytes.Equal(payload, []byte("[DONE]")) {
		return
	}
	var ev responsesEvent
	if err := json.Unmarshal(payload, &ev); err != nil {
		return
	}
	switch ev.Type {
	case "response.output_text.delta",
		"response.reasoning_summary_text.delta",
		"response.reasoning_text.delta",
		"response.reasoning.delta",
		"response.function_call_arguments.delta",
		"response.custom_tool_call_input.delta",
		"response.refusal.delta",
		"response.audio.delta":
		out.HasFirstToken = true
	}
	if ev.Response != nil {
		if ev.Response.ID != "" {
			out.ResponseID = ev.Response.ID
		}
		if ev.Response.Model != "" {
			out.ServedModel = ev.Response.Model
		}
		if ev.Response.Usage != nil {
			applyResponsesUsage(ev.Response.Usage, out)
		}
		if ev.Response.Error != nil {
			out.StreamErrorType = firstNonEmpty(ev.Response.Error.Code, ev.Response.Error.Type)
			out.StreamErrorText = ev.Response.Error.Message
		}
	}
	if ev.Type == "error" && ev.Error != nil {
		out.StreamErrorType = firstNonEmpty(ev.Error.Code, ev.Error.Type)
		out.StreamErrorText = ev.Error.Message
		if out.StreamErrorText == "" {
			out.StreamErrorText = string(payload)
		}
	}
}

func parseResponsesJSON(body []byte, out *parsedResponse) {
	var resp responsesBody
	if err := json.Unmarshal(body, &resp); err != nil {
		return
	}
	if resp.ID != "" {
		out.ResponseID = resp.ID
	}
	if resp.Model != "" {
		out.ServedModel = resp.Model
	}
	applyResponsesUsage(resp.Usage, out)
}

func parseSSEData(protocol string, payload []byte, out *parsedResponse) {
	payload = bytes.TrimSpace(payload)
	if len(payload) == 0 {
		return
	}
	switch protocol {
	case ProtocolAnthropic:
		parseAnthropicSSE(payload, out)
	case ProtocolChat:
		parseChatSSE(payload, out)
	case ProtocolResponses:
		parseResponsesSSE(payload, out)
	}
}

func parseNonStreamJSON(protocol string, body []byte, out *parsedResponse) {
	switch protocol {
	case ProtocolAnthropic:
		parseAnthropicJSON(body, out)
	case ProtocolChat:
		parseChatJSON(body, out)
	case ProtocolResponses:
		parseResponsesJSON(body, out)
	}
}

// extractSSEData returns the payload after "data:" (with optional single leading space), or ok=false.
func extractSSEData(line []byte) ([]byte, bool) {
	trimmed := bytes.TrimRight(line, "\r\n")
	if !bytes.HasPrefix(trimmed, []byte("data:")) {
		return nil, false
	}
	rest := trimmed[len("data:"):]
	if len(rest) > 0 && rest[0] == ' ' {
		rest = rest[1:]
	}
	return rest, true
}

func splitNonCachedInput(rawInput, rawOutput, cacheRead, cacheWrite, total int64) int64 {
	if cacheRead == 0 && cacheWrite == 0 {
		return rawInput
	}
	// OpenAI prompt_tokens / input_tokens include cached tokens; keep rawInput only if total proves cache was excluded.
	if total > 0 && rawInput+cacheRead+cacheWrite+rawOutput == total {
		return rawInput
	}
	return nonNeg(rawInput - cacheRead - cacheWrite)
}

func splitOutputFromReasoning(rawInput, input, rawOutput, cacheRead, cacheWrite, reasoning, total int64) int64 {
	if reasoning == 0 {
		return rawOutput
	}
	// OpenAI completion_tokens / output_tokens include reasoning_tokens; subtract so output + reasoning matches total output.
	if total > 0 && (rawInput+rawOutput+reasoning == total || input+cacheRead+cacheWrite+rawOutput+reasoning == total) {
		return rawOutput
	}
	return nonNeg(rawOutput - reasoning)
}

func nonNeg(v int64) int64 {
	if v < 0 {
		return 0
	}
	return v
}

func isSSEContentType(ct string) bool {
	return strings.Contains(strings.ToLower(ct), "text/event-stream")
}
