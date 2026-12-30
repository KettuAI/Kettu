package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"strings"

	"github.com/router-for-me/CLIProxyAPI/v8/sdk/translator"
	_ "github.com/router-for-me/CLIProxyAPI/v8/sdk/translator/builtin"
)

const (
	maxRequestBodyBytes  = 64 * 1024 * 1024
	maxErrorBodyBytes    = 32 * 1024
	maxSSELineBytes      = 16 * 1024 * 1024
	maxSSEFrameBytes     = 64 * 1024 * 1024
	defaultCountEstimate = int64(1)
)

type bridgeServer struct {
	store            *LeaseStore
	transports       *transportPool
	writer           *controlWriter
	maxSSEFrameBytes int
}

func (s *bridgeServer) sseFrameLimit() int {
	if s.maxSSEFrameBytes > 0 {
		return s.maxSSEFrameBytes
	}
	return maxSSEFrameBytes
}

func newBridgeServer(store *LeaseStore, transports *transportPool, writer *controlWriter) *bridgeServer {
	return &bridgeServer{
		store:      store,
		transports: transports,
		writer:     writer,
	}
}

func (s *bridgeServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet && r.URL.Path == "/health" {
		writeJSON(w, http.StatusOK, []byte(`{"ok":true}`))
		return
	}

	token := extractSessionToken(r)
	lease, ok := s.store.Get(token)
	if !ok {
		writeProtocolError(w, formatForPath(r.URL.Path), http.StatusUnauthorized, "authentication_error", "Invalid or expired bridge session token")
		return
	}

	cleanPath := strings.TrimRight(r.URL.Path, "/")
	if r.Method == http.MethodGet && isModelsListPath(cleanPath) {
		s.handleModels(w, r, lease)
		return
	}

	if r.Method != http.MethodPost {
		writeProtocolError(w, lease.AgentProtocol, http.StatusMethodNotAllowed, "invalid_request_error", "Method not allowed")
		return
	}

	if model, action, ok := parseGeminiModelAction(cleanPath); ok {
		switch action {
		case "generateContent":
			s.handleInference(w, r, lease, "gemini", model, false)
		case "streamGenerateContent":
			s.handleInference(w, r, lease, "gemini", model, true)
		case "countTokens":
			s.handleCountTokens(w, r, lease, "gemini", model)
		default:
			writeProtocolError(w, "gemini", http.StatusNotFound, "not_found_error", fmt.Sprintf("Unsupported Gemini method %q", action))
		}
		return
	}

	switch cleanPath {
	case "/v1/messages/count_tokens", "/messages/count_tokens":
		s.handleCountTokens(w, r, lease, "claude", "")
	case "/v1/responses/input_tokens", "/responses/input_tokens":
		s.handleCountTokens(w, r, lease, "openai-response", "")
	case "/v1/messages", "/messages":
		s.handleInference(w, r, lease, "claude", "", false)
	case "/v1/responses", "/responses":
		s.handleInference(w, r, lease, "openai-response", "", false)
	case "/v1/chat/completions", "/chat/completions":
		s.handleInference(w, r, lease, "openai", "", false)
	default:
		writeProtocolError(w, lease.AgentProtocol, http.StatusNotFound, "not_found_error", fmt.Sprintf("Unsupported bridge path %q", r.URL.Path))
	}
}

func extractSessionToken(r *http.Request) string {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		return strings.TrimSpace(auth[7:])
	}
	if key := strings.TrimSpace(r.Header.Get("x-api-key")); key != "" {
		return key
	}
	if key := strings.TrimSpace(r.Header.Get("x-goog-api-key")); key != "" {
		return key
	}
	if r.URL != nil {
		if key := strings.TrimSpace(r.URL.Query().Get("key")); key != "" {
			return key
		}
	}
	return ""
}

// isModelsListPath matches /models with an optional API version segment (/v1, /v1beta).
func isModelsListPath(p string) bool {
	if p == "/models" {
		return true
	}
	rest, ok := strings.CutSuffix(p, "/models")
	return ok && strings.Count(rest, "/") == 1 && isGeminiAPIVersion(strings.TrimPrefix(rest, "/"))
}

