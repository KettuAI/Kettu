package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTranslateAnthropicToChatStreamingAndTools(t *testing.T) {
	var seenPath string
	var seenBody map[string]any
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath = r.URL.Path
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &seenBody)

		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		sse := strings.Join([]string{
			`data: {"id":"chatcmpl-magpie-1","object":"chat.completion.chunk","model":"deepseek/deepseek-flash","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}`,
			``,
			`data: {"id":"chatcmpl-magpie-1","object":"chat.completion.chunk","model":"deepseek/deepseek-flash","choices":[{"index":0,"delta":{"reasoning_content":"Let me inspect the file."},"finish_reason":null}]}`,
			``,
			`data: {"id":"chatcmpl-magpie-1","object":"chat.completion.chunk","model":"deepseek/deepseek-flash","choices":[{"index":0,"delta":{"content":"Reading now."},"finish_reason":null}]}`,
			``,
			`data: {"id":"chatcmpl-magpie-1","object":"chat.completion.chunk","model":"deepseek/deepseek-flash","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call:read|1","type":"function","function":{"name":"read_file","arguments":"{\"path\":"}}]},"finish_reason":null}]}`,
			``,
			`data: {"id":"chatcmpl-magpie-1","object":"chat.completion.chunk","model":"deepseek/deepseek-flash","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"README.md\"}"}}]},"finish_reason":null}]}`,
			``,
			`data: {"id":"chatcmpl-magpie-1","object":"chat.completion.chunk","model":"deepseek/deepseek-flash","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`,
			``,
			`data: {"id":"chatcmpl-magpie-1","object":"chat.completion.chunk","model":"deepseek/deepseek-flash","choices":[],"usage":{"prompt_tokens":120,"completion_tokens":45,"total_tokens":165,"prompt_tokens_details":{"cached_tokens":40},"completion_tokens_details":{"reasoning_tokens":15}}}`,
			``,
			`data: [DONE]`,
			``,
		}, "\n")
		_, _ = io.WriteString(w, sse)
	}))
	defer upstream.Close()

	gw, state, _, dataDir := newTestGateway(t, nil)
	state.SetProviders([]ProviderConfig{{
		ID:        "magpie",
		Endpoints: Endpoints{Chat: upstream.URL + "/v1"},
		Local:     true,
	}})
	state.AddSession("sess-claude", Source{Kind: "session", Agent: "claude-code", Session: "s-1"}, "magpie")

	srv := httptest.NewServer(gw)
	defer srv.Close()

	// Claude Code sends an Anthropic Messages request to a Chat-only provider (e.g. Magpie imported from Pi).
	reqBody := `{
		"model": "deepseek/deepseek-flash",
		"max_tokens": 4096,
		"stream": true,
		"system": [{"type": "text", "text": "You are Claude Code."}],
		"thinking": {"type": "enabled", "budget_tokens": 10000},
		"tools": [{
			"name": "read_file",
			"description": "Read a file",
			"input_schema": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}
		}],
		"messages": [
			{"role": "user", "content": [{"type": "text", "text": "Read README.md"}]}
		]
	}`

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages", strings.NewReader(reqBody))
	req.Header.Set("x-api-key", "sess-claude")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	gotRaw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.StatusCode, string(gotRaw))
	}
	if seenPath != "/v1/chat/completions" {
		t.Fatalf("upstream path: got %q, want /v1/chat/completions", seenPath)
	}
	if seenBody["model"] != "deepseek/deepseek-flash" || seenBody["reasoning_effort"] != "medium" {
		t.Fatalf("unexpected upstream body: %+v", seenBody)
	}

	got := string(gotRaw)
	for _, want := range []string{
		"event: message_start",
		`"type":"thinking_delta"`,
		`"thinking":"Let me inspect the file."`,
		`"type":"text_delta"`,
		`"text":"Reading now."`,
		`"type":"tool_use"`,
		`"name":"read_file"`,
		`"type":"input_json_delta"`,
		`"stop_reason":"tool_use"`,
		"event: message_stop",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing %q in translated Anthropic SSE:\n%s", want, got)
		}
	}
	// Unsafe characters in upstream tool call id ("call:read|1") must be safely encoded for Anthropic.
	if strings.Contains(got, `"id":"call:read|1"`) {
		t.Fatalf("unsafe tool call id leaked into Anthropic SSE:\n%s", got)
	}
	wantSafeID := anthropicOutID("call:read|1")
	if !strings.Contains(got, `"id":"`+wantSafeID+`"`) {
		t.Fatalf("expected encoded tool id %q in Anthropic SSE:\n%s", wantSafeID, got)
	}
	if anthropicInID(wantSafeID) != "call:read|1" {
		t.Fatalf("anthropicInID round-trip failed")
	}

	// Verify usage record was written accurately.
	files, _ := filepath.Glob(filepath.Join(dataDir, "gateway", "requests-*.jsonl"))
	if len(files) != 1 {
		t.Fatalf("expected 1 jsonl file, got %v", files)
	}
	rawRec, _ := os.ReadFile(files[0])
	var rec RequestRecord
	if err := json.Unmarshal(bytes.TrimSpace(rawRec), &rec); err != nil {
		t.Fatalf("unmarshal record: %v", err)
	}
	if rec.Protocol != ProtocolAnthropic || rec.Input != 80 || rec.CacheRead != 40 || rec.Output != 30 || rec.Reasoning != 15 || rec.TTFTMs == nil {
		t.Fatalf("unexpected usage record: %+v", rec)
	}
}

