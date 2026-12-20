package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

func TestParseGeminiModelAction(t *testing.T) {
	cases := []struct {
		path       string
		wantModel  string
		wantAction string
		wantOK     bool
	}{
		{"/v1beta/models/gemini-3-pro-preview:streamGenerateContent", "gemini-3-pro-preview", "streamGenerateContent", true},
		{"/v1/models/gemini-2.5-flash:generateContent", "gemini-2.5-flash", "generateContent", true},
		{"/models/deepseek-chat:countTokens", "deepseek-chat", "countTokens", true},
		{"/v1beta/models/deepseek/deepseek-chat:generateContent", "deepseek/deepseek-chat", "generateContent", true},
		{"/v1beta/models", "", "", false},
		{"/v1beta/models/gemini-3-pro-preview", "", "", false},
		{"/v1beta/models/:generateContent", "", "", false},
		{"/v1/messages", "", "", false},
		{"/other/v1beta/models/x:generateContent", "", "", false},
	}
	for _, tc := range cases {
		model, action, ok := parseGeminiModelAction(tc.path)
		if ok != tc.wantOK || model != tc.wantModel || action != tc.wantAction {
			t.Fatalf("%s: got (%q, %q, %v), want (%q, %q, %v)", tc.path, model, action, ok, tc.wantModel, tc.wantAction, tc.wantOK)
		}
	}
	for _, p := range []string{"/models", "/v1/models", "/v1beta/models"} {
		if !isModelsListPath(p) {
			t.Fatalf("expected %s to be a models list path", p)
		}
	}
	for _, p := range []string{"/foo/models", "/v1/foo/models", "/v1beta/models/x"} {
		if isModelsListPath(p) {
			t.Fatalf("expected %s not to be a models list path", p)
		}
	}
}

