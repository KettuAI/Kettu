package store

import (
	"bytes"
	"encoding/json/v2"
	"regexp"
	"slices"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/diff"
	"github.com/kettuai/kettu/native/core/internal/js"
)

// An edit of a file used to be stored with all of the file, before and after. src/shared/diff-hunks.ts
// has kept only the changed parts ever since; this does the same for what is stored.
const (
	// wholeFrom is how long both texts are together at least before they are made shorter.
	wholeFrom = 16 << 10
	// mostLines and mostChanges are how much is compared of two texts.
	mostLines   = 20_000
	mostChanges = 1_500
	// around is how many lines are kept on both sides of a change, when they are not found twice.
	around = 3
)

// hunk is a changed part of a file. Its lines are found again in the new text to take it back.
type hunk struct {
	OldStart int    `json:"oldStart"`
	NewStart int    `json:"newStart"`
	OldText  string `json:"oldText"`
	NewText  string `json:"newText"`
	// AtStart and AtEnd are set when it begins or ends with the file.
	AtStart bool `json:"atStart,omitzero"`
	AtEnd   bool `json:"atEnd,omitzero"`
}

// edit is the stored form: one hunk in itself, or several in a list.
type edit struct {
	Type         string   `json:"type"`
	Path         js.Value `json:"path"`
	OldText      string   `json:"oldText"`
	NewText      string   `json:"newText"`
	OldStart     int      `json:"oldStart,omitzero"`
	NewStart     int      `json:"newStart,omitzero"`
	AtStart      bool     `json:"atStart,omitzero"`
	AtEnd        bool     `json:"atEnd,omitzero"`
	Hunks        []hunk   `json:"hunks,omitzero"`
	OldLineCount int      `json:"oldLineCount"`
	NewLineCount int      `json:"newLineCount"`
	OldEOL       js.Value `json:"oldEol,omitzero"`
}

// compacted is a tool call with only the changed parts of the files it edited, or nil when nothing in
// it gets shorter.
func (e *entry) compacted() *entry {
	if e.kind != "tool" || len(e.raw) <= wholeFrom || !bytes.Contains(e.raw, []byte(`"diff"`)) {
		return nil
	}
	if kind, _ := e.member("toolKind").String(); kind == "delete" {
		return nil
	}
	items := e.member("content").Array()
	changed := false
	for i, item := range items {
		if len(item) <= wholeFrom {
			continue
		}
		if shorter := compactedEdit(item.Object()); shorter != nil {
			items[i], changed = shorter, true
		}
	}
	if !changed {
		return nil
	}
	return e.with("content", list(items))
}

var isOldEOL = regexp.MustCompile(`^(?:crlf|(?:[1-9]\d*[cl])+)$`).MatchString

func compactedEdit(item js.Object) js.Value {
	if kind, _ := item["type"].String(); kind != "diff" || !item["path"].IsString() {
		return nil
	}
	before, ok := wholeText(item["oldText"])
	after, is := wholeText(item["newText"])
	if !ok || !is || after == "" || before == after {
		return nil
	}
	for _, name := range []string{"hunks", "oldStart", "newStart", "atStart", "atEnd", "beforeUnknown"} {
		if item.Has(name) { // It is short already, or no edit this app wrote.
			return nil
		}
	}
	for _, name := range []string{"oldLineCount", "newLineCount"} {
		if n, ok := item[name].SafeInteger(); item.Has(name) && (!ok || n < 0) {
			return nil
		}
	}
	if eol, _ := item["oldEol"].String(); item.Has("oldEol") && !isOldEOL(eol) {
		return nil
	}
	size := unitsOf(before) + unitsOf(after)
	if size <= wholeFrom {
		return nil
	}
	old, new := strings.Split(before, "\n"), strings.Split(after, "\n")
	hunks := hunksOf(old, new, size)
	if restored, ok := takenBack(new, hunks); !ok || !slices.Equal(restored, old) {
		return nil
	}
	out := edit{Type: "diff", Path: item["path"], OldLineCount: countOf(old), NewLineCount: countOf(new), OldEOL: item["oldEol"]}
	if len(hunks) == 1 {
		h := hunks[0]
		out.OldText, out.NewText, out.OldStart, out.NewStart, out.AtStart, out.AtEnd = h.OldText, h.NewText, h.OldStart, h.NewStart, h.AtStart, h.AtEnd
	} else {
		out.Hunks = hunks
	}
	raw, err := json.Marshal(&out, js.Lenient)
	if err != nil {
		return nil
	}
	return raw
}

// wholeText reads a text. One with half a character in it, which JSON writes as `\ud83d`, has no form
// here that gives it back, so its edit stays as it is.
func wholeText(value js.Value) (text string, ok bool) {
	text, ok = value.String()
	if strings.ContainsRune(text, '\ufffd') && bytes.Contains(bytes.ToLower(value), []byte(`\ud`)) {
		return "", false
	}
	return text, ok
}

// countOf is how many lines a text has, without what follows its last line break.
func countOf(lines []string) int {
	if lines[len(lines)-1] == "" {
		return len(lines) - 1
	}
	return len(lines)
}

// span is a run of steps from one text to the other that is kept; it grows by `by` steps next.
type span struct{ from, to, by int }

