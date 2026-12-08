package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

// Protocol selection, request/response translation orchestrator, and Anthropic
// /v1/messages/count_tokens support with local token-estimation fallback.

type protocolSSEEncoder interface {
	event(ev IREvent)
	finish() IRResult
}

func modelAllowedProtocols(p *Provider, upstreamModel string) map[string]struct{} {
	if p == nil || len(p.Models) == 0 {
		return nil
	}
	for _, m := range p.Models {
		if m.ID == upstreamModel {
			if len(m.Protocols) == 0 {
				return nil
			}
			set := make(map[string]struct{}, len(m.Protocols))
			for _, proto := range m.Protocols {
				if trimmed := strings.TrimSpace(proto); trimmed != "" {
					set[trimmed] = struct{}{}
				}
			}
			return set
		}
	}
	return nil
}

// selectUpstreamProtocol picks the native endpoint when available (zero-overhead
// passthrough), or falls back to the best available protocol on the provider for
// gateway-side translation.
func selectUpstreamProtocol(p *Provider, upstreamModel, clientProtocol string) (upstreamProtocol, endpoint string, translated bool) {
	if p == nil {
		return "", "", false
	}
	modelSet := modelAllowedProtocols(p, upstreamModel)
	isAllowed := func(proto string) bool {
		if p.Endpoints.ForProtocol(proto) == "" {
			return false
		}
		if modelSet != nil {
			_, ok := modelSet[proto]
			return ok
		}
		return true
	}

	if isAllowed(clientProtocol) {
		return clientProtocol, p.Endpoints.ForProtocol(clientProtocol), false
	}

	var prefs []string
	switch clientProtocol {
	case ProtocolAnthropic:
		prefs = []string{ProtocolChat, ProtocolResponses}
	case ProtocolResponses:
		prefs = []string{ProtocolChat, ProtocolAnthropic}
	case ProtocolChat:
		prefs = []string{ProtocolResponses, ProtocolAnthropic}
	default:
		prefs = allProtocols
	}

	// First try protocols allowed by both provider endpoints and per-model declaration.
	for _, proto := range prefs {
		if isAllowed(proto) {
			return proto, p.Endpoints.ForProtocol(proto), true
		}
	}
	// Fallback: try any configured endpoint on the provider (native first, then translated).
	if ep := p.Endpoints.ForProtocol(clientProtocol); ep != "" {
		return clientProtocol, ep, false
	}
	for _, proto := range prefs {
		if ep := p.Endpoints.ForProtocol(proto); ep != "" {
			return proto, ep, true
		}
	}
	return "", "", false
}

func parseClientRequest(protocol string, body []byte) (*IRRequest, error) {
	switch protocol {
	case ProtocolAnthropic:
		return parseAnthropicRequest(body)
	case ProtocolChat:
		return parseChatRequest(body)
	case ProtocolResponses:
		return parseResponsesRequest(body)
	default:
		return nil, fmt.Errorf("unsupported client protocol %q", protocol)
	}
}

func buildUpstreamRequestBody(protocol string, req *IRRequest, model string) ([]byte, error) {
	switch protocol {
	case ProtocolAnthropic:
		return buildAnthropicRequest(req, model), nil
	case ProtocolChat:
		return buildChatRequest(req, model), nil
	case ProtocolResponses:
		return buildResponsesRequest(req, model), nil
	default:
		return nil, fmt.Errorf("unsupported upstream protocol %q", protocol)
	}
}

func newProtocolSSEEncoder(protocol string, w *sseWriter, model string, named map[string]nsTool) protocolSSEEncoder {
	switch protocol {
	case ProtocolAnthropic:
		return newAnthropicSSEEncoder(w, model)
	case ProtocolChat:
		return newChatSSEEncoder(w, model)
	case ProtocolResponses:
		return newResponsesSSEEncoder(w, model, named)
	default:
		return newChatSSEEncoder(w, model)
	}
}

func decodeNonStreamUpstream(protocol string, body []byte) (IRResult, error) {
	switch protocol {
	case ProtocolAnthropic:
		return decodeAnthropicResponse(body)
	case ProtocolChat:
		return decodeChatResponse(body)
	case ProtocolResponses:
		return decodeResponsesResponse(body)
	default:
		return IRResult{}, fmt.Errorf("unsupported upstream protocol %q", protocol)
	}
}

