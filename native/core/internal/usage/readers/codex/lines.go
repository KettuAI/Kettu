package codex

import (
	"bytes"
	"strconv"

	"github.com/kettuai/kettu/native/core/internal/js"
)

// envelope is the plain fields ahead of a line's payload, the way Codex writes a line.
type envelope struct {
	kind string
	// event is the payload's own type, when it comes first in the payload.
	event     string
	timestamp string
}

const (
	headLength = 512
	payloadKey = `"payload":`
)

// readEnvelope reads a line's start; ok is false for any other layout, which is then searched in
// full.
func readEnvelope(line []byte) (e envelope, ok bool) {
	if len(line) == 0 || line[0] != '{' {
		return e, false
	}
	at := bytes.Index(line[1:min(len(line), headLength+len(payloadKey))], []byte(payloadKey))
	if at < 0 {
		return e, false
	}
	head := line[1 : at+1]
	if bytes.ContainsAny(head, "{[") {
		return e, false
	}
	if e.kind, ok = quoted(head, `"type":"`); !ok {
		return e, false
	}
	e.timestamp, _ = quoted(head, `"timestamp":"`)
	payload := line[at+1+len(payloadKey):]
	payload = payload[:min(len(payload), 64)]
	if rest, found := bytes.CutPrefix(payload, []byte(`{"type":"`)); found {
		if end := bytes.IndexAny(rest, `"\`); end >= 0 && rest[end] == '"' {
			e.event = string(rest[:end])
		}
	}
	return e, true
}

// quoted is the string after `key`, taken as it is written; one with an escape does not count.
func quoted(text []byte, key string) (string, bool) {
	for {
		at := bytes.Index(text, []byte(key))
		if at < 0 {
			return "", false
		}
		value := text[at+len(key):]
		if end := bytes.IndexAny(value, `"\`); end >= 0 && value[end] == '"' {
			return string(value[:end]), true
		}
		text = text[at+1:]
	}
}

var needed = [][]byte{
	[]byte(`"session_meta"`), []byte(`"turn_context"`), []byte(`"token_usage_record"`),
	[]byte(`"token_count"`), []byte(`"thread_settings_applied"`),
}

// wanted tells whether a line can matter, so that tool output and messages are never parsed.
func wanted(line []byte) bool {
	head, ok := readEnvelope(line)
	if ok && head.kind != "event_msg" {
		return head.kind == "session_meta" || head.kind == "turn_context" || head.kind == "token_usage_record"
	}
	if head.event != "" {
		return head.event == "token_count" || head.event == "thread_settings_applied"
	}
	for _, name := range needed {
		if bytes.Contains(line, name) {
			return true
		}
	}
	return false
}

// timeOf reads a time to the nanosecond: a fork's cutoff is compared exactly.
func timeOf(value js.Value) (ns int64, ok bool) {
	text, ok := value.String()
	if !ok {
		return 0, false
	}
	return parseTime(text)
}

func parseTime(text string) (ns int64, ok bool) {
	// `YYYY-MM-DDTHH:MM:SS`, a fraction, and an offset, all as RFC 3339 has them.
	if len(text) < 20 || (text[10] != 'T' && text[10] != 't' && text[10] != ' ') {
		return 0, false
	}
	rest, fraction := text[19:], int64(0)
	if rest[0] == '.' {
		end := 1
		for scale := int64(100_000_000); end < len(rest) && rest[end] >= '0' && rest[end] <= '9'; end++ {
			fraction += int64(rest[end]-'0') * scale
			scale /= 10
		}
		if end == 1 {
			return 0, false
		}
		rest = rest[end:]
	}
	isOffset := len(rest) == 6 && (rest[0] == '+' || rest[0] == '-') && rest[3] == ':'
	if rest != "Z" && rest != "z" && !isOffset {
		return 0, false
	}
	ms, ok := js.ParseDate(text[:10] + "T" + text[11:19] + rest)
	return ms*1_000_000 + fraction, ok
}

// tokens are the counts of a request or of a running total.
type tokens struct {
	// Input includes the cached part and the cache writes, as Codex counts it.
	Input      int64 `json:"input"`
	Cached     int64 `json:"cached"`
	CacheWrite int64 `json:"cacheWrite"`
	Output     int64 `json:"output"`
}

func cached(usage js.Object) js.Value {
	return usage.First("cached_input_tokens", "cache_read_input_tokens")
}

// readTokens reads a usage object; nil when it has none of the fields, as `{}` in old logs.
func readTokens(usage js.Object) *tokens {
	if !usage.First("input_tokens", "cached_input_tokens", "cache_read_input_tokens", "output_tokens",
		"reasoning_output_tokens", "total_tokens").Exists() {
		return nil
	}
	return &tokens{
		Input: usage["input_tokens"].Count(), Cached: cached(usage).Count(),
		CacheWrite: usage["cache_write_input_tokens"].Count(), Output: usage["output_tokens"].Count(),
	}
}

// signature is a token count's totals and last usage as one comparable text; empty without either.
func signature(info js.Object) string {
	total, last := info.Object("total_token_usage"), info.Object("last_token_usage")
	if total == nil && last == nil {
		return ""
	}
	return string(append(append(counters(total), '/'), counters(last)...))
}

func counters(usage js.Object) []byte {
	if usage == nil {
		return []byte{'-'}
	}
	var text []byte
	for i, value := range []js.Value{
		usage["input_tokens"], cached(usage), usage["output_tokens"],
		usage["reasoning_output_tokens"], usage["total_tokens"],
	} {
		if i > 0 {
			text = append(text, ',')
		}
		if n, ok := value.SafeInteger(); ok && n >= 0 {
			text = strconv.AppendInt(text, n, 10)
		}
	}
	return text
}

// counts tells whether an event counts as a request; cc-switch leaves cache writes out of this.
func (t tokens) counts() bool { return t.Input != 0 || t.Cached != 0 || t.Output != 0 }

// clamped keeps cache reads and writes to disjoint parts of the input.
func (t tokens) clamped() tokens {
	read := min(t.Cached, t.Input)
	return tokens{t.Input, read, min(t.CacheWrite, t.Input-read), t.Output}
}

// since is what was used after `before`, which may be nil.
func (t tokens) since(before *tokens) tokens {
	if before == nil {
		return t
	}
	return tokens{
		max(0, t.Input-before.Input), max(0, t.Cached-before.Cached),
		max(0, t.CacheWrite-before.CacheWrite), max(0, t.Output-before.Output),
	}
}

// highest is the larger count of each kind; `high` may be nil.
func (t tokens) highest(high *tokens) *tokens {
	if high == nil {
		return &t
	}
	return &tokens{
		max(high.Input, t.Input), max(high.Cached, t.Cached),
		max(high.CacheWrite, t.CacheWrite), max(high.Output, t.Output),
	}
}
