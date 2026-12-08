package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func newTestGateway(t *testing.T, now func() time.Time) (*Gateway, *State, *bytes.Buffer, string) {
	t.Helper()
	dir := t.TempDir()
	var stdout bytes.Buffer
	events := NewEventWriter(&stdout)
	rec, err := NewRecorder(dir, events)
	if err != nil {
		t.Fatalf("NewRecorder: %v", err)
	}
	t.Cleanup(func() { _ = rec.Close() })
	state := NewState(now)
	gw := NewGateway(state, rec, events, nil)
	if now != nil {
		gw.now = now
	}
	return gw, state, &stdout, dir
}

func TestAuthAndOriginRefusal(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"msg_1","model":"claude-sonnet-4-6","usage":{"input_tokens":10,"output_tokens":5}}`))
	}))
	defer upstream.Close()

	gw, state, _, _ := newTestGateway(t, nil)
	state.SetProviders([]ProviderConfig{{
		ID:        "anthropic",
		Endpoints: Endpoints{Anthropic: upstream.URL},
		Key:       "sk-ant-real-secret-key-9999",
	}})
	state.AddSession("sess-token-1", Source{
		Kind:    "session",
		Agent:   "claude-code",
		Session: "s-1",
		Project: "/work/demo",
	}, "anthropic")
	state.SetKeys([]KeyConfig{{
		ID:        "key-1",
		Name:      "cli",
		Hash:      strings.ToUpper(sha256Hex("kgw_valid_secret_key")),
		Providers: nil,
	}})

	srv := httptest.NewServer(gw)
	defer srv.Close()

	doReq := func(method, path string, headers map[string]string, body string) *http.Response {
		t.Helper()
		req, err := http.NewRequest(method, srv.URL+path, strings.NewReader(body))
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("Do: %v", err)
		}
		return resp
	}

	// Missing credential -> 401.
	resp := doReq(http.MethodPost, "/v1/messages", nil, `{"model":"claude-sonnet-4-6"}`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("missing cred: got %d, want 401", resp.StatusCode)
	}

	// Wrong credential -> 401.
	resp = doReq(http.MethodPost, "/v1/messages", map[string]string{"x-api-key": "wrong"}, `{"model":"claude-sonnet-4-6"}`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("wrong cred: got %d, want 401", resp.StatusCode)
	}

	// Any Origin header (even with a valid credential or OPTIONS preflight) -> 403 and zero CORS headers.
	for _, tc := range []struct {
		name   string
		method string
		path   string
		origin string
		key    string
	}{
		{"web-origin-valid-key", http.MethodPost, "/v1/messages", "https://evil.example", "kgw_valid_secret_key"},
		{"localhost-origin-session", http.MethodPost, "/v1/messages", "http://localhost:3000", "sess-token-1"},
		{"empty-origin", http.MethodGet, "/v1/models", "", "kgw_valid_secret_key"},
		{"preflight-options", http.MethodOptions, "/v1/chat/completions", "https://app.example", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req, _ := http.NewRequest(tc.method, srv.URL+tc.path, strings.NewReader(`{"model":"anthropic/claude-sonnet-4-6"}`))
			req.Header["Origin"] = []string{tc.origin}
			if tc.key != "" {
				req.Header.Set("x-api-key", tc.key)
			}
			r, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("Do: %v", err)
			}
			defer r.Body.Close()
			if r.StatusCode != http.StatusForbidden {
				t.Fatalf("got %d, want 403", r.StatusCode)
			}
			for hk := range r.Header {
				if strings.HasPrefix(strings.ToLower(hk), "access-control-") {
					t.Fatalf("unexpected CORS header %q returned", hk)
				}
			}
		})
	}

	// Valid session token via x-api-key and Bearer -> 200.
	resp = doReq(http.MethodPost, "/v1/messages", map[string]string{"x-api-key": "sess-token-1"}, `{"model":"claude-sonnet-4-6"}`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("session x-api-key: got %d, want 200", resp.StatusCode)
	}
	resp = doReq(http.MethodPost, "/v1/messages", map[string]string{"Authorization": "Bearer sess-token-1"}, `{"model":"claude-sonnet-4-6"}`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("session bearer: got %d, want 200", resp.StatusCode)
	}

	// Removing the session immediately invalidates it.
	state.RemoveSession("sess-token-1")
	resp = doReq(http.MethodPost, "/v1/messages", map[string]string{"x-api-key": "sess-token-1"}, `{"model":"claude-sonnet-4-6"}`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("removed session: got %d, want 401", resp.StatusCode)
	}

	// Valid gateway key (matched against uppercase SHA-256) -> 200; revoked -> 401.
	resp = doReq(http.MethodPost, "/v1/messages", map[string]string{"x-api-key": "kgw_valid_secret_key"}, `{"model":"anthropic/claude-sonnet-4-6"}`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("valid key: got %d, want 200", resp.StatusCode)
	}
	state.SetKeys(nil)
	resp = doReq(http.MethodPost, "/v1/messages", map[string]string{"x-api-key": "kgw_valid_secret_key"}, `{"model":"anthropic/claude-sonnet-4-6"}`)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked key: got %d, want 401", resp.StatusCode)
	}
}

func TestBlockedAndExpiredKeys(t *testing.T) {
	fixedNow := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-ok","model":"deepseek-chat","usage":{"prompt_tokens":5,"completion_tokens":3}}`))
	}))
	defer upstream.Close()

	gw, state, _, _ := newTestGateway(t, func() time.Time { return fixedNow })
	state.SetProviders([]ProviderConfig{{
		ID:        "deepseek",
		Endpoints: Endpoints{Chat: upstream.URL + "/v1"},
		Key:       "sk-deepseek-real",
	}})

	// Exercise the JSON unmarshaling path for blocked bool, blocked string, ms expiry, RFC3339 expiry.
	keysMsg := fmt.Sprintf(`{
		"type":"keys",
		"keys":[
			{"id":"k_blocked_bool","name":"nightly-eval","hash":"%s","providers":["deepseek"],"blocked":true,"expires":null},
			{"id":"k_blocked_msg","name":"ci-bot","hash":"%s","providers":["deepseek"],"blocked":"Kettu gateway: key ci-bot reached its $30 monthly limit","expires":null},
			{"id":"k_expired_ms","name":"temp-ms","hash":"%s","providers":["deepseek"],"blocked":false,"expires":%d},
			{"id":"k_expired_iso","name":"temp-iso","hash":"%s","providers":["deepseek"],"blocked":false,"expires":"2026-12-07T11:59:59Z"},
			{"id":"k_future","name":"active-key","hash":"%s","providers":["deepseek"],"blocked":false,"expires":%d}
		]
	}`,
		sha256Hex("kgw_blocked_bool"),
		sha256Hex("kgw_blocked_msg"),
		sha256Hex("kgw_expired_ms"), fixedNow.Add(-time.Second).UnixMilli(),
		sha256Hex("kgw_expired_iso"),
		sha256Hex("kgw_future"), fixedNow.Add(time.Hour).UnixMilli(),
	)
	var msg ControlMessage
	if err := json.Unmarshal([]byte(keysMsg), &msg); err != nil {
		t.Fatalf("unmarshal keys: %v", err)
	}
	handleControlMessage(&msg, state, nil)

	srv := httptest.NewServer(gw)
	defer srv.Close()

	call := func(path, method, secret string) (int, string) {
		t.Helper()
		var body io.Reader
		if method == http.MethodPost {
			body = strings.NewReader(`{"model":"deepseek-chat","messages":[]}`)
		}
		req, _ := http.NewRequest(method, srv.URL+path, body)
		req.Header.Set("Authorization", "Bearer "+secret)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("Do: %v", err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}

	// Blocked bool -> 429 with key name in one-line reason.
	code, body := call("/v1/chat/completions", http.MethodPost, "kgw_blocked_bool")
	if code != http.StatusTooManyRequests || !strings.Contains(body, "nightly-eval") {
		t.Fatalf("blocked bool: got %d %s", code, body)
	}

	// Blocked string -> 429 with exact reason on both POST and GET /v1/models.
	for _, pair := range [][2]string{{"/v1/chat/completions", http.MethodPost}, {"/v1/models", http.MethodGet}} {
		code, body = call(pair[0], pair[1], "kgw_blocked_msg")
		if code != http.StatusTooManyRequests || !strings.Contains(body, "reached its $30 monthly limit") {
			t.Fatalf("blocked msg (%s): got %d %s", pair[0], code, body)
		}
	}

	// Expired (ms and ISO) -> 429 with expired reason.
	for _, secret := range []string{"kgw_expired_ms", "kgw_expired_iso"} {
		code, body = call("/v1/chat/completions", http.MethodPost, secret)
		if code != http.StatusTooManyRequests || !strings.Contains(strings.ToLower(body), "expired") {
			t.Fatalf("expired (%s): got %d %s", secret, code, body)
		}
	}

	// Not expired -> 200.
	code, body = call("/v1/chat/completions", http.MethodPost, "kgw_future")
	if code != http.StatusOK {
		t.Fatalf("future key: got %d %s", code, body)
	}
}

