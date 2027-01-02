package terminal

import (
	"bytes"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/kettuai/kettu/native/core/internal/js"
)

// modes are a terminal's echo and canonical input flags. Programs that read a password turn the echo
// off and keep canonical input on, while full-screen programs and a shell's line editor turn both
// off. Windows has no such flags, so there the prompt's own words are all there is to go by.
type modes struct{ echo, canonical bool }

func (m modes) readsPassword() bool { return !m.echo && m.canonical }

var passwordPrompt = regexp.MustCompile(`(?i)(?:\b(?:password|passphrase|pass phrase)\b|密码|口令)[^\n]{0,80}[:：]$`)

// asksPassword says whether the line the cursor waits on reads as a password prompt.
func asksPassword(line string) bool {
	line = trimEnd(line)
	return endsWithColon(line) && namesPassword(line) && passwordPrompt.MatchString(line)
}

func endsWithColon(line string) bool {
	return strings.HasSuffix(line, ":") || strings.HasSuffix(line, "：")
}

// namesPassword is a quick look at a line before the slow one.
func namesPassword(line string) bool {
	for i := 0; i+3 < len(line); i++ {
		switch line[i] {
		case 'p', 'P':
			if strings.EqualFold(line[i:i+4], "pass") {
				return true
			}
		case 0xe5: // The first byte of both words.
			if strings.HasPrefix(line[i:], "密码") || strings.HasPrefix(line[i:], "口令") {
				return true
			}
		}
	}
	return false
}

const (
	// graceMs is how long after the user hands a terminal back, or sends a line, a late echo of
	// their keys is still looked for.
	graceMs        = 5_000
	mostSecrets    = 64
	shortestHidden = 4
	mostPrefix     = 256
	redacted       = "[redacted]"
	// mostStaged is the longest line held back while echoes are looked for.
	mostStaged = 64 << 10
	// omitted ends a command sequence the output before it left open, and takes the place of the
	// line's start.
	omitted = "\x1b\\\r[this line is too long and was left out]"
)

var (
	promptWithMore = regexp.MustCompile(`(?i)^([^"\n]{0,120}?(?:\b(?:password|passphrase|pass phrase|passcode)\b|密码|口令)[^:"\n]{0,80}[:：])[ \t]*([^\s\v\p{Z}\x{feff}].*)$`)
	// How shells name a command they do not know, which is a password typed a moment too late.
	shellErrors = []*regexp.Regexp{
		regexp.MustCompile(`(?i)^((?:-[a-z]+|[a-z]+sh|zsh|bash|dash|ash|ksh|fish|csh|tcsh):\s*(?:[0-9]+:\s*)?command not found:\s*)(.+)$`),
		regexp.MustCompile(`(?i)^((?:-[a-z]+|[a-z]+sh|zsh|bash|dash|ash|ksh|fish|csh|tcsh):\s*(?:[0-9]+:\s*)?)(.+?)(:\s*(?:command not found|not found|No such file or directory|permission denied))$`),
		regexp.MustCompile(`(?i)^(fish:\s*Unknown command:\s*)(.+)$`),
		regexp.MustCompile(`(?i)^()(.*?)(:\s*command not found)$`),
		regexp.MustCompile(`(?i)^(The term ')(.+?)(' is not recognized.*)$`),
	}
	shellErrorWords = []string{"not found", "no such file", "permission denied", "unknown command", "not recognized"}
)

// guard keeps what the user types while they hold an agent's terminal, or at a password prompt, out
// of what the agent reads, however the terminal or the shell echoes it. It is kept in memory only.
type guard struct {
	takeover   bool
	password   bool
	graceUntil int64
	linePrefix string
	staged     strings.Builder
	// omitting: the line went over the limit, so nothing more of it is staged or passed on.
	omitting bool
	// omittedStaged: that line would still be staged, were there no limit.
	omittedStaged bool
	// open is the escape sequence the output so far leaves open.
	open string
	// current is the line being typed as the user edits it, typed all of it, and edits what it was
	// before each deletion.
	current, typed string
	edits          []string
	// exact inputs are looked for where an echo would be, hidden ones, which are longer, anywhere.
	// Both keep the latest, oldest first.
	exact, hidden []string
}

