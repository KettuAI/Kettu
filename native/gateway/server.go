package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	maxRequestBodyBytes  = 256 << 20
	maxNonStreamCapBytes = 16 << 20
	maxSSELineParseBytes = 2 << 20
	maxErrorCaptureBytes = 8192
	modelsFetchTimeout   = 5 * time.Second
)

var reVersionSuffix = regexp.MustCompile(`/v\d+$`)

type Gateway struct {
	state    *State
	recorder *Recorder
	events   *EventWriter
	client   *http.Client
	now      func() time.Time
}

func NewGateway(state *State, recorder *Recorder, events *EventWriter, transport http.RoundTripper) *Gateway {
	if transport == nil {
		transport = &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			DialContext: (&net.Dialer{
				Timeout:   30 * time.Second,
				KeepAlive: 30 * time.Second,
			}).DialContext,
			MaxIdleConns:          256,
			MaxIdleConnsPerHost:   128,
			IdleConnTimeout:       90 * time.Second,
			TLSHandshakeTimeout:   15 * time.Second,
			ExpectContinueTimeout: 1 * time.Second,
			DisableCompression:    true,
			ForceAttemptHTTP2:     true,
		}
	}
	return &Gateway{
		state:    state,
		recorder: recorder,
		events:   events,
		client:   &http.Client{Transport: transport},
		now:      time.Now,
	}
}

func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Refuse any browser-originated request before auth and never send CORS headers.
	if len(r.Header.Values("Origin")) > 0 {
		writeJSONError(w, r.URL.Path, http.StatusForbidden, "origin_forbidden", "Kettu gateway refuses requests with an Origin header")
		return
	}

	var protocol string
	isCountTokens := false
	switch r.URL.Path {
	case "/v1/messages", "/messages":
		if r.Method != http.MethodPost {
			writeJSONError(w, r.URL.Path, http.StatusMethodNotAllowed, "method_not_allowed", "POST required")
			return
		}
		protocol = ProtocolAnthropic
	case "/v1/messages/count_tokens", "/messages/count_tokens":
		if r.Method != http.MethodPost {
			writeJSONError(w, r.URL.Path, http.StatusMethodNotAllowed, "method_not_allowed", "POST required")
			return
		}
		protocol = ProtocolAnthropic
		isCountTokens = true
	case "/v1/chat/completions", "/chat/completions":
		if r.Method != http.MethodPost {
			writeJSONError(w, r.URL.Path, http.StatusMethodNotAllowed, "method_not_allowed", "POST required")
			return
		}
		protocol = ProtocolChat
	case "/v1/responses", "/responses":
		if r.Method != http.MethodPost {
			writeJSONError(w, r.URL.Path, http.StatusMethodNotAllowed, "method_not_allowed", "POST required")
			return
		}
		protocol = ProtocolResponses
	case "/v1/models", "/models":
		if r.Method != http.MethodGet {
			writeJSONError(w, r.URL.Path, http.StatusMethodNotAllowed, "method_not_allowed", "GET required")
			return
		}
		g.handleModels(w, r)
		return
	default:
		writeJSONError(w, r.URL.Path, http.StatusNotFound, "not_found", "unknown gateway path")
		return
	}

	rawToken := extractCredential(r, protocol)
	auth := g.state.Authenticate(rawToken)
	if auth.Kind == AuthNone {
		writeJSONError(w, r.URL.Path, http.StatusUnauthorized, "unauthorized", "missing or invalid gateway credential")
		return
	}
	if auth.Denied429 != "" {
		writeJSONError(w, r.URL.Path, http.StatusTooManyRequests, "rate_limit_exceeded", auth.Denied429)
		return
	}

	if isCountTokens {
		g.handleCountTokens(w, r, auth)
		return
	}
	g.handleForward(w, r, protocol, auth, rawToken)
}