func TestRoutingPrefixStrippingHeadersAndNoRetry(t *testing.T) {
	var hits atomic.Int32
	var lastPath string
	var lastBody []byte
	var lastAuth string
	var lastAPIKey string
	var lastCustomHeader string

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		lastPath = r.URL.Path
		lastBody, _ = io.ReadAll(r.Body)
		lastAuth = r.Header.Get("Authorization")
		lastAPIKey = r.Header.Get("x-api-key")
		lastCustomHeader = r.Header.Get("X-Provider-Extra")
		if r.URL.Query().Get("fail") == "1" {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"upstream boom"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-1","model":"deepseek-chat","usage":{"prompt_tokens":10,"completion_tokens":4}}`))
	}))
	defer upstream.Close()

	var localSeenAuth, localSeenKey string
	localUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		localSeenAuth = r.Header.Get("Authorization")
		localSeenKey = r.Header.Get("x-api-key")
		if r.URL.Path == "/v1/models" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"local-llama"}]}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"chatcmpl-local","model":"local-llama","usage":{"prompt_tokens":5,"completion_tokens":2}}`))
	}))
	defer localUpstream.Close()

	gw, state, _, _ := newTestGateway(t, nil)
	state.SetProviders([]ProviderConfig{
		{
			ID:        "deepseek",
			Endpoints: Endpoints{Anthropic: upstream.URL + "/anthropic", Chat: upstream.URL + "/v1"},
			Key:       "sk-real-deepseek-9999",
			Headers:   map[string]string{"X-Provider-Extra": "from-plugin"},
			Models:    []ModelSpec{{ID: "deepseek-chat"}, {ID: "deepseek-reasoner"}},
		},
		{
			ID:        "openrouter",
			Endpoints: Endpoints{Chat: upstream.URL + "/api/v1"},
			Key:       "sk-or-v1-real-key-123456",
			Models:    []ModelSpec{{ID: "anthropic/claude-sonnet-4-6"}},
		},
		{
			ID:        "localgw",
			Endpoints: Endpoints{Chat: localUpstream.URL},
			Local:     true,
		},
		{
			ID:        "empty",
			Endpoints: Endpoints{},
		},
	})
	state.SetKeys([]KeyConfig{
		{
			ID:        "k_all",
			Name:      "all",
			Hash:      sha256Hex("kgw_all"),
			Providers: nil,
		},
		{
			ID:        "k_single",
			Name:      "single-deepseek",
			Hash:      sha256Hex("kgw_single"),
			Providers: []string{"deepseek"},
		},
		{
			ID:        "k_openrouter",
			Name:      "single-openrouter",
			Hash:      sha256Hex("kgw_or"),
			Providers: []string{"openrouter"},
		},
	})
	state.AddSession("sess-openrouter", Source{Kind: "session", Agent: "opencode", Session: "s2"}, "openrouter")

	srv := httptest.NewServer(gw)
	defer srv.Close()

	// 1. Multi-provider key strips "<provider>/" only from top-level "model", preserving whitespace and prompt content.
	originalBody := "{\n  \"messages\": [{\"role\": \"user\", \"content\": \"keep \\\"model\\\":\\\"deepseek/deepseek-chat\\\" untouched\"}],\n  \"model\" : \"deepseek/deepseek-chat\",\n  \"temperature\": 0.7\n}"
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(originalBody))
	req.Header.Set("Authorization", "Bearer kgw_all")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("multi-provider chat: got %d", resp.StatusCode)
	}
	if lastPath != "/v1/chat/completions" {
		t.Fatalf("upstream path: got %q, want /v1/chat/completions", lastPath)
	}
	wantBody := "{\n  \"messages\": [{\"role\": \"user\", \"content\": \"keep \\\"model\\\":\\\"deepseek/deepseek-chat\\\" untouched\"}],\n  \"model\" : \"deepseek-chat\",\n  \"temperature\": 0.7\n}"
	if string(lastBody) != wantBody {
		t.Fatalf("body mismatch:\ngot:  %s\nwant: %s", string(lastBody), wantBody)
	}
	if lastAuth != "Bearer sk-real-deepseek-9999" || lastAPIKey != "" || lastCustomHeader != "from-plugin" {
		t.Fatalf("headers mismatch: auth=%q apiKey=%q extra=%q", lastAuth, lastAPIKey, lastCustomHeader)
	}

	// 2. Multi-provider key with OpenRouter nested slash model strips only the first prefix.
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"openrouter/anthropic/claude-sonnet-4-6"}`))
	req.Header.Set("Authorization", "Bearer kgw_all")
	resp, _ = http.DefaultClient.Do(req)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(lastBody) != `{"model":"anthropic/claude-sonnet-4-6"}` {
		t.Fatalf("openrouter nested slash: status=%d body=%s", resp.StatusCode, string(lastBody))
	}

	// 3. Multi-provider key rejects bare model name with 400.
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"deepseek-chat"}`))
	req.Header.Set("Authorization", "Bearer kgw_all")
	resp, _ = http.DefaultClient.Do(req)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("bare model on multi key: got %d, want 400", resp.StatusCode)
	}

	// 4. Single-provider key accepts bare model name and "<provider>/<model>", rejects another provider.
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/v1/messages", strings.NewReader(`{"model":"deepseek-chat"}`))
	req.Header.Set("x-api-key", "kgw_single")
	resp, _ = http.DefaultClient.Do(req)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || lastPath != "/anthropic/v1/messages" || lastAPIKey != "sk-real-deepseek-9999" || lastAuth != "" {
		t.Fatalf("single key bare anthropic: status=%d path=%q apiKey=%q auth=%q", resp.StatusCode, lastPath, lastAPIKey, lastAuth)
	}

	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"openrouter/anthropic/claude-sonnet-4-6"}`))
	req.Header.Set("Authorization", "Bearer kgw_single")
	resp, _ = http.DefaultClient.Do(req)
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("single key cross-provider: got %d, want 403", resp.StatusCode)
	}

	// 5. Session token bound to openrouter keeps vendor slash in model id.
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"anthropic/claude-sonnet-4-6"}`))
	req.Header.Set("Authorization", "Bearer sess-openrouter")
	resp, _ = http.DefaultClient.Do(req)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(lastBody) != `{"model":"anthropic/claude-sonnet-4-6"}` {
		t.Fatalf("session openrouter vendor slash: status=%d body=%s", resp.StatusCode, string(lastBody))
	}

	// 6. Cross-protocol request translates automatically when provider lacks the native endpoint,
	// while a provider with zero configured endpoints returns 400 unsupported_protocol.
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/v1/responses", strings.NewReader(`{"model":"deepseek/deepseek-chat","input":"hello"}`))
	req.Header.Set("Authorization", "Bearer kgw_all")
	resp, _ = http.DefaultClient.Do(req)
	transBody, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(transBody), `"object":"response"`) {
		t.Fatalf("translated responses->chat: status=%d body=%s", resp.StatusCode, string(transBody))
	}

	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/v1/responses", strings.NewReader(`{"model":"empty/foo"}`))
	req.Header.Set("Authorization", "Bearer kgw_all")
	resp, _ = http.DefaultClient.Do(req)
	errBody, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(errBody), "no configured protocol endpoints") {
		t.Fatalf("empty endpoints: status=%d body=%s", resp.StatusCode, string(errBody))
	}

	// 7. Local provider receives no gateway token or Authorization header.
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"localgw/local-llama"}`))
	req.Header.Set("Authorization", "Bearer kgw_all")
	resp, _ = http.DefaultClient.Do(req)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || localSeenAuth != "" || localSeenKey != "" {
		t.Fatalf("local provider leaked creds: status=%d auth=%q key=%q", resp.StatusCode, localSeenAuth, localSeenKey)
	}

	// 8. Upstream 500 is forwarded once with zero retries.
	beforeHits := hits.Load()
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions?fail=1", strings.NewReader(`{"model":"deepseek/deepseek-chat"}`))
	req.Header.Set("Authorization", "Bearer kgw_all")
	resp, _ = http.DefaultClient.Do(req)
	resp.Body.Close()
	if resp.StatusCode != http.StatusInternalServerError || hits.Load()-beforeHits != 1 {
		t.Fatalf("no-retry check: status=%d hits=%d", resp.StatusCode, hits.Load()-beforeHits)
	}

	// 9. GET /v1/models lists models with protocols, bare for single-provider key and prefixed for unrestricted key.
	req, _ = http.NewRequest(http.MethodGet, srv.URL+"/v1/models", nil)
	req.Header.Set("Authorization", "Bearer kgw_all")
	resp, _ = http.DefaultClient.Do(req)
	var listAll modelListResponse
	_ = json.NewDecoder(resp.Body).Decode(&listAll)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || len(listAll.Data) != 4 {
		t.Fatalf("models all: status=%d data=%+v", resp.StatusCode, listAll.Data)
	}
	if listAll.Data[0].ID != "deepseek/deepseek-chat" || strings.Join(listAll.Data[0].Protocols, ",") != "anthropic,chat,responses" {
		t.Fatalf("unexpected first model: %+v", listAll.Data[0])
	}
	if listAll.Data[3].ID != "localgw/local-llama" || strings.Join(listAll.Data[3].Protocols, ",") != "anthropic,chat,responses" {
		t.Fatalf("unexpected local model: %+v", listAll.Data[3])
	}

	req, _ = http.NewRequest(http.MethodGet, srv.URL+"/v1/models", nil)
	req.Header.Set("Authorization", "Bearer kgw_single")
	resp, _ = http.DefaultClient.Do(req)
	var listSingle modelListResponse
	_ = json.NewDecoder(resp.Body).Decode(&listSingle)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || len(listSingle.Data) != 2 || listSingle.Data[0].ID != "deepseek-chat" {
		t.Fatalf("models single: status=%d data=%+v", resp.StatusCode, listSingle.Data)
	}
}