func TestGeminiUpstreamURLs(t *testing.T) {
	inference := []struct {
		base, model string
		stream      bool
		want        string
	}{
		{"https://generativelanguage.googleapis.com/v1beta", "gemini-3-pro-preview", true, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-preview:streamGenerateContent?alt=sse"},
		{"https://generativelanguage.googleapis.com/v1beta/", "models/gemini-2.5-flash", false, "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"},
		{"http://127.0.0.1:8317", "gemini-2.5-pro", false, "http://127.0.0.1:8317/v1beta/models/gemini-2.5-pro:generateContent"},
		{"https://gw.example.com/google/v1", "gemini-2.5-pro", true, "https://gw.example.com/google/v1/models/gemini-2.5-pro:streamGenerateContent?alt=sse"},
		{"https://gw.example.com/v1beta", "bad?model#x", false, "https://gw.example.com/v1beta/models/bad%3Fmodel%23x:generateContent"},
	}
	for _, tc := range inference {
		got, err := upstreamInferenceURL(tc.base, "gemini", tc.model, tc.stream)
		if err != nil || got != tc.want {
			t.Fatalf("inference %q %q: got %q (%v), want %q", tc.base, tc.model, got, err, tc.want)
		}
	}
	if _, err := upstreamInferenceURL("https://generativelanguage.googleapis.com/v1beta", "gemini", "", true); err == nil {
		t.Fatalf("expected an error for a Gemini upstream without a model")
	}
	if got, ok := upstreamCountTokensURL("https://generativelanguage.googleapis.com/v1beta", "gemini", "gemini-3-pro-preview"); !ok || got != "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-preview:countTokens" {
		t.Fatalf("count tokens URL: got %q, %v", got, ok)
	}
	if got := upstreamModelsURL("https://generativelanguage.googleapis.com/v1beta", "gemini"); got != "https://generativelanguage.googleapis.com/v1beta/models" {
		t.Fatalf("models URL: got %q", got)
	}
	if got := upstreamModelsURL("http://127.0.0.1:8317", "gemini"); got != "http://127.0.0.1:8317/v1beta/models" {
		t.Fatalf("models URL without version: got %q", got)
	}
	// The other protocols keep their paths.
	if got, _ := upstreamInferenceURL("https://api.deepseek.com/v1", "openai", "deepseek-chat", true); got != "https://api.deepseek.com/v1/chat/completions" {
		t.Fatalf("chat URL changed: %q", got)
	}
	if got, _ := upstreamInferenceURL("https://api.anthropic.com", "claude", "claude-sonnet-4", true); got != "https://api.anthropic.com/v1/messages" {
		t.Fatalf("anthropic URL changed: %q", got)
	}
	// Fixed query parameters stay on the query string when service paths are appended.
	if got, err := upstreamInferenceURL("https://example.org/proxy/v1?api-version=2025-01-01", "openai", "demo", true); err != nil || got != "https://example.org/proxy/v1/chat/completions?api-version=2025-01-01" {
		t.Fatalf("chat URL with query: got %q (%v)", got, err)
	}
	if got, err := upstreamInferenceURL("https://example.org/proxy/v1/?api-version=2025-01-01", "openai-response", "demo", true); err != nil || got != "https://example.org/proxy/v1/responses?api-version=2025-01-01" {
		t.Fatalf("responses URL with query: got %q (%v)", got, err)
	}
	if got, err := upstreamInferenceURL("https://example.org/proxy?api-version=2025-01-01", "claude", "claude-sonnet-4", true); err != nil || got != "https://example.org/proxy/v1/messages?api-version=2025-01-01" {
		t.Fatalf("claude URL with query: got %q (%v)", got, err)
	}
	if got, err := upstreamInferenceURL("https://example.org/v1beta?api-version=2025-01-01", "gemini", "gemini-2.5-pro", true); err != nil || got != "https://example.org/v1beta/models/gemini-2.5-pro:streamGenerateContent?api-version=2025-01-01&alt=sse" {
		t.Fatalf("gemini stream URL with query: got %q (%v)", got, err)
	}
	if got, ok := upstreamCountTokensURL("https://example.org/proxy?api-version=2025-01-01", "claude", "claude-sonnet-4"); !ok || got != "https://example.org/proxy/v1/messages/count_tokens?api-version=2025-01-01" {
		t.Fatalf("count tokens URL with query: got %q, %v", got, ok)
	}
	if got := upstreamModelsURL("https://example.org/proxy/v1?api-version=2025-01-01", "openai"); got != "https://example.org/proxy/v1/models?api-version=2025-01-01" {
		t.Fatalf("models URL with query: got %q", got)
	}
}

func TestGeminiSessionTokenFromHeaderAndQuery(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","object":"chat.completion","model":"deepseek-chat","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}`))
	}))
	defer upstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	srv := httptest.NewServer(newBridgeServer(store, transports, nil))
	defer srv.Close()
	store.Set(Lease{
		Token:            "gemini-session",
		UpstreamURL:      upstream.URL + "/v1",
		AgentProtocol:    "gemini",
		UpstreamProtocol: "openai",
		AuthKind:         "bearer",
		APIKey:           "upstream-key",
	})

	body := `{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}`
	call := func(path string, header string) (int, []byte) {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+path, strings.NewReader(body))
		if header != "" {
			req.Header.Set("x-goog-api-key", header)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("request: %v", err)
		}
		defer resp.Body.Close()
		out, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, out
	}

	if status, out := call("/v1beta/models/deepseek-chat:generateContent", "gemini-session"); status != http.StatusOK || !strings.Contains(string(out), `"candidates"`) {
		t.Fatalf("x-goog-api-key: want 200 with candidates, got %d: %s", status, out)
	}
	if status, out := call("/v1beta/models/deepseek-chat:generateContent?key=gemini-session", ""); status != http.StatusOK {
		t.Fatalf("?key=: want 200, got %d: %s", status, out)
	}
	status, out := call("/v1beta/models/deepseek-chat:generateContent", "wrong")
	if status != http.StatusUnauthorized {
		t.Fatalf("wrong token: want 401, got %d", status)
	}
	var errBody struct {
		Error struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
			Status  string `json:"status"`
		} `json:"error"`
	}
	if err := json.Unmarshal(out, &errBody); err != nil || errBody.Error.Code != 401 || errBody.Error.Status != "UNAUTHENTICATED" {
		t.Fatalf("wrong token: want Gemini error shape, got %s", out)
	}
}

// Claude Code (Anthropic Messages) -> Gemini upstream, streaming a tool call that carries a thought signature.
func TestGoldenClaudeToolUseToGemini(t *testing.T) {
	var mu sync.Mutex
	var gotPath, gotQuery, gotKey, gotAuth string
	var gotBody []byte

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		gotPath, gotQuery = r.URL.Path, r.URL.RawQuery
		gotKey, gotAuth = r.Header.Get("x-goog-api-key"), r.Header.Get("Authorization")
		gotBody, _ = io.ReadAll(r.Body)
		mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		frames := []string{
			`data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Checking the file."}]},"index":0}],"modelVersion":"gemini-3-pro-preview"}`,
			`data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"Read","args":{"path":"README.md"}},"thoughtSignature":"c2lnLTE="}]},"finishReason":"STOP","index":0}],"usageMetadata":{"promptTokenCount":30,"candidatesTokenCount":12,"totalTokenCount":42},"modelVersion":"gemini-3-pro-preview"}`,
		}
		for _, frame := range frames {
			_, _ = w.Write([]byte(frame + "\r\n\r\n"))
		}
	}))
	defer upstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	srv := httptest.NewServer(newBridgeServer(store, transports, nil))
	defer srv.Close()
	store.Set(Lease{
		Token:            "claude-gemini",
		UpstreamURL:      upstream.URL + "/v1beta",
		AgentProtocol:    "claude",
		UpstreamProtocol: "gemini",
		AuthKind:         "bearer",
		APIKey:           "google-key",
	})

	claudeReq := `{
		"model": "gemini-3-pro-preview",
		"max_tokens": 1024,
		"stream": true,
		"system": [{"type": "text", "text": "You are a coding agent."}],
		"tools": [{"name": "Read", "description": "Read a file", "input_schema": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}}],
		"messages": [
			{"role": "user", "content": [{"type": "text", "text": "Read README.md"}]},
			{"role": "assistant", "content": [{"type": "tool_use", "id": "toolu_1", "name": "Read", "input": {"path": "package.json"}}]},
			{"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_1", "content": "{\"name\":\"demo\"}"}]}
		]
	}`
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages", strings.NewReader(claudeReq))
	req.Header.Set("x-api-key", "claude-gemini")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("claude->gemini: %v", err)
	}
	defer resp.Body.Close()
	sse, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("want 200, got %d: %s", resp.StatusCode, sse)
	}

	mu.Lock()
	defer mu.Unlock()
	if gotPath != "/v1beta/models/gemini-3-pro-preview:streamGenerateContent" || gotQuery != "alt=sse" {
		t.Fatalf("upstream URL: got %s?%s", gotPath, gotQuery)
	}
	if gotKey != "google-key" || gotAuth != "" {
		t.Fatalf("upstream auth: x-goog-api-key=%q Authorization=%q", gotKey, gotAuth)
	}
	for _, want := range []string{`"functionCall"`, `"functionResponse"`, `"functionDeclarations"`, `"systemInstruction"`} {
		if !strings.Contains(string(gotBody), want) {
			t.Fatalf("translated Gemini request missing %s: %s", want, gotBody)
		}
	}
	text := string(sse)
	for _, want := range []string{"event: message_start", "Checking the file.", `"type":"tool_use"`, `"name":"Read"`, "README.md", `"stop_reason":"tool_use"`, "event: message_stop"} {
		if !strings.Contains(text, want) {
			t.Fatalf("Anthropic SSE missing %q:\n%s", want, text)
		}
	}
}