// parseGeminiModelAction splits a Gemini path such as /v1beta/models/<model>:streamGenerateContent.
// The model may contain slashes; the method follows the last colon.
func parseGeminiModelAction(p string) (string, string, bool) {
	idx := strings.Index(p, "/models/")
	if idx < 0 {
		return "", "", false
	}
	prefix := p[:idx]
	if prefix != "" && (strings.Count(prefix, "/") != 1 || !isGeminiAPIVersion(strings.TrimPrefix(prefix, "/"))) {
		return "", "", false
	}
	rest := p[idx+len("/models/"):]
	colon := strings.LastIndexByte(rest, ':')
	if colon <= 0 || colon == len(rest)-1 {
		return "", "", false
	}
	return rest[:colon], rest[colon+1:], true
}

func formatForPath(p string) string {
	if _, _, ok := parseGeminiModelAction(p); ok {
		return "gemini"
	}
	if strings.Contains(p, "/messages") {
		return "claude"
	}
	if strings.Contains(p, "/responses") {
		return "openai-response"
	}
	return "openai"
}

// resolveSDKFormats maps Kettu protocol names (claude / openai / openai-response / gemini) to the
// format names registered in CLIProxyAPI's builtin translator registry.
func resolveSDKFormats(agentProtocol, upstreamProtocol string) (translator.Format, translator.Format, bool) {
	from := translator.Format(agentProtocol)
	to := translator.Format(upstreamProtocol)
	if from == to {
		return from, to, true
	}
	if translator.HasRequestTransformerByFormatName(from, to) {
		return from, to, true
	}
	// CLIProxyAPI v8.1.x registers Claude / Gemini -> OpenAI Responses under the "codex" target format.
	if to == translator.FormatOpenAIResponse &&
		translator.HasRequestTransformerByFormatName(from, translator.FormatCodex) {
		return from, translator.FormatCodex, true
	}
	return from, to, false
}

func (s *bridgeServer) reportConversionError(lease *Lease, status int, stage, detail string) {
	if s.writer == nil || lease == nil {
		return
	}
	_ = s.writer.Send(bridgeOutMessage{
		Type:   "conversion_error",
		Token:  lease.Token,
		Status: status,
		Stage:  stage,
		Detail: redactSecrets(detail, lease),
	})
}

func (s *bridgeServer) handleModels(w http.ResponseWriter, r *http.Request, lease *Lease) {
	targetURL := upstreamModelsURL(lease.UpstreamURL, lease.UpstreamProtocol)
	client, err := s.transports.Client(s.store.EffectiveProxy(lease), lease.Headers)
	if err != nil {
		writeProtocolError(w, lease.AgentProtocol, http.StatusBadGateway, "api_error", redactSecrets(err.Error(), lease))
		return
	}
	upReq, err := http.NewRequestWithContext(r.Context(), http.MethodGet, targetURL, nil)
	if err != nil {
		writeProtocolError(w, lease.AgentProtocol, http.StatusBadGateway, "api_error", redactSecrets(err.Error(), lease))
		return
	}
	applyUpstreamAuthAndHeaders(upReq, lease)
	upResp, err := client.Do(upReq)
	if err != nil {
		writeProtocolError(w, lease.AgentProtocol, http.StatusBadGateway, "api_error", redactSecrets(err.Error(), lease))
		return
	}
	defer upResp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(upResp.Body, 8*1024*1024))
	if err != nil {
		writeProtocolError(w, lease.AgentProtocol, http.StatusBadGateway, "api_error", redactSecrets(err.Error(), lease))
		return
	}
	ct := upResp.Header.Get("Content-Type")
	if ct == "" {
		ct = "application/json"
	}
	w.Header().Set("Content-Type", ct)
	w.WriteHeader(upResp.StatusCode)
	_, _ = w.Write(body)
}

