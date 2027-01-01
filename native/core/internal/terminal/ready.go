package terminal

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// Whether a shell waits for a command, so one typed for the user or an agent is never the answer to
// a question its startup files ask. A line editor (zsh, bash, fish) turns bracketed paste on at each
// prompt, and the terminal's echo and canonical input off; a question read by a startup file keeps
// one of the two on. Windows has no such modes, so there the line the cursor waits on is all there is.

const (
	// readyLimitMs is how long a shell may take before a prompt that is not recognized is taken for
	// one, and emptyLineLimitMs the same where the cursor is on an empty line, as while a profile
	// still loads.
	readyLimitMs     = 3_000
	emptyLineLimitMs = 15_000
)

type readiness int

const (
	// notReady: it still starts, or asks something.
	notReady readiness = iota
	// likelyReady: nothing says it does not wait for a command.
	likelyReady
	// atPrompt: it surely waits for one.
	atPrompt
)

const space = `[\s\v\p{Z}\x{feff}]`

var choice = regexp.MustCompile(`(?i)[\[(（]` + space + `*(?:y|yes|是)` + space + `*[/|,]` + space + `*(?:n|no|否)\b`)

func lastRune(s string) (r rune, before string) {
	if s == "" {
		return -1, ""
	}
	r, size := utf8.DecodeLastRuneInString(s)
	return r, s[:len(s)-size]
}

func looksLikePrompt(line string) bool {
	sign, before := lastRune(trimEnd(line))
	if sign == '%' { // Not a percentage, which progress ends with.
		if before != "" && before[len(before)-1] >= '0' && before[len(before)-1] <= '9' {
			return false
		}
	} else if sign < 0 || !strings.ContainsRune("$#>❯➜λ»›", sign) {
		return false
	}
	return !choice.MatchString(line)
}

func asksQuestion(line string) bool {
	sign, _ := lastRune(trimEnd(line))
	return sign >= 0 && strings.ContainsRune("?？:：", sign) || choice.MatchString(line)
}

// readsPlainly says whether a shell may read its commands without a line editor, in the modes a
// question has.
func readsPlainly(shell string) bool {
	switch shell {
	case "sh", "dash", "ash", "ksh", "mksh", "busybox":
		return true
	}
	return false
}

// shellState is what readiness goes by.
type shellState struct {
	shell string
	// paste: bracketed paste is on.
	paste bool
	// modes is nil where they cannot be read, as on Windows.
	modes *modes
	// busy: another program than the shell is in the foreground.
	busy bool
	tail string
	// held is the last line when the command was held back, and wasHeld says whether it ever was.
	held    string
	wasHeld bool
	// elapsed is how long the shell has had to come to its prompt, in ms.
	elapsed int64
}

func (s shellState) readiness() readiness {
	if s.paste {
		return atPrompt
	}
	cursor := cursorLine(s.tail)
	line := cursor
	if line == "" {
		line = plainTail(s.tail, 1)
	}
	if s.modes != nil {
		switch {
		case !s.modes.echo && !s.modes.canonical:
			if !choice.MatchString(line) && (!s.busy || looksLikePrompt(line)) {
				return atPrompt
			}
		case s.modes.echo && s.modes.canonical && readsPlainly(s.shell):
			if !s.busy && looksLikePrompt(cursor) {
				return atPrompt
			}
		}
		return notReady
	}
	switch {
	case asksQuestion(line):
		return notReady
	case looksLikePrompt(line):
		return likelyReady
	case s.wasHeld && s.held != "" && strings.HasPrefix(line, s.held):
		return notReady // The user may still be typing their answer behind the question.
	}
	limit := int64(emptyLineLimitMs)
	if cursor != "" {
		limit = readyLimitMs
	}
	if s.elapsed >= limit {
		return likelyReady
	}
	return notReady
}