// Codex (OpenAI Responses) -> Gemini upstream, streaming a function call.
func TestGoldenCodexResponsesToGemini(t *testing.T) {
	var gotPath string
	var gotBody []byte
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotBody, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		frames := []string{
			`data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"shell","args":{"command":["ls","-la"]}},"thoughtSignature":"c2lnLTI="}]},"finishReason":"STOP","index":0}],"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":5,"totalTokenCount":25},"modelVersion":"gemini-3-pro-preview"}`,
		}
		for _, frame := range frames {
			_, _ = w.Write([]byte(frame + "\n\n"))
		}
	}))
	defer upstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	srv := httptest.NewServer(newBridgeServer(store, transports, nil))
	defer srv.Close()
	store.Set(Lease{
		Token:            "codex-gemini",
		UpstreamURL:      upstream.URL + "/v1beta",
		AgentProtocol:    "openai-response",
		UpstreamProtocol: "gemini",
		AuthKind:         "bearer",
		APIKey:           "google-key",
	})

	codexReq := `{"model":"gemini-3-pro-preview","stream":true,"instructions":"You are Codex.","tools":[{"type":"function","name":"shell","description":"Run a command","parameters":{"type":"object","properties":{"command":{"type":"array","items":{"type":"string"}}},"required":["command"]}}],"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"list files"}]}]}`
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/responses", strings.NewReader(codexReq))
	req.Header.Set("Authorization", "Bearer codex-gemini")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("codex->gemini: %v", err)
	}
	defer resp.Body.Close()
	sse, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("want 200, got %d: %s", resp.StatusCode, sse)
	}
	if gotPath != "/v1beta/models/gemini-3-pro-preview:streamGenerateContent" {
		t.Fatalf("upstream path: %q", gotPath)
	}
	if !strings.Contains(string(gotBody), `"functionDeclarations"`) {
		t.Fatalf("translated request missing tools: %s", gotBody)
	}
	text := string(sse)
	for _, want := range []string{"response.created", `"type":"function_call"`, `"name":"shell"`, "response.completed"} {
		if !strings.Contains(text, want) {
			t.Fatalf("Responses SSE missing %q:\n%s", want, text)
		}
	}
}