// handleInference serves one inference call; Gemini calls carry the model and streaming in the URL.
func (s *bridgeServer) handleInference(w http.ResponseWriter, r *http.Request, lease *Lease, pathProtocol, pathModel string, pathStream bool) {
	agentProtocol := lease.AgentProtocol
	if agentProtocol == "" {
		agentProtocol = pathProtocol
	}
	if agentProtocol != pathProtocol {
		msg := fmt.Sprintf("Lease protocol %q does not match endpoint %q", agentProtocol, pathProtocol)
		s.reportConversionError(lease, http.StatusBadRequest, "request", msg)
		writeProtocolError(w, pathProtocol, http.StatusBadRequest, "invalid_request_error", msg)
		return
	}

	rawBody, err := readLimitedBody(r.Body, maxRequestBodyBytes)
	if err != nil {
		writeProtocolError(w, agentProtocol, http.StatusBadRequest, "invalid_request_error", "Failed to read request body")
		return
	}
	if !json.Valid(rawBody) {
		msg := "Request payload is not valid JSON"
		s.reportConversionError(lease, http.StatusBadRequest, "request", msg)
		writeProtocolError(w, agentProtocol, http.StatusBadRequest, "invalid_request_error", msg)
		return
	}

	model, stream := extractModelAndStream(rawBody)
	if pathProtocol == "gemini" {
		model, stream = pathModel, pathStream
	}

	sdkFrom, sdkTo, supported := resolveSDKFormats(agentProtocol, lease.UpstreamProtocol)
	if !supported {
		msg := fmt.Sprintf("No protocol translator from %s to %s", agentProtocol, lease.UpstreamProtocol)
		s.reportConversionError(lease, http.StatusBadGateway, "request", msg)
		writeProtocolError(w, agentProtocol, http.StatusBadGateway, "api_error", msg)
		return
	}

	var translatedReq []byte
	if sdkFrom == sdkTo {
		translatedReq = rawBody
	} else {
		translatedReq = translator.TranslateRequestByFormatName(sdkFrom, sdkTo, model, rawBody, stream)
		if len(translatedReq) == 0 || !json.Valid(translatedReq) {
			msg := fmt.Sprintf("Could not convert %s request to %s", agentProtocol, lease.UpstreamProtocol)
			s.reportConversionError(lease, http.StatusUnprocessableEntity, "request", msg)
			writeProtocolError(w, agentProtocol, http.StatusUnprocessableEntity, "invalid_request_error", msg)
			return
		}
		// CLIProxyAPI's claude->codex request translator defaults stream=true; honor non-streaming requests
		// when talking to a standard OpenAI Responses upstream.
		if !stream && sdkTo == translator.FormatCodex {
			translatedReq = setJSONBoolField(translatedReq, "stream", false)
		}
	}

	targetURL, err := upstreamInferenceURL(lease.UpstreamURL, lease.UpstreamProtocol, model, stream)
	if err != nil {
		s.reportConversionError(lease, http.StatusBadGateway, "request", err.Error())
		writeProtocolError(w, agentProtocol, http.StatusBadGateway, "api_error", redactSecrets(err.Error(), lease))
		return
	}

	client, err := s.transports.Client(s.store.EffectiveProxy(lease), lease.Headers)
	if err != nil {
		writeProtocolError(w, agentProtocol, http.StatusBadGateway, "api_error", redactSecrets(err.Error(), lease))
		return
	}

	upReq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, targetURL, bytes.NewReader(translatedReq))
	if err != nil {
		writeProtocolError(w, agentProtocol, http.StatusBadGateway, "api_error", redactSecrets(err.Error(), lease))
		return
	}
	upReq.Header.Set("Content-Type", "application/json")
	if stream {
		upReq.Header.Set("Accept", "text/event-stream")
	} else {
		upReq.Header.Set("Accept", "application/json")
	}
	applyUpstreamAuthAndHeaders(upReq, lease)

	upResp, err := client.Do(upReq)
	if err != nil {
		detail := redactSecrets(err.Error(), lease)
		writeProtocolError(w, agentProtocol, http.StatusBadGateway, "api_error", detail)
		return
	}
	defer upResp.Body.Close()

	if upResp.StatusCode >= 400 {
		errBody, _ := io.ReadAll(io.LimitReader(upResp.Body, maxErrorBodyBytes))
		detail := redactSecrets(extractUpstreamErrorMessage(upResp.StatusCode, errBody), lease)
		if isConversionRelatedHTTPStatus(upResp.StatusCode) {
			s.reportConversionError(lease, upResp.StatusCode, "upstream", detail)
		}
		writeProtocolError(w, agentProtocol, upResp.StatusCode, errorTypeForStatus(upResp.StatusCode), detail)
		return
	}

	if !stream {
		s.handleNonStreamResponse(w, r.Context(), lease, agentProtocol, sdkFrom, sdkTo, model, rawBody, translatedReq, upResp)
		return
	}
	s.handleStreamResponse(w, r.Context(), lease, agentProtocol, sdkFrom, sdkTo, model, rawBody, translatedReq, upResp)
}

