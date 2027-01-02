package terminal

import (
	"bytes"
	"slices"
	"strconv"
	"strings"
)

const (
	// mostCarried is how long an unfinished sequence may be to wait for its end.
	mostCarried = 1024
	mostTitle   = 256
	// mostModes is more than any program names in one sequence.
	mostModes = 256
	urlTail   = 200
)

// scanner reads what is followed in a terminal's output: the window's title (OSC 0 and 2), the
// prompt marks of shell integration (OSC 133), bracketed paste (2004), the alternate screen (1049,
// 1047, 47) and the address of a dev server.
type scanner struct {
	title     string
	paste     bool
	alternate bool
	url       string
	// prompts counts the primary prompt marks seen.
	prompts   int
	secondary bool
	carry     []byte
	urlTail   []byte
}

func (s *scanner) scan(chunk []byte) {
	s.scanURL(chunk)
	if len(s.carry) == 0 && bytes.IndexByte(chunk, escape) < 0 {
		return
	}
	text := chunk
	if len(s.carry) > 0 {
		text = slices.Concat(s.carry, chunk)
	}
	for i := bytes.IndexByte(text, escape); i >= 0 && i+1 < len(text); {
		switch text[i+1] {
		case ']':
			s.command(text[i+2:])
		case '[':
			s.modes(text[i+2:])
		}
		next := bytes.IndexByte(text[i+1:], escape)
		if next < 0 {
			break
		}
		i += 1 + next
	}
	s.carry = append(s.carry[:0], unfinished(text)...)
}

// command reads an OSC sequence that is whole.
func (s *scanner) command(text []byte) {
	isTitle := bytes.HasPrefix(text, []byte("0;")) || bytes.HasPrefix(text, []byte("2;"))
	isMark := bytes.HasPrefix(text, []byte("133;"))
	if !isTitle && !isMark {
		return
	}
	end := bytes.IndexAny(text, "\x07\x1b")
	if end < 0 || text[end] == escape && !bytes.HasPrefix(text[end:], []byte("\x1b\\")) {
		return
	}
	if isTitle {
		s.title = firstUnits(trim(withoutControls(string(text[2:end]))), mostTitle)
		return
	}
	kind, rest, _ := strings.Cut(string(text[4:end]), ";")
	switch kind {
	case "A":
		given := strings.Split(rest, ";")
		if slices.Contains(given, "k=s") || slices.Contains(given, "k=c") {
			s.secondary = true
		} else if !slices.Contains(given, "k=r") {
			s.secondary = false
			s.prompts++
		}
	case "B":
		if !s.secondary {
			s.prompts++
		}
	case "C", "D":
		s.secondary = false
	}
}

// modes reads `? … h` and `? … l`, several modes in one sequence.
func (s *scanner) modes(text []byte) {
	if len(text) == 0 || text[0] != '?' {
		return
	}
	end := 1
	for end < len(text) && (text[end] >= '0' && text[end] <= '9' || text[end] == ';') {
		end++
	}
	if end == 1 || end > 1+mostModes || end >= len(text) || text[end] != 'h' && text[end] != 'l' {
		return
	}
	on := text[end] == 'h'
	for mode := range strings.SplitSeq(string(text[1:end]), ";") {
		switch n, _ := strconv.Atoi(mode); n {
		case 2004:
			s.paste = on
		case 1049, 1047, 47:
			s.alternate = on
		}
	}
}

func (s *scanner) scanURL(chunk []byte) {
	before := s.urlTail
	seam := slices.Concat(before[max(0, len(before)-2):], chunk[:min(2, len(chunk))])
	if bytes.Contains(chunk, schemeEnd) || bytes.Contains(before, schemeEnd) || bytes.Contains(seam, schemeEnd) {
		if found := localURL(slices.Concat(before, chunk)); found != "" {
			s.url = found
		}
	}
	// Bytes stand in for characters here: an address has no others, and a longer tail finds no less.
	if len(chunk) >= urlTail {
		s.urlTail = append(s.urlTail[:0], startOf(chunk[len(chunk)-urlTail:])...)
		return
	}
	s.urlTail = append(s.urlTail, chunk...)
	if extra := len(s.urlTail) - urlTail; extra > 0 {
		kept := startOf(s.urlTail[extra:])
		s.urlTail = s.urlTail[:copy(s.urlTail, kept)]
	}
}

