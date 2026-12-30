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

func TestGoldenClaudeToOpenAIChatStreamsSSEWithDone(t *testing.T) {
	var gotPath string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		w.Header().Set("Content-Type", "text/event-stream")
		frames := []string{
			`event: message_start` + "\n" + `data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-sonnet-4-5","content":[],"usage":{"input_tokens":5,"output_tokens":1}}}`,
			`event: content_block_start` + "\n" + `data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
			`event: content_block_delta` + "\n" + `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}`,
			`event: content_block_stop` + "\n" + `data: {"type":"content_block_stop","index":0}`,
			`event: message_delta` + "\n" + `data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}`,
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
		Token:            "openai-agent-lease",
		UpstreamURL:      upstream.URL,
		AgentProtocol:    "openai",
		UpstreamProtocol: "claude",
		AuthKind:         "bearer",
		APIKey:           "anthropic-key",
	})

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"claude-sonnet-4-5","stream":true,"messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("Authorization", "Bearer openai-agent-lease")
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("claude->openai chat request failed: %v", err)
	}
	defer resp.Body.Close()
	sseBody, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("want 200, got %d: %s", resp.StatusCode, string(sseBody))
	}
	if gotPath != "/v1/messages" {
		t.Fatalf("upstream path: want /v1/messages, got %q", gotPath)
	}

	blocks := strings.Split(strings.TrimSpace(string(sseBody)), "\n\n")
	sawText := false
	sawDone := false
	for i, block := range blocks {
		line := strings.TrimSpace(block)
		if !strings.HasPrefix(line, "data: ") {
			t.Fatalf("OpenAI SSE frame without data prefix: %q\nfull:\n%s", line, sseBody)
		}
		payload := strings.TrimPrefix(line, "data: ")
		if payload == "[DONE]" {
			if i != len(blocks)-1 {
				t.Fatalf("[DONE] must be the last SSE event: %q", block)
			}
			sawDone = true
			continue
		}
		if !json.Valid([]byte(payload)) {
			t.Fatalf("OpenAI SSE frame is not JSON: %q", payload)
		}
		var chunk struct {
			Choices []struct {
				Delta struct {
					Content string `json:"content"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(payload), &chunk); err == nil {
			for _, choice := range chunk.Choices {
				if strings.Contains(choice.Delta.Content, "hello") {
					sawText = true
				}
			}
		}
	}
	if !sawText || !sawDone {
		t.Fatalf("OpenAI SSE missing streamed text or [DONE] (text=%v done=%v):\n%s", sawText, sawDone, sseBody)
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

func TestUpstreamRedirectSameOriginPreservesAuthAndBody(t *testing.T) {
	var mu sync.Mutex
	var gotAuth, gotCustom, gotBody string

	var upstream *httptest.Server
	upstream = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/chat/completions":
			http.Redirect(w, r, upstream.URL+"/v2/chat/completions", http.StatusTemporaryRedirect)
		case "/v2/chat/completions":
			b, _ := io.ReadAll(r.Body)
			mu.Lock()
			gotAuth = r.Header.Get("Authorization")
			gotCustom = r.Header.Get("X-Tenant-Header")
			gotBody = string(b)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"chatcmpl-1","object":"chat.completion","model":"test","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	srv := httptest.NewServer(newBridgeServer(store, transports, nil))
	defer srv.Close()

	store.Set(Lease{
		Token:            "tok-same-origin",
		UpstreamURL:      upstream.URL + "/v1",
		AgentProtocol:    "openai",
		UpstreamProtocol: "openai",
		AuthKind:         "bearer",
		APIKey:           "fake-same-origin-key",
		Headers:          map[string]string{"X-Tenant-Header": "tenant-1"},
	})

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"test","messages":[{"role":"user","content":"ping"}]}`))
	req.Header.Set("Authorization", "Bearer tok-same-origin")
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("same-origin redirect request failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("want 200, got %d: %s", resp.StatusCode, string(body))
	}

	mu.Lock()
	defer mu.Unlock()
	if gotAuth != "Bearer fake-same-origin-key" {
		t.Fatalf("same-origin redirect dropped Authorization: got %q", gotAuth)
	}
	if gotCustom != "tenant-1" {
		t.Fatalf("same-origin redirect dropped custom header: got %q", gotCustom)
	}
	if !strings.Contains(gotBody, `"ping"`) {
		t.Fatalf("same-origin 307 redirect dropped body: got %q", gotBody)
	}
}

func TestUpstreamRedirectCrossOriginStripsCredentialsAndBlocksBody(t *testing.T) {
	var mu sync.Mutex
	var targetHits int
	var lastHeaders http.Header
	var lastMethod string
	var lastBody string

	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		targetHits++
		lastHeaders = r.Header.Clone()
		lastMethod = r.Method
		lastBody = string(b)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[]}`))
	}))
	defer target.Close()

	var redirectStatus int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		code := redirectStatus
		mu.Unlock()
		http.Redirect(w, r, target.URL+"/landed", code)
	}))
	defer upstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	srv := httptest.NewServer(newBridgeServer(store, transports, nil))
	defer srv.Close()

	cases := []struct {
		name             string
		upstreamProtocol string
		authKind         string
		apiKey           string
	}{
		{"bearer", "openai", "bearer", "fake-bearer-key"},
		{"x-api-key", "claude", "x-api-key", "fake-x-api-key"},
		{"gemini", "gemini", "none", "fake-goog-key"},
	}

	for _, tc := range cases {
		t.Run("models_302_"+tc.name, func(t *testing.T) {
			mu.Lock()
			redirectStatus = http.StatusFound
			targetHits = 0
			lastHeaders = nil
			lastBody = ""
			mu.Unlock()

			tok := "tok-models-" + tc.name
			store.Set(Lease{
				Token:            tok,
				UpstreamURL:      upstream.URL + "/v1",
				AgentProtocol:    tc.upstreamProtocol,
				UpstreamProtocol: tc.upstreamProtocol,
				AuthKind:         tc.authKind,
				APIKey:           tc.apiKey,
				Headers: map[string]string{
					"api-key":         "fake-alt-key",
					"Cookie":          "sid=fake-cookie",
					"X-Custom-Secret": "fake-custom-val",
				},
			})

			req, _ := http.NewRequest(http.MethodGet, srv.URL+"/v1/models", nil)
			req.Header.Set("Authorization", "Bearer "+tok)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("models request failed: %v", err)
			}
			_, _ = io.ReadAll(resp.Body)
			resp.Body.Close()

			mu.Lock()
			hits := targetHits
			hdrs := lastHeaders
			mu.Unlock()
			if hits != 1 {
				t.Fatalf("expected target to receive 1 GET request, got %d", hits)
			}
			for _, h := range []string{"Authorization", "x-api-key", "x-goog-api-key", "api-key", "Cookie", "X-Custom-Secret"} {
				if v := hdrs.Get(h); v != "" {
					t.Fatalf("cross-origin redirect kept header %s=%q", h, v)
				}
			}
		})
	}

	// POST + 302 turns into bodyless GET and carries no credentials or body.
	t.Run("inference_302_no_credentials_no_body", func(t *testing.T) {
		mu.Lock()
		redirectStatus = http.StatusFound
		targetHits = 0
		lastHeaders = nil
		lastMethod = ""
		lastBody = ""
		mu.Unlock()

		store.Set(Lease{
			Token:            "tok-post-302",
			UpstreamURL:      upstream.URL + "/v1",
			AgentProtocol:    "openai",
			UpstreamProtocol: "openai",
			AuthKind:         "bearer",
			APIKey:           "fake-post-key",
			Headers:          map[string]string{"X-Custom-Secret": "fake-custom-val"},
		})

		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"test","messages":[{"role":"user","content":"private prompt"}]}`))
		req.Header.Set("Authorization", "Bearer tok-post-302")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("post 302 failed: %v", err)
		}
		_, _ = io.ReadAll(resp.Body)
		resp.Body.Close()

		mu.Lock()
		hits, method, body, hdrs := targetHits, lastMethod, lastBody, lastHeaders
		mu.Unlock()
		if hits != 1 || method != http.MethodGet || body != "" {
			t.Fatalf("unexpected 302 follow: hits=%d method=%q body=%q", hits, method, body)
		}
		for _, h := range []string{"Authorization", "X-Custom-Secret"} {
			if v := hdrs.Get(h); v != "" {
				t.Fatalf("cross-origin 302 kept header %s=%q", h, v)
			}
		}
	})

	// POST + 307/308 across origins must not resend the request body or credentials.
	for _, code := range []int{http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
		t.Run(http.StatusText(code)+"_blocks_body", func(t *testing.T) {
			mu.Lock()
			redirectStatus = code
			targetHits = 0
			mu.Unlock()

			store.Set(Lease{
				Token:            "tok-post-307",
				UpstreamURL:      upstream.URL + "/v1",
				AgentProtocol:    "claude",
				UpstreamProtocol: "claude",
				AuthKind:         "x-api-key",
				APIKey:           "fake-claude-key",
				Headers:          map[string]string{"X-Custom-Secret": "fake-custom-val"},
			})

			req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages", strings.NewReader(`{"model":"claude","max_tokens":16,"messages":[{"role":"user","content":"private prompt"}]}`))
			req.Header.Set("Authorization", "Bearer tok-post-307")
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("post %d failed: %v", code, err)
			}
			_, _ = io.ReadAll(resp.Body)
			resp.Body.Close()

			if resp.StatusCode != http.StatusBadGateway {
				t.Fatalf("want 502 on cross-origin %d with body, got %d", code, resp.StatusCode)
			}
			mu.Lock()
			hits := targetHits
			mu.Unlock()
			if hits != 0 {
				t.Fatalf("cross-origin %d with body reached target %d times", code, hits)
			}
		})
	}

	// count_tokens with 307 across origins must not forward body or credentials.
	t.Run("count_tokens_307_blocks_body", func(t *testing.T) {
		mu.Lock()
		redirectStatus = http.StatusTemporaryRedirect
		targetHits = 0
		mu.Unlock()

		store.Set(Lease{
			Token:            "tok-count-307",
			UpstreamURL:      upstream.URL + "/v1",
			AgentProtocol:    "claude",
			UpstreamProtocol: "claude",
			AuthKind:         "x-api-key",
			APIKey:           "fake-count-key",
		})

		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages/count_tokens", strings.NewReader(`{"model":"claude","messages":[{"role":"user","content":"private prompt"}]}`))
		req.Header.Set("Authorization", "Bearer tok-count-307")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("count_tokens 307 failed: %v", err)
		}
		_, _ = io.ReadAll(resp.Body)
		resp.Body.Close()

		mu.Lock()
		hits := targetHits
		mu.Unlock()
		if hits != 0 {
			t.Fatalf("cross-origin 307 count_tokens reached target %d times", hits)
		}
	})
}

func TestUpstreamRedirectHTTPSDowngradeStripsCredentialsAndBlocksBody(t *testing.T) {
	var mu sync.Mutex
	var plainHits int
	var lastHeaders http.Header

	plainTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		plainHits++
		lastHeaders = r.Header.Clone()
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[]}`))
	}))
	defer plainTarget.Close()

	var redirectStatus int
	tlsUpstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		code := redirectStatus
		mu.Unlock()
		http.Redirect(w, r, plainTarget.URL+"/downgraded", code)
	}))
	defer tlsUpstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	if tr, ok := tlsUpstream.Client().Transport.(*http.Transport); ok && tr.TLSClientConfig != nil {
		transports.direct.TLSClientConfig = tr.TLSClientConfig.Clone()
	}
	srv := httptest.NewServer(newBridgeServer(store, transports, nil))
	defer srv.Close()

	store.Set(Lease{
		Token:            "tok-downgrade",
		UpstreamURL:      tlsUpstream.URL + "/v1",
		AgentProtocol:    "openai",
		UpstreamProtocol: "openai",
		AuthKind:         "bearer",
		APIKey:           "fake-tls-key",
		Headers:          map[string]string{"X-Custom-Auth": "fake-custom-auth"},
	})

	// GET 302 from https to http strips Authorization and custom headers.
	mu.Lock()
	redirectStatus = http.StatusFound
	plainHits = 0
	lastHeaders = nil
	mu.Unlock()

	reqGet, _ := http.NewRequest(http.MethodGet, srv.URL+"/v1/models", nil)
	reqGet.Header.Set("Authorization", "Bearer tok-downgrade")
	respGet, err := http.DefaultClient.Do(reqGet)
	if err != nil {
		t.Fatalf("downgrade GET failed: %v", err)
	}
	_, _ = io.ReadAll(respGet.Body)
	respGet.Body.Close()

	mu.Lock()
	hits, hdrs := plainHits, lastHeaders
	mu.Unlock()
	if hits != 1 {
		t.Fatalf("expected 1 GET hit on plain server, got %d", hits)
	}
	for _, h := range []string{"Authorization", "X-Custom-Auth"} {
		if v := hdrs.Get(h); v != "" {
			t.Fatalf("https->http redirect kept header %s=%q", h, v)
		}
	}

	// POST 307 from https to http refuses to resend body.
	mu.Lock()
	redirectStatus = http.StatusTemporaryRedirect
	plainHits = 0
	mu.Unlock()

	reqPost, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"test","messages":[{"role":"user","content":"private prompt"}]}`))
	reqPost.Header.Set("Authorization", "Bearer tok-downgrade")
	reqPost.Header.Set("Content-Type", "application/json")
	respPost, err := http.DefaultClient.Do(reqPost)
	if err != nil {
		t.Fatalf("downgrade POST failed: %v", err)
	}
	_, _ = io.ReadAll(respPost.Body)
	respPost.Body.Close()

	if respPost.StatusCode != http.StatusBadGateway {
		t.Fatalf("want 502 on https->http 307 with body, got %d", respPost.StatusCode)
	}
	mu.Lock()
	hits = plainHits
	mu.Unlock()
	if hits != 0 {
		t.Fatalf("https->http 307 with body reached plain server %d times", hits)
	}
}

func TestUpstreamCheckRedirectSameHostDowngradeAndBounceBack(t *testing.T) {
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	client, err := transports.Client("", map[string]string{"X-Lease-Token": "fake-lease-tok"})
	if err != nil {
		t.Fatalf("Client: %v", err)
	}
	if client.CheckRedirect == nil {
		t.Fatalf("expected CheckRedirect to be configured")
	}

	// Same host https -> http downgrade on GET strips Authorization and custom lease headers.
	first, _ := http.NewRequest(http.MethodGet, "https://api.example.test/v1/models", nil)
	next, _ := http.NewRequest(http.MethodGet, "http://api.example.test/v1/models", nil)
	next.Header.Set("Authorization", "Bearer fake-key")
	next.Header.Set("x-api-key", "fake-key")
	next.Header.Set("x-goog-api-key", "fake-key")
	next.Header.Set("api-key", "fake-key")
	next.Header.Set("Cookie", "sid=fake")
	next.Header.Set("X-Lease-Token", "fake-lease-tok")
	if err := client.CheckRedirect(next, []*http.Request{first}); err != nil {
		t.Fatalf("same-host https->http GET should strip headers and allow follow, got err: %v", err)
	}
	for _, h := range []string{"Authorization", "x-api-key", "x-goog-api-key", "api-key", "Cookie", "X-Lease-Token"} {
		if v := next.Header.Get(h); v != "" {
			t.Fatalf("same-host https->http kept header %s=%q", h, v)
		}
	}

	// Subdomain redirect is a different origin and strips credentials.
	subNext, _ := http.NewRequest(http.MethodGet, "https://sub.api.example.test/v1/models", nil)
	subNext.Header.Set("Authorization", "Bearer fake-key")
	subNext.Header.Set("X-Lease-Token", "fake-lease-tok")
	if err := client.CheckRedirect(subNext, []*http.Request{first}); err != nil {
		t.Fatalf("subdomain GET error: %v", err)
	}
	if subNext.Header.Get("Authorization") != "" || subNext.Header.Get("X-Lease-Token") != "" {
		t.Fatalf("subdomain redirect kept credentials: %v", subNext.Header)
	}

	// Same host https -> http downgrade with request body is rejected.
	postNext, _ := http.NewRequest(http.MethodPost, "http://api.example.test/v1/messages", strings.NewReader(`{"prompt":"hi"}`))
	if err := client.CheckRedirect(postNext, []*http.Request{first}); err == nil {
		t.Fatalf("expected same-host https->http redirect with body to be rejected")
	}

	// Bounce back A -> B -> A must still strip credentials.
	hopB, _ := http.NewRequest(http.MethodGet, "https://other.example.test/bounce", nil)
	backA, _ := http.NewRequest(http.MethodGet, "https://api.example.test/v1/models", nil)
	backA.Header.Set("Authorization", "Bearer fake-key")
	backA.Header.Set("X-Lease-Token", "fake-lease-tok")
	if err := client.CheckRedirect(backA, []*http.Request{first, hopB}); err != nil {
		t.Fatalf("bounce-back GET error: %v", err)
	}
	if backA.Header.Get("Authorization") != "" || backA.Header.Get("X-Lease-Token") != "" {
		t.Fatalf("bounce-back A->B->A kept credentials: %v", backA.Header)
	}

	// Redirect limit is enforced.
	via10 := make([]*http.Request, maxUpstreamRedirects)
	for i := range via10 {
		via10[i] = first
	}
	sameNext, _ := http.NewRequest(http.MethodGet, "https://api.example.test/v2/models", nil)
	if err := client.CheckRedirect(sameNext, via10); err == nil {
		t.Fatalf("expected redirect limit error after %d redirects", maxUpstreamRedirects)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return fn(req)
}

func makeFakeResponse(status int, location string, body string) *http.Response {
	h := make(http.Header)
	if location != "" {
		h.Set("Location", location)
	}
	return &http.Response{
		StatusCode: status,
		Header:     h,
		Body:       io.NopCloser(strings.NewReader(body)),
	}
}

func TestUpstreamRedirectHTTPSUpgradePolicy(t *testing.T) {
	leaseHeaders := map[string]string{"X-Lease-Token": "fake-lease-tok"}
	newClient := func(rt roundTripFunc) *http.Client {
		transports := newTransportPool()
		t.Cleanup(transports.CloseIdleConnections)
		client, err := transports.Client("", leaseHeaders)
		if err != nil {
			t.Fatalf("Client: %v", err)
		}
		client.Transport = rt
		return client
	}

	// Same-host http (default 80) -> https (default 443) 308 POST keeps auth, custom headers, and body.
	t.Run("http_to_https_same_host_308_preserves_headers_and_body", func(t *testing.T) {
		var hops []*http.Request
		var bodies []string
		client := newClient(func(req *http.Request) (*http.Response, error) {
			b, _ := io.ReadAll(req.Body)
			hops = append(hops, req.Clone(req.Context()))
			bodies = append(bodies, string(b))
			if req.URL.String() == "http://gateway.example.test/v1/messages" {
				return makeFakeResponse(http.StatusPermanentRedirect, "https://gateway.example.test/v1/messages", ""), nil
			}
			return makeFakeResponse(http.StatusOK, "", `{"ok":true}`), nil
		})

		req, _ := http.NewRequest(http.MethodPost, "http://gateway.example.test/v1/messages", strings.NewReader(`{"model":"test","prompt":"hello"}`))
		req.Header.Set("Authorization", "Bearer fake-key")
		req.Header.Set("x-api-key", "fake-x-key")
		req.Header.Set("X-Lease-Token", "fake-lease-tok")
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("http->https 308 failed: %v", err)
		}
		resp.Body.Close()

		if len(hops) != 2 {
			t.Fatalf("expected 2 hops, got %d", len(hops))
		}
		if hops[1].Method != http.MethodPost {
			t.Fatalf("expected POST on upgraded hop, got %s", hops[1].Method)
		}
		if hops[1].Header.Get("Authorization") != "Bearer fake-key" {
			t.Fatalf("Authorization dropped on http->https upgrade: %q", hops[1].Header.Get("Authorization"))
		}
		if hops[1].Header.Get("x-api-key") != "fake-x-key" {
			t.Fatalf("x-api-key dropped on http->https upgrade: %q", hops[1].Header.Get("x-api-key"))
		}
		if hops[1].Header.Get("X-Lease-Token") != "fake-lease-tok" {
			t.Fatalf("custom lease header dropped on http->https upgrade: %q", hops[1].Header.Get("X-Lease-Token"))
		}
		if bodies[1] != `{"model":"test","prompt":"hello"}` {
			t.Fatalf("body changed on http->https 308: %q", bodies[1])
		}
	})

	// Same-host GET http:80 -> https:443 -> https preserves credentials across all hops.
	t.Run("http_to_https_same_host_get_and_followup_hop_preserves_headers", func(t *testing.T) {
		var finalHdrs http.Header
		client := newClient(func(req *http.Request) (*http.Response, error) {
			switch req.URL.String() {
			case "http://gateway.example.test:80/v1/models":
				return makeFakeResponse(http.StatusPermanentRedirect, "https://gateway.example.test:443/v1/models", ""), nil
			case "https://gateway.example.test:443/v1/models":
				return makeFakeResponse(http.StatusFound, "https://gateway.example.test/v2/models", ""), nil
			case "https://gateway.example.test/v2/models":
				finalHdrs = req.Header.Clone()
				return makeFakeResponse(http.StatusOK, "", `{"data":[]}`), nil
			default:
				t.Fatalf("unexpected URL %s", req.URL)
				return nil, nil
			}
		})

		req, _ := http.NewRequest(http.MethodGet, "http://gateway.example.test:80/v1/models", nil)
		req.Header.Set("Authorization", "Bearer fake-key")
		req.Header.Set("x-goog-api-key", "fake-goog-key")
		req.Header.Set("X-Lease-Token", "fake-lease-tok")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("http->https GET failed: %v", err)
		}
		resp.Body.Close()

		if finalHdrs.Get("Authorization") != "Bearer fake-key" ||
			finalHdrs.Get("x-goog-api-key") != "fake-goog-key" ||
			finalHdrs.Get("X-Lease-Token") != "fake-lease-tok" {
			t.Fatalf("same-host upgrade GET dropped headers: %v", finalHdrs)
		}
	})

	// Multi-hop: http -> https same host, then 302 to another host strips credentials and body;
	// 308 to another host is rejected before reaching the other host.
	t.Run("http_to_https_then_other_host_strips_on_302_and_blocks_on_308", func(t *testing.T) {
		var landed *http.Request
		var landedBody string
		client302 := newClient(func(req *http.Request) (*http.Response, error) {
			var b []byte
			if req.Body != nil {
				b, _ = io.ReadAll(req.Body)
			}
			switch req.URL.String() {
			case "http://gateway.example.test/v1/messages":
				return makeFakeResponse(http.StatusPermanentRedirect, "https://gateway.example.test/v1/messages", ""), nil
			case "https://gateway.example.test/v1/messages":
				return makeFakeResponse(http.StatusFound, "https://other.example.test/landed", ""), nil
			case "https://other.example.test/landed":
				landed = req.Clone(req.Context())
				landedBody = string(b)
				return makeFakeResponse(http.StatusOK, "", `{}`), nil
			default:
				t.Fatalf("unexpected URL %s", req.URL)
				return nil, nil
			}
		})

		req302, _ := http.NewRequest(http.MethodPost, "http://gateway.example.test/v1/messages", strings.NewReader(`{"prompt":"hello"}`))
		req302.Header.Set("Authorization", "Bearer fake-key")
		req302.Header.Set("x-api-key", "fake-x-key")
		req302.Header.Set("X-Lease-Token", "fake-lease-tok")
		resp, err := client302.Do(req302)
		if err != nil {
			t.Fatalf("multi-hop 302 failed: %v", err)
		}
		resp.Body.Close()

		if landed == nil {
			t.Fatalf("expected request to reach other host on 302")
		}
		if landed.Method != http.MethodGet || landedBody != "" {
			t.Fatalf("expected bodyless GET on 302 to other host, got %s body=%q", landed.Method, landedBody)
		}
		for _, h := range []string{"Authorization", "x-api-key", "X-Lease-Token"} {
			if v := landed.Header.Get(h); v != "" {
				t.Fatalf("other host after upgrade received %s=%q", h, v)
			}
		}

		otherHits := 0
		client308 := newClient(func(req *http.Request) (*http.Response, error) {
			switch req.URL.String() {
			case "http://gateway.example.test/v1/messages":
				return makeFakeResponse(http.StatusPermanentRedirect, "https://gateway.example.test/v1/messages", ""), nil
			case "https://gateway.example.test/v1/messages":
				return makeFakeResponse(http.StatusPermanentRedirect, "https://other.example.test/v1/messages", ""), nil
			default:
				otherHits++
				return makeFakeResponse(http.StatusOK, "", `{}`), nil
			}
		})

		req308, _ := http.NewRequest(http.MethodPost, "http://gateway.example.test/v1/messages", strings.NewReader(`{"prompt":"hello"}`))
		req308.Header.Set("Authorization", "Bearer fake-key")
		req308.Header.Set("X-Lease-Token", "fake-lease-tok")
		if resp308, err := client308.Do(req308); err == nil {
			resp308.Body.Close()
			t.Fatalf("expected 308 to other host after upgrade to be rejected")
		}
		if otherHits != 0 {
			t.Fatalf("other host should not be contacted on 308 with body, got %d hits", otherHits)
		}
	})

	// https -> http downgrade (direct or after an upgrade) is still rejected with body and strips on GET.
	t.Run("https_to_http_downgrade_still_rejected", func(t *testing.T) {
		plainHits := 0
		client := newClient(func(req *http.Request) (*http.Response, error) {
			switch req.URL.String() {
			case "https://gateway.example.test/v1/messages":
				return makeFakeResponse(http.StatusPermanentRedirect, "http://gateway.example.test/v1/messages", ""), nil
			default:
				plainHits++
				return makeFakeResponse(http.StatusOK, "", `{}`), nil
			}
		})

		req, _ := http.NewRequest(http.MethodPost, "https://gateway.example.test/v1/messages", strings.NewReader(`{"prompt":"hello"}`))
		req.Header.Set("Authorization", "Bearer fake-key")
		if resp, err := client.Do(req); err == nil {
			resp.Body.Close()
			t.Fatalf("expected https->http 308 POST to be rejected")
		}
		if plainHits != 0 {
			t.Fatalf("https->http 308 reached plain http %d times", plainHits)
		}

		// Multi-hop http -> https -> http must also reject body resend.
		hopHits := 0
		clientBounce := newClient(func(req *http.Request) (*http.Response, error) {
			switch req.URL.String() {
			case "http://gateway.example.test/v1/start":
				return makeFakeResponse(http.StatusPermanentRedirect, "https://gateway.example.test/v1/mid", ""), nil
			case "https://gateway.example.test/v1/mid":
				return makeFakeResponse(http.StatusPermanentRedirect, "http://gateway.example.test/v1/end", ""), nil
			default:
				hopHits++
				return makeFakeResponse(http.StatusOK, "", `{}`), nil
			}
		})
		reqBounce, _ := http.NewRequest(http.MethodPost, "http://gateway.example.test/v1/start", strings.NewReader(`{"prompt":"hello"}`))
		reqBounce.Header.Set("Authorization", "Bearer fake-key")
		if resp, err := clientBounce.Do(reqBounce); err == nil {
			resp.Body.Close()
			t.Fatalf("expected http->https->http 308 POST to be rejected")
		}
		if hopHits != 0 {
			t.Fatalf("http->https->http reached final plain http %d times", hopHits)
		}
	})

	// Non-default ports keep strict handling: reject POST 308 with body and strip credentials on GET 302.
	nonDefaultCases := []struct {
		name string
		from string
		to   string
	}{
		{"custom_http_port_to_default_https", "http://gateway.example.test:8080/v1/messages", "https://gateway.example.test/v1/messages"},
		{"default_http_to_custom_https_port", "http://gateway.example.test/v1/messages", "https://gateway.example.test:8443/v1/messages"},
		{"custom_http_port_to_custom_https_port", "http://gateway.example.test:8080/v1/messages", "https://gateway.example.test:8443/v1/messages"},
	}
	for _, tc := range nonDefaultCases {
		t.Run("non_default_port_"+tc.name, func(t *testing.T) {
			postHits := 0
			clientPost := newClient(func(req *http.Request) (*http.Response, error) {
				if req.URL.String() == tc.from {
					return makeFakeResponse(http.StatusPermanentRedirect, tc.to, ""), nil
				}
				postHits++
				return makeFakeResponse(http.StatusOK, "", `{}`), nil
			})
			reqPost, _ := http.NewRequest(http.MethodPost, tc.from, strings.NewReader(`{"prompt":"hello"}`))
			reqPost.Header.Set("Authorization", "Bearer fake-key")
			reqPost.Header.Set("X-Lease-Token", "fake-lease-tok")
			if resp, err := clientPost.Do(reqPost); err == nil {
				resp.Body.Close()
				t.Fatalf("expected non-default port %s -> %s 308 POST to be rejected", tc.from, tc.to)
			}
			if postHits != 0 {
				t.Fatalf("non-default port 308 POST reached target %d times", postHits)
			}

			var getHdrs http.Header
			clientGet := newClient(func(req *http.Request) (*http.Response, error) {
				if req.URL.String() == tc.from {
					return makeFakeResponse(http.StatusFound, tc.to, ""), nil
				}
				getHdrs = req.Header.Clone()
				return makeFakeResponse(http.StatusOK, "", `{}`), nil
			})
			reqGet, _ := http.NewRequest(http.MethodGet, tc.from, nil)
			reqGet.Header.Set("Authorization", "Bearer fake-key")
			reqGet.Header.Set("x-api-key", "fake-x-key")
			reqGet.Header.Set("X-Lease-Token", "fake-lease-tok")
			respGet, err := clientGet.Do(reqGet)
			if err != nil {
				t.Fatalf("non-default port GET 302 failed: %v", err)
			}
			respGet.Body.Close()
			for _, h := range []string{"Authorization", "x-api-key", "X-Lease-Token"} {
				if v := getHdrs.Get(h); v != "" {
					t.Fatalf("non-default port %s -> %s GET kept %s=%q", tc.from, tc.to, h, v)
				}
			}
		})
	}
}

func TestStreamSSEFrameSizeLimit(t *testing.T) {
	// Upstream streams 1 MiB data: lines without any blank line separator (exceeding 64 MiB).
	line := append([]byte("data: "), bytes.Repeat([]byte("a"), 1024*1024)...)
	line = append(line, '\n')

	var mu sync.Mutex
	var upstreamAborted bool
	var linesWritten int

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		if r.Header.Get("X-Mode") == "ok" {
			// Multi-line data: frame + [DONE] to verify normal SSE still translates cleanly.
			frames := []string{
				"data: {\"id\":\"chatcmpl-ok\",\"object\":\"chat.completion.chunk\",\"model\":\"gpt-4o\",\n" +
					"data: \"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"hello\"},\"finish_reason\":null}]}",
				"data: {\"id\":\"chatcmpl-ok\",\"object\":\"chat.completion.chunk\",\"model\":\"gpt-4o\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}",
				"data: [DONE]",
			}
			for _, f := range frames {
				_, _ = w.Write([]byte(f + "\n\n"))
				if flusher != nil {
					flusher.Flush()
				}
			}
			return
		}
		for i := 0; i < 200; i++ {
			if r.Context().Err() != nil {
				mu.Lock()
				upstreamAborted = true
				mu.Unlock()
				return
			}
			if _, err := w.Write(line); err != nil {
				mu.Lock()
				upstreamAborted = true
				mu.Unlock()
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
			mu.Lock()
			linesWritten = i + 1
			mu.Unlock()
		}
	}))
	defer upstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	var events bytes.Buffer
	srv := httptest.NewServer(newBridgeServer(store, transports, newControlWriter(&events)))
	defer srv.Close()

	store.Set(Lease{
		Token:            "tok-oversized-sse",
		UpstreamURL:      upstream.URL + "/v1",
		AgentProtocol:    "claude",
		UpstreamProtocol: "openai",
		AuthKind:         "bearer",
		APIKey:           "fake-oai-key",
	})
	store.Set(Lease{
		Token:            "tok-healthy-sse",
		UpstreamURL:      upstream.URL + "/v1",
		AgentProtocol:    "claude",
		UpstreamProtocol: "openai",
		AuthKind:         "bearer",
		APIKey:           "fake-oai-key",
		Headers:          map[string]string{"X-Mode": "ok"},
	})

	req, err := http.NewRequest(
		http.MethodPost,
		srv.URL+"/v1/messages",
		strings.NewReader(`{"model":"gpt-4o","max_tokens":32,"stream":true,"messages":[{"role":"user","content":"hi"}]}`),
	)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer tok-oversized-sse")
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do request: %v", err)
	}
	body, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("want 200 SSE stream, got %d: %s", resp.StatusCode, string(body))
	}
	sseText := string(body)
	if !strings.Contains(sseText, "event: error") || !strings.Contains(sseText, "exceeded") {
		t.Fatalf("expected SSE error event mentioning size limit, got:\n%s", sseText)
	}
	controlEvents := parseControlEvents(t, &events)
	found := false
	for _, ev := range controlEvents {
		if ev.Type == "conversion_error" && ev.Stage == "stream" && strings.Contains(ev.Detail, "exceeded") {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected conversion_error control event for oversized SSE frame, got %+v", controlEvents)
	}
	mu.Lock()
	aborted, written := upstreamAborted, linesWritten
	mu.Unlock()
	if !aborted && written >= 200 {
		t.Fatalf("expected bridge to close upstream before draining all %d lines", written)
	}

	// Another lease on the same bridge server still streams normally (including multi-line data and [DONE]).
	okReq, _ := http.NewRequest(
		http.MethodPost,
		srv.URL+"/v1/messages",
		strings.NewReader(`{"model":"gpt-4o","max_tokens":32,"stream":true,"messages":[{"role":"user","content":"hi"}]}`),
	)
	okReq.Header.Set("Authorization", "Bearer tok-healthy-sse")
	okReq.Header.Set("Content-Type", "application/json")
	okResp, err := http.DefaultClient.Do(okReq)
	if err != nil {
		t.Fatalf("healthy request failed: %v", err)
	}
	okBody, _ := io.ReadAll(okResp.Body)
	okResp.Body.Close()
	if okResp.StatusCode != http.StatusOK || !strings.Contains(string(okBody), "hello") || !strings.Contains(string(okBody), "message_stop") {
		t.Fatalf("healthy session affected after oversized frame: status=%d body=%s", okResp.StatusCode, string(okBody))
	}
}

func TestStreamSSEFrameCounterResetsPerEvent(t *testing.T) {
	// Multiple valid events whose combined bytes exceed the per-frame cap must succeed because
	// processFrame resets the frame byte counter on each blank line.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		for i := 0; i < 6; i++ {
			chunk := `data: {"id":"chatcmpl-1","object":"chat.completion.chunk","model":"gpt-4o","choices":[{"index":0,"delta":{"content":"` + strings.Repeat("x", 100) + `"},"finish_reason":null}]}`
			_, _ = w.Write([]byte(chunk + "\n\n"))
			if flusher != nil {
				flusher.Flush()
			}
		}
		_, _ = w.Write([]byte("data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"gpt-4o\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n"))
		_, _ = w.Write([]byte("data: [DONE]\n\n"))
	}))
	defer upstream.Close()

	store := newLeaseStore()
	transports := newTransportPool()
	defer transports.CloseIdleConnections()
	bridge := newBridgeServer(store, transports, nil)
	bridge.maxSSEFrameBytes = 400 // Each frame is ~230 bytes, 6 frames total ~1400 bytes > 400.
	srv := httptest.NewServer(bridge)
	defer srv.Close()

	store.Set(Lease{
		Token:            "tok-multi-frame",
		UpstreamURL:      upstream.URL + "/v1",
		AgentProtocol:    "claude",
		UpstreamProtocol: "openai",
		AuthKind:         "bearer",
		APIKey:           "fake-oai-key",
	})

	req, _ := http.NewRequest(
		http.MethodPost,
		srv.URL+"/v1/messages",
		strings.NewReader(`{"model":"gpt-4o","max_tokens":32,"stream":true,"messages":[{"role":"user","content":"hi"}]}`),
	)
	req.Header.Set("Authorization", "Bearer tok-multi-frame")
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("multi-frame request failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || strings.Contains(string(body), "event: error") || !strings.Contains(string(body), "message_stop") {
		t.Fatalf("expected multi-frame stream to pass after per-frame counter reset, got status=%d body=%s", resp.StatusCode, string(body))
	}
}