func (s *bridgeServer) handleNonStreamResponse(
	w http.ResponseWriter,
	ctx context.Context,
	lease *Lease,
	agentProtocol string,
	sdkFrom, sdkTo translator.Format,
	model string,
	origReq, translatedReq []byte,
	upResp *http.Response,
) {
	respBody, err := readLimitedBody(upResp.Body, maxRequestBodyBytes)
	if err != nil {
		detail := redactSecrets(err.Error(), lease)
		s.reportConversionError(lease, http.StatusBadGateway, "response", detail)
		writeProtocolError(w, agentProtocol, http.StatusBadGateway, "api_error", detail)
		return
	}
	if sdkFrom == sdkTo {
		writeJSON(w, upResp.StatusCode, respBody)
		return
	}
	nonStreamInput := respBody
	if sdkTo == translator.FormatCodex {
		nonStreamInput = wrapResponsesObjectIfNeeded(respBody)
	}
	var param any
	out := translator.TranslateNonStreamByFormatName(ctx, sdkTo, sdkFrom, model, origReq, translatedReq, nonStreamInput, &param)
	if toolErr := extractToolInputError(param); toolErr != nil {
		detail := redactSecrets(toolErr.Error(), lease)
		s.reportConversionError(lease, http.StatusBadGateway, "response", detail)
		writeProtocolError(w, agentProtocol, http.StatusBadGateway, "api_error", detail)
		return
	}
	if len(out) == 0 {
		msg := fmt.Sprintf("Could not convert %s response back to %s", lease.UpstreamProtocol, agentProtocol)
		s.reportConversionError(lease, http.StatusBadGateway, "response", msg)
		writeProtocolError(w, agentProtocol, http.StatusBadGateway, "api_error", msg)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *bridgeServer) handleStreamResponse(
	w http.ResponseWriter,
	ctx context.Context,
	lease *Lease,
	agentProtocol string,
	sdkFrom, sdkTo translator.Format,
	model string,
	origReq, translatedReq []byte,
	upResp *http.Response,
) {
	// If the upstream returned plain JSON instead of SSE despite stream=true, translate as non-stream
	// when valid JSON or surface a conversion error.
	ct := strings.ToLower(upResp.Header.Get("Content-Type"))
	if strings.Contains(ct, "application/json") && !strings.Contains(ct, "text/event-stream") {
		s.handleNonStreamResponse(w, ctx, lease, agentProtocol, sdkFrom, sdkTo, model, origReq, translatedReq, upResp)
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK)

	flusher, _ := w.(http.Flusher)

	if sdkFrom == sdkTo {
		buf := make([]byte, 32*1024)
		for {
			n, err := upResp.Body.Read(buf)
			if n > 0 {
				_, _ = w.Write(buf[:n])
				if flusher != nil {
					flusher.Flush()
				}
			}
			if err != nil {
				return
			}
		}
	}

	var param any
	scanner := bufio.NewScanner(upResp.Body)
	scanner.Buffer(make([]byte, 64*1024), maxSSELineBytes)

	var frameData []byte
	hasFrameData := false
	frameLimit := s.sseFrameLimit()
	var currentEvent string
	seenDone := false
	wroteAny := false

	emitChunk := func(chunk []byte) bool {
		if len(chunk) == 0 {
			return true
		}
		// Gemini translators yield bare response objects; the SSE framing is the server's job.
		if agentProtocol == "gemini" && !bytes.HasPrefix(chunk, []byte("data:")) && !isStreamErrorJSON(chunk) {
			chunk = append(append([]byte("data: "), bytes.TrimSpace(chunk)...), '\n', '\n')
		}
		// OpenAI Chat Completions translators also yield bare chunk objects and leave the framing
		// (plus the terminal [DONE] marker below) to the HTTP bridge.
		if agentProtocol == "openai" && !hasSSEFieldPrefix(chunk) {
			chunk = append(append([]byte("data: "), bytes.TrimSpace(chunk)...), '\n', '\n')
		}
		if _, err := w.Write(chunk); err != nil {
			return false
		}
		if !bytes.HasSuffix(chunk, []byte("\n\n")) && !bytes.HasSuffix(chunk, []byte("\r\n\r\n")) {
			if bytes.HasSuffix(chunk, []byte("\r\n")) {
				_, _ = w.Write([]byte("\r\n"))
			} else if bytes.HasSuffix(chunk, []byte("\n")) {
				_, _ = w.Write([]byte("\n"))
			} else {
				_, _ = w.Write([]byte("\n\n"))
			}
		}
		if flusher != nil {
			flusher.Flush()
		}
		wroteAny = true
		return true
	}

	failStream := func(stage, detail string) {
		clean := redactSecrets(detail, lease)
		s.reportConversionError(lease, http.StatusBadGateway, stage, clean)
		_ = emitChunk(formatSSEErrorEvent(agentProtocol, clean))
	}

	// Gemini response translators take the bare JSON object; the others take the SSE data line.
	framed := func(payload []byte) []byte {
		if sdkTo == translator.FormatGemini {
			return payload
		}
		out := make([]byte, 0, len(payload)+6)
		out = append(out, "data: "...)
		return append(out, payload...)
	}

	processFrame := func() bool {
		if !hasFrameData {
			currentEvent = ""
			return false
		}
		payload := frameData
		eventName := currentEvent
		frameData = nil
		hasFrameData = false
		currentEvent = ""

		if bytes.Equal(payload, []byte("[DONE]")) {
			seenDone = true
			chunks := translator.TranslateStreamByFormatName(
				ctx, sdkTo, sdkFrom, model, origReq, translatedReq, framed([]byte("[DONE]")), &param,
			)
			for _, c := range chunks {
				if !emitChunk(c) {
					return true
				}
			}
			if toolErr := extractToolInputError(param); toolErr != nil {
				failStream("stream", toolErr.Error())
				return true
			}
			return true
		}

		if !json.Valid(payload) {
			failStream("stream", "Upstream stream ended with incomplete SSE JSON frame")
			return true
		}

		if strings.EqualFold(eventName, "error") || isStreamErrorJSON(payload) {
			failStream("upstream", extractUpstreamErrorMessage(http.StatusBadGateway, payload))
			return true
		}

		chunks := translator.TranslateStreamByFormatName(
			ctx, sdkTo, sdkFrom, model, origReq, translatedReq, framed(payload), &param,
		)
		for _, c := range chunks {
			if !emitChunk(c) {
				return true
			}
		}
		if toolErr := extractToolInputError(param); toolErr != nil {
			failStream("stream", toolErr.Error())
			return true
		}
		return false
	}

	for scanner.Scan() {
		line := bytes.TrimRight(scanner.Bytes(), "\r")
		if len(line) == 0 {
			if processFrame() {
				return
			}
			continue
		}
		if bytes.HasPrefix(line, []byte(":")) {
			continue
		}
		if bytes.HasPrefix(line, []byte("event:")) {
			currentEvent = strings.TrimSpace(string(line[len("event:"):]))
			continue
		}
		if bytes.HasPrefix(line, []byte("data:")) {
			val := bytes.TrimSpace(line[len("data:"):])
			need := len(val)
			if hasFrameData {
				need++
			}
			if need > frameLimit-len(frameData) {
				frameData = nil
				hasFrameData = false
				_ = upResp.Body.Close()
				failStream("stream", "Upstream SSE event exceeded maximum size")
				return
			}
			if hasFrameData {
				frameData = append(frameData, '\n')
			}
			frameData = append(frameData, val...)
			hasFrameData = true
			continue
		}
		if bytes.HasPrefix(line, []byte("id:")) || bytes.HasPrefix(line, []byte("retry:")) {
			continue
		}
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 && (trimmed[0] == '{' || trimmed[0] == '[') {
			failStream("upstream", extractUpstreamErrorMessage(http.StatusBadGateway, trimmed))
			return
		}
	}

	if err := scanner.Err(); err != nil && ctx.Err() == nil {
		failStream("stream", err.Error())
		return
	}

	if hasFrameData {
		if processFrame() {
			return
		}
	}

	// Gemini streams never send [DONE], and some OpenAI-compatible ones close after finish_reason
	// without it; the translators finish their events on it.
	if !seenDone && (sdkTo == translator.FormatOpenAI || sdkTo == translator.FormatGemini) && ctx.Err() == nil {
		chunks := translator.TranslateStreamByFormatName(
			ctx, sdkTo, sdkFrom, model, origReq, translatedReq, framed([]byte("[DONE]")), &param,
		)
		for _, c := range chunks {
			if !emitChunk(c) {
				return
			}
		}
		if toolErr := extractToolInputError(param); toolErr != nil {
			failStream("stream", toolErr.Error())
			return
		}
	}

	if agentProtocol == "openai" && wroteAny && ctx.Err() == nil {
		if !emitChunk([]byte("[DONE]")) {
			return
		}
	}

	if !wroteAny && ctx.Err() == nil {
		failStream("stream", fmt.Sprintf("Upstream %s stream produced no convertible events", lease.UpstreamProtocol))
	}
}

func (s *bridgeServer) handleCountTokens(w http.ResponseWriter, r *http.Request, lease *Lease, pathProtocol, pathModel string) {
	rawBody, err := readLimitedBody(r.Body, maxRequestBodyBytes)
	if err != nil {
		writeProtocolError(w, pathProtocol, http.StatusBadRequest, "invalid_request_error", "Failed to read request body")
		return
	}
	if !json.Valid(rawBody) {
		writeProtocolError(w, pathProtocol, http.StatusBadRequest, "invalid_request_error", "Request payload is not valid JSON")
		return
	}

	sdkFrom, sdkTo, supported := resolveSDKFormats(pathProtocol, lease.UpstreamProtocol)
	model, _ := extractModelAndStream(rawBody)
	if pathProtocol == "gemini" {
		model = pathModel
	}

	// Forward count_tokens when the upstream protocol offers an equivalent endpoint; fall back to
	// a local estimate when the upstream does not support it (404 / 405 / 501 or Chat-only).
	if countURL, ok := upstreamCountTokensURL(lease.UpstreamURL, lease.UpstreamProtocol, model); ok && supported {
		payload := rawBody
		if sdkFrom != sdkTo {
			translated := translator.TranslateRequestByFormatName(sdkFrom, sdkTo, model, rawBody, false)
			if len(translated) > 0 && json.Valid(translated) {
				payload = stripJSONField(translated, "stream")
			}
		}
		if sdkTo == translator.FormatGemini {
			// Gemini's countTokens takes the contents, not the generation settings.
			for _, key := range []string{"tools", "toolConfig", "generationConfig", "safetySettings"} {
				payload = stripJSONField(payload, key)
			}
		}
		if client, err := s.transports.Client(s.store.EffectiveProxy(lease), lease.Headers); err == nil {
			if upReq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, countURL, bytes.NewReader(payload)); err == nil {
				upReq.Header.Set("Content-Type", "application/json")
				applyUpstreamAuthAndHeaders(upReq, lease)
				if upResp, err := client.Do(upReq); err == nil {
					body, readErr := io.ReadAll(io.LimitReader(upResp.Body, 1024*1024))
					_ = upResp.Body.Close()
					if readErr == nil && upResp.StatusCode >= 200 && upResp.StatusCode < 300 {
						if count, ok := extractTokenCount(body); ok {
							writeJSON(w, http.StatusOK, formatTokenCountResponse(r.Context(), sdkTo, sdkFrom, pathProtocol, count, body))
							return
						}
						if pathProtocol == lease.UpstreamProtocol {
							writeJSON(w, upResp.StatusCode, body)
							return
						}
					} else if readErr == nil && (upResp.StatusCode == http.StatusUnauthorized || upResp.StatusCode == http.StatusForbidden) {
						detail := redactSecrets(extractUpstreamErrorMessage(upResp.StatusCode, body), lease)
						writeProtocolError(w, pathProtocol, upResp.StatusCode, errorTypeForStatus(upResp.StatusCode), detail)
						return
					}
					// 404 / 405 / 501 or other unsupported responses fall through to local estimate.
				}
			}
		}
	}

	estimated := estimateInputTokens(rawBody)
	writeJSON(w, http.StatusOK, formatTokenCountResponse(r.Context(), sdkTo, sdkFrom, pathProtocol, estimated, nil))
}

