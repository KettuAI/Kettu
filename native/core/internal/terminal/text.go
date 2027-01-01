package terminal

import (
	"bytes"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/kettuai/kettu/native/core/internal/js"
)

// mostPlain is the longest text an agent reads at once, in the app's characters (UTF-16).
const mostPlain = 64 << 10

const escape = 0x1b

// units is the length of a text as the app counts it, in UTF-16, which is also how its windows
// acknowledge output.
func units[T string | []byte](s T) int {
	n := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c&0xc0 != 0x80 {
			n++
		}
		if c >= 0xf0 {
			n++
		}
	}
	return n
}

// lastUnits is the end of a text that is at most `most` long in UTF-16.
func lastUnits(s string, most int) string {
	if len(s) <= most {
		return s
	}
	for i := len(s); i > 0; {
		_, size := utf8.DecodeLastRuneInString(s[:i])
		if most -= 1 + size/4; most < 0 {
			return s[i:]
		}
		i -= size
	}
	return s
}

// firstUnits is the start of a text that is at most `most` long in UTF-16.
func firstUnits(s string, most int) string {
	if len(s) <= most {
		return s
	}
	for i := 0; i < len(s); {
		_, size := utf8.DecodeRuneInString(s[i:])
		if most -= 1 + size/4; most < 0 {
			return s[:i]
		}
		i += size
	}
	return s
}

// dropCommands removes the OSC sequences of a text, closed or not.
func dropCommands(s string) string {
	at := strings.Index(s, "\x1b]")
	if at < 0 {
		return s
	}
	out := make([]byte, 0, len(s))
	for at >= 0 {
		out = append(out, s[:at]...)
		i := at + 2
		for i < len(s) && s[i] != 0x07 && s[i] != escape {
			i++
		}
		if i < len(s) && s[i] == 0x07 {
			i++
		} else if strings.HasPrefix(s[i:], "\x1b\\") {
			i += 2
		}
		s = s[i:]
		at = strings.Index(s, "\x1b]")
	}
	return string(append(out, s...))
}

// controlEnd is where the CSI sequence after `ESC [` at `i` ends, or -1 when it is none.
func controlEnd[T string | []byte](s T, i int) int {
	for i < len(s) && s[i] >= '0' && s[i] <= '?' {
		i++
	}
	for i < len(s) && s[i] >= ' ' && s[i] <= '/' {
		i++
	}
	if i < len(s) && s[i] >= '@' && s[i] <= '~' {
		return i + 1
	}
	return -1
}

// dropSequences removes what `end` finds after each `ESC` and `lead`; `end` answers -1 for none.
func dropSequences(s string, end func(s string, i int) int) string {
	at := strings.IndexByte(s, escape)
	if at < 0 {
		return s
	}
	out := make([]byte, 0, len(s))
	from := 0
	for i := at; i < len(s); {
		if s[i] != escape {
			next := strings.IndexByte(s[i:], escape)
			if next < 0 {
				break
			}
			i += next
		}
		if to := end(s, i+1); to >= 0 {
			out = append(out, s[from:i]...)
			from, i = to, to
		} else {
			i++
		}
	}
	return string(append(out, s[from:]...))
}

func dropControls(s string) string {
	return dropSequences(s, func(s string, i int) int {
		if i < len(s) && s[i] == '[' {
			return controlEnd(s, i+1)
		}
		return -1
	})
}

func dropShifts(s string) string {
	return dropSequences(s, func(s string, i int) int {
		if i+1 < len(s) && s[i] == 'O' && s[i+1] >= ' ' && s[i+1] <= '~' {
			return i + 2
		}
		return -1
	})
}

func isEscapeEnd(c byte) bool { return c >= '@' && c <= '_' && c != '[' }

func dropEscapes(s string) string {
	return dropSequences(s, func(s string, i int) int {
		if i < len(s) && isEscapeEnd(s[i]) {
			return i + 1
		}
		return i
	})
}

func isControl(c byte) bool { return c < 0x20 && c != '\t' && c != '\n' || c == 0x7f }