func (g *guard) begin(now int64) {
	g.takeover = true
	g.extend(now)
}

func (g *guard) extend(now int64) { g.graceUntil = max(g.graceUntil, now+graceMs) }

func (g *guard) end(now int64) {
	if !g.takeover {
		return
	}
	g.commit(now)
	g.takeover = false
	g.extend(now)
}

// record takes the user's keys.
func (g *guard) record(data string, takeover, password bool, now int64) {
	if !takeover && !password {
		return
	}
	g.takeover = g.takeover || takeover
	g.password = g.password || password
	data = strings.NewReplacer("\x1b[200~", "", "\x1b[201~", "").Replace(data)
	data = dropEscapes(dropShifts(dropControls(dropCommands(data))))
	from := 0
	keep := func(to int) {
		if to > from {
			g.current += data[from:to]
			g.typed += data[from:to]
			g.extend(now)
		}
	}
	for i := 0; i < len(data); i++ {
		c := data[i]
		if c >= 0x20 && c != 0x7f || c == '\t' {
			continue
		}
		keep(i)
		from = i + 1
		switch c {
		case '\r', '\n', 0x03, 0x04:
			g.commit(now)
			g.password = false
			g.extend(now)
		case 0x7f, '\b', 0x15, 0x17:
			if g.current != "" {
				g.edits = append(g.edits, g.current)
			}
			switch c {
			case 0x15:
				g.current = ""
			case 0x17:
				rest := trimEnd(g.current)
				g.current = g.current[:strings.LastIndexFunc(rest, js.IsSpace)+1]
				if g.current != "" { // The space itself stays, however many bytes it has.
					_, size := utf8.DecodeRuneInString(rest[len(g.current)-1:])
					g.current = rest[:len(g.current)-1+size]
				}
			default:
				_, size := utf8.DecodeLastRuneInString(g.current)
				g.current = g.current[:len(g.current)-size]
			}
			g.extend(now)
		}
	}
	keep(len(data))
}

func (g *guard) inWindow(now int64) bool {
	return g.takeover || g.password || now <= g.graceUntil
}

func (g *guard) hasSecrets() bool {
	return len(g.exact) > 0 || len(g.hidden) > 0 || g.current != "" || g.typed != "" || len(g.edits) > 0
}

// filter is the part of new output the agent may see. It is `chunk` itself when that is all of it.
func (g *guard) filter(chunk []byte, now int64) []byte {
	if len(chunk) == 0 {
		return nil
	}
	in := g.inWindow(now)
	if !in && !g.omitting && !g.hasSecrets() && g.staged.Len() == 0 && !g.omittedStaged {
		g.pass(chunk)
		return chunk
	}
	return []byte(g.filterLines(string(chunk), now, in))
}

// pass follows output that goes to the agent as it is, looking only at what its end depends on.
func (g *guard) pass(text []byte) {
	if at := bytes.LastIndexByte(text, escape); at >= 0 {
		g.open = openSequence("", string(text[at:]))
	} else if g.open != "" {
		g.open = openSequence(g.open, string(text))
	}
	line := string(text[bytes.LastIndexByte(text, '\n')+1:])
	if len(line) == len(text) {
		line = g.linePrefix + line
	}
	g.linePrefix = lastUnits(settled(line), mostPrefix)
}

