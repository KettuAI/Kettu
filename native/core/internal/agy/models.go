// Package agy decodes what Antigravity keeps of a conversation's steps and names its models, for
// which its logs hold numbers and placeholders. It keeps the same lists as
// src/agent-host/acp/agy-proto.ts.
package agy

import (
	"regexp"
	"strconv"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
)

// KnownEnums names the numbers of older models.
var KnownEnums = map[uint32]string{
	246: "gemini-2.5-pro",
	281: "claude-4-sonnet",
	282: "claude-4-sonnet-thinking",
	290: "claude-4-opus",
	291: "claude-4-opus-thinking",
	312: "gemini-2.5-flash",
	313: "gemini-2.5-flash-thinking",
	330: "gemini-2.5-flash-lite",
	333: "claude-sonnet-4-5",
	334: "claude-sonnet-4-5-thinking",
	340: "claude-haiku-4-5",
	341: "claude-haiku-4-5-thinking",
	342: "gpt-oss-120b-medium",
}

// placeholders names the models a placeholder stands for, for when no response names its own.
var placeholders = map[string]string{
	"MODEL_PLACEHOLDER_M532":                 "gemini-4-neon",
	"MODEL_PLACEHOLDER_M534":                 "gemini-4-neon",
	"MODEL_PLACEHOLDER_M535":                 "gemini-4-neon",
	"MODEL_PLACEHOLDER_M537":                 "gemini-4-neon",
	"MODEL_PLACEHOLDER_M525":                 "gemini-4-hydrogen",
	"MODEL_PLACEHOLDER_M528":                 "gemini-4-hydrogen",
	"MODEL_PLACEHOLDER_M530":                 "gemini-4-hydrogen",
	"MODEL_PLACEHOLDER_M427":                 "gemini-4-carbon",
	"MODEL_PLACEHOLDER_M417":                 "gemini-4-argon",
	"MODEL_PLACEHOLDER_M418":                 "gemini-4-argon",
	"MODEL_PLACEHOLDER_M419":                 "gemini-4-argon",
	"MODEL_PLACEHOLDER_M681":                 "gemini-4-argon",
	"MODEL_PLACEHOLDER_M318":                 "gemini-3.8-flash",
	"MODEL_PLACEHOLDER_M320":                 "gemini-3.8-flash",
	"MODEL_PLACEHOLDER_M322":                 "gemini-3.8-flash",
	"MODEL_PLACEHOLDER_M406":                 "claude-opus-5-5-max",
	"MODEL_PLACEHOLDER_M402":                 "claude-opus-5-5-high",
	"MODEL_PLACEHOLDER_M401":                 "claude-opus-5-5-medium",
	"MODEL_PLACEHOLDER_M400":                 "claude-opus-5-5-low",
	"MODEL_PLACEHOLDER_M368":                 "claude-opus-5-5",
	"MODEL_PLACEHOLDER_M407":                 "claude-sonnet-5-5-max",
	"MODEL_PLACEHOLDER_M405":                 "claude-sonnet-5-5-high",
	"MODEL_PLACEHOLDER_M404":                 "claude-sonnet-5-5-medium",
	"MODEL_PLACEHOLDER_M403":                 "claude-sonnet-5-5-low",
	"MODEL_PLACEHOLDER_M26":                  "claude-opus-4-6-thinking",
	"MODEL_PLACEHOLDER_M35":                  "claude-sonnet-4-6",
	"MODEL_PLACEHOLDER_M12":                  "claude-opus-4-5-thinking",
	"MODEL_PLACEHOLDER_M11":                  "claude-opus-4-5",
	"MODEL_PLACEHOLDER_M37":                  "gemini-3.1-pro",
	"MODEL_PLACEHOLDER_M36":                  "gemini-3.1-pro",
	"MODEL_PLACEHOLDER_M50":                  "gemini-3.1-flash-lite",
	"MODEL_PLACEHOLDER_M47":                  "gemini-3-flash",
	"MODEL_PLACEHOLDER_M18":                  "gemini-3-flash",
	"MODEL_GOOGLE_GEMINI_2_5_PRO":            "gemini-2.5-pro",
	"MODEL_GOOGLE_GEMINI_2_5_FLASH":          "gemini-2.5-flash",
	"MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING": "gemini-2.5-flash",
	"MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE":     "gemini-2.5-flash-lite",
	"MODEL_OPENAI_GPT_OSS_120B_MEDIUM":       "gpt-oss-120b-medium",
}

var (
	placeholder = regexp.MustCompile(`^(?i:model_placeholder_[a-z0-9_]+)$`)
	rawEnum     = regexp.MustCompile(`^MODEL_[A-Z0-9_]+$`)
	inBrackets  = regexp.MustCompile(`[\s\x{feff}\x{a0}]*\([^)]*\)[\s\x{feff}\x{a0}]*$`)
	notInSlug   = regexp.MustCompile(`[^a-z0-9.]+`)
)

var noModel = map[string]bool{
	"none": true, "null": true, "undefined": true, "unspecified": true, "model_unspecified": true,
}

// IsPlaceholder tells whether a model's name is a placeholder that nothing resolved.
func IsPlaceholder(model string) bool { return placeholder.MatchString(js.Trim(model)) }

// ResponseModel is a model's own name, or empty for a placeholder, a raw enum or no model.
func ResponseModel(model string) string {
	name := clean(model)
	if IsPlaceholder(name) || rawEnum.MatchString(name) {
		return ""
	}
	return name
}

func clean(model string) string {
	name := js.Trim(model)
	if noModel[js.Lower(name)] {
		return ""
	}
	return name
}

// Names is what a log gives to tell a model by; a missing one is empty.
type Names struct {
	Response, Model, ExtraEnum, Display string
	// Placeholders are the ones the log itself resolved, by upper-case name.
	Placeholders map[string]string
}

// Resolve finds a model's name from what the log gives; empty when it gives nothing.
func Resolve(names Names) string {
	if own := ResponseModel(names.Response); own != "" {
		return own
	}
	candidates := []string{clean(names.Model), clean(names.ExtraEnum), clean(names.Response)}
	for _, name := range candidates {
		if name == "" {
			continue
		}
		upper := strings.ToUpper(name)
		if own := names.Placeholders[upper]; own != "" && !IsPlaceholder(own) {
			return own
		}
		if known := placeholders[upper]; known != "" {
			return known
		}
		if !IsPlaceholder(name) && !strings.HasPrefix(upper, "MODEL_") {
			return name
		}
	}
	// A slug of the shown name, such as "Gemini 4 Neon (XHigh)".
	if shown := js.Trim(inBrackets.ReplaceAllString(clean(names.Display), "")); shown != "" {
		return strings.Trim(notInSlug.ReplaceAllString(js.Lower(shown), "-"), "-")
	}
	for _, name := range candidates {
		if name != "" {
			return name
		}
	}
	return ""
}

// EnumName is the model of a number in a log: a known one's name, else its placeholder's.
func EnumName(number uint32) string {
	if number == 0 {
		return ""
	}
	if name := KnownEnums[number]; name != "" {
		return name
	}
	if number >= 1000 {
		number -= 1000
	}
	key := "MODEL_PLACEHOLDER_M" + strconv.FormatUint(uint64(number), 10)
	if name := placeholders[key]; name != "" {
		return name
	}
	return key
}
