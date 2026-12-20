package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"syscall"
	"testing"
)

func parseControlEvents(t *testing.T, buf *bytes.Buffer) []bridgeOutMessage {
	t.Helper()
	var out []bridgeOutMessage
	for _, line := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var msg bridgeOutMessage
		if err := json.Unmarshal([]byte(line), &msg); err != nil {
			t.Fatalf("invalid control event %q: %v", line, err)
		}
		out = append(out, msg)
	}
	return out
}

func TestLoopbackListenHostValidation(t *testing.T) {
	for _, allowed := range []string{"127.0.0.1", "127.0.1.9", "localhost", "::1", "[::1]"} {
		if !isLoopbackListenHost(allowed) {
			t.Fatalf("expected loopback host %q to be allowed", allowed)
		}
	}
	for _, denied := range []string{"0.0.0.0", "::", "192.168.1.10", "example.com", ""} {
		if isLoopbackListenHost(denied) {
			t.Fatalf("expected non-loopback host %q to be rejected", denied)
		}
	}
}

func TestPortBindConflictDetection(t *testing.T) {
	if !isAddrInUse(syscall.EADDRINUSE) {
		t.Fatalf("expected syscall.EADDRINUSE to be classified as addr in use")
	}
	if !isAddrInUse(errors.New("listen tcp 127.0.0.1:42001: bind: Only one usage of each socket address is normally permitted.")) {
		t.Fatalf("expected Windows bind conflict message to be classified as addr in use")
	}
	if !isBindPermissionDenied(syscall.EACCES) {
		t.Fatalf("expected syscall.EACCES to be classified as bind permission denied")
	}
	if !isBindPermissionDenied(errors.New("listen tcp 127.0.0.1:42001: bind: An attempt was made to access a socket in a way forbidden by its access permissions.")) {
		t.Fatalf("expected Windows WSAEACCES message to be classified as bind permission denied")
	}
	if isBindPermissionDenied(errors.New("transient startup crash")) {
		t.Fatalf("expected generic error not to be classified as bind permission denied")
	}
}

func TestTokenLifecycleAndIsolation(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","object":"chat.completion","model":"deepseek-chat","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}`))
	}))
	defer upstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	var events bytes.Buffer
	srv := httptest.NewServer(newBridgeServer(store, transports, newControlWriter(&events)))
	defer srv.Close()

	// Apply leases via the JSONL control loop.
	controlInput := strings.Join([]string{
		`{"type":"lease_set","token":"tok-a","upstreamUrl":"` + upstream.URL + `","agentProtocol":"claude","upstreamProtocol":"openai","authKind":"bearer","apiKey":"upstream-key-a"}`,
		`{"type":"lease_set","token":"tok-b","upstreamUrl":"` + upstream.URL + `","agentProtocol":"claude","upstreamProtocol":"openai","authKind":"bearer","apiKey":"upstream-key-b"}`,
	}, "\n") + "\n"
	runControlLoop(context.Background(), strings.NewReader(controlInput), store, newControlWriter(&events), nil)

	call := func(token string) int {
		req, err := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages", strings.NewReader(`{"model":"deepseek-chat","max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`))
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do request: %v", err)
		}
		defer resp.Body.Close()
		_, _ = io.ReadAll(resp.Body)
		return resp.StatusCode
	}

	if status := call(""); status != http.StatusUnauthorized {
		t.Fatalf("missing token: want 401, got %d", status)
	}
	if status := call("unknown"); status != http.StatusUnauthorized {
		t.Fatalf("unknown token: want 401, got %d", status)
	}
	if status := call("tok-a"); status != http.StatusOK {
		t.Fatalf("tok-a: want 200, got %d", status)
	}
	if status := call("tok-b"); status != http.StatusOK {
		t.Fatalf("tok-b: want 200, got %d", status)
	}

	// Revoking tok-a must not affect tok-b.
	runControlLoop(context.Background(), strings.NewReader(`{"type":"lease_delete","token":"tok-a"}`+"\n"), store, newControlWriter(&events), nil)

	if status := call("tok-a"); status != http.StatusUnauthorized {
		t.Fatalf("revoked tok-a: want 401, got %d", status)
	}
	if status := call("tok-b"); status != http.StatusOK {
		t.Fatalf("still-active tok-b: want 200, got %d", status)
	}
}