func formatTokenCountResponse(ctx context.Context, sdkUpstream, sdkAgent translator.Format, agentProtocol string, count int64, rawUpstream []byte) []byte {
	if count < defaultCountEstimate {
		count = defaultCountEstimate
	}
	if translator.HasTokenCountTransformer(sdkUpstream, sdkAgent) {
		if out := translator.TranslateTokenCountByFormatName(ctx, sdkUpstream, sdkAgent, count, rawUpstream); len(out) > 0 && json.Valid(out) {
			return out
		}
	}
	if agentProtocol == "openai-response" {
		out, _ := json.Marshal(map[string]any{
			"object":       "response.input_tokens",
			"input_tokens": count,
		})
		return out
	}
	if agentProtocol == "gemini" {
		out, _ := json.Marshal(map[string]any{
			"totalTokens": count,
		})
		return out
	}
	out, _ := json.Marshal(map[string]any{
		"input_tokens": count,
	})
	return out
}

func extractTokenCount(body []byte) (int64, bool) {
	var parsed map[string]any
	if err := json.Unmarshal(body, &parsed); err != nil {
		return 0, false
	}
	for _, key := range []string{"input_tokens", "total_tokens", "totalTokens", "tokens"} {
		if v, ok := parsed[key]; ok {
			if f, ok := v.(float64); ok && f >= 0 {
				return int64(f), true
			}
		}
	}
	return 0, false
}