func (g *Gateway) handleForward(w http.ResponseWriter, r *http.Request, protocol string, auth AuthResult, clientToken string) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequestBodyBytes))
	if err != nil {
		writeJSONError(w, r.URL.Path, http.StatusBadRequest, "invalid_request", "failed to read request body")
		return
	}

	span, err := findTopLevelModel(body)
	if err != nil {
		writeJSONError(w, r.URL.Path, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}

	provider, upstreamModel, statusCode, errMsg := g.state.ResolveRoute(auth, span.Value)
	if statusCode != 0 {
		writeJSONError(w, r.URL.Path, statusCode, "invalid_request", errMsg)
		return
	}

	upstreamProtocol, endpoint, translated := selectUpstreamProtocol(provider, upstreamModel, protocol)
	if endpoint == "" {
		msg := fmt.Sprintf("provider %q has no configured protocol endpoints", provider.ID)
		writeJSONError(w, r.URL.Path, http.StatusBadRequest, "unsupported_protocol", msg)
		return
	}
	if translated {
		g.handleTranslated(w, r, protocol, upstreamProtocol, endpoint, provider, upstreamModel, auth, clientToken, body)
		return
	}

	targetURL, err := buildUpstreamURL(endpoint, protocol, r.URL.RawQuery)
	if err != nil {
		writeJSONError(w, r.URL.Path, http.StatusBadGateway, "upstream_error", fmt.Sprintf("invalid endpoint for provider %q", provider.ID))
		return
	}

	forwardBody, err := rewriteTopLevelModel(body, span, upstreamModel)
	if err != nil {
		writeJSONError(w, r.URL.Path, http.StatusBadRequest, "invalid_request", "failed to rewrite model field")
		return
	}

	reqID := newRequestID()
	startTime := g.now()
	rec := RequestRecord{
		ID:       reqID,
		Start:    startTime.UnixMilli(),
		Source:   auth.Source,
		Provider: provider.ID,
		Protocol: protocol,
		Model:    upstreamModel,
	}

	if g.events != nil {
		_ = g.events.Emit(RequestStartEvent{
			Type:     "request.start",
			ID:       rec.ID,
			Start:    rec.Start,
			Source:   rec.Source,
			Provider: rec.Provider,
			Model:    rec.Model,
		})
	}

	upReq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, targetURL, bytes.NewReader(forwardBody))
	if err != nil {
		rec.Status = http.StatusBadGateway
		rec.ErrorKind = "upstream"
		rec.ErrorText = redactErrorText(err.Error(), provider.Key, clientToken)
		rec.TotalMs = g.now().Sub(startTime).Milliseconds()
		g.finishRecord(rec)
		writeJSONError(w, r.URL.Path, http.StatusBadGateway, "upstream_error", "failed to build upstream request")
		return
	}

	copyRequestHeaders(upReq.Header, r.Header)
	applyProviderAuthAndHeaders(upReq.Header, provider, protocol)

	resp, err := g.client.Do(upReq)
	if err != nil {
		ctxErr := r.Context().Err()
		rec.ErrorKind = classifyError(0, err, ctxErr, "", "")
		rec.ErrorText = redactErrorText(err.Error(), provider.Key, clientToken)
		switch rec.ErrorKind {
		case "cancelled":
			rec.Status = 499
		case "timeout":
			rec.Status = http.StatusGatewayTimeout
		default:
			rec.Status = http.StatusBadGateway
		}
		rec.TotalMs = g.now().Sub(startTime).Milliseconds()
		g.finishRecord(rec)
		if rec.ErrorKind != "cancelled" {
			writeJSONError(w, r.URL.Path, rec.Status, rec.ErrorKind, "upstream request failed")
		}
		return
	}
	defer resp.Body.Close()

	rec.Status = resp.StatusCode
	var respBody io.Reader = resp.Body
	decodedGzip := false
	if strings.EqualFold(strings.TrimSpace(resp.Header.Get("Content-Encoding")), "gzip") {
		if gz, gzErr := gzip.NewReader(resp.Body); gzErr == nil {
			defer gz.Close()
			respBody = gz
			decodedGzip = true
		}
	}
	copyResponseHeaders(w.Header(), resp.Header, decodedGzip)
	w.WriteHeader(resp.StatusCode)

	flusher, _ := w.(http.Flusher)
	var parsed parsedResponse
	var errCapture bytes.Buffer
	var readErr error
	var clientWriteErr error
	var ttftMs *int64

	recordFirstToken := func() {
		if ttftMs == nil {
			v := nonNeg(g.now().Sub(startTime).Milliseconds())
			ttftMs = &v
		}
	}

	if resp.StatusCode >= 400 {
		readErr, clientWriteErr = streamAndCapture(w, flusher, respBody, &errCapture, maxErrorCaptureBytes)
	} else if isSSEContentType(resp.Header.Get("Content-Type")) {
		readErr, clientWriteErr = streamAndParseSSE(w, flusher, respBody, protocol, &parsed, recordFirstToken)
	} else {
		var bodyCapture bytes.Buffer
		readErr, clientWriteErr = streamAndCapture(w, flusher, respBody, &bodyCapture, maxNonStreamCapBytes)
		if bodyCapture.Len() > 0 {
			parseNonStreamJSON(protocol, bodyCapture.Bytes(), &parsed)
		}
		if readErr == nil && clientWriteErr == nil {
			recordFirstToken()
		}
	}

	rec.TTFTMs = ttftMs
	rec.TotalMs = nonNeg(g.now().Sub(startTime).Milliseconds())
	rec.ResponseID = parsed.ResponseID
	rec.ServedModel = parsed.ServedModel
	rec.Input = parsed.Input
	rec.Output = parsed.Output
	rec.CacheRead = parsed.CacheRead
	rec.CacheWrite = parsed.CacheWrite
	rec.Reasoning = parsed.Reasoning

	rawErrBody := errCapture.String()
	if rawErrBody == "" && parsed.StreamErrorText != "" {
		rawErrBody = parsed.StreamErrorText
	}
	ctxErr := r.Context().Err()
	if clientWriteErr != nil && ctxErr == nil {
		ctxErr = context.Canceled
	}
	rec.ErrorKind = classifyError(resp.StatusCode, readErr, ctxErr, rawErrBody, parsed.StreamErrorType)
	if rec.ErrorKind != "" {
		errSource := rawErrBody
		if errSource == "" && readErr != nil {
			errSource = readErr.Error()
		} else if errSource == "" && clientWriteErr != nil {
			errSource = clientWriteErr.Error()
		}
		rec.ErrorText = redactErrorText(errSource, provider.Key, clientToken)
	}

	g.finishRecord(rec)
}