func TestUsageParsingFromRecordedStreams(t *testing.T) {
	// Recorded SSE fixtures for all three protocols.
	anthropicSSE := strings.Join([]string{
		`event: message_start`,
		`data: {"type":"message_start","message":{"id":"msg_01AnthropicStream","type":"message","role":"assistant","model":"claude-sonnet-4-6-20260514","usage":{"input_tokens":320,"cache_creation_input_tokens":500,"cache_read_input_tokens":2400,"output_tokens":1}}}`,
		``,
		`event: content_block_start`,
		`data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
		``,
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}`,
		``,
		`event: content_block_delta`,
		`data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" world ` + strings.Repeat("x", 40*1024) + `"}}`,
		``,
		`event: message_delta`,
		`data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":84}}`,
		``,
		`event: message_stop`,
		`data: {"type":"message_stop"}`,
		``,
	}, "\n")

	chatSSE := strings.Join([]string{
		`data: {"id":"chatcmpl-999","object":"chat.completion.chunk","model":"gpt-5.2-2026-01-15","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}`,
		``,
		`data: {"id":"chatcmpl-999","object":"chat.completion.chunk","model":"gpt-5.2-2026-01-15","choices":[{"index":0,"delta":{"reasoning_content":"Thinking..."},"finish_reason":null}]}`,
		``,
		`data: {"id":"chatcmpl-999","object":"chat.completion.chunk","model":"gpt-5.2-2026-01-15","choices":[{"index":0,"delta":{"content":"Done"},"finish_reason":null}]}`,
		``,
		`data: {"id":"chatcmpl-999","object":"chat.completion.chunk","model":"gpt-5.2-2026-01-15","choices":[],"usage":{"prompt_tokens":1500,"completion_tokens":260,"total_tokens":1760,"prompt_tokens_details":{"cached_tokens":1100},"completion_tokens_details":{"reasoning_tokens":90}}}`,
		``,
		`data: [DONE]`,
		``,
	}, "\n")

	responsesSSE := strings.Join([]string{
		`event: response.created`,
		`data: {"type":"response.created","response":{"id":"resp_01Stream","object":"response","status":"in_progress","model":"gpt-5.2-codex-2026-02-01"}}`,
		``,
		`event: response.reasoning_summary_text.delta`,
		`data: {"type":"response.reasoning_summary_text.delta","delta":"Checking..."}`,
		``,
		`event: response.output_text.delta`,
		`data: {"type":"response.output_text.delta","delta":"Answer"}`,
		``,
		`event: response.completed`,
		`data: {"type":"response.completed","response":{"id":"resp_01Stream","object":"response","status":"completed","model":"gpt-5.2-codex-2026-02-01","usage":{"input_tokens":3000,"input_tokens_details":{"cached_tokens":2200},"output_tokens":420,"output_tokens_details":{"reasoning_tokens":120},"total_tokens":3420}}}`,
		``,
	}, "\n")

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/messages":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, anthropicSSE)
		case "/v1/chat/completions":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, chatSSE)
		case "/v1/responses":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, responsesSSE)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	gw, state, stdout, dataDir := newTestGateway(t, nil)
	state.SetProviders([]ProviderConfig{{
		ID: "multi",
		Endpoints: Endpoints{
			Anthropic: upstream.URL,
			Chat:      upstream.URL + "/v1",
			Responses: upstream.URL + "/v1",
		},
		Key: "sk-multi-key",
	}})
	state.SetKeys([]KeyConfig{{
		ID:        "key_stream",
		Name:      "stream-test",
		Hash:      sha256Hex("kgw_stream"),
		Providers: []string{"multi"},
	}})

	srv := httptest.NewServer(gw)
	defer srv.Close()

	cases := []struct {
		name        string
		path        string
		reqModel    string
		wantProto   string
		wantRespID  string
		wantServed  string
		wantInput   int64
		wantOutput  int64
		wantCacheRd int64
		wantCacheWr int64
		wantReason  int64
		wantPayload string
	}{
		{
			name:        "anthropic-stream",
			path:        "/v1/messages",
			reqModel:    "claude-sonnet-4-6",
			wantProto:   ProtocolAnthropic,
			wantRespID:  "msg_01AnthropicStream",
			wantServed:  "claude-sonnet-4-6-20260514",
			wantInput:   320,
			wantOutput:  84,
			wantCacheRd: 2400,
			wantCacheWr: 500,
			wantReason:  0,
			wantPayload: anthropicSSE,
		},
		{
			name:        "chat-stream",
			path:        "/v1/chat/completions",
			reqModel:    "gpt-5.2",
			wantProto:   ProtocolChat,
			wantRespID:  "chatcmpl-999",
			wantServed:  "gpt-5.2-2026-01-15",
			wantInput:   400,
			wantOutput:  170,
			wantCacheRd: 1100,
			wantCacheWr: 0,
			wantReason:  90,
			wantPayload: chatSSE,
		},
		{
			name:        "responses-stream",
			path:        "/v1/responses",
			reqModel:    "gpt-5.2-codex",
			wantProto:   ProtocolResponses,
			wantRespID:  "resp_01Stream",
			wantServed:  "gpt-5.2-codex-2026-02-01",
			wantInput:   800,
			wantOutput:  300,
			wantCacheRd: 2200,
			wantCacheWr: 0,
			wantReason:  120,
			wantPayload: responsesSSE,
		},
	}

	for _, tc := range cases {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+tc.path, strings.NewReader(fmt.Sprintf(`{"model":%q,"stream":true}`, tc.reqModel)))
		req.Header.Set("Authorization", "Bearer kgw_stream")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s: Do: %v", tc.name, err)
		}
		gotPayload, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil {
			t.Fatalf("%s: read body: %v", tc.name, err)
		}
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s: status=%d", tc.name, resp.StatusCode)
		}
		if string(gotPayload) != tc.wantPayload {
			t.Fatalf("%s: streamed payload altered (got %d bytes, want %d bytes)", tc.name, len(gotPayload), len(tc.wantPayload))
		}
	}

	// Verify records written to JSONL.
	files, err := filepath.Glob(filepath.Join(dataDir, "gateway", "requests-*.jsonl"))
	if err != nil || len(files) != 1 {
		t.Fatalf("expected 1 jsonl file, got %v (err=%v)", files, err)
	}
	raw, err := os.ReadFile(files[0])
	if err != nil {
		t.Fatalf("read jsonl: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != len(cases) {
		t.Fatalf("got %d jsonl lines, want %d", len(lines), len(cases))
	}

	for i, tc := range cases {
		var rec RequestRecord
		if err := json.Unmarshal([]byte(lines[i]), &rec); err != nil {
			t.Fatalf("%s: unmarshal record: %v", tc.name, err)
		}
		if rec.Protocol != tc.wantProto || rec.Model != tc.reqModel || rec.ServedModel != tc.wantServed || rec.ResponseID != tc.wantRespID {
			t.Fatalf("%s: metadata mismatch: %+v", tc.name, rec)
		}
		if rec.Input != tc.wantInput || rec.Output != tc.wantOutput || rec.CacheRead != tc.wantCacheRd || rec.CacheWrite != tc.wantCacheWr || rec.Reasoning != tc.wantReason {
			t.Fatalf("%s: usage mismatch: got in=%d out=%d cr=%d cw=%d r=%d", tc.name, rec.Input, rec.Output, rec.CacheRead, rec.CacheWrite, rec.Reasoning)
		}
		if rec.TTFTMs == nil {
			t.Fatalf("%s: expected non-nil ttft_ms", tc.name)
		}
		if rec.Source.Kind != "key" || rec.Source.Key != "key_stream" {
			t.Fatalf("%s: unexpected source %+v", tc.name, rec.Source)
		}
	}

	// Verify stdout received matching request.start and request.end events.
	outLines := strings.Split(strings.TrimSpace(stdout.String()), "\n")
	if len(outLines) != len(cases)*2 {
		t.Fatalf("expected %d control events, got %d:\n%s", len(cases)*2, len(outLines), stdout.String())
	}
	var startCount, endCount int
	for _, l := range outLines {
		var ev struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal([]byte(l), &ev); err != nil {
			t.Fatalf("unmarshal event: %v", err)
		}
		switch ev.Type {
		case "request.start":
			startCount++
		case "request.end":
			endCount++
		}
	}
	if startCount != len(cases) || endCount != len(cases) {
		t.Fatalf("start=%d end=%d, want %d each", startCount, endCount, len(cases))
	}
}