// estimateInputTokens gives a conservative local approximation when an upstream does not offer
// a count_tokens endpoint.
func estimateInputTokens(rawJSON []byte) int64 {
	var payload map[string]any
	if err := json.Unmarshal(rawJSON, &payload); err != nil {
		est := int64(math.Ceil(float64(len(rawJSON)) / 4.0))
		if est < defaultCountEstimate {
			return defaultCountEstimate
		}
		return est
	}
	var chars int64
	var walk func(v any)
	walk = func(v any) {
		switch x := v.(type) {
		case string:
			chars += int64(len(x))
		case []any:
			for _, item := range x {
				walk(item)
			}
		case map[string]any:
			for k, item := range x {
				// Skip raw base64 payloads so images do not blow up text heuristics; count a fixed budget instead.
				if k == "data" || k == "file_data" {
					if s, ok := item.(string); ok && len(s) > 256 {
						chars += 1024
						continue
					}
				}
				walk(item)
			}
		}
	}
	for _, field := range []string{"system", "instructions", "messages", "input", "tools", "systemInstruction", "contents"} {
		if val, ok := payload[field]; ok {
			walk(val)
		}
	}
	if chars == 0 {
		chars = int64(len(rawJSON))
	}
	est := int64(math.Ceil(float64(chars) / 3.5))
	if est < defaultCountEstimate {
		return defaultCountEstimate
	}
	return est
}