func renderClientResponse(protocol string, res IRResult, model string, named map[string]nsTool) []byte {
	switch protocol {
	case ProtocolAnthropic:
		return renderAnthropicResponse(res, model)
	case ProtocolChat:
		return renderChatResponse(res, model)
	case ProtocolResponses:
		return renderResponsesResponse(res, model, named)
	default:
		return renderChatResponse(res, model)
	}
}

func emitResultAsEvents(res IRResult, emit func(IREvent)) {
	emit(IREvent{Kind: EvStart, MsgID: res.ID, Model: res.Model})
	for _, p := range res.Parts {
		switch p.Kind {
		case KindText:
			if p.Text != "" {
				emit(IREvent{Kind: EvText, Text: p.Text, HasFirst: true})
			}
		case KindThinking:
			if len(p.Sealed) > 0 && p.SealedBy != "" {
				emit(IREvent{Kind: EvSealed, Name: p.SealedBy, Text: string(p.Sealed)})
			} else {
				if p.Text != "" {
					emit(IREvent{Kind: EvThink, Text: p.Text, HasFirst: true})
				}
				if p.Signature != "" {
					emit(IREvent{Kind: EvSig, Text: p.Signature})
				}
			}
		case KindToolCall:
			emit(IREvent{Kind: EvToolStart, ID: p.ID, Name: p.Name, HasFirst: true})
			args := argsString(p)
			if args != "" {
				emit(IREvent{Kind: EvToolArgs, Text: args, HasFirst: true})
			}
		}
	}
	if !res.Usage.empty() {
		emit(IREvent{Kind: EvUsage, Usage: res.Usage})
	}
	if res.Stop != "" {
		emit(IREvent{Kind: EvStop, Stop: res.Stop})
	}
}

func decodeUpstreamSSEStream(body io.Reader, upstreamProtocol string, emit func(IREvent)) error {
	rd := bufio.NewReaderSize(body, 32*1024)
	var aDec anthropicSSEDecoder
	cDec := newChatSSEDecoder()
	var rDec responsesSSEDecoder

	dispatch := func(data string) {
		switch upstreamProtocol {
		case ProtocolAnthropic:
			aDec.decode(data, emit)
		case ProtocolChat:
			cDec.decode(data, emit)
		case ProtocolResponses:
			rDec.decode(data, emit)
		}
	}

	var lineBuf []byte
	oversize := false
	for {
		frag, err := rd.ReadSlice('\n')
		if len(frag) > 0 {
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
						dispatch(string(payload))
					}
				}
				lineBuf = lineBuf[:0]
				oversize = false
			}
		}
		if err == bufio.ErrBufferFull {
			continue
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				if !oversize && len(lineBuf) > 0 {
					if payload, ok := extractSSEData(lineBuf); ok {
						dispatch(string(payload))
					}
				}
				if upstreamProtocol == ProtocolChat {
					cDec.flushHeld(emit)
				}
				return nil
			}
			return err
		}
	}
}

