package terminal

import (
	"strings"
	"unicode/utf8"

	"github.com/kettuai/kettu/native/core/internal/js"
)

const (
	pasteStart = "\x1b[200~"
	pasteEnd   = "\x1b[201~"
	// mostTyped is the longest line whose text is known.
	mostTyped = 4096
)

// continues says whether a shell may wait for more lines after Enter behind `line`: any shell, so
// it goes by every character, last operator or keyword that opens something in one of them.
func continues(line string) bool {
	line = trim(line)
	if line == "" {
		return false
	}
	if strings.ContainsAny(line, "'\"`\\()[]{}<>") || strings.IndexByte("|&^;", line[len(line)-1]) >= 0 {
		return true
	}
	words := strings.FieldsFuncSeq(line, func(r rune) bool {
		return r == ';' || r == '|' || r == '&' || js.IsSpace(r)
	})
	for word := range words {
		switch word {
		case "if", "then", "elif", "else", "for", "while", "until", "case", "select", "do", "function",
			"begin", "switch", "try", "catch", "finally":
			return true
		}
	}
	return false
}

// recovery is what would prove that an uncertain line is gone once Enter was pressed behind it.
type recovery int

const (
	noRecovery recovery = iota
	// awaiting: a program has to start, or a new prompt to come.
	awaiting
	// running: the program it started has to end.
	running
)

// busyKeys is what becomes of the keys typed while a program runs.
type busyKeys int

const (
	noKeys   busyKeys = iota
	consumed          // The program reads them itself.
	pending           // Not known yet.
	ahead             // They wait for the shell.
)

type keyMode int

const (
	unknownMode keyMode = iota
	rawMode
	lineMode
)

// lineInput says whether text that was not submitted may sit on a terminal's command line, so that
// an agent's command is never added behind what the user typed. Whenever it cannot be certain the
// line is empty, as after editing keys, a paste or a shell's continued lines, the line counts as
// used. Enter on an uncertain line makes it certain again only with proof that the shell is back at
// a clean prompt: its mark for one, or a program that ran and ended with nothing typed meanwhile.
// Keys a running program reads itself (a full screen, or canonical input off) are that program's, and
// the line is then what it was before.
type lineInput struct {
	used    bool
	pasting bool
	// carry is the start of a paste's mark whose rest may still come.
	carry string
	// line is all that is on the line, unless it is `unsure`.
	line     []byte
	length   int // In the app's characters.
	unsure   bool
	recovery recovery

	busy    bool
	program string
	mode    keyMode
	keys    busyKeys
	before  bool // used, before the program started.
}

func (l *lineInput) hasText() bool { return l.used || l.pasting }

// asks says whether the running program got keys and it is not known yet who reads them.
func (l *lineInput) asks() bool { return l.busy && l.keys == pending && l.mode == unknownMode }

// dirty marks the line as used, its text unknown.
func (l *lineInput) dirty() {
	l.used, l.unsure, l.line, l.length, l.recovery = true, true, nil, 0, noRecovery
}

func (l *lineInput) clean() {
	l.used, l.unsure, l.line, l.length, l.recovery = false, false, nil, 0, noRecovery
}

// prompted: the shell marked a new prompt.
func (l *lineInput) prompted() {
	if !l.pasting && l.recovery != noRecovery {
		l.clean()
	}
}

// started: a program runs in the foreground, maybe another one than before.
func (l *lineInput) started(program string) {
	if l.busy {
		if program != l.program {
			l.program, l.mode = program, unknownMode
		}
		return
	}
	if l.recovery == awaiting {
		l.recovery = running
	}
	l.idle()
	l.busy, l.program, l.before = true, program, l.used && l.recovery != running
}

// idle forgets the program that ran.
func (l *lineInput) idle() {
	l.busy, l.program, l.mode, l.keys, l.before = false, "", unknownMode, noKeys, false
}

// ended: the program is gone and the shell is in the foreground again.
func (l *lineInput) ended() {
	was, keys, before := l.busy, l.keys, l.before
	if l.pasting || was {
		l.idle()
	}
	switch {
	case l.pasting:
	case was && keys == consumed && before:
		l.dirty()
	case was && keys == consumed, (!was || keys == noKeys) && l.recovery == running:
		l.clean()
	}
}

