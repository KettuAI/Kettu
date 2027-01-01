package logs

import (
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
)

var efforts = map[string]bool{
	"minimal": true, "low": true, "medium": true, "high": true, "xhigh": true, "x-high": true,
	"extra-high": true, "max": true, "persistent": true, "none": true, "off": true,
}

// suffixes are the efforts and routes a model's name may end with.
var suffixes = []string{
	"extra-high", "x-high", "minimal", "low", "medium", "high", "xhigh", "max", "persistent",
	"thinking", "tiered", "none", "off",
}

func isSuffix(text string) bool {
	for _, suffix := range suffixes {
		if text == suffix {
			return true
		}
	}
	return false
}

// NormalizeModel gives one name per model across agents: lower-cased, without a provider prefix
// (`openai/`), a reasoning effort (`/high`, `(persistent)`), a context tag (`[1m]`) or a date suffix
// (`-20250929`, `-2026-03-05`), and with aliases merged.
func NormalizeModel(name string) string {
	model := js.Lower(js.Trim(name))
	for range 3 {
		next := js.Trim(withoutTag(model))
		if next == model {
			break
		}
		model = next
	}
	var parts []string
	for part := range strings.SplitSeq(model, "/") {
		if part != "" {
			parts = append(parts, part)
		}
	}
	if len(parts) > 1 && efforts[parts[len(parts)-1]] {
		parts = parts[:len(parts)-1]
	}
	if len(parts) == 0 {
		return ""
	}
	return CanonicalModel(withoutLongDate(withoutShortDate(parts[len(parts)-1])))
}

// ModelOf is NormalizeModel of a name that may be missing.
func ModelOf(name *string) string {
	if name == nil {
		return ""
	}
	return NormalizeModel(*name)
}

// CanonicalModel is the one name a stored model counts under, for rows written before its aliases
// were merged. `gemini-4-helium` is the name some agents log for `gemini-helium`, the one the price
// list has. Only effort and routing suffixes may follow, so a model with an entry of its own, such
// as `gemini-4-helium-eap`, keeps its name.
func CanonicalModel(model string) string {
	rest, ok := strings.CutPrefix(model, "gemini-4-helium")
	if !ok || !onlySuffixes(rest) {
		return model
	}
	return "gemini-helium" + rest
}

func onlySuffixes(text string) bool {
	if text == "" {
		return true
	}
	if text[0] != '-' && text[0] != ':' {
		return false
	}
	for _, suffix := range suffixes {
		if rest, ok := strings.CutPrefix(text[1:], suffix); ok && onlySuffixes(rest) {
			return true
		}
	}
	return false
}

// withoutTag takes off one trailing `[…]`, whatever it holds, or `(…)` with an effort or a route.
func withoutTag(model string) string {
	if inner, ok := strings.CutSuffix(model, "]"); ok {
		// The first `[` after the last `]` before the end: the tag itself holds no `]`.
		from := strings.LastIndexByte(inner, ']') + 1
		if open := strings.IndexByte(inner[from:], '['); open >= 0 {
			return model[:from+open]
		}
	}
	if inner, ok := strings.CutSuffix(model, ")"); ok {
		if open := strings.LastIndexByte(inner, '('); open >= 0 && isSuffix(inner[open+1:]) {
			return model[:open]
		}
	}
	return model
}

func digits(text string) bool {
	for i := range len(text) {
		if text[i] < '0' || text[i] > '9' {
			return false
		}
	}
	return text != ""
}

func withoutShortDate(model string) string {
	if n := len(model) - 9; n >= 0 && model[n] == '-' && digits(model[n+1:]) {
		return model[:n]
	}
	return model
}

func withoutLongDate(model string) string {
	n := len(model) - 11
	if n < 0 || model[n] != '-' || model[n+5] != '-' || model[n+8] != '-' {
		return model
	}
	if digits(model[n+1:n+5]) && digits(model[n+6:n+8]) && digits(model[n+9:]) {
		return model[:n]
	}
	return model
}