// hunksOf finds the changed parts of a text, each with enough around it to be the only one of its kind
// in the new text. There are none when that saves less than half of the texts' `size`.
func hunksOf(old, new []string, size int) []hunk {
	start, end := diff.Ends(old, new)
	if len(old)+len(new)-2*(start+end) > mostLines {
		return nil
	}
	middle, ok := diff.Lines(old[start:len(old)-end], new[start:len(new)-end], mostChanges)
	if !ok {
		return nil
	}
	steps := slices.Concat(slices.Repeat([]byte{diff.Keep}, start), middle, slices.Repeat([]byte{diff.Keep}, end))
	if !slices.Contains(steps, diff.Keep) {
		return nil
	}

	// oldAt and newAt are the lines each step stands at, and the spans what is kept at first.
	oldAt, newAt := make([]int, len(steps)+1), make([]int, len(steps)+1)
	var spans []span
	for i, step := range steps {
		oldAt[i+1], newAt[i+1] = oldAt[i], newAt[i]
		if step != diff.Add {
			oldAt[i+1]++
		}
		if step != diff.Remove {
			newAt[i+1]++
		}
		if step != diff.Keep {
			spans = append(spans, span{max(0, i-around), min(len(steps), i+1+around), around})
		}
	}
	oldLength, newLength := lengths(old), lengths(new)
	where := map[string][]int{}
	for i, line := range new {
		where[line] = append(where[line], i)
	}

	for growing := true; growing; {
		growing = false
		spans = joined(spans)
		kept := 0
		for _, s := range spans {
			kept += oldLength[oldAt[s.to]] - oldLength[oldAt[s.from]] + newLength[newAt[s.to]] - newLength[newAt[s.from]]
		}
		if 2*(kept-2) >= size { // The last line may have no break after it, in both texts.
			return nil
		}
		for i := range spans {
			s := &spans[i]
			atStart, atEnd := s.from == 0, s.to == len(steps)
			if atStart && atEnd || isOnly(new, where, newAt[s.from], newAt[s.to], atStart || atEnd) {
				continue
			}
			s.from, s.to, s.by = max(0, s.from-s.by), min(len(steps), s.to+s.by), 2*s.by
			growing = true
		}
	}

	hunks := make([]hunk, 0, len(spans))
	kept := 0
	for _, s := range joined(spans) {
		h := hunk{OldStart: oldAt[s.from] + 1, NewStart: newAt[s.from] + 1, AtStart: s.from == 0, AtEnd: s.to == len(steps)}
		h.OldText = textOfHunk(old[oldAt[s.from]:oldAt[s.to]], h.AtEnd)
		h.NewText = textOfHunk(new[newAt[s.from]:newAt[s.to]], h.AtEnd)
		kept += unitsOf(h.OldText) + unitsOf(h.NewText)
		hunks = append(hunks, h)
	}
	if 2*kept >= size {
		return nil
	}
	return hunks
}

// lengths is how long a text is up to each of its lines.
func lengths(lines []string) []int {
	sums := make([]int, len(lines)+1)
	for i, line := range lines {
		sums[i+1] = sums[i] + unitsOf(line) + 1
	}
	return sums
}

// joined makes one of the spans that touch.
func joined(spans []span) []span {
	out := spans[:0]
	for _, s := range spans {
		if last := len(out) - 1; last >= 0 && s.from <= out[last].to {
			out[last].to = max(out[last].to, s.to)
			out[last].by = max(out[last].by, s.by)
		} else {
			out = append(out, s)
		}
	}
	return out
}

// isOnly tells whether the lines from `from` to `to` are nowhere else. At an end of the text they are
// looked for only there.
func isOnly(lines []string, where map[string][]int, from, to int, atEnd bool) bool {
	if from == to {
		return false
	}
	if atEnd {
		return true
	}
	// The rarest of the lines tells where else they may be.
	rarest := from
	for i := from + 1; i < to && len(where[lines[rarest]]) > 1; i++ {
		if len(where[lines[i]]) < len(where[lines[rarest]]) {
			rarest = i
		}
	}
	for _, at := range where[lines[rarest]] {
		other := at - (rarest - from)
		if other != from && other >= 0 && other+to-from <= len(lines) && slices.Equal(lines[other:other+to-from], lines[from:to]) {
			return false
		}
	}
	return true
}

// textOfHunk and linesOfHunk are a hunk's text and its lines: only the last hunk of a file may end without a
// line break.
func textOfHunk(lines []string, atEnd bool) string {
	text := strings.Join(lines, "\n")
	if !atEnd && len(lines) > 0 {
		text += "\n"
	}
	return text
}

func linesOfHunk(text string, atEnd bool) []string {
	if atEnd {
		return strings.Split(text, "\n")
	}
	if text == "" {
		return nil
	}
	return strings.Split(strings.TrimSuffix(text, "\n"), "\n")
}

// takenBack is the text before the hunks, made from the one after them as an undo does it: each has to
// be found at one place only. What is stored loses nothing when that gives the old text.
func takenBack(lines []string, hunks []hunk) (old []string, ok bool) {
	done := 0
	for _, h := range hunks {
		at, ok := placeOf(lines, linesOfHunk(h.NewText, h.AtEnd), h.AtStart, h.AtEnd)
		if !ok || at < done {
			return nil, false
		}
		old = append(append(old, lines[done:at]...), linesOfHunk(h.OldText, h.AtEnd)...)
		done = at + len(linesOfHunk(h.NewText, h.AtEnd))
	}
	return append(old, lines[done:]...), len(hunks) > 0
}

func placeOf(lines, part []string, atStart, atEnd bool) (at int, ok bool) {
	last := len(lines) - len(part)
	if len(part) == 0 || last < 0 {
		return 0, false
	}
	from := 0
	if atStart {
		last = 0
	}
	if atEnd {
		from = len(lines) - len(part)
	}
	for i := from; i <= last; i++ {
		if lines[i] == part[0] && slices.Equal(lines[i:i+len(part)], part) {
			if ok {
				return 0, false
			}
			at, ok = i, true
		}
	}
	return at, ok
}