func TestAuthForwardingHonorsAllModesIncludingLoopback(t *testing.T) {
	var mu sync.Mutex
	var lastAuth, lastXAPIKey, lastCustom string

	// httptest.NewServer listens on 127.0.0.1 (loopback), directly exercising the loopback guardrail.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		lastAuth = r.Header.Get("Authorization")
		lastXAPIKey = r.Header.Get("x-api-key")
		lastCustom = r.Header.Get("X-Custom-Tenant")
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","object":"chat.completion","model":"test","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`))
	}))
	defer upstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	srv := httptest.NewServer(newBridgeServer(store, transports, nil))
	defer srv.Close()

	cases := []struct {
		name           string
		authKind       string
		apiKey         string
		headers        map[string]string
		wantAuth       string
		wantXAPIKey    string
		wantCustomHead string
	}{
		{
			name:           "bearer with short non-sk token on loopback",
			authKind:       "bearer",
			apiKey:         "local-42",
			headers:        map[string]string{"X-Custom-Tenant": "acme"},
			wantAuth:       "Bearer local-42",
			wantXAPIKey:    "",
			wantCustomHead: "acme",
		},
		{
			name:           "x-api-key on loopback",
			authKind:       "x-api-key",
			apiKey:         "xkey-short",
			headers:        map[string]string{"X-Custom-Tenant": "beta"},
			wantAuth:       "",
			wantXAPIKey:    "xkey-short",
			wantCustomHead: "beta",
		},
		{
			name:           "none sends no auth header while preserving custom headers",
			authKind:       "none",
			apiKey:         "ignored-when-none",
			headers:        map[string]string{"X-Custom-Tenant": "gamma"},
			wantAuth:       "",
			wantXAPIKey:    "",
			wantCustomHead: "gamma",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			sessionToken := "session-secret-" + tc.authKind
			store.Set(Lease{
				Token:            sessionToken,
				UpstreamURL:      upstream.URL + "/v1",
				AgentProtocol:    "claude",
				UpstreamProtocol: "openai",
				AuthKind:         tc.authKind,
				APIKey:           tc.apiKey,
				Headers:          tc.headers,
			})

			req, err := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages", strings.NewReader(`{"model":"test","max_tokens":16,"messages":[{"role":"user","content":"ping"}]}`))
			if err != nil {
				t.Fatalf("new request: %v", err)
			}
			req.Header.Set("x-api-key", sessionToken)
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("do request: %v", err)
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				body, _ := io.ReadAll(resp.Body)
				t.Fatalf("want 200, got %d: %s", resp.StatusCode, string(body))
			}

			mu.Lock()
			gotAuth, gotXAPIKey, gotCustom := lastAuth, lastXAPIKey, lastCustom
			mu.Unlock()

			if gotAuth != tc.wantAuth {
				t.Fatalf("Authorization: want %q, got %q", tc.wantAuth, gotAuth)
			}
			if gotXAPIKey != tc.wantXAPIKey {
				t.Fatalf("x-api-key: want %q, got %q", tc.wantXAPIKey, gotXAPIKey)
			}
			if gotCustom != tc.wantCustomHead {
				t.Fatalf("X-Custom-Tenant: want %q, got %q", tc.wantCustomHead, gotCustom)
			}
			if strings.Contains(gotAuth, sessionToken) || strings.Contains(gotXAPIKey, sessionToken) {
				t.Fatalf("session token leaked to upstream")
			}
		})
	}
}

func TestCountTokensForwardAndLocalFallback(t *testing.T) {
	// Case 1: Anthropic upstream supports count_tokens -> forward and return upstream count.
	anthropicWithCount := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/messages/count_tokens" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"input_tokens":321}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer anthropicWithCount.Close()

	// Case 2: Upstream lacks count_tokens (404) -> bridge estimates locally.
	upstream404 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	}))
	defer upstream404.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	srv := httptest.NewServer(newBridgeServer(store, transports, nil))
	defer srv.Close()

	store.Set(Lease{
		Token:            "tok-forward",
		UpstreamURL:      anthropicWithCount.URL,
		AgentProtocol:    "openai-response",
		UpstreamProtocol: "claude",
		AuthKind:         "x-api-key",
		APIKey:           "ant-key",
	})
	store.Set(Lease{
		Token:            "tok-chat-fallback",
		UpstreamURL:      upstream404.URL + "/v1",
		AgentProtocol:    "claude",
		UpstreamProtocol: "openai",
		AuthKind:         "bearer",
		APIKey:           "oai-key",
	})

	req1, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/responses/input_tokens", strings.NewReader(`{"model":"claude-sonnet-4","input":"hello world"}`))
	req1.Header.Set("Authorization", "Bearer tok-forward")
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatalf("forward count_tokens: %v", err)
	}
	defer resp1.Body.Close()
	var parsed1 struct {
		InputTokens int64 `json:"input_tokens"`
	}
	if err := json.NewDecoder(resp1.Body).Decode(&parsed1); err != nil {
		t.Fatalf("decode forward response: %v", err)
	}
	if resp1.StatusCode != http.StatusOK || parsed1.InputTokens != 321 {
		t.Fatalf("want 200 with input_tokens=321, got %d / %d", resp1.StatusCode, parsed1.InputTokens)
	}

	req2, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages/count_tokens", strings.NewReader(`{"model":"deepseek-chat","messages":[{"role":"user","content":"Estimate these tokens please!"}]}`))
	req2.Header.Set("Authorization", "Bearer tok-chat-fallback")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("fallback count_tokens: %v", err)
	}
	defer resp2.Body.Close()
	var parsed2 struct {
		InputTokens int64 `json:"input_tokens"`
	}
	if err := json.NewDecoder(resp2.Body).Decode(&parsed2); err != nil {
		t.Fatalf("decode fallback response: %v", err)
	}
	if resp2.StatusCode != http.StatusOK || parsed2.InputTokens < 5 {
		t.Fatalf("want 200 with positive local estimate, got %d / %d", resp2.StatusCode, parsed2.InputTokens)
	}
}

func TestProxyUsedForRemoteAndBypassedForLoopback(t *testing.T) {
	var proxyHits int
	var mu sync.Mutex
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		proxyHits++
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-proxy","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"via-proxy"},"finish_reason":"stop"}]}`))
	}))
	defer proxyServer.Close()

	directLoopback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-direct","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"direct-loopback"},"finish_reason":"stop"}]}`))
	}))
	defer directLoopback.Close()

	store := newLeaseStore()
	store.SetDefaultProxy(proxyServer.URL)
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	srv := httptest.NewServer(newBridgeServer(store, transports, nil))
	defer srv.Close()

	// Remote HTTP upstream must route through the configured proxy.
	store.Set(Lease{
		Token:            "tok-remote",
		UpstreamURL:      "http://remote-provider.invalid/v1",
		AgentProtocol:    "claude",
		UpstreamProtocol: "openai",
		AuthKind:         "bearer",
		APIKey:           "remote-key",
	})
	// Loopback upstream must bypass the configured proxy.
	store.Set(Lease{
		Token:            "tok-local",
		UpstreamURL:      directLoopback.URL + "/v1",
		AgentProtocol:    "claude",
		UpstreamProtocol: "openai",
		AuthKind:         "bearer",
		APIKey:           "local-key",
	})

	reqRemote, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages", strings.NewReader(`{"model":"m","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}`))
	reqRemote.Header.Set("Authorization", "Bearer tok-remote")
	respRemote, err := http.DefaultClient.Do(reqRemote)
	if err != nil {
		t.Fatalf("remote via proxy: %v", err)
	}
	bodyRemote, _ := io.ReadAll(respRemote.Body)
	respRemote.Body.Close()
	if respRemote.StatusCode != http.StatusOK || !strings.Contains(string(bodyRemote), "via-proxy") {
		t.Fatalf("expected proxied response, got %d: %s", respRemote.StatusCode, string(bodyRemote))
	}

	reqLocal, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages", strings.NewReader(`{"model":"m","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}`))
	reqLocal.Header.Set("Authorization", "Bearer tok-local")
	respLocal, err := http.DefaultClient.Do(reqLocal)
	if err != nil {
		t.Fatalf("local bypassing proxy: %v", err)
	}
	bodyLocal, _ := io.ReadAll(respLocal.Body)
	respLocal.Body.Close()
	if respLocal.StatusCode != http.StatusOK || !strings.Contains(string(bodyLocal), "direct-loopback") {
		t.Fatalf("expected direct loopback response, got %d: %s", respLocal.StatusCode, string(bodyLocal))
	}

	mu.Lock()
	hits := proxyHits
	mu.Unlock()
	if hits != 1 {
		t.Fatalf("expected proxy to be hit exactly once (remote only), got %d", hits)
	}
}

func TestConversionErrorReportingAndSecretRedaction(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Header.Get("X-Fail") {
		case "401":
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"message":"Invalid key sk-super-secret-value"}}`))
		case "404":
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"message":"This model models/gemini-2.5-flash is no longer available to new users for sk-super-secret-value"}}`))
		case "422":
			w.WriteHeader(http.StatusUnprocessableEntity)
			_, _ = w.Write([]byte(`{"error":{"message":"Unsupported tool schema for sk-super-secret-value"}}`))
		case "502":
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte(`{"error":{"message":"Upstream unavailable for sk-super-secret-value"}}`))
		default:
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"message":"Unsupported tool schema for sk-super-secret-value"}}`))
		}
	}))
	defer upstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	var events bytes.Buffer
	srv := httptest.NewServer(newBridgeServer(store, transports, newControlWriter(&events)))
	defer srv.Close()

	cases := []struct {
		token      string
		failHeader string
		wantStatus int
	}{
		// 400 and 422 trigger a conversion_error event (stage="upstream") with redacted secret.
		{token: "tok-400", failHeader: "", wantStatus: http.StatusBadRequest},
		{token: "tok-422", failHeader: "422", wantStatus: http.StatusUnprocessableEntity},
		// 401 (auth), 404 (model/endpoint not found), and 502 (upstream outage) are NOT conversion failures.
		{token: "tok-401", failHeader: "401", wantStatus: http.StatusUnauthorized},
		{token: "tok-404", failHeader: "404", wantStatus: http.StatusNotFound},
		{token: "tok-502", failHeader: "502", wantStatus: http.StatusBadGateway},
	}

	for _, tc := range cases {
		headers := map[string]string{}
		if tc.failHeader != "" {
			headers["X-Fail"] = tc.failHeader
		}
		store.Set(Lease{
			Token:            tc.token,
			UpstreamURL:      upstream.URL + "/v1",
			AgentProtocol:    "openai-response",
			UpstreamProtocol: "openai",
			AuthKind:         "bearer",
			APIKey:           "sk-super-secret-value",
			Headers:          headers,
		})

		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/responses", strings.NewReader(`{"model":"deepseek-chat","input":"hi"}`))
		req.Header.Set("Authorization", "Bearer "+tc.token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s: %v", tc.token, err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != tc.wantStatus {
			t.Fatalf("%s: want %d, got %d", tc.token, tc.wantStatus, resp.StatusCode)
		}
		if strings.Contains(string(body), "sk-super-secret-value") {
			t.Fatalf("%s: API key leaked into HTTP error response: %s", tc.token, string(body))
		}
	}

	emitted := parseControlEvents(t, &events)
	if len(emitted) != 2 {
		t.Fatalf("want exactly 2 conversion_error events (for 400 and 422, not 401/404/502), got %d: %+v", len(emitted), emitted)
	}
	if emitted[0].Type != "conversion_error" || emitted[0].Token != "tok-400" || emitted[0].Status != 400 || emitted[0].Stage != "upstream" {
		t.Fatalf("unexpected first conversion_error event: %+v", emitted[0])
	}
	if emitted[1].Type != "conversion_error" || emitted[1].Token != "tok-422" || emitted[1].Status != 422 || emitted[1].Stage != "upstream" {
		t.Fatalf("unexpected second conversion_error event: %+v", emitted[1])
	}
	for _, ev := range emitted {
		if strings.Contains(ev.Detail, "sk-super-secret-value") {
			t.Fatalf("API key leaked into conversion_error detail: %q", ev.Detail)
		}
	}
}