func (g *Gateway) finishRecord(rec RequestRecord) {
	if g.recorder != nil {
		_ = g.recorder.Record(rec)
	} else if g.events != nil {
		_ = g.events.Emit(RequestEndEvent{
			Type:          "request.end",
			RequestRecord: rec,
		})
	}
}

type modelListItem struct {
	ID        string   `json:"id"`
	Object    string   `json:"object"`
	OwnedBy   string   `json:"owned_by"`
	Provider  string   `json:"provider"`
	Protocols []string `json:"protocols"`
}

type modelListResponse struct {
	Object string          `json:"object"`
	Data   []modelListItem `json:"data"`
}

func (g *Gateway) handleModels(w http.ResponseWriter, r *http.Request) {
	rawToken := extractCredential(r, ProtocolChat)
	auth := g.state.Authenticate(rawToken)
	if auth.Kind == AuthNone {
		writeJSONError(w, r.URL.Path, http.StatusUnauthorized, "unauthorized", "missing or invalid gateway credential")
		return
	}
	if auth.Denied429 != "" {
		writeJSONError(w, r.URL.Path, http.StatusTooManyRequests, "rate_limit_exceeded", auth.Denied429)
		return
	}

	providers, bareNames := g.state.AllowedProviders(auth)
	results := make([][]modelListItem, len(providers))

	var wg sync.WaitGroup
	for idx, p := range providers {
		supported := p.Endpoints.SupportedProtocols()
		if len(supported) == 0 {
			continue
		}
		// Kettu gateway translates across Anthropic Messages, OpenAI Chat, and OpenAI Responses
		// whenever a provider exposes at least one endpoint.
		gatewayProtocols := append([]string(nil), allProtocols...)
		if p.Models != nil {
			items := make([]modelListItem, 0, len(p.Models))
			for _, m := range p.Models {
				id := m.ID
				if !bareNames {
					id = p.ID + "/" + m.ID
				}
				items = append(items, modelListItem{
					ID:        id,
					Object:    "model",
					OwnedBy:   p.ID,
					Provider:  p.ID,
					Protocols: gatewayProtocols,
				})
			}
			results[idx] = items
			continue
		}

		// When the host did not push a static model list, probe the provider's /v1/models endpoint.
		wg.Add(1)
		go func(i int, prov *Provider, protos []string) {
			defer wg.Done()
			ids := g.fetchUpstreamModels(r.Context(), prov)
			if len(ids) == 0 {
				return
			}
			items := make([]modelListItem, 0, len(ids))
			for _, mid := range ids {
				id := mid
				if !bareNames {
					id = prov.ID + "/" + mid
				}
				items = append(items, modelListItem{
					ID:        id,
					Object:    "model",
					OwnedBy:   prov.ID,
					Provider:  prov.ID,
					Protocols: protos,
				})
			}
			results[i] = items
		}(idx, p, gatewayProtocols)
	}
	wg.Wait()

	data := make([]modelListItem, 0)
	for _, chunk := range results {
		data = append(data, chunk...)
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(modelListResponse{
		Object: "list",
		Data:   data,
	})
}

func (g *Gateway) fetchUpstreamModels(parent context.Context, provider *Provider) []string {
	var endpoint, protocol string
	switch {
	case provider.Endpoints.ForProtocol(ProtocolChat) != "":
		endpoint = provider.Endpoints.ForProtocol(ProtocolChat)
		protocol = ProtocolChat
	case provider.Endpoints.ForProtocol(ProtocolResponses) != "":
		endpoint = provider.Endpoints.ForProtocol(ProtocolResponses)
		protocol = ProtocolResponses
	case provider.Endpoints.ForProtocol(ProtocolAnthropic) != "":
		endpoint = provider.Endpoints.ForProtocol(ProtocolAnthropic)
		protocol = ProtocolAnthropic
	default:
		return nil
	}

	modelsURL, err := buildModelsURL(endpoint)
	if err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(parent, modelsFetchTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, modelsURL, nil)
	if err != nil {
		return nil
	}
	applyProviderAuthAndHeaders(req.Header, provider, protocol)
	if protocol == ProtocolAnthropic && req.Header.Get("anthropic-version") == "" {
		req.Header.Set("anthropic-version", "2023-06-01")
	}

	resp, err := g.client.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil
	}
	var payload struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil
	}
	ids := make([]string, 0, len(payload.Data))
	for _, m := range payload.Data {
		if id := strings.TrimSpace(m.ID); id != "" {
			ids = append(ids, id)
		}
	}
	return ids
}