func (g *guard) filterLines(chunk string, now int64, in bool) string {
	protecting := in || g.hasSecrets() || g.staged.Len() > 0 || g.omittedStaged
	var out strings.Builder
	if g.omitting {
		at := strings.IndexByte(chunk, '\n')
		if at < 0 {
			g.open = openSequence(g.open, chunk)
			g.omittedStaged = in
			return ""
		}
		out.WriteString(g.endOmitted(chunk[:at+1]))
		chunk = chunk[at+1:]
	}
	if !protecting {
		g.pass([]byte(chunk))
		out.WriteString(chunk)
		return out.String()
	}
	for {
		at := strings.IndexByte(chunk, '\n')
		if at < 0 {
			break
		}
		segment := chunk[:at+1]
		chunk = chunk[at+1:]
		if g.tooLong(segment[:at], in) {
			out.WriteString(g.omit())
			out.WriteString(g.endOmitted(segment))
			continue
		}
		g.open = openSequence(g.open, segment)
		line := segment
		if g.staged.Len() > 0 {
			line = g.staged.String() + segment
			g.staged.Reset()
		}
		ending := "\n"
		if strings.HasSuffix(line, "\r\n") {
			ending = "\r\n"
		}
		out.WriteString(g.scrubLine(line[:len(line)-len(ending)], ending, in))
	}
	g.open = openSequence(g.open, chunk)
	if g.tooLong(chunk, in) {
		g.omittedStaged = in
		out.WriteString(g.omit())
		return out.String()
	}
	g.staged.WriteString(chunk)
	if g.staged.Len() > 0 && !in {
		line := g.staged.String()
		g.staged.Reset()
		out.WriteString(g.scrubPart(line, in, true))
	}
	return out.String()
}

// tooLong says whether the staged line gets too long with `added`, which has no line feed. Outside
// the window nothing more is staged, so only a line that already is counts. A carriage return at
// the end may belong to the line's ending and does not count.
func (g *guard) tooLong(added string, in bool) bool {
	if !in && g.staged.Len() == 0 || g.staged.Len()+len(added) <= mostStaged {
		return false
	}
	length := units(g.staged.String()) + units(added)
	if length <= mostStaged {
		return false
	}
	last := added
	if last == "" {
		last = g.staged.String()
	}
	return length > mostStaged+1 || !strings.HasSuffix(last, "\r")
}

// omit drops the current line, its staged part too, up to its line feed; it gives what stands in.
func (g *guard) omit() string {
	g.staged.Reset()
	g.linePrefix = ""
	g.omitting = true
	return omitted
}

// endOmitted ends the dropped line, whose last part is `segment`.
func (g *guard) endOmitted(segment string) string {
	g.open = openSequence(g.open, segment)
	g.omitting = false
	g.omittedStaged = false
	if g.open == "\x1b]" { // A command that goes on in the next lines stays one, so its text is not shown.
		return "\x1b]\n"
	}
	return "\n"
}

// openSequence is the escape sequence still open after `text`: a command, which can run over several
// lines, or an escape character that may start one. `open` is the one open before.
func openSequence(open, text string) string {
	if text == "" {
		return open
	}
	at := strings.LastIndexByte(text, escape)
	tail := text[max(at, 0):]
	if tail == "\x1b" {
		return tail
	}
	command := strings.HasPrefix(tail, "\x1b]")
	if at < 0 {
		command = open == "\x1b]" || open == "\x1b" && text[0] == ']'
	}
	if command && strings.IndexByte(tail, 0x07) < 0 {
		return "\x1b]"
	}
	return ""
}

// staging is the line that has no end yet: what of it can be kept, and what is only shown now, as
// an echo that came in two parts is still looked for.
func (g *guard) staging(now int64) (kept, shown string) {
	in := g.inWindow(now)
	if !in {
		g.omittedStaged = false
	}
	if g.staged.Len() == 0 {
		return "", ""
	}
	line := g.staged.String()
	if in {
		return "", g.scrubPart(line, in, false)
	}
	g.staged.Reset()
	return g.scrubPart(line, in, true), ""
}

// clean looks a last time through the plain text an agent gets.
func (g *guard) clean(plain string) string {
	if plain == "" {
		return ""
	}
	exact, hidden := g.allExact(), g.allHidden()
	lines := strings.Split(plain, "\n")
	for i, line := range lines {
		line, _ = withoutTyped(line)
		line, _ = redactError(line, exact)
		lines[i], _ = redactHidden(line, hidden)
	}
	for len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	for len(lines) > 0 && lines[0] == "" {
		lines = lines[1:]
	}
	return strings.Join(lines, "\n")
}

func (g *guard) commit(now int64) {
	some := false
	for _, text := range append([]string{g.current, g.typed}, g.edits...) {
		if text == "" {
			continue
		}
		some = true
		g.remember(text)
		if trimmed := trim(text); trimmed != "" && trimmed != text {
			g.remember(trimmed)
		}
	}
	if some {
		g.extend(now)
	}
	g.current, g.typed, g.edits = "", "", nil
}

