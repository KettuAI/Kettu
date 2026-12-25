package main

import (
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	anthropicVersionHeaderValue = "2023-06-01"
	maxUpstreamRedirects        = 10
)

func isCredentialHeader(name string) bool {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "authorization", "proxy-authorization", "cookie", "cookie2",
		"x-api-key", "x-goog-api-key", "api-key":
		return true
	default:
		return false
	}
}

func effectivePort(u *url.URL) string {
	if u == nil {
		return ""
	}
	if port := u.Port(); port != "" {
		return port
	}
	switch strings.ToLower(u.Scheme) {
	case "http":
		return "80"
	case "https":
		return "443"
	default:
		return ""
	}
}

func sameOrigin(a, b *url.URL) bool {
	if a == nil || b == nil || a.Hostname() == "" {
		return false
	}
	return strings.EqualFold(a.Scheme, b.Scheme) &&
		strings.EqualFold(a.Hostname(), b.Hostname()) &&
		effectivePort(a) == effectivePort(b)
}

// sameOrUpgradedOrigin returns true when a redirect stays on the same origin or upgrades the same
// hostname from default-port http (80) to default-port https (443).
func sameOrUpgradedOrigin(from, to *url.URL) bool {
	if sameOrigin(from, to) {
		return true
	}
	if from == nil || to == nil || from.Hostname() == "" {
		return false
	}
	return strings.EqualFold(from.Scheme, "http") &&
		strings.EqualFold(to.Scheme, "https") &&
		strings.EqualFold(from.Hostname(), to.Hostname()) &&
		effectivePort(from) == "80" &&
		effectivePort(to) == "443"
}

func allHopsTrusted(via []*http.Request, next *url.URL) bool {
	if len(via) == 0 || next == nil {
		return false
	}
	prev := via[0]
	if prev == nil || prev.URL == nil {
		return false
	}
	for _, cur := range via[1:] {
		if cur == nil || !sameOrUpgradedOrigin(prev.URL, cur.URL) {
			return false
		}
		prev = cur
	}
	return sameOrUpgradedOrigin(prev.URL, next)
}

// makeUpstreamCheckRedirect keeps credentials and request bodies only when every hop stays on the
// same origin or upgrades the same host from default-port http to https; across hosts, non-default
// ports, or scheme downgrades, it strips credential and lease headers and refuses to resend a
// request body.
func makeUpstreamCheckRedirect(leaseHeaders map[string]string) func(*http.Request, []*http.Request) error {
	extra := make(map[string]struct{}, len(leaseHeaders))
	for k := range leaseHeaders {
		extra[strings.ToLower(strings.TrimSpace(k))] = struct{}{}
	}
	return func(req *http.Request, via []*http.Request) error {
		if len(via) >= maxUpstreamRedirects {
			return fmt.Errorf("stopped after %d redirects", maxUpstreamRedirects)
		}
		if req.URL == nil {
			return fmt.Errorf("redirect missing target URL")
		}
		scheme := strings.ToLower(req.URL.Scheme)
		if scheme != "http" && scheme != "https" {
			return fmt.Errorf("unsupported redirect scheme %q", req.URL.Scheme)
		}
		if allHopsTrusted(via, req.URL) {
			return nil
		}
		if (req.Body != nil && req.Body != http.NoBody) || req.ContentLength > 0 {
			return fmt.Errorf("refusing redirect with request body across hosts, non-default ports, or scheme downgrade")
		}
		for k := range req.Header {
			lower := strings.ToLower(strings.TrimSpace(k))
			if isCredentialHeader(lower) || lower == "referer" || lower == "content-type" {
				delete(req.Header, k)
				continue
			}
			if _, ok := extra[lower]; ok {
				delete(req.Header, k)
			}
		}
		return nil
	}
}

type transportPool struct {
	mu         sync.RWMutex
	direct     *http.Transport
	byProxyURL map[string]*http.Transport
}

func newTransportPool() *transportPool {
	return &transportPool{
		direct:     buildTransport(nil),
		byProxyURL: make(map[string]*http.Transport),
	}
}