func TestTranslateAnthropicToResponsesViaModelProtocolHint(t *testing.T) {
	var seenPath string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath = r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"id": "resp_luna_1",
			"object": "response",
			"status": "completed",
			"model": "auto/gpt-6-luna",
			"output": [
				{"id": "rs_1", "type": "reasoning", "status": "completed", "summary": [{"type": "summary_text", "text": "Plan step"}]},
				{"id": "msg_1", "type": "message", "role": "assistant", "status": "completed", "content": [{"type": "output_text", "text": "Hello from Luna"}]}
			],
			"usage": {"input_tokens": 50, "input_tokens_details": {"cached_tokens": 10}, "output_tokens": 25, "output_tokens_details": {"reasoning_tokens": 5}, "total_tokens": 75}
		}`))
	}))
	defer upstream.Close()

	gw, state, _, _ := newTestGateway(t, nil)
	state.SetProviders([]ProviderConfig{{
		ID: "magpie",
		Endpoints: Endpoints{
			Chat:      upstream.URL + "/v1",
			Responses: upstream.URL + "/v1",
		},
		Local: true,
		Models: []ModelSpec{
			{ID: "auto/gpt-6-luna", Protocols: []string{ProtocolResponses}},
			{ID: "deepseek/deepseek-flash", Protocols: []string{ProtocolChat}},
		},
	}})
	state.AddSession("sess-claude-luna", Source{Kind: "session", Agent: "claude-code", Session: "s-2"}, "magpie")

	srv := httptest.NewServer(gw)
	defer srv.Close()

	// Model explicitly declares responses protocol, so Anthropic request translates to /v1/responses.
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages", strings.NewReader(`{
		"model": "auto/gpt-6-luna",
		"max_tokens": 1024,
		"messages": [{"role": "user", "content": "Hi"}]
	}`))
	req.Header.Set("x-api-key", "sess-claude-luna")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.StatusCode, string(raw))
	}
	if seenPath != "/v1/responses" {
		t.Fatalf("upstream path: got %q, want /v1/responses", seenPath)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("unmarshal anthropic response: %v", err)
	}
	if out["type"] != "message" || out["stop_reason"] != "end_turn" {
		t.Fatalf("unexpected anthropic response: %s", string(raw))
	}
	if !strings.Contains(string(raw), "Hello from Luna") || !strings.Contains(string(raw), "Plan step") {
		t.Fatalf("missing translated content: %s", string(raw))
	}
}

func TestTranslateResponsesToAnthropicWithCodexCustomTool(t *testing.T) {
	var seenPath string
	var seenAnthropicVersion string
	var seenBody map[string]any
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath = r.URL.Path
		seenAnthropicVersion = r.Header.Get("anthropic-version")
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &seenBody)

		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		sse := strings.Join([]string{
			`event: message_start`,
			`data: {"type":"message_start","message":{"id":"msg_ant_1","type":"message","role":"assistant","model":"claude-sonnet-4-6","usage":{"input_tokens":90,"output_tokens":1}}}`,
			``,
			`event: content_block_start`,
			`data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_patch_1","name":"apply_patch","input":{}}}`,
			``,
			`event: content_block_delta`,
			`data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"input\":\"*** Begin Patch\\n*** End Patch\"}"}}`,
			``,
			`event: content_block_stop`,
			`data: {"type":"content_block_stop","index":0}`,
			``,
			`event: message_delta`,
			`data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":20}}`,
			``,
			`event: message_stop`,
			`data: {"type":"message_stop"}`,
			``,
		}, "\n")
		_, _ = io.WriteString(w, sse)
	}))
	defer upstream.Close()

	gw, state, _, _ := newTestGateway(t, nil)
	state.SetProviders([]ProviderConfig{{
		ID:        "anthropic",
		Endpoints: Endpoints{Anthropic: upstream.URL},
		Key:       "sk-ant-secret",
		Auth:      "x-api-key",
	}})
	state.AddSession("sess-codex", Source{Kind: "session", Agent: "codex", Session: "s-3"}, "anthropic")

	srv := httptest.NewServer(gw)
	defer srv.Close()

	// Codex sends a Responses request with a Codex `custom` tool (apply_patch) to an Anthropic-only provider.
	reqBody := `{
		"model": "claude-sonnet-4-6",
		"stream": true,
		"instructions": "Be concise.",
		"tools": [{
			"type": "custom",
			"name": "apply_patch",
			"description": "Apply a patch",
			"format": {"type": "grammar", "syntax": "lark", "definition": "start: TEXT"}
		}],
		"input": [{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Fix foo"}]}]
	}`

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/responses", strings.NewReader(reqBody))
	req.Header.Set("Authorization", "Bearer sess-codex")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.StatusCode, string(raw))
	}
	if seenPath != "/v1/messages" || seenAnthropicVersion != "2023-06-01" {
		t.Fatalf("unexpected upstream call: path=%q version=%q", seenPath, seenAnthropicVersion)
	}
	got := string(raw)
	for _, want := range []string{
		"event: response.created",
		`"type":"custom_tool_call"`,
		`"name":"apply_patch"`,
		"event: response.custom_tool_call_input.done",
		"*** Begin Patch",
		"event: response.completed",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing %q in translated Responses SSE:\n%s", want, got)
		}
	}
}