func (g *guard) remember(text string) {
	g.exact = latest(g.exact, text)
	if units(text) >= shortestHidden {
		g.hidden = latest(g.hidden, text)
	}
}

func latest(list []string, text string) []string {
	if at := slices.Index(list, text); at >= 0 {
		list = slices.Delete(list, at, at+1)
	}
	list = append(list, text)
	return list[max(0, len(list)-mostSecrets):]
}

// typing is what is typed in the current line, in every form it had, and trimmed.
func (g *guard) typing(add func(string)) {
	for _, text := range append([]string{g.current, g.typed}, g.edits...) {
		add(text)
		add(trim(text))
	}
}

func (g *guard) allExact() []string {
	all := slices.Clone(g.exact)
	g.typing(func(text string) {
		if text != "" {
			all = append(all, text)
		}
	})
	return longestFirst(all)
}

func (g *guard) allHidden() []string {
	all := slices.Clone(g.hidden)
	g.typing(func(text string) {
		if units(text) >= shortestHidden {
			all = append(all, text)
		}
	})
	return longestFirst(all)
}

func longestFirst(all []string) []string {
	if len(all) < 2 {
		return all
	}
	seen := make(map[string]bool, len(all))
	all = slices.DeleteFunc(all, func(text string) bool {
		if seen[text] {
			return true
		}
		seen[text] = true
		return false
	})
	slices.SortStableFunc(all, func(a, b string) int { return units(b) - units(a) })
	return all
}

// withoutSequences is a line's text with everything but its characters gone.
func withoutSequences(raw string) string {
	return dropOthers(dropEscapes(dropShifts(dropControls(dropCommands(raw)))))
}

func settled(raw string) string {
	return settle(dropEscapes(dropShifts(dropControls(dropCommands(raw)))))
}

// scrubLine is a whole line as the agent may see it.
func (g *guard) scrubLine(raw, ending string, in bool) string {
	prefix := g.linePrefix
	g.linePrefix = ""
	plain := settled(raw)
	full := prefix + plain
	unsettled := withoutSequences(raw)

	// The rest of a password prompt the agent already has.
	if prefix != "" && asksPassword(prefix) {
		if trim(plain) != "" || trim(unsettled) != "" {
			return ending
		}
		return raw + ending
	}
	// A password prompt with what was typed behind it.
	if text, more := withoutTyped(full); more {
		if prefix != "" && strings.HasPrefix(text, prefix) {
			return text[len(prefix):] + ending
		}
		if prefix != "" {
			return ending
		}
		return text + ending
	}
	if !g.hasSecrets() {
		return raw + ending
	}
	exact, hidden := g.allExact(), g.allHidden()
	// The echo alone, right after it was typed.
	if in && (isTyped(plain, exact) || isTyped(unsettled, exact)) {
		if prefix != "" {
			return ending
		}
		return ""
	}
	// The echo behind a shell's prompt.
	if in {
		if text, more := withoutEcho(full, exact); more {
			text, _ = redactHidden(text, hidden)
			if prefix != "" && trimEnd(prefix) == trimEnd(text) {
				return ending
			}
			return text + ending
		}
	}
	// The shell's error for a command it does not know.
	next, changed := redactError(plain, exact)
	if text, more := redactHidden(next, hidden); more {
		next, changed = text, true
	} else if hasAny(unsettled, hidden) {
		changed = true
	}
	if !changed {
		return raw + ending
	}
	if in && trim(next) == redacted {
		if prefix != "" {
			return ending
		}
		return ""
	}
	return next + ending
}