func buildTransport(proxyURL *url.URL) *http.Transport {
	var proxyFunc func(*http.Request) (*url.URL, error)
	if proxyURL != nil {
		baseProxy := http.ProxyURL(proxyURL)
		proxyFunc = func(req *http.Request) (*url.URL, error) {
			if req != nil && req.URL != nil && isLoopbackHostname(req.URL.Hostname()) {
				return nil, nil
			}
			return baseProxy(req)
		}
	}
	return &http.Transport{
		Proxy: proxyFunc,
		DialContext: (&net.Dialer{
			Timeout:   30 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          64,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}
}

func (p *transportPool) transportFor(proxyRaw string) (*http.Transport, error) {
	trimmed := strings.TrimSpace(proxyRaw)
	if trimmed == "" {
		return p.direct, nil
	}
	p.mu.RLock()
	tr, ok := p.byProxyURL[trimmed]
	p.mu.RUnlock()
	if ok {
		return tr, nil
	}

	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return nil, fmt.Errorf("invalid proxy URL")
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http", "https", "socks5", "socks5h":
	default:
		return nil, fmt.Errorf("unsupported proxy scheme %q", parsed.Scheme)
	}

	p.mu.Lock()
	defer p.mu.Unlock()
	if existing, exists := p.byProxyURL[trimmed]; exists {
		return existing, nil
	}
	tr = buildTransport(parsed)
	p.byProxyURL[trimmed] = tr
	return tr, nil
}

func (p *transportPool) Client(proxyRaw string, leaseHeaders ...map[string]string) (*http.Client, error) {
	tr, err := p.transportFor(proxyRaw)
	if err != nil {
		return nil, err
	}
	var extra map[string]string
	if len(leaseHeaders) > 0 {
		extra = leaseHeaders[0]
	}
	return &http.Client{
		Transport:     tr,
		CheckRedirect: makeUpstreamCheckRedirect(extra),
	}, nil
}

func (p *transportPool) CloseIdleConnections() {
	p.direct.CloseIdleConnections()
	p.mu.RLock()
	for _, tr := range p.byProxyURL {
		tr.CloseIdleConnections()
	}
	p.mu.RUnlock()
}

func isLoopbackHostname(hostname string) bool {
	host := strings.ToLower(strings.TrimSuffix(strings.Trim(strings.TrimSpace(hostname), "[]"), "."))
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func splitUpstreamURL(rawURL string) (base string, query string, fragment string) {
	rest := strings.TrimSpace(rawURL)
	if hash := strings.IndexByte(rest, '#'); hash >= 0 {
		fragment = rest[hash:]
		rest = rest[:hash]
	}
	if q := strings.IndexByte(rest, '?'); q >= 0 {
		query = rest[q+1:]
		rest = rest[:q]
	}
	return strings.TrimRight(rest, "/"), query, fragment
}

func joinUpstreamURL(base, query, extraQuery, fragment string) string {
	var q string
	switch {
	case query != "" && extraQuery != "":
		q = "?" + query + "&" + extraQuery
	case query != "":
		q = "?" + query
	case extraQuery != "":
		q = "?" + extraQuery
	}
	return base + q + fragment
}

func hasQueryKey(rawQuery, key string) bool {
	if rawQuery == "" {
		return false
	}
	values, err := url.ParseQuery(rawQuery)
	if err != nil {
		return false
	}
	return values.Has(key)
}

func upstreamInferenceURL(baseURL string, upstreamProtocol string, model string, stream bool) (string, error) {
	base, query, fragment := splitUpstreamURL(baseURL)
	if base == "" {
		return "", fmt.Errorf("missing upstream URL")
	}
	switch upstreamProtocol {
	case "gemini":
		if strings.TrimSpace(model) == "" {
			return "", fmt.Errorf("missing model for Gemini upstream")
		}
		if stream {
			extra := ""
			if !hasQueryKey(query, "alt") {
				extra = "alt=sse"
			}
			return joinUpstreamURL(geminiModelURL(base, model, "streamGenerateContent"), query, extra, fragment), nil
		}
		return joinUpstreamURL(geminiModelURL(base, model, "generateContent"), query, "", fragment), nil
	case "claude":
		if strings.HasSuffix(base, "/v1/messages") || strings.HasSuffix(base, "/messages") {
			return joinUpstreamURL(base, query, "", fragment), nil
		}
		if strings.HasSuffix(base, "/v1") {
			return joinUpstreamURL(base+"/messages", query, "", fragment), nil
		}
		return joinUpstreamURL(base+"/v1/messages", query, "", fragment), nil
	case "openai":
		if strings.HasSuffix(base, "/chat/completions") {
			return joinUpstreamURL(base, query, "", fragment), nil
		}
		return joinUpstreamURL(base+"/chat/completions", query, "", fragment), nil
	case "openai-response":
		if strings.HasSuffix(base, "/responses") {
			return joinUpstreamURL(base, query, "", fragment), nil
		}
		return joinUpstreamURL(base+"/responses", query, "", fragment), nil
	default:
		return "", fmt.Errorf("unsupported upstream protocol %q", upstreamProtocol)
	}
}

func upstreamCountTokensURL(baseURL string, upstreamProtocol string, model string) (string, bool) {
	base, query, fragment := splitUpstreamURL(baseURL)
	if base == "" {
		return "", false
	}
	switch upstreamProtocol {
	case "gemini":
		if strings.TrimSpace(model) == "" {
			return "", false
		}
		return joinUpstreamURL(geminiModelURL(base, model, "countTokens"), query, "", fragment), true
	case "claude":
		if strings.HasSuffix(base, "/count_tokens") {
			return joinUpstreamURL(base, query, "", fragment), true
		}
		if strings.HasSuffix(base, "/v1/messages") || strings.HasSuffix(base, "/messages") {
			return joinUpstreamURL(base+"/count_tokens", query, "", fragment), true
		}
		if strings.HasSuffix(base, "/v1") {
			return joinUpstreamURL(base+"/messages/count_tokens", query, "", fragment), true
		}
		return joinUpstreamURL(base+"/v1/messages/count_tokens", query, "", fragment), true
	case "openai-response":
		if strings.HasSuffix(base, "/responses/input_tokens") {
			return joinUpstreamURL(base, query, "", fragment), true
		}
		if strings.HasSuffix(base, "/responses") {
			return joinUpstreamURL(base+"/input_tokens", query, "", fragment), true
		}
		return joinUpstreamURL(base+"/responses/input_tokens", query, "", fragment), true
	default:
		return "", false
	}
}

func upstreamModelsURL(baseURL string, upstreamProtocol string) string {
	base, query, fragment := splitUpstreamURL(baseURL)
	if strings.HasSuffix(base, "/models") {
		return joinUpstreamURL(base, query, "", fragment)
	}
	if upstreamProtocol == "gemini" {
		return joinUpstreamURL(geminiVersionedBase(base)+"/models", query, "", fragment)
	}
	if upstreamProtocol == "claude" {
		if strings.HasSuffix(base, "/v1") {
			return joinUpstreamURL(base+"/models", query, "", fragment)
		}
		return joinUpstreamURL(base+"/v1/models", query, "", fragment)
	}
	if hasVersionSegment(base) {
		return joinUpstreamURL(base+"/models", query, "", fragment)
	}
	return joinUpstreamURL(base+"/v1/models", query, "", fragment)
}

// geminiVersionedBase appends v1beta to a Gemini base URL without a version segment, as Google's
// SDKs do, so a gateway entered without the version reaches the same paths.
func geminiVersionedBase(base string) string {
	idx := strings.LastIndexByte(base, '/')
	if idx >= 0 && isGeminiAPIVersion(base[idx+1:]) {
		return base
	}
	return base + "/v1beta"
}

// isGeminiAPIVersion matches v1, v1beta, v1alpha, v2beta3 and similar segments.
func isGeminiAPIVersion(seg string) bool {
	if len(seg) < 2 || (seg[0] != 'v' && seg[0] != 'V') {
		return false
	}
	i := 1
	for i < len(seg) && seg[i] >= '0' && seg[i] <= '9' {
		i++
	}
	if i == 1 {
		return false
	}
	rest := seg[i:]
	for _, stage := range []string{"alpha", "beta"} {
		if strings.HasPrefix(rest, stage) {
			rest = rest[len(stage):]
			break
		}
	}
	for j := 0; j < len(rest); j++ {
		if rest[j] < '0' || rest[j] > '9' {
			return false
		}
	}
	return true
}

func geminiModelURL(base, model, action string) string {
	model = strings.TrimPrefix(strings.TrimSpace(model), "models/")
	parts := strings.Split(model, "/")
	for i, part := range parts {
		parts[i] = url.PathEscape(part)
	}
	return geminiVersionedBase(base) + "/models/" + strings.Join(parts, "/") + ":" + action
}

func hasVersionSegment(raw string) bool {
	idx := strings.LastIndexByte(raw, '/')
	if idx < 0 || idx+1 >= len(raw) {
		return false
	}
	seg := raw[idx+1:]
	if len(seg) < 2 || (seg[0] != 'v' && seg[0] != 'V') {
		return false
	}
	for i := 1; i < len(seg); i++ {
		if seg[i] < '0' || seg[i] > '9' {
			return false
		}
	}
	return true
}

func isHopByHopHeader(name string) bool {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
		"te", "trailer", "transfer-encoding", "upgrade", "host", "content-length":
		return true
	default:
		return false
	}
}

// applyUpstreamAuthAndHeaders applies custom headers and the exact configured authKind
// (bearer / x-api-key / none), including for loopback upstreams. Gemini upstreams always take
// the key in x-goog-api-key.
func applyUpstreamAuthAndHeaders(req *http.Request, lease *Lease) {
	for k, v := range lease.Headers {
		if isHopByHopHeader(k) {
			continue
		}
		req.Header.Set(k, v)
	}
	if lease.UpstreamProtocol == "claude" && req.Header.Get("anthropic-version") == "" {
		req.Header.Set("anthropic-version", anthropicVersionHeaderValue)
	}
	if lease.APIKey == "" {
		return
	}
	if lease.UpstreamProtocol == "gemini" {
		req.Header.Set("x-goog-api-key", lease.APIKey)
		return
	}
	switch lease.AuthKind {
	case "bearer":
		req.Header.Set("Authorization", "Bearer "+lease.APIKey)
	case "x-api-key":
		req.Header.Set("x-api-key", lease.APIKey)
	case "none":
		// Explicitly no auth header added.
	}
}