func TestTranslateChatToAnthropicStreamingAndNonStream(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &req)
		if req["stream"] == true {
			w.Header().Set("Content-Type", "text/event-stream")
			sse := strings.Join([]string{
				`event: message_start`,
				`data: {"type":"message_start","message":{"id":"msg_c2a","type":"message","role":"assistant","model":"claude-sonnet-4-6","usage":{"input_tokens":30,"output_tokens":1}}}`,
				``,
				`event: content_block_start`,
				`data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
				``,
				`event: content_block_delta`,
				`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi!"}}`,
				``,
				`event: message_delta`,
				`data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}`,
				``,
				`event: message_stop`,
				`data: {"type":"message_stop"}`,
				``,
			}, "\n")
			_, _ = io.WriteString(w, sse)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"msg_ns","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[{"type":"text","text":"Plain answer"}],"stop_reason":"end_turn","usage":{"input_tokens":12,"output_tokens":4}}`))
	}))
	defer upstream.Close()

	gw, state, _, _ := newTestGateway(t, nil)
	state.SetProviders([]ProviderConfig{{
		ID:        "anthropic",
		Endpoints: Endpoints{Anthropic: upstream.URL},
		Key:       "sk-ant-1",
	}})
	state.AddSession("sess-pi", Source{Kind: "session", Agent: "pi", Session: "s-4"}, "anthropic")

	srv := httptest.NewServer(gw)
	defer srv.Close()

	// Streaming Chat -> Anthropic
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"claude-sonnet-4-6","stream":true,"messages":[{"role":"user","content":"Hello"}]}`))
	req.Header.Set("Authorization", "Bearer sess-pi")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do stream: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"content":"Hi!"`) || !strings.Contains(string(raw), "[DONE]") {
		t.Fatalf("chat->anthropic stream failed: status=%d body=%s", resp.StatusCode, string(raw))
	}

	// Non-streaming Chat -> Anthropic
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"claude-sonnet-4-6","stream":false,"messages":[{"role":"user","content":"Hello"}]}`))
	req.Header.Set("Authorization", "Bearer sess-pi")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do non-stream: %v", err)
	}
	raw, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"Plain answer"`) || !strings.Contains(string(raw), `"chat.completion"`) {
		t.Fatalf("chat->anthropic non-stream failed: status=%d body=%s", resp.StatusCode, string(raw))
	}
}