func TestUsageParsingDeepSeekAndGzipNonStream(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Encoding", "gzip")
		gz := gzip.NewWriter(w)
		_, _ = gz.Write([]byte(`{"id":"ds-1","model":"deepseek-reasoner","usage":{"prompt_tokens":1000,"completion_tokens":300,"total_tokens":1300,"prompt_cache_hit_tokens":750,"completion_tokens_details":{"reasoning_tokens":200}}}`))
		_ = gz.Close()
	}))
	defer upstream.Close()

	gw, state, _, dataDir := newTestGateway(t, nil)
	state.SetProviders([]ProviderConfig{{
		ID:        "deepseek",
		Endpoints: Endpoints{Chat: upstream.URL + "/v1"},
		Key:       "sk-ds-secret",
	}})
	state.AddSession("tok-ds", Source{Kind: "session", Agent: "claude-code", Session: "s-ds"}, "deepseek")

	srv := httptest.NewServer(gw)
	defer srv.Close()

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"deepseek-reasoner"}`))
	req.Header.Set("Authorization", "Bearer tok-ds")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.Header.Get("Content-Encoding") != "" {
		t.Fatalf("expected Content-Encoding stripped after transparent gzip decode, got %q", resp.Header.Get("Content-Encoding"))
	}
	if !strings.Contains(string(body), "deepseek-reasoner") {
		t.Fatalf("unexpected decoded body: %s", string(body))
	}

	files, _ := filepath.Glob(filepath.Join(dataDir, "gateway", "requests-*.jsonl"))
	raw, _ := os.ReadFile(files[0])
	var rec RequestRecord
	if err := json.Unmarshal(bytes.TrimSpace(raw), &rec); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if rec.Input != 250 || rec.CacheRead != 750 || rec.Output != 100 || rec.Reasoning != 200 || rec.TTFTMs == nil {
		t.Fatalf("unexpected deepseek usage record: %+v", rec)
	}
}

func TestRecordWritingPermissionsRotationAndErrorRedaction(t *testing.T) {
	day1 := time.Date(2026, 12, 7, 23, 59, 0, 0, time.Local)
	day2 := time.Date(2026, 12, 8, 0, 1, 0, 0, time.Local)
	curTime := day1

	realSecret := "sk-ant-super-secret-provider-key-9999"
	clientSecret := "kgw_client_secret_value_1234"
	longCJK := strings.Repeat("错误详情", 700) // > 2048 bytes in UTF-8

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Query().Get("case") {
		case "auth":
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = fmt.Fprintf(w, `{"error":{"type":"authentication_error","message":"bad key %s and %s and Bearer tok_abcdef123456 %s"}}`, realSecret, clientSecret, longCJK)
		case "balance":
			w.WriteHeader(http.StatusPaymentRequired)
			_, _ = w.Write([]byte(`{"error":{"message":"Insufficient Balance"}}`))
		case "ratelimit":
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"error":{"type":"rate_limit_error","message":"slow down"}}`))
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"id":"msg_day2","model":"claude-sonnet-4-6","usage":{"input_tokens":12,"output_tokens":6}}`))
		}
	}))
	defer upstream.Close()

	gw, state, _, dataDir := newTestGateway(t, func() time.Time { return curTime })
	state.SetProviders([]ProviderConfig{{
		ID:        "anthropic",
		Endpoints: Endpoints{Anthropic: upstream.URL},
		Key:       realSecret,
	}})
	state.SetKeys([]KeyConfig{{
		ID:        "k_rec",
		Name:      "rec-test",
		Hash:      sha256Hex(clientSecret),
		Providers: []string{"anthropic"},
	}})

	srv := httptest.NewServer(gw)
	defer srv.Close()

	send := func(q string) {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/messages?"+q, strings.NewReader(`{"model":"claude-sonnet-4-6","messages":[{"role":"user","content":"SECRET_PROMPT_NEVER_LOGGED"}]}`))
		req.Header.Set("x-api-key", clientSecret)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("Do(%s): %v", q, err)
		}
		_, _ = io.ReadAll(resp.Body)
		resp.Body.Close()
	}

	send("case=auth")
	send("case=balance")
	send("case=ratelimit")
	curTime = day2
	send("case=ok")

	day1File := filepath.Join(dataDir, "gateway", "requests-2026-12-07.jsonl")
	day2File := filepath.Join(dataDir, "gateway", "requests-2026-12-08.jsonl")

	info, err := os.Stat(day1File)
	if err != nil {
		t.Fatalf("stat day1 file: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("file mode = %o, want 0600", info.Mode().Perm())
	}

	raw1, err := os.ReadFile(day1File)
	if err != nil {
		t.Fatalf("read day1: %v", err)
	}
	if strings.Contains(string(raw1), realSecret) || strings.Contains(string(raw1), clientSecret) || strings.Contains(string(raw1), "tok_abcdef123456") || strings.Contains(string(raw1), "SECRET_PROMPT_NEVER_LOGGED") {
		t.Fatalf("log leaked secret or prompt:\n%s", string(raw1))
	}

	lines1 := strings.Split(strings.TrimSpace(string(raw1)), "\n")
	if len(lines1) != 3 {
		t.Fatalf("day1 lines = %d, want 3", len(lines1))
	}

	// Ensure JSONL lines do not carry a "type" field.
	var rawMap map[string]any
	_ = json.Unmarshal([]byte(lines1[0]), &rawMap)
	if _, hasType := rawMap["type"]; hasType {
		t.Fatalf("jsonl line should not contain control event type field: %s", lines1[0])
	}

	var rAuth, rBalance, rRate RequestRecord
	_ = json.Unmarshal([]byte(lines1[0]), &rAuth)
	_ = json.Unmarshal([]byte(lines1[1]), &rBalance)
	_ = json.Unmarshal([]byte(lines1[2]), &rRate)

	if rAuth.ErrorKind != "auth" || rAuth.Status != 401 || rAuth.TTFTMs != nil {
		t.Fatalf("auth record mismatch: %+v", rAuth)
	}
	if len(rAuth.ErrorText) > maxErrorTextBytes || !utf8.ValidString(rAuth.ErrorText) {
		t.Fatalf("error_text invalid length=%d validUTF8=%v", len(rAuth.ErrorText), utf8.ValidString(rAuth.ErrorText))
	}
	if !strings.Contains(rAuth.ErrorText, "[REDACTED]") {
		t.Fatalf("expected [REDACTED] in error_text: %s", rAuth.ErrorText)
	}
	if rBalance.ErrorKind != "balance" || rBalance.Status != 402 {
		t.Fatalf("balance record mismatch: %+v", rBalance)
	}
	if rRate.ErrorKind != "rate_limit" || rRate.Status != 429 {
		t.Fatalf("rate_limit record mismatch: %+v", rRate)
	}

	raw2, err := os.ReadFile(day2File)
	if err != nil {
		t.Fatalf("read day2: %v", err)
	}
	lines2 := strings.Split(strings.TrimSpace(string(raw2)), "\n")
	if len(lines2) != 1 {
		t.Fatalf("day2 lines = %d, want 1", len(lines2))
	}
}

func TestCancelledRequestRecorded(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_cancel\",\"model\":\"claude-sonnet-4-6\",\"usage\":{\"input_tokens\":50,\"output_tokens\":1}}}\n\n")
		w.(http.Flusher).Flush()
		close(started)
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer func() {
		close(release)
		upstream.Close()
	}()

	gw, state, _, dataDir := newTestGateway(t, nil)
	state.SetProviders([]ProviderConfig{{
		ID:        "anthropic",
		Endpoints: Endpoints{Anthropic: upstream.URL},
		Key:       "sk-ant-cancel",
	}})
	state.AddSession("sess-cancel", Source{Kind: "session", Agent: "claude-code", Session: "s-c"}, "anthropic")

	srv := httptest.NewServer(gw)
	defer srv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/v1/messages", strings.NewReader(`{"model":"claude-sonnet-4-6","stream":true}`))
	req.Header.Set("x-api-key", "sess-cancel")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	<-started
	cancel()
	_, _ = io.ReadAll(resp.Body)
	resp.Body.Close()

	// Wait briefly for server handler goroutine to flush the cancelled record.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		files, _ := filepath.Glob(filepath.Join(dataDir, "gateway", "requests-*.jsonl"))
		if len(files) == 1 {
			raw, _ := os.ReadFile(files[0])
			if len(bytes.TrimSpace(raw)) > 0 {
				var rec RequestRecord
				if err := json.Unmarshal(bytes.TrimSpace(raw), &rec); err == nil {
					if rec.ErrorKind != "cancelled" {
						t.Fatalf("got error_kind=%q, want cancelled (rec=%+v)", rec.ErrorKind, rec)
					}
					return
				}
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("timed out waiting for cancelled request record")
}

func TestControlStreamLifecycleAndPortInUse(t *testing.T) {
	// 1. Control stream processes config, session.add, session.remove, keys, and exits on shutdown or EOF.
	state := NewState(nil)
	var out bytes.Buffer
	events := NewEventWriter(&out)
	shutdownCalled := false
	input := strings.Join([]string{
		`{"type":"config","providers":[{"id":"p1","endpoints":{"chat":"http://127.0.0.1:9999/v1"},"key":"sk-1","headers":{},"local":false}]}`,
		`{"type":"session.add","token":"t1","source":{"kind":"session","agent":"codex","session":"s1"},"provider":"p1"}`,
		`{"type":"keys","keys":[{"id":"k1","name":"n1","hash":"` + sha256Hex("kgw_test_1") + `","providers":["p1"],"blocked":false,"expires":null}]}`,
		`{"type":"shutdown"}`,
	}, "\n") + "\n"

	if err := ReadControlStream(strings.NewReader(input), state, events, func() { shutdownCalled = true }); err != nil {
		t.Fatalf("ReadControlStream: %v", err)
	}
	if !shutdownCalled {
		t.Fatal("expected shutdown callback on shutdown message")
	}
	if state.Authenticate("t1").Kind != AuthSession {
		t.Fatal("expected session token t1 to be registered")
	}
	if state.Authenticate("kgw_test_1").Kind != AuthKey {
		t.Fatal("expected gateway key to be registered")
	}

	// 2. Port-in-use detection reports error code "port_in_use".
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("Listen: %v", err)
	}
	defer ln.Close()
	busyPort := ln.Addr().(*net.TCPAddr).Port

	_, listenErr := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", busyPort))
	if listenErr == nil {
		t.Fatal("expected second listen on same port to fail")
	}
	if !isAddrInUse(listenErr) {
		t.Fatalf("expected isAddrInUse=true for %v", listenErr)
	}
}

func TestResponsesIncompleteFailedAndAnthropicStreamError(t *testing.T) {
	// 1. Responses incomplete SSE still records usage.
	var inc parsedResponse
	for _, line := range []string{
		`{"type":"response.created","response":{"id":"resp_inc","model":"gpt-5.2"}}`,
		`{"type":"response.output_text.delta","delta":"partial"}`,
		`{"type":"response.incomplete","response":{"id":"resp_inc","model":"gpt-5.2","usage":{"input_tokens":500,"input_tokens_details":{"cached_tokens":200},"output_tokens":100,"output_tokens_details":{"reasoning_tokens":40},"total_tokens":600}}}`,
	} {
		parseSSEData(ProtocolResponses, []byte(line), &inc)
	}
	if !inc.HasFirstToken || inc.ResponseID != "resp_inc" || inc.Input != 300 || inc.CacheRead != 200 || inc.Output != 60 || inc.Reasoning != 40 {
		t.Fatalf("incomplete responses parse mismatch: %+v", inc)
	}

	// 2. Responses failed SSE captures stream error metadata and usage.
	var failed parsedResponse
	parseSSEData(ProtocolResponses, []byte(`{"type":"response.failed","response":{"id":"resp_fail","model":"gpt-5.2","error":{"code":"rate_limit_exceeded","message":"too fast"},"usage":{"input_tokens":100,"output_tokens":0}}}`), &failed)
	if failed.StreamErrorType != "rate_limit_exceeded" || failed.StreamErrorText != "too fast" || failed.Input != 100 {
		t.Fatalf("failed responses parse mismatch: %+v", failed)
	}
	if got := classifyError(200, nil, nil, failed.StreamErrorText, failed.StreamErrorType); got != "rate_limit" {
		t.Fatalf("classify stream rate limit: got %q, want rate_limit", got)
	}

	// 3. Anthropic non-stream JSON & SSE error event.
	var antNonStream parsedResponse
	parseNonStreamJSON(ProtocolAnthropic, []byte(`{"id":"msg_ns","model":"claude-opus-4-6","usage":{"input_tokens":42,"cache_read_input_tokens":1000,"cache_creation_input_tokens":120,"output_tokens":77}}`), &antNonStream)
	if antNonStream.ResponseID != "msg_ns" || antNonStream.ServedModel != "claude-opus-4-6" || antNonStream.Input != 42 || antNonStream.CacheRead != 1000 || antNonStream.CacheWrite != 120 || antNonStream.Output != 77 {
		t.Fatalf("anthropic non-stream mismatch: %+v", antNonStream)
	}

	var antStreamErr parsedResponse
	parseSSEData(ProtocolAnthropic, []byte(`{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`), &antStreamErr)
	if antStreamErr.StreamErrorType != "overloaded_error" || antStreamErr.StreamErrorText != "Overloaded" {
		t.Fatalf("anthropic stream error mismatch: %+v", antStreamErr)
	}
	if got := classifyError(200, nil, nil, antStreamErr.StreamErrorText, antStreamErr.StreamErrorType); got != "upstream" {
		t.Fatalf("classify anthropic stream error: got %q, want upstream", got)
	}
}

func TestUpstreamURLAndModelsURLBuilder(t *testing.T) {
	urlCases := []struct {
		endpoint string
		protocol string
		query    string
		want     string
	}{
		{"https://api.anthropic.com", ProtocolAnthropic, "", "https://api.anthropic.com/v1/messages"},
		{"https://api.anthropic.com/", ProtocolAnthropic, "", "https://api.anthropic.com/v1/messages"},
		{"https://api.anthropic.com/v1", ProtocolAnthropic, "", "https://api.anthropic.com/v1/messages"},
		{"https://api.anthropic.com/v1/messages", ProtocolAnthropic, "", "https://api.anthropic.com/v1/messages"},
		{"https://api.deepseek.com/anthropic", ProtocolAnthropic, "", "https://api.deepseek.com/anthropic/v1/messages"},
		{"https://api.openai.com/v1", ProtocolChat, "", "https://api.openai.com/v1/chat/completions"},
		{"https://api.openai.com/v1/chat/completions", ProtocolChat, "a=1", "https://api.openai.com/v1/chat/completions?a=1"},
		{"https://openrouter.ai/api/v1", ProtocolChat, "", "https://openrouter.ai/api/v1/chat/completions"},
		{"https://open.bigmodel.cn/api/paas/v4", ProtocolChat, "", "https://open.bigmodel.cn/api/paas/v4/chat/completions"},
		{"https://api.openai.com/v1", ProtocolResponses, "", "https://api.openai.com/v1/responses"},
		{"https://api.openai.com/v1/responses", ProtocolResponses, "", "https://api.openai.com/v1/responses"},
	}
	for _, tc := range urlCases {
		got, err := buildUpstreamURL(tc.endpoint, tc.protocol, tc.query)
		if err != nil || got != tc.want {
			t.Fatalf("buildUpstreamURL(%q, %q) = %q (err=%v), want %q", tc.endpoint, tc.protocol, got, err, tc.want)
		}
	}

	modelCases := []struct {
		endpoint string
		want     string
	}{
		{"https://api.openai.com/v1/chat/completions", "https://api.openai.com/v1/models"},
		{"https://api.anthropic.com/v1/messages", "https://api.anthropic.com/v1/models"},
		{"https://api.deepseek.com/anthropic", "https://api.deepseek.com/anthropic/v1/models"},
		{"https://open.bigmodel.cn/api/paas/v4", "https://open.bigmodel.cn/api/paas/v4/models"},
		{"http://127.0.0.1:8080", "http://127.0.0.1:8080/v1/models"},
	}
	for _, tc := range modelCases {
		got, err := buildModelsURL(tc.endpoint)
		if err != nil || got != tc.want {
			t.Fatalf("buildModelsURL(%q) = %q (err=%v), want %q", tc.endpoint, got, err, tc.want)
		}
	}
}

func TestJSONModelPatchEdgeCases(t *testing.T) {
	// Nested object before top-level "model" plus escaped slash in model value.
	in := []byte(`{"nested":{"model":"ignore/me"},"arr":[{"model":"ignore2"}],"model":"deepseek\/deepseek-chat"}`)
	span, err := findTopLevelModel(in)
	if err != nil {
		t.Fatalf("findTopLevelModel: %v", err)
	}
	if span.Value != "deepseek/deepseek-chat" {
		t.Fatalf("got %q, want deepseek/deepseek-chat", span.Value)
	}
	patched, err := rewriteTopLevelModel(in, span, "deepseek-chat")
	if err != nil {
		t.Fatalf("rewriteTopLevelModel: %v", err)
	}
	want := `{"nested":{"model":"ignore/me"},"arr":[{"model":"ignore2"}],"model":"deepseek-chat"}`
	if string(patched) != want {
		t.Fatalf("got %s, want %s", string(patched), want)
	}

	// Non-string model or non-object JSON must fail.
	for _, bad := range []string{`[]`, `{"model":123}`, `{}`, `{"model":"unterminated`} {
		if _, err := findTopLevelModel([]byte(bad)); err == nil {
			t.Fatalf("expected error for %s", bad)
		}
	}
}