// Golden smoke test: Codex Responses request carrying a custom apply_patch tool and history
// converts to OpenAI Chat Completions and streams tool calls back to OpenAI Responses SSE.
func TestGoldenCodexApplyPatchResponsesToChat(t *testing.T) {
	var receivedBody []byte
	var receivedPath string

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedPath = r.URL.Path
		receivedBody, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		frames := []string{
			`data: {"id":"chatcmpl-patch","object":"chat.completion.chunk","created":1700000000,"model":"deepseek-chat","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_patch_2","type":"function","function":{"name":"apply_patch","arguments":"{\"input\":\"*** Begin Patch\\n*** Update File: main.go\\n@@\\n-old\\n+new\\n*** End Patch\"}"}}]},"finish_reason":null}]}`,
			`data: {"id":"chatcmpl-patch","object":"chat.completion.chunk","created":1700000000,"model":"deepseek-chat","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":42,"completion_tokens":18,"total_tokens":60}}`,
			`data: [DONE]`,
		}
		for _, frame := range frames {
			_, _ = w.Write([]byte(frame + "\n\n"))
			if flusher != nil {
				flusher.Flush()
			}
		}
	}))
	defer upstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	srv := httptest.NewServer(newBridgeServer(store, transports, nil))
	defer srv.Close()

	store.Set(Lease{
		Token:            "codex-lease",
		UpstreamURL:      upstream.URL + "/v1",
		AgentProtocol:    "openai-response",
		UpstreamProtocol: "openai",
		AuthKind:         "bearer",
		APIKey:           "deepseek-key",
	})

	codexReq := `{
		"model": "deepseek-chat",
		"stream": true,
		"instructions": "You are a coding assistant.",
		"tools": [
			{
				"type": "custom",
				"name": "apply_patch",
				"description": "Use the apply_patch tool to edit files.",
				"format": {
					"type": "grammar",
					"syntax": "lark",
					"definition": "start: /.+/"
				}
			}
		],
		"input": [
			{"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Update main.go"}]},
			{"type": "custom_tool_call", "call_id": "call_patch_1", "name": "apply_patch", "input": "*** Begin Patch\n*** End Patch"},
			{"type": "custom_tool_call_output", "call_id": "call_patch_1", "output": "Success"}
		]
	}`

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/responses", strings.NewReader(codexReq))
	req.Header.Set("Authorization", "Bearer codex-lease")
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("codex->chat request failed: %v", err)
	}
	defer resp.Body.Close()
	sseBody, _ := io.ReadAll(resp.Body)

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("want 200, got %d: %s", resp.StatusCode, string(sseBody))
	}
	if receivedPath != "/v1/chat/completions" {
		t.Fatalf("upstream path: want /v1/chat/completions, got %q", receivedPath)
	}
	var upstreamPayload map[string]any
	if err := json.Unmarshal(receivedBody, &upstreamPayload); err != nil {
		t.Fatalf("upstream body not valid JSON: %v\n%s", err, string(receivedBody))
	}
	if _, ok := upstreamPayload["messages"]; !ok {
		t.Fatalf("translated Chat payload missing messages: %s", string(receivedBody))
	}
	if !strings.Contains(string(receivedBody), `"apply_patch"`) {
		t.Fatalf("translated Chat payload missing apply_patch tool: %s", string(receivedBody))
	}
	sseText := string(sseBody)
	if !strings.Contains(sseText, "response.completed") {
		t.Fatalf("translated Responses SSE missing response.completed: %s", sseText)
	}
	if !strings.Contains(sseText, "apply_patch") {
		t.Fatalf("translated Responses SSE missing apply_patch tool call: %s", sseText)
	}
	if !strings.Contains(sseText, "custom_tool_call") {
		t.Fatalf("translated Responses SSE missing custom_tool_call item: %s", sseText)
	}
}