func TestCountTokensPassthroughAndLocalEstimateFallback(t *testing.T) {
	anthropicUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/messages/count_tokens" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"input_tokens":321}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer anthropicUpstream.Close()

	openaiUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer openaiUpstream.Close()

	gw, state, _, _ := newTestGateway(t, nil)
	state.SetProviders([]ProviderConfig{
		{ID: "ant", Endpoints: Endpoints{Anthropic: anthropicUpstream.URL}, Key: "sk-ant"},
		{ID: "oai", Endpoints: Endpoints{Chat: openaiUpstream.URL + "/v1"}, Key: "sk-oai"},
	})
	state.AddSession("sess-ant", Source{Kind: "session", Agent: "claude-code", Session: "s-a"}, "ant")
	state.AddSession("sess-oai", Source{Kind: "session", Agent: "claude-code", Session: "s-o"}, "oai")

	srv := httptest.NewServer(gw)
	defer srv.Close()

	payload := `{"model":"test-model","system":"System prompt","messages":[{"role":"user","content":"Count these tokens please."}]}`

	// Native Anthropic provider forwards to /v1/messages/count_tokens.
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages/count_tokens", strings.NewReader(payload))
	req.Header.Set("x-api-key", "sess-ant")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do ant: %v", err)
	}
	var out1 struct {
		InputTokens int64 `json:"input_tokens"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&out1)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || out1.InputTokens != 321 {
		t.Fatalf("native count_tokens: status=%d tokens=%d", resp.StatusCode, out1.InputTokens)
	}

	// OpenAI-only provider computes local token estimate without failing.
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/v1/messages/count_tokens", strings.NewReader(payload))
	req.Header.Set("x-api-key", "sess-oai")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do oai: %v", err)
	}
	var out2 struct {
		InputTokens int64 `json:"input_tokens"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&out2)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || out2.InputTokens <= 0 {
		t.Fatalf("fallback count_tokens: status=%d tokens=%d", resp.StatusCode, out2.InputTokens)
	}
}

func TestTranslatedErrorFormatMatchesClientProtocol(t *testing.T) {
	openaiUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":{"type":"rate_limit_error","message":"slow down sk-secret-123456"}}`))
	}))
	defer openaiUpstream.Close()

	gw, state, _, _ := newTestGateway(t, nil)
	state.SetProviders([]ProviderConfig{{
		ID:        "oai",
		Endpoints: Endpoints{Chat: openaiUpstream.URL + "/v1"},
		Key:       "sk-secret-123456",
	}})
	state.AddSession("sess-err", Source{Kind: "session", Agent: "claude-code", Session: "s-e"}, "oai")

	srv := httptest.NewServer(gw)
	defer srv.Close()

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages", strings.NewReader(`{"model":"gpt-5","max_tokens":100,"messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("x-api-key", "sess-err")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("status=%d body=%s", resp.StatusCode, string(raw))
	}
	if !strings.Contains(string(raw), `"type":"error"`) || strings.Contains(string(raw), "sk-secret-123456") {
		t.Fatalf("error format/redaction failed: %s", string(raw))
	}
}