// scrubPart is a line without its end as the agent may see it; `keep` has the next part go on from it.
func (g *guard) scrubPart(rest string, in, keep bool) string {
	prefix := g.linePrefix
	plain := settled(rest)
	full := prefix + plain
	unsettled := withoutSequences(rest)
	follow := func(line string) {
		if keep {
			g.linePrefix = lastUnits(line, mostPrefix)
		}
	}

	if prefix != "" && asksPassword(prefix) && (trim(plain) != "" || trim(unsettled) != "") {
		return ""
	}
	if text, more := withoutTyped(full); more {
		if prefix != "" && strings.HasPrefix(text, prefix) {
			follow(text)
			return text[len(prefix):]
		}
		if prefix != "" {
			return ""
		}
		follow(text)
		return text
	}
	exact, hidden := g.allExact(), g.allHidden()
	if in && (isTyped(plain, exact) || startsTyped(plain, exact) || isTyped(unsettled, exact) || startsTyped(unsettled, exact)) {
		return ""
	}
	if in {
		if text, more := withoutEcho(full, exact); more {
			text, _ = redactHidden(text, hidden)
			if prefix != "" && trimEnd(prefix) == trimEnd(text) {
				return ""
			}
			follow(text)
			return text
		}
	}
	if text, more := redactHidden(plain, hidden); more || hasAny(unsettled, hidden) {
		if in && trim(text) == redacted {
			return ""
		}
		follow(prefix + text)
		return text
	}
	follow(full)
	return rest
}

// withoutTyped cuts what stands behind a password prompt's colon.
func withoutTyped(line string) (text string, more bool) {
	if !namesPassword(line) || strings.IndexByte(line, ':') < 0 && !strings.Contains(line, "：") {
		return line, false
	}
	if start := strings.TrimLeftFunc(line, js.IsSpace); strings.HasPrefix(start, "{") || strings.HasPrefix(start, `"`) {
		return line, false // Code or data that names one.
	}
	found := promptWithMore.FindStringSubmatchIndex(line)
	if found == nil {
		return line, false
	}
	return trimEnd(line[:found[3]]), true
}

func isTyped(line string, exact []string) bool {
	trimmed := trim(line)
	if trimmed == "" {
		return false
	}
	return slices.ContainsFunc(exact, func(text string) bool {
		return line == text || trimmed == text || trimmed == trim(text)
	})
}

const promptEnds = "#$%>❯➜λ"

// startsTyped says whether `part` is how something typed begins, as its echo is still coming in.
func startsTyped(part string, exact []string) bool {
	trimmed := trim(part)
	if units(trimmed) < 2 || isPrompt(part) {
		return false
	}
	return slices.ContainsFunc(exact, func(text string) bool {
		return strings.HasPrefix(text, part) || strings.HasPrefix(trim(text), trimmed)
	})
}

// isPrompt says whether all of a text is a shell's prompt: one of its signs and a space behind it.
func isPrompt(text string) bool {
	sign := trimEnd(text)
	if sign == text || sign == "" {
		return false
	}
	last, size := utf8.DecodeLastRuneInString(sign)
	if !strings.ContainsRune(promptEnds, last) {
		return false
	}
	before := sign[:len(sign)-size]
	if before == "" {
		return true
	}
	end, _ := utf8.DecodeLastRuneInString(before)
	return js.IsSpace(end) || strings.ContainsRune(`]~):/\`, end)
}

// withoutEcho cuts what was typed behind a shell's prompt.
func withoutEcho(line string, exact []string) (text string, more bool) {
	for _, typed := range exact {
		if before, ok := strings.CutSuffix(line, typed); ok && isPrompt(before) {
			return trimEnd(before), true
		}
	}
	return line, false
}

func redactError(line string, exact []string) (text string, more bool) {
	if len(exact) == 0 || !namesError(line) {
		return line, false
	}
	for _, pattern := range shellErrors {
		found := pattern.FindStringSubmatchIndex(line)
		if found == nil || !isTyped(line[found[4]:found[5]], exact) {
			continue
		}
		return line[:found[3]] + redacted + line[found[5]:], true
	}
	return line, false
}

func namesError(line string) bool {
	line = strings.ToLower(line)
	return slices.ContainsFunc(shellErrorWords, func(word string) bool { return strings.Contains(line, word) })
}

func redactHidden(line string, hidden []string) (text string, more bool) {
	for _, secret := range hidden {
		if strings.Contains(line, secret) {
			line = strings.ReplaceAll(line, secret, redacted)
			more = true
		}
	}
	return line, more
}

func hasAny(text string, hidden []string) bool {
	return slices.ContainsFunc(hidden, func(secret string) bool { return strings.Contains(text, secret) })
}