func streamAndParseSSE(w http.ResponseWriter, flusher http.Flusher, body io.Reader, protocol string, parsed *parsedResponse, onFirstToken func()) (readErr, writeErr error) {
	rd := bufio.NewReaderSize(body, 32*1024)
	var lineBuf []byte
	oversize := false

	for {
		frag, err := rd.ReadSlice('\n')
		if len(frag) > 0 {
			if _, werr := w.Write(frag); werr != nil {
				return nil, werr
			}
			if !oversize {
				if len(lineBuf)+len(frag) > maxSSELineParseBytes {
					oversize = true
					lineBuf = lineBuf[:0]
				} else {
					lineBuf = append(lineBuf, frag...)
				}
			}
			if err != bufio.ErrBufferFull {
				if !oversize && len(lineBuf) > 0 {
					if payload, ok := extractSSEData(lineBuf); ok {
						wasFirst := parsed.HasFirstToken
						parseSSEData(protocol, payload, parsed)
						if !wasFirst && parsed.HasFirstToken {
							onFirstToken()
						}
					}
				}
				// Flush on blank event separator lines so SSE chunks reach clients immediately.
				if flusher != nil && len(bytes.TrimRight(frag, "\r\n")) == 0 {
					flusher.Flush()
				}
				lineBuf = lineBuf[:0]
				oversize = false
			} else if flusher != nil {
				flusher.Flush()
			}
		}
		if err == bufio.ErrBufferFull {
			continue
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				if !oversize && len(lineBuf) > 0 {
					if payload, ok := extractSSEData(lineBuf); ok {
						wasFirst := parsed.HasFirstToken
						parseSSEData(protocol, payload, parsed)
						if !wasFirst && parsed.HasFirstToken {
							onFirstToken()
						}
					}
				}
				if flusher != nil {
					flusher.Flush()
				}
				return nil, nil
			}
			if flusher != nil {
				flusher.Flush()
			}
			return err, nil
		}
	}
}