func extractModelAndStream(rawJSON []byte) (string, bool) {
	var meta struct {
		Model  string `json:"model"`
		Stream bool   `json:"stream"`
	}
	_ = json.Unmarshal(rawJSON, &meta)
	return meta.Model, meta.Stream
}

// wrapResponsesObjectIfNeeded wraps a bare OpenAI Responses JSON object into the
// response.completed / response.incomplete envelope expected by CLIProxyAPI's
// codex->claude non-stream translator.
func wrapResponsesObjectIfNeeded(rawJSON []byte) []byte {
	var meta struct {
		Type   string `json:"type"`
		Status string `json:"status"`
	}
	if err := json.Unmarshal(rawJSON, &meta); err != nil {
		return rawJSON
	}
	if meta.Type == "response.completed" || meta.Type == "response.incomplete" {
		return rawJSON
	}
	eventType := "response.completed"
	if meta.Status == "incomplete" {
		eventType = "response.incomplete"
	}
	wrapped, err := json.Marshal(struct {
		Type     string          `json:"type"`
		Response json.RawMessage `json:"response"`
	}{
		Type:     eventType,
		Response: json.RawMessage(rawJSON),
	})
	if err != nil {
		return rawJSON
	}
	return wrapped
}

func setJSONBoolField(rawJSON []byte, key string, value bool) []byte {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(rawJSON, &obj); err != nil {
		return rawJSON
	}
	if value {
		obj[key] = json.RawMessage("true")
	} else {
		obj[key] = json.RawMessage("false")
	}
	out, err := json.Marshal(obj)
	if err != nil {
		return rawJSON
	}
	return out
}

func stripJSONField(rawJSON []byte, key string) []byte {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(rawJSON, &obj); err != nil {
		return rawJSON
	}
	delete(obj, key)
	out, err := json.Marshal(obj)
	if err != nil {
		return rawJSON
	}
	return out
}

func readLimitedBody(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("request body exceeds %d bytes", limit)
	}
	return data, nil
}

func extractToolInputError(param any) error {
	if param == nil {
		return nil
	}
	if holder, ok := param.(interface{ ToolInputError() error }); ok {
		return holder.ToolInputError()
	}
	return nil
}

func isConversionRelatedHTTPStatus(status int) bool {
	return status == http.StatusBadRequest || status == http.StatusUnprocessableEntity
}

func errorTypeForStatus(status int) string {
	switch status {
	case http.StatusUnauthorized:
		return "authentication_error"
	case http.StatusForbidden:
		return "permission_error"
	case http.StatusNotFound:
		return "not_found_error"
	case http.StatusTooManyRequests:
		return "rate_limit_error"
	case http.StatusBadRequest, http.StatusUnprocessableEntity:
		return "invalid_request_error"
	default:
		return "api_error"
	}
}