// Gemini CLI (Gemini generateContent) -> OpenAI Chat upstream, streaming tool calls back as SSE.
func TestGoldenGeminiToolCallToChat(t *testing.T) {
	var gotPath, gotAuth string
	var gotBody []byte
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotAuth = r.URL.Path, r.Header.Get("Authorization")
		gotBody, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		frames := []string{
			`data: {"id":"c1","object":"chat.completion.chunk","created":1700000000,"model":"deepseek-chat","choices":[{"index":0,"delta":{"role":"assistant","content":"Let me look."},"finish_reason":null}]}`,
			`data: {"id":"c1","object":"chat.completion.chunk","created":1700000000,"model":"deepseek-chat","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"list_directory","arguments":"{\"path\":\".\"}"}}]},"finish_reason":null}]}`,
			`data: {"id":"c1","object":"chat.completion.chunk","created":1700000000,"model":"deepseek-chat","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":40,"completion_tokens":9,"total_tokens":49}}`,
			`data: [DONE]`,
		}
		for _, frame := range frames {
			_, _ = w.Write([]byte(frame + "\n\n"))
		}
	}))
	defer upstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	srv := httptest.NewServer(newBridgeServer(store, transports, nil))
	defer srv.Close()
	store.Set(Lease{
		Token:            "gemini-chat",
		UpstreamURL:      upstream.URL + "/v1",
		AgentProtocol:    "gemini",
		UpstreamProtocol: "openai",
		AuthKind:         "bearer",
		APIKey:           "deepseek-key",
	})

	geminiReq := `{
		"systemInstruction": {"parts": [{"text": "You are Gemini CLI."}]},
		"tools": [{"functionDeclarations": [{"name": "list_directory", "description": "List a folder", "parameters": {"type": "OBJECT", "properties": {"path": {"type": "STRING"}}, "required": ["path"]}}]}],
		"contents": [{"role": "user", "parts": [{"text": "What is in this folder?"}]}]
	}`
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1beta/models/deepseek-chat:streamGenerateContent?alt=sse", strings.NewReader(geminiReq))
	req.Header.Set("x-goog-api-key", "gemini-chat")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("gemini->chat: %v", err)
	}
	defer resp.Body.Close()
	sse, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("want 200, got %d: %s", resp.StatusCode, sse)
	}
	if gotPath != "/v1/chat/completions" || gotAuth != "Bearer deepseek-key" {
		t.Fatalf("upstream: path=%q auth=%q", gotPath, gotAuth)
	}
	var upstreamReq struct {
		Model  string `json:"model"`
		Stream bool   `json:"stream"`
		Tools  []any  `json:"tools"`
	}
	if err := json.Unmarshal(gotBody, &upstreamReq); err != nil || upstreamReq.Model != "deepseek-chat" || !upstreamReq.Stream || len(upstreamReq.Tools) != 1 {
		t.Fatalf("translated Chat request: %s", gotBody)
	}

	var sawText, sawCall bool
	for _, block := range strings.Split(strings.TrimSpace(string(sse)), "\n\n") {
		line := strings.TrimSpace(block)
		if !strings.HasPrefix(line, "data: ") {
			t.Fatalf("Gemini SSE frame without data prefix: %q\nfull:\n%s", line, sse)
		}
		payload := strings.TrimPrefix(line, "data: ")
		if !json.Valid([]byte(payload)) {
			t.Fatalf("Gemini SSE frame is not JSON: %q", payload)
		}
		sawText = sawText || strings.Contains(payload, "Let me look.")
		sawCall = sawCall || (strings.Contains(payload, `"functionCall"`) && strings.Contains(payload, `"list_directory"`))
	}
	if !sawText || !sawCall {
		t.Fatalf("Gemini SSE missing text or functionCall:\n%s", sse)
	}
}