// learned: the running program reads its keys itself, or it does not.
func (l *lineInput) learned(raw bool) {
	if !l.busy {
		return
	}
	mode, keys := lineMode, ahead
	if raw {
		mode, keys = rawMode, consumed
	}
	l.mode = mode
	if l.keys == pending {
		l.keys = keys
	}
}

func (l *lineInput) key(fullScreen bool) {
	switch {
	case !l.busy || l.keys == ahead:
	case fullScreen || l.mode == rawMode:
		if l.keys == noKeys {
			l.keys = consumed
		}
	case l.mode == lineMode:
		l.keys = ahead
	default:
		l.keys = pending
	}
}

// typed takes what is written to the terminal. What its screen answers by itself is no key.
func (l *lineInput) typed(data string, fullScreen, password, busy bool) {
	if !l.pasting {
		data = withoutReports(data)
	}
	if data == "" {
		return
	}
	text := l.carry + data
	l.carry = ""
	toProgram := l.busy && busy
	dirty := func() {
		l.dirty()
		if toProgram {
			l.key(fullScreen)
		}
	}
	escaped := false // The last key was Escape alone.
	for i := 0; i < len(text); {
		rest := text[i:]
		bare := escaped
		escaped = false
		if text[i] == escape {
			if start := strings.HasPrefix(rest, pasteStart); start || strings.HasPrefix(rest, pasteEnd) {
				l.pasting = start
				dirty()
				i += len(pasteStart)
				continue
			}
			if strings.HasPrefix(pasteStart, rest) || strings.HasPrefix(pasteEnd, rest) {
				dirty() // The Escape key, or the start of a mark: the rest then comes next.
				l.carry = rest
				return
			}
		}
		if l.pasting {
			dirty()
			next := strings.IndexByte(rest[1:], escape)
			if next < 0 {
				return
			}
			i += 1 + next
			continue
		}
		switch c := text[i]; {
		case c == 0x03 && fullScreen:
			dirty()
		case c == 0x03:
			l.clean()
			if toProgram {
				l.before, l.keys = false, noKeys
			}
		case c == '\r' || c == '\n':
			l.enter(fullScreen, password, busy, bare, toProgram)
		case c == escape:
			dirty()
			next := keyEnd(text, i)
			escaped = next == i+1
			i = next
			continue
		case c < 0x20 || c == 0x7f:
			dirty()
		default:
			_, size := utf8.DecodeRuneInString(rest)
			l.used, l.recovery = true, noRecovery
			if toProgram {
				l.key(fullScreen)
			}
			if l.length += 1 + size/4; l.length > mostTyped {
				l.unsure, l.line = true, nil
			}
			if !l.unsure {
				l.line = append(l.line, rest[:size]...)
			}
			i += size
			continue
		}
		i++
	}
}

func (l *lineInput) enter(fullScreen, password, busy, escaped, toProgram bool) {
	switch {
	case password:
		l.clean()
		if toProgram {
			l.keys = noKeys
		}
	case toProgram:
		l.dirty()
		l.key(fullScreen)
	case !l.used, !l.unsure && !continues(string(l.line)):
		l.clean()
	default:
		l.dirty()
		if !escaped && !fullScreen && !busy { // Escape and Enter add a line without submitting.
			l.recovery = awaiting
		}
	}
}

// keyEnd is where the key that begins with the escape character at `start` ends.
func keyEnd(text string, start int) int {
	if start+1 >= len(text) {
		return start + 1
	}
	switch text[start+1] {
	case '[':
		for i := start + 2; i < len(text); i++ {
			if c := text[i]; c >= 0x40 && c <= 0x7e {
				return i + 1
			} else if c < 0x20 || c > 0x3f {
				return start + 1
			}
		}
		return len(text)
	case 'O':
		if start+2 < len(text) && text[start+2] >= 0x40 && text[start+2] <= 0x7e {
			return start + 3
		}
	}
	return start + 1
}