// startOf leaves out the rest of a character that a cut went through.
func startOf(p []byte) []byte {
	for len(p) > 0 && p[0]&0xc0 == 0x80 {
		p = p[1:]
	}
	return p
}

// unfinished is the end of `text` that may be a sequence the next output completes.
func unfinished(text []byte) []byte {
	at := bytes.LastIndexByte(text, escape)
	if at < 0 {
		return nil
	}
	// An ESC at the very end may be half of the `ESC \` that closes a command begun before it.
	if at == len(text)-1 && at > 0 {
		earlier := bytes.LastIndex(text[:at], []byte("\x1b]"))
		if earlier >= 0 && len(text)-earlier <= mostCarried &&
			bytes.IndexByte(text[earlier:at], 0x07) < 0 &&
			!bytes.Contains(text[earlier+2:at], []byte("\x1b\\")) {
			at = earlier
		}
	}
	tail := text[at:]
	if bytes.HasPrefix(tail, []byte("\x1b]")) {
		if len(tail) > mostCarried || bytes.IndexByte(tail, 0x07) >= 0 || bytes.Contains(tail[2:], []byte("\x1b\\")) {
			return nil
		}
		return tail
	}
	if startsModes(tail) {
		return tail
	}
	return nil
}

// startsModes says whether `tail` is `ESC`, `ESC [`, or `ESC [ ?` with modes and no end yet.
func startsModes(tail []byte) bool {
	rest, ok := bytes.CutPrefix(tail, []byte("\x1b[?"))
	if !ok {
		return string(tail) == "\x1b" || string(tail) == "\x1b["
	}
	if len(rest) > mostModes {
		return false
	}
	for _, c := range rest {
		if c != ';' && (c < '0' || c > '9') {
			return false
		}
	}
	return true
}

// cursor follows where the cursor is, to answer a program that asks for it while no screen is
// there to answer: an interactive program would wait for it forever.
type cursor struct {
	row, col, savedRow, savedCol int
	carry                        []byte
}

func newCursor() cursor { return cursor{row: 1, col: 1, savedRow: 1, savedCol: 1} }

func within(n, most int) int { return max(1, min(n, most)) }

// scan follows a piece of output and gives the answers to what it asks.
func (c *cursor) scan(chunk []byte, rows, cols int) []byte {
	rows, cols = max(1, rows), max(1, cols)
	c.row, c.col = within(c.row, rows), within(c.col, cols)
	text := chunk
	if len(c.carry) > 0 {
		text = slices.Concat(c.carry, chunk)
		c.carry = c.carry[:0]
	}
	var answers []byte
	for i := 0; i < len(text); {
		b := text[i]
		if b >= 0x20 && b != 0x7f {
			i = c.print(text, i, rows, cols)
			continue
		}
		if b != escape {
			switch b {
			case '\r':
				c.col = 1
			case '\n', '\v', '\f':
				c.row = within(c.row+1, rows)
			case '\b':
				c.col = within(c.col-1, cols)
			case '\t':
				c.col = within((c.col-1)/8*8+9, cols)
			}
			i++
			continue
		}
		next, whole := c.sequence(text, i, rows, cols, &answers)
		if !whole && len(text)-i <= mostCarried {
			c.carry = append(c.carry, text[i:]...)
			break
		}
		i = next
	}
	return answers
}