func streamAndCapture(w http.ResponseWriter, flusher http.Flusher, body io.Reader, capture *bytes.Buffer, capLimit int) (readErr, writeErr error) {
	buf := make([]byte, 32*1024)
	for {
		n, err := body.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			if capture != nil && capture.Len() < capLimit {
				remain := capLimit - capture.Len()
				if len(chunk) <= remain {
					capture.Write(chunk)
				} else {
					capture.Write(chunk[:remain])
				}
			}
			if _, werr := w.Write(chunk); werr != nil {
				return nil, werr
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil, nil
			}
			return err, nil
		}
	}
}

func extractCredential(r *http.Request, protocol string) string {
	apiKey := strings.TrimSpace(r.Header.Get("x-api-key"))
	bearer := parseBearer(r.Header.Get("Authorization"))
	if protocol == ProtocolAnthropic {
		if apiKey != "" {
			return apiKey
		}
		return bearer
	}
	if bearer != "" {
		return bearer
	}
	return apiKey
}

func parseBearer(header string) string {
	header = strings.TrimSpace(header)
	if len(header) < 7 {
		return ""
	}
	if !strings.EqualFold(header[:7], "bearer ") {
		return ""
	}
	return strings.TrimSpace(header[7:])
}

func copyRequestHeaders(dst, src http.Header) {
	hopByHop := connectionTokens(src)
	for k, vals := range src {
		lk := strings.ToLower(k)
		switch lk {
		case "authorization", "x-api-key", "proxy-authorization", "origin",
			"host", "content-length", "accept-encoding",
			"connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade":
			continue
		}
		if _, skip := hopByHop[lk]; skip {
			continue
		}
		cp := make([]string, len(vals))
		copy(cp, vals)
		dst[k] = cp
	}
}

func copyResponseHeaders(dst, src http.Header, dropContentEncoding bool) {
	hopByHop := connectionTokens(src)
	for k, vals := range src {
		lk := strings.ToLower(k)
		switch lk {
		case "connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
			"content-length":
			continue
		case "content-encoding":
			if dropContentEncoding {
				continue
			}
		}
		if _, skip := hopByHop[lk]; skip {
			continue
		}
		cp := make([]string, len(vals))
		copy(cp, vals)
		dst[k] = cp
	}
}

func connectionTokens(h http.Header) map[string]struct{} {
	var out map[string]struct{}
	for _, val := range h.Values("Connection") {
		for _, tok := range strings.Split(val, ",") {
			tok = strings.ToLower(strings.TrimSpace(tok))
			if tok != "" {
				if out == nil {
					out = make(map[string]struct{})
				}
				out[tok] = struct{}{}
			}
		}
	}
	return out
}

func applyProviderAuthAndHeaders(dst http.Header, provider *Provider, protocol string) {
	if provider.Key != "" && provider.Auth != "none" {
		switch provider.Auth {
		case "x-api-key":
			dst.Set("x-api-key", provider.Key)
		case "bearer":
			dst.Set("Authorization", "Bearer "+provider.Key)
		default:
			if protocol == ProtocolAnthropic {
				dst.Set("x-api-key", provider.Key)
			} else {
				dst.Set("Authorization", "Bearer "+provider.Key)
			}
		}
	}
	for k, v := range provider.Headers {
		dst.Set(k, v)
	}
	if protocol == ProtocolAnthropic && dst.Get("anthropic-version") == "" {
		dst.Set("anthropic-version", "2023-06-01")
	}
}