// Golden smoke test: Claude Code Anthropic Messages request with tool_use / tool_result
// converts to OpenAI Chat Completions and streams tool_use back in Anthropic SSE format.
func TestGoldenClaudeToolUseToChat(t *testing.T) {
	var receivedBody []byte
	var receivedPath string

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedPath = r.URL.Path
		receivedBody, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		frames := []string{
			`data: {"id":"chatcmpl-claude","object":"chat.completion.chunk","created":1700000000,"model":"gpt-4o","choices":[{"index":0,"delta":{"role":"assistant","content":"Checking file..."},"finish_reason":null}]}`,
			`data: {"id":"chatcmpl-claude","object":"chat.completion.chunk","created":1700000000,"model":"gpt-4o","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_read_2","type":"function","function":{"name":"Read","arguments":"{\"path\":\"README.md\"}"}}]},"finish_reason":null}]}`,
			`data: {"id":"chatcmpl-claude","object":"chat.completion.chunk","created":1700000000,"model":"gpt-4o","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":30,"completion_tokens":12,"total_tokens":42}}`,
			`data: [DONE]`,
		}
		for _, frame := range frames {
			_, _ = w.Write([]byte(frame + "\n\n"))
			if flusher != nil {
				flusher.Flush()
			}
		}
	}))
	defer upstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	srv := httptest.NewServer(newBridgeServer(store, transports, nil))
	defer srv.Close()

	store.Set(Lease{
		Token:            "claude-lease",
		UpstreamURL:      upstream.URL + "/v1",
		AgentProtocol:    "claude",
		UpstreamProtocol: "openai",
		AuthKind:         "bearer",
		APIKey:           "openai-key",
	})

	claudeReq := `{
		"model": "gpt-4o",
		"max_tokens": 1024,
		"stream": true,
		"system": [{"type": "text", "text": "You are Claude Code."}],
		"tools": [
			{
				"name": "Read",
				"description": "Read a file",
				"input_schema": {
					"type": "object",
					"properties": {"path": {"type": "string"}},
					"required": ["path"]
				}
			}
		],
		"messages": [
			{"role": "user", "content": [{"type": "text", "text": "Read README.md"}]},
			{"role": "assistant", "content": [{"type": "tool_use", "id": "toolu_1", "name": "Read", "input": {"path": "package.json"}}]},
			{"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_1", "content": "{\"name\":\"kettu\"}"}]}
		]
	}`

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages", strings.NewReader(claudeReq))
	req.Header.Set("Authorization", "Bearer claude-lease")
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("claude->chat request failed: %v", err)
	}
	defer resp.Body.Close()
	sseBody, _ := io.ReadAll(resp.Body)

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("want 200, got %d: %s", resp.StatusCode, string(sseBody))
	}
	if receivedPath != "/v1/chat/completions" {
		t.Fatalf("upstream path: want /v1/chat/completions, got %q", receivedPath)
	}
	if !strings.Contains(string(receivedBody), `"tool_calls"`) || !strings.Contains(string(receivedBody), `"role":"tool"`) {
		t.Fatalf("translated Chat payload missing tool_calls / tool result: %s", string(receivedBody))
	}
	sseText := string(sseBody)
	for _, want := range []string{"event: message_start", `"type":"tool_use"`, `"name":"Read"`, "event: message_stop"} {
		if !strings.Contains(sseText, want) {
			t.Fatalf("translated Anthropic SSE missing %q:\n%s", want, sseText)
		}
	}
}