// print moves the cursor past a run of characters, each one column wide.
func (c *cursor) print(text []byte, i, rows, cols int) int {
	n := 0
	for i < len(text) && text[i] >= 0x20 && text[i] != 0x7f {
		if text[i]&0xc0 != 0x80 {
			n++
		}
		i++
	}
	// The cursor is at most in the last column, so each full line takes it to the next one.
	at := c.col - 1 + n
	c.col = at%cols + 1
	c.row = within(c.row+at/cols, rows)
	return i
}

// sequence reads one escape sequence at `i`. When it is not whole, `next` is where to go on should
// it be too long to wait for.
func (c *cursor) sequence(text []byte, i, rows, cols int, answers *[]byte) (next int, whole bool) {
	if i+1 >= len(text) {
		return i + 1, false
	}
	switch text[i+1] {
	case '[':
		end := i + 2
		for end < len(text) && text[end] >= 0x20 && text[end] <= 0x3f {
			end++
		}
		if end >= len(text) {
			return i + 2, false
		}
		if text[end] < 0x40 || text[end] > 0x7e {
			return i + 2, true
		}
		c.control(string(text[i+2:end]), text[end], rows, cols, answers)
		return end + 1, true
	case ']', 'P', '_', '^':
		for end := i + 2; end < len(text); end++ {
			if text[end] == 0x07 && text[i+1] == ']' {
				return end + 1, true
			}
			if text[end] == escape {
				if end+1 >= len(text) {
					break
				}
				if text[end+1] == '\\' {
					return end + 2, true
				}
			}
		}
		return i + 2, false
	case '7':
		c.savedRow, c.savedCol = c.row, c.col
	case '8':
		c.row, c.col = within(c.savedRow, rows), within(c.savedCol, cols)
	case '(', ')', '*', '+', '#':
		if i+2 >= len(text) {
			return i + 3, false
		}
		// What follows is one character, however many bytes it has.
		end := i + 3
		for end < len(text) && text[end]&0xc0 == 0x80 {
			end++
		}
		return end, true
	}
	end := i + 2
	for end < len(text) && text[end]&0xc0 == 0x80 {
		end++
	}
	return end, true
}

func (c *cursor) control(body string, final byte, rows, cols int, answers *[]byte) {
	if final == 'n' {
		switch body {
		case "6":
			*answers = append(*answers, "\x1b["+strconv.Itoa(c.row)+";"+strconv.Itoa(c.col)+"R"...)
		case "?6":
			*answers = append(*answers, "\x1b[?"+strconv.Itoa(c.row)+";"+strconv.Itoa(c.col)+"R"...)
		case "5":
			*answers = append(*answers, "\x1b[0n"...)
		}
		return
	}
	if body != "" && (body[0] == '?' || body[0] == '>' || body[0] == '=') {
		return
	}
	switch final {
	case 'H', 'f':
		row, col, _ := strings.Cut(body, ";")
		c.row, c.col = within(count(row), rows), within(count(col), cols)
	case 'A':
		c.row = within(c.row-count(body), rows)
	case 'B':
		c.row = within(c.row+count(body), rows)
	case 'C':
		c.col = within(c.col+count(body), cols)
	case 'D':
		c.col = within(c.col-count(body), cols)
	case 'E':
		c.row, c.col = within(c.row+count(body), rows), 1
	case 'F':
		c.row, c.col = within(c.row-count(body), rows), 1
	case 'G':
		c.col = within(count(body), cols)
	case 'd':
		c.row = within(count(body), rows)
	case 's':
		if body == "" {
			c.savedRow, c.savedCol = c.row, c.col
		}
	case 'u':
		if body == "" {
			c.row, c.col = within(c.savedRow, rows), within(c.savedCol, cols)
		}
	}
}

// count is a sequence's number, 1 when it is left out or 0; what follows the number is ignored.
func count(text string) int {
	n := 0
	for i := 0; i < len(text) && text[i] >= '0' && text[i] <= '9'; i++ {
		n = min(n*10+int(text[i]-'0'), 1<<30)
	}
	return max(1, n)
}