// dropOthers removes the control characters left, but for tabs and line feeds.
func dropOthers(s string) string {
	for i := 0; i < len(s); i++ {
		if isControl(s[i]) {
			out := append(make([]byte, 0, len(s)), s[:i]...)
			for ; i < len(s); i++ {
				if !isControl(s[i]) {
					out = append(out, s[i])
				}
			}
			return string(out)
		}
	}
	return s
}

func trimEnd(s string) string { return strings.TrimRightFunc(s, js.IsSpace) }

// settle is a line as it ends up on screen: a carriage return starts it over, a backspace erases.
func settle(line string) string {
	line = line[strings.LastIndexByte(line, '\r')+1:]
	if strings.IndexByte(line, '\b') >= 0 {
		out := make([]byte, 0, len(line))
		for i := 0; i < len(line); i++ {
			if line[i] != '\b' {
				out = append(out, line[i])
			} else if len(out) > 0 {
				_, size := utf8.DecodeLastRune(out)
				out = out[:len(out)-size]
			}
		}
		line = string(out)
	}
	return trimEnd(dropOthers(line))
}

// plainTail is the last lines of a terminal's output as plain text.
func plainTail(raw string, lines int) string {
	text := strings.ReplaceAll(dropEscapes(dropControls(dropCommands(raw))), "\r\n", "\n")
	var kept []string // From the last one.
	for end := len(text); end >= 0 && len(kept) < lines; {
		at := strings.LastIndexByte(text[:end], '\n')
		line := settle(text[at+1 : end])
		if len(kept) > 0 || line != "" {
			kept = append(kept, line)
		}
		end = at
	}
	for len(kept) > 0 && kept[len(kept)-1] == "" {
		kept = kept[:len(kept)-1]
	}
	var out strings.Builder
	for i := len(kept) - 1; i >= 0; i-- {
		out.WriteString(kept[i])
		if i > 0 {
			out.WriteByte('\n')
		}
	}
	return lastUnits(out.String(), mostPlain)
}

// cursorLine is the line the cursor is on.
func cursorLine(tail string) string {
	return plainTail(tail[strings.LastIndexByte(tail, '\n')+1:], 1)
}

// lastLine is the line the cursor is on, else the last one with anything on it.
func lastLine(tail string) string {
	if line := cursorLine(tail); line != "" {
		return line
	}
	return plainTail(tail, 1)
}

// What xterm.js answers a program by itself: focus, cursor and mode reports, colors. None of it is
// typed by the user.
var report = regexp.MustCompile(`\x1b\[(?:[IO]|\??[0-9]+(?:;[0-9]+)*[Rn]|\??[0-9]+;[0-9]+\$y|[?>=][0-9;]*c|[1-9][0-9]*(?:;[0-9]+)*t)|\x1b\][0-9]+;[^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\`)

func withoutReports(data string) string {
	if strings.IndexByte(data, escape) < 0 {
		return data
	}
	return report.ReplaceAllString(data, "")
}

var schemeEnd = []byte("://")

// localURL is the last address on this computer with a port in a terminal's output, such as a dev
// server's, or "" for none. One on 0.0.0.0, every interface, opens as localhost.
func localURL(raw []byte) string {
	if !bytes.Contains(raw, schemeEnd) && bytes.IndexByte(raw, escape) < 0 {
		return ""
	}
	text := raw
	if bytes.IndexByte(raw, escape) >= 0 {
		text = []byte(dropSequences(string(raw), sequenceEnd))
	}
	found := ""
	for from := 0; ; {
		at := bytes.Index(text[from:], schemeEnd)
		if at < 0 {
			break
		}
		at += from
		start := urlStart(text, from, at)
		end := -1
		if start >= 0 {
			end = urlEnd(text, at+len(schemeEnd))
		}
		if end < 0 {
			from = at + len(schemeEnd)
			continue
		}
		found = string(text[start:end])
		from = end
	}
	if found == "" {
		return ""
	}
	found = trimURL(found)
	at := strings.Index(found, "://") + len("://")
	if strings.HasPrefix(found[at:], "0.0.0.0") {
		return found[:at] + "localhost" + found[at+len("0.0.0.0"):]
	}
	return found
}

// sequenceEnd is where a whole escape sequence after `ESC` ends, or -1.
func sequenceEnd(s string, i int) int {
	if i >= len(s) {
		return -1
	}
	switch c := s[i]; {
	case c == '[':
		return controlEnd(s, i+1)
	case c == ']':
		end := i + 1
		for end < len(s) && s[end] != 0x07 && s[end] != escape {
			end++
		}
		if end < len(s) && s[end] == 0x07 {
			return end + 1
		}
		if strings.HasPrefix(s[end:], "\x1b\\") {
			return end + 2
		}
		return i + 1 // `ESC ]` alone is a sequence too.
	case isEscapeEnd(c):
		return i + 1
	}
	return -1
}

// urlStart is where `http` or `https` before the `://` at `at` begins, or -1. What is before `from`
// belongs to the address found last.
func urlStart(text []byte, from, at int) int {
	for _, size := range []int{5, 4} {
		start := at - size
		if start < from || !bytes.EqualFold(text[start:at], []byte("https")[:size]) {
			continue
		}
		if start > 0 && isWord(text[start-1]) {
			continue
		}
		return start
	}
	return -1
}