type timeoutTransport struct{}

func (timeoutTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, context.DeadlineExceeded
}

func TestUpstreamTimeoutError(t *testing.T) {
	dir := t.TempDir()
	var stdout bytes.Buffer
	events := NewEventWriter(&stdout)
	rec, err := NewRecorder(dir, events)
	if err != nil {
		t.Fatalf("NewRecorder: %v", err)
	}
	defer rec.Close()
	state := NewState(nil)
	state.SetProviders([]ProviderConfig{{
		ID:        "slow",
		Endpoints: Endpoints{Chat: "http://127.0.0.1:1/v1"},
		Key:       "sk-slow",
	}})
	state.AddSession("tok-slow", Source{Kind: "session", Agent: "codex", Session: "s-t"}, "slow")

	gw := NewGateway(state, rec, events, timeoutTransport{})
	srv := httptest.NewServer(gw)
	defer srv.Close()

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"model":"gpt-5"}`))
	req.Header.Set("Authorization", "Bearer tok-slow")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusGatewayTimeout {
		t.Fatalf("got %d, want 504", resp.StatusCode)
	}

	files, _ := filepath.Glob(filepath.Join(dir, "gateway", "requests-*.jsonl"))
	raw, _ := os.ReadFile(files[0])
	var r RequestRecord
	_ = json.Unmarshal(bytes.TrimSpace(raw), &r)
	if r.ErrorKind != "timeout" || r.Status != http.StatusGatewayTimeout {
		t.Fatalf("timeout record mismatch: %+v", r)
	}
}

func TestSubprocessLifecycleAndEndToEndStreaming(t *testing.T) {
	binName := "kettu-gateway"
	if runtime.GOOS == "windows" {
		binName += ".exe"
	}
	binPath := filepath.Join(t.TempDir(), binName)
	buildCmd := exec.Command("go", "build", "-ldflags", "-X main.version=0.1.99", "-o", binPath, ".")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("go build failed: %v\n%s", err, string(out))
	}

	// 1. --version prints embedded version and exits 0.
	verOut, err := exec.Command(binPath, "--version").CombinedOutput()
	if err != nil || strings.TrimSpace(string(verOut)) != "0.1.99" {
		t.Fatalf("--version: err=%v out=%q", err, string(verOut))
	}

	// 2. Starting on an occupied port emits port_in_use error JSON and exits non-zero.
	busyLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("Listen: %v", err)
	}
	defer busyLn.Close()
	busyPort := busyLn.Addr().(*net.TCPAddr).Port

	busyCmd := exec.Command(binPath, "--port", fmt.Sprintf("%d", busyPort), "--data", t.TempDir())
	busyOut, busyErr := busyCmd.CombinedOutput()
	if busyErr == nil {
		t.Fatalf("expected non-zero exit for busy port; output=%s", string(busyOut))
	}
	var errEv ErrorEvent
	if err := json.Unmarshal(bytes.TrimSpace(busyOut), &errEv); err != nil || errEv.Type != "error" || errEv.Code != "port_in_use" {
		t.Fatalf("unexpected port_in_use output: %q (err=%v)", string(busyOut), err)
	}

	// 3. Full process run: ready -> config/keys -> Anthropic & OpenAI streaming -> stdin EOF -> clean exit.
	mockUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		switch r.URL.Path {
		case "/v1/messages":
			_, _ = io.WriteString(w, "data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_e2e\",\"model\":\"claude-sonnet-4-6\",\"usage\":{\"input_tokens\":88,\"cache_read_input_tokens\":200,\"output_tokens\":1}}}\n\n")
			_, _ = io.WriteString(w, "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"hi\"}}\n\n")
			_, _ = io.WriteString(w, "data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":15}}\n\n")
		case "/v1/chat/completions":
			_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl_e2e\",\"model\":\"gpt-5.2\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"}}]}\n\n")
			_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl_e2e\",\"model\":\"gpt-5.2\",\"choices\":[],\"usage\":{\"prompt_tokens\":120,\"completion_tokens\":30,\"total_tokens\":150,\"prompt_tokens_details\":{\"cached_tokens\":40}}}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
		}
	}))
	defer mockUpstream.Close()

	dataDir := t.TempDir()
	cmd := exec.Command(binPath, "--port", "0", "--data", dataDir)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatalf("StdinPipe: %v", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("StdoutPipe: %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}

	outLines := make(chan string, 32)
	go func() {
		buf := make([]byte, 0, 4096)
		tmp := make([]byte, 1024)
		for {
			n, rerr := stdout.Read(tmp)
			if n > 0 {
				buf = append(buf, tmp[:n]...)
				for {
					idx := bytes.IndexByte(buf, '\n')
					if idx < 0 {
						break
					}
					outLines <- string(buf[:idx])
					buf = buf[idx+1:]
				}
			}
			if rerr != nil {
				close(outLines)
				return
			}
		}
	}()

	var ready ReadyEvent
	select {
	case line := <-outLines:
		if err := json.Unmarshal([]byte(line), &ready); err != nil || ready.Type != "ready" || ready.Port <= 0 || ready.Version != "0.1.99" {
			t.Fatalf("unexpected ready event: %q", line)
		}
	case <-time.After(5 * time.Second):
		_ = cmd.Process.Kill()
		t.Fatal("timed out waiting for ready event")
	}

	keySecret := "kgw_e2e_secret_token_1234"
	cfgLine := fmt.Sprintf(`{"type":"config","providers":[{"id":"p","endpoints":{"anthropic":%q,"chat":%q},"key":"sk-e2e-real","headers":{},"local":false}]}`, mockUpstream.URL, mockUpstream.URL+"/v1")
	keysLine := fmt.Sprintf(`{"type":"keys","keys":[{"id":"k_e2e","name":"e2e","hash":%q,"providers":null,"blocked":false,"expires":null}]}`, sha256Hex(keySecret))
	_, _ = io.WriteString(stdin, cfgLine+"\n"+keysLine+"\n")

	// Give the gateway a brief moment to apply control messages before sending HTTP requests.
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", ready.Port)
	var antResp *http.Response
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		req, _ := http.NewRequest(http.MethodPost, baseURL+"/v1/messages", strings.NewReader(`{"model":"p/claude-sonnet-4-6","stream":true}`))
		req.Header.Set("x-api-key", keySecret)
		r, err := http.DefaultClient.Do(req)
		if err == nil && r.StatusCode == http.StatusOK {
			antResp = r
			break
		}
		if r != nil {
			r.Body.Close()
		}
		time.Sleep(15 * time.Millisecond)
	}
	if antResp == nil {
		_ = stdin.Close()
		_ = cmd.Wait()
		t.Fatal("anthropic e2e request never succeeded")
	}
	_, _ = io.ReadAll(antResp.Body)
	antResp.Body.Close()

	chatReq, _ := http.NewRequest(http.MethodPost, baseURL+"/v1/chat/completions", strings.NewReader(`{"model":"p/gpt-5.2","stream":true}`))
	chatReq.Header.Set("Authorization", "Bearer "+keySecret)
	chatResp, err := http.DefaultClient.Do(chatReq)
	if err != nil || chatResp.StatusCode != http.StatusOK {
		_ = stdin.Close()
		_ = cmd.Wait()
		t.Fatalf("openai chat e2e failed: err=%v resp=%v", err, chatResp)
	}
	_, _ = io.ReadAll(chatResp.Body)
	chatResp.Body.Close()

	// Closing stdin must terminate the gateway cleanly with exit code 0.
	_ = stdin.Close()
	waitDone := make(chan error, 1)
	go func() { waitDone <- cmd.Wait() }()
	select {
	case err := <-waitDone:
		if err != nil {
			t.Fatalf("gateway exited with error on stdin EOF: %v", err)
		}
	case <-time.After(5 * time.Second):
		_ = cmd.Process.Kill()
		t.Fatal("gateway did not exit after stdin closed")
	}

	files, _ := filepath.Glob(filepath.Join(dataDir, "gateway", "requests-*.jsonl"))
	if len(files) != 1 {
		t.Fatalf("expected 1 jsonl file, got %v", files)
	}
	raw, _ := os.ReadFile(files[0])
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 records, got %d:\n%s", len(lines), string(raw))
	}
	var r1, r2 RequestRecord
	_ = json.Unmarshal([]byte(lines[0]), &r1)
	_ = json.Unmarshal([]byte(lines[1]), &r2)
	if r1.ResponseID != "msg_e2e" || r1.Input != 88 || r1.CacheRead != 200 || r1.Output != 15 {
		t.Fatalf("e2e anthropic record mismatch: %+v", r1)
	}
	if r2.ResponseID != "chatcmpl_e2e" || r2.Input != 80 || r2.CacheRead != 40 || r2.Output != 30 {
		t.Fatalf("e2e chat record mismatch: %+v", r2)
	}
}