func TestGeminiAgentNonStreamErrorsAndCountTokens(t *testing.T) {
	var fail bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if fail {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"message":"model does not exist","type":"invalid_request_error"}}`))
			return
		}
		_, _ = w.Write([]byte(`{"id":"c2","object":"chat.completion","model":"deepseek-chat","choices":[{"index":0,"message":{"role":"assistant","content":"plain answer"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}`))
	}))
	defer upstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	srv := httptest.NewServer(newBridgeServer(store, transports, nil))
	defer srv.Close()
	store.Set(Lease{
		Token:            "gemini-plain",
		UpstreamURL:      upstream.URL + "/v1",
		AgentProtocol:    "gemini",
		UpstreamProtocol: "openai",
		AuthKind:         "bearer",
		APIKey:           "deepseek-key",
	})

	post := func(path, body string) (int, []byte) {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+path, strings.NewReader(body))
		req.Header.Set("x-goog-api-key", "gemini-plain")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("request: %v", err)
		}
		defer resp.Body.Close()
		out, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, out
	}
	body := `{"contents":[{"role":"user","parts":[{"text":"hello there"}]}]}`

	status, out := post("/v1beta/models/deepseek-chat:generateContent", body)
	if status != http.StatusOK || !strings.Contains(string(out), "plain answer") || !strings.Contains(string(out), `"candidates"`) {
		t.Fatalf("non-stream: %d %s", status, out)
	}

	status, out = post("/v1beta/models/deepseek-chat:countTokens", body)
	var count struct {
		TotalTokens int64 `json:"totalTokens"`
	}
	if status != http.StatusOK || json.Unmarshal(out, &count) != nil || count.TotalTokens < 1 {
		t.Fatalf("countTokens: %d %s", status, out)
	}

	fail = true
	status, out = post("/v1beta/models/deepseek-chat:generateContent", body)
	var errBody struct {
		Error struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
			Status  string `json:"status"`
		} `json:"error"`
	}
	if status != http.StatusBadRequest || json.Unmarshal(out, &errBody) != nil || errBody.Error.Status != "INVALID_ARGUMENT" || errBody.Error.Message != "model does not exist" {
		t.Fatalf("upstream error: %d %s", status, out)
	}

	status, out = post("/v1beta/models/deepseek-chat:embedContent", body)
	if status != http.StatusNotFound || !strings.Contains(string(out), `"status":"NOT_FOUND"`) {
		t.Fatalf("unsupported method: %d %s", status, out)
	}
}

func TestClaudeCountTokensForwardsToGemini(t *testing.T) {
	var gotPath, gotKey string
	var gotBody []byte
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotKey = r.URL.Path, r.Header.Get("x-goog-api-key")
		gotBody, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"totalTokens":42}`))
	}))
	defer upstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	srv := httptest.NewServer(newBridgeServer(store, transports, nil))
	defer srv.Close()
	store.Set(Lease{
		Token:            "claude-count",
		UpstreamURL:      upstream.URL + "/v1beta",
		AgentProtocol:    "claude",
		UpstreamProtocol: "gemini",
		AuthKind:         "x-api-key",
		APIKey:           "google-key",
	})

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages/count_tokens", strings.NewReader(`{"model":"gemini-3-pro-preview","tools":[{"name":"Read","input_schema":{"type":"object"}}],"messages":[{"role":"user","content":"count me"}]}`))
	req.Header.Set("x-api-key", "claude-count")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("count tokens: %v", err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(out), `"input_tokens":42`) {
		t.Fatalf("count tokens: %d %s", resp.StatusCode, out)
	}
	if gotPath != "/v1beta/models/gemini-3-pro-preview:countTokens" || gotKey != "google-key" {
		t.Fatalf("upstream: path=%q key=%q", gotPath, gotKey)
	}
	if strings.Contains(string(gotBody), "functionDeclarations") || strings.Contains(string(gotBody), "generationConfig") || !strings.Contains(string(gotBody), `"contents"`) {
		t.Fatalf("countTokens payload should carry contents only: %s", gotBody)
	}
}