func isWord(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c == '_'
}

func urlEnd(text []byte, i int) int {
	host := 0
	for _, name := range []string{"localhost", "127.0.0.1", "0.0.0.0", "[::1]"} {
		if len(text)-i >= len(name) && bytes.EqualFold(text[i:i+len(name)], []byte(name)) {
			host = len(name)
			break
		}
	}
	if i += host; host == 0 || i >= len(text) || text[i] != ':' {
		return -1
	}
	digits := 0
	for i++; i < len(text) && text[i] >= '0' && text[i] <= '9'; i++ {
		digits++
	}
	if digits == 0 || digits > 5 {
		return -1
	}
	if i >= len(text) || text[i] != '/' && text[i] != '?' && text[i] != '#' {
		return i
	}
	for i++; i < len(text); {
		r, size := utf8.DecodeRune(text[i:])
		if endsURL(r) {
			break
		}
		i += size
	}
	return i
}

// endsURL says whether a path stops at `r`: space, quotes, and the punctuation of CJK and
// typographic text, which people put right behind an address.
func endsURL(r rune) bool {
	switch {
	case r < 0x20, r == 0x7f, strings.ContainsRune("\"'<>`", r), js.IsSpace(r):
		return true
	case r < 0x2014:
		return false
	}
	for _, in := range [][2]rune{
		{0x2014, 0x2015}, {0x2018, 0x201f}, {0x2025, 0x2026}, {0x3001, 0x3003}, {0x3008, 0x3011},
		{0x3014, 0x301f}, {0xfe10, 0xfe19}, {0xfe30, 0xfe6b}, {0xff01, 0xff0f}, {0xff1a, 0xff20},
		{0xff3b, 0xff40}, {0xff5b, 0xff64},
	} {
		if r >= in[0] && r <= in[1] {
			return true
		}
	}
	return false
}

// trimURL drops the punctuation after an address, but not a closing bracket that pairs with one
// inside it.
func trimURL(url string) string {
	const trailing = `.,;:!?'")]}`
	if !strings.ContainsRune(trailing, rune(url[len(url)-1])) {
		return url
	}
	end := 0
	open := map[byte]int{}
	for i := 0; i < len(url); i++ {
		c := url[i]
		pair := map[byte]byte{')': '(', ']': '[', '}': '{'}[c]
		switch {
		case c == '(' || c == '[' || c == '{':
			open[c]++
		case pair != 0 && open[pair] > 0:
			open[pair]--
		case strings.IndexByte(trailing, c) >= 0:
			continue
		}
		end = i + 1
	}
	return url[:end]
}

func trim(s string) string { return strings.TrimFunc(s, js.IsSpace) }

// withoutControls removes every control character, tabs and line feeds too.
func withoutControls(s string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, s)
}