func isStreamErrorJSON(payload []byte) bool {
	var envelope struct {
		Type  string          `json:"type"`
		Error json.RawMessage `json:"error"`
	}
	if err := json.Unmarshal(payload, &envelope); err != nil {
		return false
	}
	if envelope.Type == "error" || envelope.Type == "response.failed" {
		return true
	}
	return len(envelope.Error) > 0 && string(envelope.Error) != "null"
}

func extractUpstreamErrorMessage(status int, body []byte) string {
	trimmed := strings.TrimSpace(string(body))
	if trimmed == "" {
		return fmt.Sprintf("Upstream returned HTTP %d", status)
	}
	var parsed map[string]any
	if err := json.Unmarshal(body, &parsed); err == nil {
		if errObj, ok := parsed["error"].(map[string]any); ok {
			if msg, ok := errObj["message"].(string); ok && strings.TrimSpace(msg) != "" {
				return strings.TrimSpace(msg)
			}
		}
		if errStr, ok := parsed["error"].(string); ok && strings.TrimSpace(errStr) != "" {
			return strings.TrimSpace(errStr)
		}
		if msg, ok := parsed["message"].(string); ok && strings.TrimSpace(msg) != "" {
			return strings.TrimSpace(msg)
		}
	}
	if len(trimmed) > 500 {
		return trimmed[:500]
	}
	return trimmed
}

func redactSecrets(text string, lease *Lease) string {
	if lease == nil {
		return text
	}
	out := text
	if lease.APIKey != "" {
		out = strings.ReplaceAll(out, lease.APIKey, "[REDACTED]")
	}
	if lease.Token != "" {
		out = strings.ReplaceAll(out, lease.Token, "[REDACTED]")
	}
	return out
}

func writeJSON(w http.ResponseWriter, status int, body []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func writeProtocolError(w http.ResponseWriter, protocol string, status int, errType, message string) {
	var body []byte
	if protocol == "gemini" {
		body = geminiErrorBody(status, message)
	} else if protocol == "claude" {
		body, _ = json.Marshal(map[string]any{
			"type": "error",
			"error": map[string]any{
				"type":    errType,
				"message": message,
			},
		})
	} else {
		body, _ = json.Marshal(map[string]any{
			"error": map[string]any{
				"type":    errType,
				"message": message,
				"code":    errType,
			},
		})
	}
	writeJSON(w, status, body)
}

// geminiErrorBody is Google's error shape: {"error":{"code","message","status"}}.
func geminiErrorBody(status int, message string) []byte {
	body, _ := json.Marshal(map[string]any{
		"error": map[string]any{
			"code":    status,
			"message": message,
			"status":  geminiRPCStatus(status),
		},
	})
	return body
}

func geminiRPCStatus(status int) string {
	switch status {
	case http.StatusBadRequest, http.StatusUnprocessableEntity:
		return "INVALID_ARGUMENT"
	case http.StatusUnauthorized:
		return "UNAUTHENTICATED"
	case http.StatusForbidden:
		return "PERMISSION_DENIED"
	case http.StatusNotFound:
		return "NOT_FOUND"
	case http.StatusMethodNotAllowed:
		return "UNIMPLEMENTED"
	case http.StatusTooManyRequests:
		return "RESOURCE_EXHAUSTED"
	case http.StatusServiceUnavailable:
		return "UNAVAILABLE"
	case http.StatusGatewayTimeout:
		return "DEADLINE_EXCEEDED"
	default:
		return "INTERNAL"
	}
}

func hasSSEFieldPrefix(chunk []byte) bool {
	trimmed := bytes.TrimSpace(chunk)
	for _, prefix := range [][]byte{[]byte("data:"), []byte("event:"), []byte("id:"), []byte("retry:"), []byte(":")} {
		if bytes.HasPrefix(trimmed, prefix) {
			return true
		}
	}
	return false
}

func formatSSEErrorEvent(protocol, message string) []byte {
	if protocol == "gemini" {
		// Google's SDKs read an error in a stream as a bare JSON chunk, not as an SSE data line.
		return append(geminiErrorBody(http.StatusBadGateway, message), '\n', '\n')
	}
	if protocol == "claude" {
		payload, _ := json.Marshal(map[string]any{
			"type": "error",
			"error": map[string]any{
				"type":    "api_error",
				"message": message,
			},
		})
		return []byte(fmt.Sprintf("event: error\ndata: %s\n\n", payload))
	}
	payload, _ := json.Marshal(map[string]any{
		"type": "error",
		"error": map[string]any{
			"type":    "api_error",
			"message": message,
		},
	})
	return []byte(fmt.Sprintf("event: error\ndata: %s\n\n", payload))
}