// Golden smoke test: Claude Code Anthropic Messages -> OpenAI Responses (both non-stream and stream).
func TestGoldenClaudeToOpenAIResponses(t *testing.T) {
	var receivedPath string
	var receivedStream bool

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedPath = r.URL.Path
		body, _ := io.ReadAll(r.Body)
		_, receivedStream = extractModelAndStream(body)
		if !receivedStream {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"resp_1","object":"response","status":"completed","model":"gpt-5","output":[{"type":"message","id":"msg_1","status":"completed","role":"assistant","content":[{"type":"output_text","text":"hello from responses"}]}],"usage":{"input_tokens":10,"output_tokens":4,"total_tokens":14}}`))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		frames := []string{
			`event: response.created` + "\n" + `data: {"type":"response.created","response":{"id":"resp_2","model":"gpt-5","status":"in_progress"}}`,
			`event: response.output_text.delta` + "\n" + `data: {"type":"response.output_text.delta","delta":"streamed ok"}`,
			`event: response.completed` + "\n" + `data: {"type":"response.completed","response":{"id":"resp_2","model":"gpt-5","status":"completed","usage":{"input_tokens":10,"output_tokens":3,"total_tokens":13}}}`,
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
		Token:            "claude-resp-lease",
		UpstreamURL:      upstream.URL + "/v1",
		AgentProtocol:    "claude",
		UpstreamProtocol: "openai-response",
		AuthKind:         "bearer",
		APIKey:           "oai-key",
	})

	// Non-streaming request.
	reqNonStream, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages", strings.NewReader(`{"model":"gpt-5","max_tokens":64,"stream":false,"messages":[{"role":"user","content":"say hi"}]}`))
	reqNonStream.Header.Set("Authorization", "Bearer claude-resp-lease")
	respNS, err := http.DefaultClient.Do(reqNonStream)
	if err != nil {
		t.Fatalf("claude->responses non-stream: %v", err)
	}
	bodyNS, _ := io.ReadAll(respNS.Body)
	respNS.Body.Close()
	if respNS.StatusCode != http.StatusOK || receivedPath != "/v1/responses" || receivedStream {
		t.Fatalf("unexpected non-stream result: status=%d path=%q stream=%v body=%s", respNS.StatusCode, receivedPath, receivedStream, string(bodyNS))
	}
	if !strings.Contains(string(bodyNS), "hello from responses") {
		t.Fatalf("non-stream Anthropic response missing expected text: %s", string(bodyNS))
	}

	// Streaming request.
	reqStream, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages", strings.NewReader(`{"model":"gpt-5","max_tokens":64,"stream":true,"messages":[{"role":"user","content":"say hi"}]}`))
	reqStream.Header.Set("Authorization", "Bearer claude-resp-lease")
	respS, err := http.DefaultClient.Do(reqStream)
	if err != nil {
		t.Fatalf("claude->responses stream: %v", err)
	}
	bodyS, _ := io.ReadAll(respS.Body)
	respS.Body.Close()
	if respS.StatusCode != http.StatusOK || !receivedStream {
		t.Fatalf("unexpected stream result: status=%d stream=%v body=%s", respS.StatusCode, receivedStream, string(bodyS))
	}
	if !strings.Contains(string(bodyS), "streamed ok") || !strings.Contains(string(bodyS), "message_stop") {
		t.Fatalf("stream Anthropic response missing expected events: %s", string(bodyS))
	}
}

// Golden smoke test: Codex Responses -> Anthropic Messages.
func TestGoldenCodexResponsesToAnthropic(t *testing.T) {
	var receivedPath string
	var receivedVersion string

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedPath = r.URL.Path
		receivedVersion = r.Header.Get("anthropic-version")
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		frames := []string{
			`event: message_start` + "\n" + `data: {"type":"message_start","message":{"id":"msg_ant_1","type":"message","role":"assistant","model":"claude-sonnet-4","content":[],"usage":{"input_tokens":15,"output_tokens":1}}}`,
			`event: content_block_start` + "\n" + `data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
			`event: content_block_delta` + "\n" + `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi from claude"}}`,
			`event: content_block_stop` + "\n" + `data: {"type":"content_block_stop","index":0}`,
			`event: message_delta` + "\n" + `data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}`,
			`event: message_stop` + "\n" + `data: {"type":"message_stop"}`,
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
		Token:            "codex-ant-lease",
		UpstreamURL:      upstream.URL,
		AgentProtocol:    "openai-response",
		UpstreamProtocol: "claude",
		AuthKind:         "x-api-key",
		APIKey:           "ant-secret",
	})

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/responses", strings.NewReader(`{"model":"claude-sonnet-4","stream":true,"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"hello"}]}]}`))
	req.Header.Set("Authorization", "Bearer codex-ant-lease")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("codex->anthropic: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("want 200, got %d: %s", resp.StatusCode, string(body))
	}
	if receivedPath != "/v1/messages" {
		t.Fatalf("upstream path: want /v1/messages, got %q", receivedPath)
	}
	if receivedVersion != anthropicVersionHeaderValue {
		t.Fatalf("anthropic-version header: want %q, got %q", anthropicVersionHeaderValue, receivedVersion)
	}
	if !strings.Contains(string(body), "hi from claude") || !strings.Contains(string(body), "response.completed") {
		t.Fatalf("translated Responses SSE missing expected output: %s", string(body))
	}
}