func buildUpstreamURL(endpoint, protocol, rawQuery string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(endpoint))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", fmt.Errorf("invalid endpoint URL %q", endpoint)
	}
	var shortSuffix, fullSuffix string
	switch protocol {
	case ProtocolAnthropic:
		shortSuffix = "/messages"
		fullSuffix = "/v1/messages"
	case ProtocolChat:
		shortSuffix = "/chat/completions"
		fullSuffix = "/v1/chat/completions"
	case ProtocolResponses:
		shortSuffix = "/responses"
		fullSuffix = "/v1/responses"
	default:
		return "", fmt.Errorf("unknown protocol %q", protocol)
	}

	p := strings.TrimRight(u.Path, "/")
	switch {
	case strings.HasSuffix(p, shortSuffix):
		u.Path = p
	case reVersionSuffix.MatchString(p):
		u.Path = p + shortSuffix
	default:
		u.Path = p + fullSuffix
	}
	if rawQuery != "" {
		if u.RawQuery == "" {
			u.RawQuery = rawQuery
		} else {
			u.RawQuery = u.RawQuery + "&" + rawQuery
		}
	}
	return u.String(), nil
}

func buildModelsURL(endpoint string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(endpoint))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", fmt.Errorf("invalid endpoint URL %q", endpoint)
	}
	p := strings.TrimRight(u.Path, "/")
	for _, suffix := range []string{"/chat/completions", "/messages", "/responses"} {
		if strings.HasSuffix(p, suffix) {
			p = strings.TrimSuffix(p, suffix)
			break
		}
	}
	switch {
	case strings.HasSuffix(p, "/models"):
		u.Path = p
	case reVersionSuffix.MatchString(p):
		u.Path = p + "/models"
	default:
		u.Path = p + "/v1/models"
	}
	return u.String(), nil
}

func intersectProtocols(supported, declared []string) []string {
	set := make(map[string]struct{}, len(declared))
	for _, p := range declared {
		set[strings.TrimSpace(p)] = struct{}{}
	}
	var out []string
	for _, p := range supported {
		if _, ok := set[p]; ok {
			out = append(out, p)
		}
	}
	return out
}

func classifyError(status int, err error, ctxErr error, rawBody string, streamErrType string) string {
	if errors.Is(ctxErr, context.Canceled) {
		return "cancelled"
	}
	if errors.Is(ctxErr, context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) || isNetTimeout(err) || status == http.StatusRequestTimeout || status == http.StatusGatewayTimeout {
		return "timeout"
	}
	if err != nil {
		return "upstream"
	}

	lower := strings.ToLower(streamErrType + " " + rawBody)
	if status == http.StatusPaymentRequired ||
		strings.Contains(lower, "insufficient_quota") ||
		strings.Contains(lower, "insufficient_balance") ||
		strings.Contains(lower, "credit balance is too low") ||
		strings.Contains(lower, "billing_hard_limit") ||
		strings.Contains(lower, "exceeded your current quota") ||
		strings.Contains(lower, "out of credits") ||
		strings.Contains(lower, "balance is not enough") {
		return "balance"
	}
	if status == http.StatusTooManyRequests ||
		strings.Contains(lower, "rate_limit") ||
		strings.Contains(lower, "too_many_requests") {
		return "rate_limit"
	}
	if status == http.StatusUnauthorized || status == http.StatusForbidden ||
		strings.Contains(lower, "authentication_error") ||
		strings.Contains(lower, "invalid_api_key") ||
		strings.Contains(lower, "permission_error") {
		return "auth"
	}
	if status >= 400 || streamErrType != "" {
		return "upstream"
	}
	return ""
}

func isNetTimeout(err error) bool {
	if err == nil {
		return false
	}
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

func isAnthropicPath(path string) bool {
	return path == "/v1/messages" || path == "/messages" || path == "/v1/messages/count_tokens" || path == "/messages/count_tokens"
}

func writeJSONError(w http.ResponseWriter, path string, status int, errType string, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if isAnthropicPath(path) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"type": "error",
			"error": map[string]any{
				"type":    errType,
				"message": message,
			},
		})
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": map[string]any{
			"message": message,
			"type":    errType,
			"code":    errType,
		},
	})
}

func newRequestID() string {
	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("gw_%x", time.Now().UnixNano())
	}
	return "gw_" + hex.EncodeToString(b[:])
}
