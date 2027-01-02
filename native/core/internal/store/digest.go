package store

import (
	"slices"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/diff"
	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/threads"
)

// How long, in UTF-8 bytes, what a tool call holds may be to stay whole: src/shared/tool-digest.ts.
const (
	wholeInput  = 2 << 10 // Nearly every command.
	wholeOutput = 1 << 10
	wholeDiff   = 8 << 10 // Most edits.
)

const (
	// mostSteps is how long the lines of a change are compared, a few milliseconds, before its
	// counts are left open.
	mostSteps = 2_000_000
	// A hunk of more lines, or with more changes, counts as all taken out and put in.
	mostHunkLines   = 20_000
	mostHunkChanges = 1_500
)

// digested is the entry with each long output and input of a tool call as a digest, which are most
// of a conversation's bytes. What is no tool call, is drawn as a card of its own or waits for an
// answer stays whole, and so does what the app will find to be damaged.
func (e *entry) digested() js.Value {
	if e.kind != "tool" || len(e.raw) <= wholeOutput {
		return e.raw
	}
	title, _ := e.member("title").String()
	input, _ := e.member("rawInput").String()
	if permission := e.member("permission"); !permission.Exists() || !permission.IsNull() ||
		e.member("planVersion").Exists() || e.member("question").Exists() || e.member("elicitation").Exists() ||
		threads.IsWorkflowCall(title, input) {
		return e.raw
	}
	items := e.member("content").Array()
	shortened := false
	for i, item := range items {
		if digest := digestOf(item); digest != nil {
			items[i], shortened = digest, true
		}
	}
	long := len(input) > wholeInput
	if !shortened && !long {
		return e.raw
	}
	members := slices.Clone(e.members)
	if shortened {
		members = withOne(members, "content", list(items))
	}
	if long {
		members = append(without(members, "rawInput"), js.Member{Name: "rawInputDigest", Value: jsonOf(struct {
			Size  int `json:"size"`
			Lines int `json:"lines"`
		}{len(input), lineCount(input)})})
	}
	return written(members)
}

// digestOf is nil for an item that stays whole.
func digestOf(item js.Value) js.Value {
	if len(item) <= wholeOutput {
		return nil
	}
	part := item.Object()
	switch kind, _ := part["type"].String(); kind {
	case "markdown":
		if size, lines, _ := part["markdown"].Size(); size > wholeOutput {
			return jsonOf(struct {
				Type  string `json:"type"`
				Of    string `json:"of"`
				Size  int    `json:"size"`
				Lines int    `json:"lines"`
			}{"digest", "markdown", size, lines})
		}
	case "diff":
		if len(item) > wholeDiff {
			return digestOfDiff(part)
		}
	}
	return nil
}

func digestOfDiff(edit js.Object) js.Value {
	path, isPath := edit["path"].String()
	after, isText := edit["newText"].String()
	before, isChange := edit["oldText"].String()
	if !isPath || !isText || !isChange && !edit["oldText"].IsNull() {
		return nil
	}
	size := 0
	var added, removed *int
	count := func(less, more int) {
		if removed == nil {
			removed, added = new(int), new(int)
		}
		*removed += less
		*added += more
	}
	hunks := edit["hunks"].Array()
	if len(hunks) == 0 && edit["oldStart"].Exists() && edit["newStart"].Exists() && isChange {
		hunks = []js.Value{written([]js.Member{
			{Name: "oldText", Value: edit["oldText"]}, {Name: "newText", Value: edit["newText"]},
			{Name: "atEnd", Value: jsonOf(edit["atEnd"].IsTrue())},
		})}
	}
	type texts struct {
		before, after string
		atEnd         bool
	}
	var read []texts
	for _, raw := range hunks {
		hunk := raw.Object()
		was, isWas := hunk["oldText"].String()
		is, isIs := hunk["newText"].String()
		if !isWas || !isIs {
			return nil
		}
		size += len(was) + len(is)
		read = append(read, texts{was, is, hunk["atEnd"].IsTrue()})
	}
	if len(hunks) == 0 {
		size = len(before) + len(after)
	}
	if size <= wholeDiff {
		return nil
	}
	for _, hunk := range read {
		count(changedInHunk(hunk.before, hunk.after, hunk.atEnd))
	}
	if len(hunks) == 0 {
		if !isChange {
			count(0, lineCount(after))
		} else if less, more, ok := changedLines(before, after); ok {
			count(less, more)
		}
	}
	return jsonOf(struct {
		Type    string `json:"type"`
		Of      string `json:"of"`
		Path    string `json:"path"`
		Size    int    `json:"size"`
		Added   *int   `json:"added"`
		Removed *int   `json:"removed"`
	}{"digest", "diff", path, size, added, removed})
}

// lineCount counts a text's lines, a line break at its end ending the last one.
func lineCount(text string) int {
	n := strings.Count(text, "\n")
	if text != "" && !strings.HasSuffix(text, "\n") {
		n++
	}
	return n
}

func linesOf(text string) []string {
	if text == "" {
		return nil
	}
	return strings.Split(strings.TrimSuffix(text, "\n"), "\n")
}

// changedLines counts the lines a change takes out and puts in; ok is false when comparing them
// takes too long.
func changedLines(before, after string) (removed, added int, ok bool) {
	a, b := withoutEnds(linesOf(before), linesOf(after))
	distance, ok := distanceOf(a, b, len(a)+len(b), mostSteps)
	common := (len(a) + len(b) - distance) / 2
	return len(a) - common, len(b) - common, ok
}

// changedInHunk counts them in one hunk, where only the last line of a file may end without a break.
func changedInHunk(before, after string, atEnd bool) (removed, added int) {
	whole := func(text string) []string {
		lines := strings.SplitAfter(text, "\n")
		last := len(lines) - 1
		if lines[last] == "" {
			return lines[:last]
		}
		if !atEnd {
			lines[last] += "\n"
		}
		return lines
	}
	all, now := whole(before), whole(after)
	a, b := withoutEnds(all, now)
	if len(a)+len(b) <= mostHunkLines {
		if distance, ok := distanceOf(a, b, mostHunkChanges, 0); ok {
			common := (len(a) + len(b) - distance) / 2
			return len(a) - common, len(b) - common
		}
	}
	return len(all), len(now)
}

// withoutEnds leaves out the lines that both begin and end with.
func withoutEnds(a, b []string) ([]string, []string) {
	start, end := diff.Ends(a, b)
	return a[start : len(a)-end], b[start : len(b)-end]
}

// distanceOf is the fewest lines to take out and put in to make `b` of `a`, by Myers' algorithm; ok
// is false when they are more than `most`, or finding them takes more than `steps`, unless it is 0.
func distanceOf(a, b []string, most, steps int) (distance int, ok bool) {
	n, m := len(a), len(b)
	if n == 0 || m == 0 {
		return n + m, true
	}
	most = min(most, n+m)
	// reach holds the furthest x reached on each diagonal k = x - y, the one of 0 in its middle.
	reach := make([]int32, 2*most+3)
	middle := most + 1
	work := 0
	for d := 0; d <= most; d++ {
		for k := -d; k <= d; k += 2 {
			var x int
			if less, more := reach[middle+k-1], reach[middle+k+1]; k == -d || k != d && less < more {
				x = int(more)
			} else {
				x = int(less) + 1
			}
			from := x
			for x < n && x-k < m && a[x] == b[x-k] {
				x++
			}
			work += 1 + x - from
			reach[middle+k] = int32(x)
			if x >= n && x-k >= m {
				return d, true
			}
		}
		if steps > 0 && work > steps {
			return 0, false
		}
	}
	return 0, false
}