func extractUpstreamErrorMessage(raw []byte, fallbackStatus int) (errType, message string) {
	errType = "upstream_error"
	var env struct {
		Error *struct {
			Type    string `json:"type"`
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
		Message string `json:"message"`
	}
	if json.Unmarshal(raw, &env) == nil {
		if env.Error != nil {
			if env.Error.Type != "" {
				errType = env.Error.Type
			} else if env.Error.Code != "" {
				errType = env.Error.Code
			}
			if env.Error.Message != "" {
				return errType, env.Error.Message
			}
		}
		if env.Message != "" {
			return errType, env.Message
		}
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed != "" {
		if len(trimmed) > 512 {
			trimmed = trimmed[:512]
		}
		return errType, trimmed
	}
	return errType, fmt.Sprintf("upstream returned HTTP %d", fallbackStatus)
}

func (g *Gateway) handleTranslated(
	w http.ResponseWriter,
	r *http.Request,
	clientProtocol string,
	upstreamProtocol string,
	endpoint string,
	provider *Provider,
	upstreamModel string,
	auth AuthResult,
	clientToken string,
	rawBody []byte,
) {
	irReq, err := parseClientRequest(clientProtocol, rawBody)
	if err != nil {
		writeJSONError(w, r.URL.Path, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}

	wantStream := irReq.Stream
	upstreamBody, err := buildUpstreamRequestBody(upstreamProtocol, irReq, upstreamModel)
	if err != nil {
		writeJSONError(w, r.URL.Path, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}

	targetURL, err := buildUpstreamURL(endpoint, upstreamProtocol, r.URL.RawQuery)
	if err != nil {
		writeJSONError(w, r.URL.Path, http.StatusBadGateway, "upstream_error", fmt.Sprintf("invalid endpoint for provider %q", provider.ID))
		return
	}

	reqID := newRequestID()
	startTime := g.now()
	rec := RequestRecord{
		ID:       reqID,
		Start:    startTime.UnixMilli(),
		Source:   auth.Source,
		Provider: provider.ID,
		Protocol: clientProtocol,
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

	upReq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, targetURL, bytes.NewReader(upstreamBody))
	if err != nil {
		rec.Status = http.StatusBadGateway
		rec.ErrorKind = "upstream"
		rec.ErrorText = redactErrorText(err.Error(), provider.Key, clientToken)
		rec.TotalMs = nonNeg(g.now().Sub(startTime).Milliseconds())
		g.finishRecord(rec)
		writeJSONError(w, r.URL.Path, http.StatusBadGateway, "upstream_error", "failed to build upstream request")
		return
	}

	upReq.Header.Set("Content-Type", "application/json")
	if wantStream {
		upReq.Header.Set("Accept", "text/event-stream")
	} else {
		upReq.Header.Set("Accept", "application/json")
	}
	if ua := r.Header.Get("User-Agent"); ua != "" {
		upReq.Header.Set("User-Agent", ua)
	}
	applyProviderAuthAndHeaders(upReq.Header, provider, upstreamProtocol)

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
		rec.TotalMs = nonNeg(g.now().Sub(startTime).Milliseconds())
		g.finishRecord(rec)
		if rec.ErrorKind != "cancelled" {
			writeJSONError(w, r.URL.Path, rec.Status, rec.ErrorKind, "upstream request failed")
		}
		return
	}
	defer resp.Body.Close()

	rec.Status = resp.StatusCode
	var respBody io.Reader = resp.Body
	if strings.EqualFold(strings.TrimSpace(resp.Header.Get("Content-Encoding")), "gzip") {
		if gz, gzErr := gzip.NewReader(resp.Body); gzErr == nil {
			defer gz.Close()
			respBody = gz
		}
	}

	if resp.StatusCode >= 400 {
		rawErr, readErr := io.ReadAll(io.LimitReader(respBody, maxErrorCaptureBytes))
		errType, errMsg := extractUpstreamErrorMessage(rawErr, resp.StatusCode)
		rec.TotalMs = nonNeg(g.now().Sub(startTime).Milliseconds())
		rec.ErrorKind = classifyError(resp.StatusCode, readErr, r.Context().Err(), string(rawErr), errType)
		rec.ErrorText = redactErrorText(string(rawErr), provider.Key, clientToken)
		g.finishRecord(rec)
		writeJSONError(w, r.URL.Path, resp.StatusCode, errType, redactErrorText(errMsg, provider.Key, clientToken))
		return
	}

	var ttftMs *int64
	recordFirstToken := func() {
		if ttftMs == nil {
			v := nonNeg(g.now().Sub(startTime).Milliseconds())
			ttftMs = &v
		}
	}

	var result IRResult
	var readErr error
	var clientWriteErr error
	var streamErrType string
	var streamErrText string

	isSSE := isSSEContentType(resp.Header.Get("Content-Type"))

	if wantStream {
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Connection", "keep-alive")
		w.WriteHeader(http.StatusOK)

		sw := newSSEWriter(w)
		enc := newProtocolSSEEncoder(clientProtocol, sw, upstreamModel, irReq.NamedTools)
		emit := func(ev IREvent) {
			if ev.HasFirst {
				recordFirstToken()
			}
			if ev.Kind == EvError {
				streamErrType = ev.Code
				streamErrText = ev.Text
			}
			enc.event(ev)
		}

		if isSSE {
			readErr = decodeUpstreamSSEStream(respBody, upstreamProtocol, emit)
		} else {
			raw, rerr := io.ReadAll(io.LimitReader(respBody, maxNonStreamCapBytes))
			readErr = rerr
			if len(raw) > 0 {
				if decoded, derr := decodeNonStreamUpstream(upstreamProtocol, raw); derr == nil {
					emitResultAsEvents(decoded, emit)
				}
			}
		}
		result = enc.finish()
		clientWriteErr = sw.err
	} else {
		if isSSE {
			var col eventCollector
			readErr = decodeUpstreamSSEStream(respBody, upstreamProtocol, func(ev IREvent) {
				if ev.HasFirst {
					recordFirstToken()
				}
				if ev.Kind == EvError {
					streamErrType = ev.Code
					streamErrText = ev.Text
				}
				col.add(ev)
			})
			result = col.finish()
		} else {
			raw, rerr := io.ReadAll(io.LimitReader(respBody, maxNonStreamCapBytes))
			readErr = rerr
			if len(raw) > 0 {
				decoded, derr := decodeNonStreamUpstream(upstreamProtocol, raw)
				if derr != nil {
					rec.Status = http.StatusBadGateway
					rec.ErrorKind = "upstream"
					rec.ErrorText = redactErrorText(derr.Error(), provider.Key, clientToken)
					rec.TotalMs = nonNeg(g.now().Sub(startTime).Milliseconds())
					g.finishRecord(rec)
					writeJSONError(w, r.URL.Path, http.StatusBadGateway, "upstream_error", "failed to decode upstream response")
					return
				}
				result = decoded
			}
			if readErr == nil {
				recordFirstToken()
			}
		}

		rendered := renderClientResponse(clientProtocol, result, upstreamModel, irReq.NamedTools)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, clientWriteErr = w.Write(rendered)
	}

	rec.TTFTMs = ttftMs
	rec.TotalMs = nonNeg(g.now().Sub(startTime).Milliseconds())
	rec.ResponseID = result.ID
	rec.ServedModel = result.Model
	rec.Input = result.Usage.Input
	rec.Output = result.Usage.Output
	rec.CacheRead = result.Usage.CacheRead
	rec.CacheWrite = result.Usage.CacheWrite
	rec.Reasoning = result.Usage.Reasoning

	ctxErr := r.Context().Err()
	if clientWriteErr != nil && ctxErr == nil {
		ctxErr = context.Canceled
	}
	rec.ErrorKind = classifyError(resp.StatusCode, readErr, ctxErr, streamErrText, streamErrType)
	if rec.ErrorKind != "" {
		errSource := streamErrText
		if errSource == "" && readErr != nil {
			errSource = readErr.Error()
		} else if errSource == "" && clientWriteErr != nil {
			errSource = clientWriteErr.Error()
		}
		rec.ErrorText = redactErrorText(errSource, provider.Key, clientToken)
	}

	g.finishRecord(rec)
}

func buildCountTokensURL(endpoint, rawQuery string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(endpoint))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", fmt.Errorf("invalid endpoint URL %q", endpoint)
	}
	p := strings.TrimRight(u.Path, "/")
	p = strings.TrimSuffix(p, "/messages")
	switch {
	case strings.HasSuffix(p, "/count_tokens"):
		u.Path = p
	case reVersionSuffix.MatchString(p):
		u.Path = p + "/messages/count_tokens"
	default:
		u.Path = p + "/v1/messages/count_tokens"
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

// handleCountTokens handles Anthropic's POST /v1/messages/count_tokens.
// When the resolved provider has a native Anthropic endpoint, forwards upstream
// and falls back to local token estimation if the upstream does not expose
// count_tokens; for OpenAI-only providers, returns a local token estimate directly.
func (g *Gateway) handleCountTokens(w http.ResponseWriter, r *http.Request, auth AuthResult) {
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

	if ep := provider.Endpoints.ForProtocol(ProtocolAnthropic); ep != "" {
		if targetURL, uerr := buildCountTokensURL(ep, r.URL.RawQuery); uerr == nil {
			if fwdBody, rerr := rewriteTopLevelModel(body, span, upstreamModel); rerr == nil {
				if upReq, reqErr := http.NewRequestWithContext(r.Context(), http.MethodPost, targetURL, bytes.NewReader(fwdBody)); reqErr == nil {
					copyRequestHeaders(upReq.Header, r.Header)
					applyProviderAuthAndHeaders(upReq.Header, provider, ProtocolAnthropic)
					if resp, doErr := g.client.Do(upReq); doErr == nil {
						defer resp.Body.Close()
						if resp.StatusCode == http.StatusOK {
							raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
							w.Header().Set("Content-Type", "application/json")
							w.WriteHeader(http.StatusOK)
							_, _ = w.Write(raw)
							return
						}
						if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests {
							raw, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorCaptureBytes))
							errType, msg := extractUpstreamErrorMessage(raw, resp.StatusCode)
							writeJSONError(w, r.URL.Path, resp.StatusCode, errType, msg)
							return
						}
						// Any 400/404/405/501 on an Anthropic-compatible endpoint falls back to local estimate.
					}
				}
			}
		}
	}

	irReq, err := parseAnthropicRequest(body)
	if err != nil {
		writeJSONError(w, r.URL.Path, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]int64{
		"input_tokens": estimateInputTokens(irReq),
	})
}