func TestTranslateInterleavedParallelToolCallsAndInlineThinkTags(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		sse := strings.Join([]string{
			`data: {"id":"chatcmpl-par","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"<thi"},"finish_reason":null}]}`,
			``,
			`data: {"id":"chatcmpl-par","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"content":"nk>checking</think>Running tools"},"finish_reason":null}]}`,
			``,
			`data: {"id":"chatcmpl-par","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"read","arguments":"{\"p\":"}},{"index":1,"id":"call_b","type":"function","function":{"name":"glob","arguments":"{\"g\":"}}]},"finish_reason":null}]}`,
			``,
			`data: {"id":"chatcmpl-par","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"a.go\"}"}},{"index":1,"function":{"arguments":"\"*.go\"}"}}]},"finish_reason":null}]}`,
			``,
			`data: {"id":"chatcmpl-par","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`,
			``,
			`data: [DONE]`,
			``,
		}, "\n")
		_, _ = io.WriteString(w, sse)
	}))
	defer upstream.Close()

	gw, state, _, _ := newTestGateway(t, nil)
	state.SetProviders([]ProviderConfig{{
		ID:        "chatonly",
		Endpoints: Endpoints{Chat: upstream.URL + "/v1"},
		Local:     true,
	}})
	state.AddSession("sess-par", Source{Kind: "session", Agent: "claude-code", Session: "s-p"}, "chatonly")

	srv := httptest.NewServer(gw)
	defer srv.Close()

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages", strings.NewReader(`{"model":"m","max_tokens":100,"stream":true,"messages":[{"role":"user","content":"go"}]}`))
	req.Header.Set("x-api-key", "sess-par")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	got := string(raw)
	if strings.Count(got, `"id":"call_a"`) != 1 || strings.Count(got, `"id":"call_b"`) != 1 {
		t.Fatalf("expected each parallel tool_use exactly once:\n%s", got)
	}
	if !strings.Contains(got, `"thinking":"checking"`) || !strings.Contains(got, `"text":"Running tools"`) {
		t.Fatalf("inline <think> split failed:\n%s", got)
	}
}

func TestTranslateChatToResponsesAndResponsesToChat(t *testing.T) {
	responsesUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		sse := strings.Join([]string{
			`event: response.created`,
			`data: {"type":"response.created","response":{"id":"resp_c2r","model":"gpt-5.2"}}`,
			``,
			`event: response.output_text.delta`,
			`data: {"type":"response.output_text.delta","delta":"From Responses"}`,
			``,
			`event: response.completed`,
			`data: {"type":"response.completed","response":{"id":"resp_c2r","status":"completed","model":"gpt-5.2","usage":{"input_tokens":15,"output_tokens":7,"total_tokens":22}}}`,
			``,
		}, "\n")
		_, _ = io.WriteString(w, sse)
	}))
	defer responsesUpstream.Close()

	chatUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		sse := strings.Join([]string{
			`data: {"id":"chatcmpl-r2c","object":"chat.completion.chunk","model":"deepseek-chat","choices":[{"index":0,"delta":{"role":"assistant","content":"From Chat"},"finish_reason":null}]}`,
			``,
			`data: {"id":"chatcmpl-r2c","object":"chat.completion.chunk","model":"deepseek-chat","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`,
			``,
			`data: {"id":"chatcmpl-r2c","object":"chat.completion.chunk","model":"deepseek-chat","choices":[],"usage":{"prompt_tokens":20,"completion_tokens":8,"total_tokens":28}}`,
			``,
			`data: [DONE]`,
			``,
		}, "\n")
		_, _ = io.WriteString(w, sse)
	}))
	defer chatUpstream.Close()

	gw, state, _, _ := newTestGateway(t, nil)
	state.SetProviders([]ProviderConfig{
		{ID: "resp_only", Endpoints: Endpoints{Responses: responsesUpstream.URL + "/v1"}, Key: "sk-r"},
		{ID: "chat_only", Endpoints: Endpoints{Chat: chatUpstream.URL + "/v1"}, Key: "sk-c"},
	})
	state.AddSession("sess-c2r", Source{Kind: "session", Agent: "pi", Session: "s-1"}, "resp_only")
	state.AddSession("sess-r2c", Source{Kind: "session", Agent: "codex", Session: "s-2"}, "chat_only")

	srv := httptest.NewServer(gw)
	defer srv.Close()

	// Chat -> Responses
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"gpt-5.2","stream":true,"messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("Authorization", "Bearer sess-c2r")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("chat->responses: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"content":"From Responses"`) || !strings.Contains(string(raw), "[DONE]") {
		t.Fatalf("chat->responses failed: status=%d body=%s", resp.StatusCode, string(raw))
	}

	// Responses -> Chat
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/v1/responses", strings.NewReader(`{"model":"deepseek-chat","stream":true,"input":"hi"}`))
	req.Header.Set("Authorization", "Bearer sess-r2c")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("responses->chat: %v", err)
	}
	raw, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"delta":"From Chat"`) || !strings.Contains(string(raw), "event: response.completed") {
		t.Fatalf("responses->chat failed: status=%d body=%s", resp.StatusCode, string(raw))
	}
}
