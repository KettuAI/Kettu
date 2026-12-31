// Package readers lists the readers of the agents' logs.
package readers

import (
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/antigravity"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/claude"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/cline"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/codebuddy"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/codex"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/copilot"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/deepseek"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/devin"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/gemini"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/goose"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/grok"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/hermes"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/kimi"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/minimax"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/omp"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/opencode"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/pi"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/qoder"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/qwen"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/vibe"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/zcode"
)

// All makes a reader for each agent that keeps its own usage on disk.
func All() []logs.Reader {
	return []logs.Reader{
		claude.New("claude-code"),
		codex.New("codex"),
		opencode.New("opencode"),
		pi.New("pi"),
		omp.New("omp"),
		antigravity.New("antigravity"),
		gemini.New("gemini"),
		copilot.New("copilot"),
		codebuddy.New("codebuddy"),
		deepseek.New("deepseek"),
		kimi.New("kimi"),
		minimax.New("minimax"),
		grok.New("grok"),
		qoder.New("qoder"),
		qoder.New("qoder-cn"),
		zcode.New("zcode"),
		cline.New("cline"),
		qwen.New("qwen"),
		opencode.NewKilo("kilo"),
		goose.New("goose"),
		hermes.New("hermes"),
		vibe.New("mistral-vibe"),
		devin.New("devin"),
	}
}
