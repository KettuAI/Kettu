package threads

import (
	"strings"

	"github.com/kettuai/kettu/native/core/internal/diff"
	"github.com/kettuai/kettu/native/core/internal/js"
)

// diff adds a file's path and what an edit took out of it and put into it, or all of a new file.
func (c *collector) diff(p *part) {
	c.add(p.Path)
	if p.Old.IsNull() {
		c.add(p.New)
		return
	}
	var removed, added []string
	hunks := p.Hunks
	if len(hunks) == 0 && p.OldStart.Exists() && p.NewStart.Exists() {
		hunks = []*hunk{{Old: p.Old, New: p.New}}
	}
	if len(hunks) > 0 {
		for _, h := range hunks {
			if h != nil {
				less, more := changedIn(linesOf(text(h.Old)), linesOf(text(h.New)))
				removed, added = append(removed, less...), append(added, more...)
			}
		}
	} else {
		before, after := withoutEnds(linesOf(text(p.Old)), linesOf(text(p.New)))
		var ok bool
		if removed, added, ok = shortest(before, after, 256); !ok {
			removed, added = byCount(before, after)
		}
	}
	c.balanced(removed, added)
}

// changedIn finds the changed lines of one hunk.
func changedIn(before, after []string) (removed, added []string) {
	before, after = withoutEnds(before, after)
	if len(before)+len(after) <= 20_000 {
		if removed, added, ok := shortest(before, after, 1500); ok {
			return removed, added
		}
	}
	return byCount(before, after)
}

func linesOf(s string) []string {
	if s == "" {
		return nil
	}
	lines := strings.Split(s, "\n")
	for i := range len(lines) - 1 {
		lines[i] = strings.TrimSuffix(lines[i], "\r")
	}
	if last := len(lines) - 1; lines[last] == "" {
		lines = lines[:last]
	}
	return lines
}

// withoutEnds leaves out the lines that both begin and end with.
func withoutEnds(a, b []string) ([]string, []string) {
	start, end := diff.Ends(a, b)
	return a[start : len(a)-end], b[start : len(b)-end]
}

// shortest finds the fewest lines to take out of `a` and put in to make `b`; ok is false when they
// are more than `most`.
func shortest(a, b []string, most int) (removed, added []string, ok bool) {
	steps, ok := diff.Lines(a, b, most)
	for _, step := range steps {
		switch step {
		case diff.Remove:
			removed, a = append(removed, a[0]), a[1:]
		case diff.Add:
			added, b = append(added, b[0]), b[1:]
		default:
			a, b = a[1:], b[1:]
		}
	}
	return removed, added, ok
}

// byCount leaves out as many of each line as both have, for changes too many to compare.
func byCount(a, b []string) (removed, added []string) {
	rest := func(from, other []string) (list []string) {
		count := map[string]int{}
		for _, line := range other {
			count[line]++
		}
		for _, line := range from {
			if count[line] > 0 {
				count[line]--
			} else {
				list = append(list, line)
			}
		}
		return list
	}
	return rest(a, b), rest(b, a)
}

// balanced adds both lists so that neither keeps the other out.
func (c *collector) balanced(removed, added []string) {
	if c.limit == 0 {
		c.lines(removed, -1)
		c.lines(added, -1)
		return
	}
	left := c.left()
	if left <= 0 {
		return
	}
	less, more := c.measure(removed, left), c.measure(added, left)
	switch {
	case less == 0:
		c.lines(added, left)
		return
	case more == 0:
		c.lines(removed, left)
		return
	}
	left--
	half := left / 2
	switch {
	case less <= half:
		more = left - less
	case more <= half:
		less = left - more
	default:
		less, more = half, left-half
	}
	c.lines(removed, less)
	c.lines(added, more)
}

// measure is how much the lines would add, up to `most`.
func (c *collector) measure(lines []string, most int) int {
	total := 0
	seen := map[string]bool{}
	for _, line := range lines {
		if line = js.Trim(line); line == "" || c.seen[line] || seen[line] {
			continue
		}
		seen[line] = true
		if total > 0 {
			total++
		}
		if total += unitsOf(line); total >= most {
			return most
		}
	}
	return total
}

// lines adds lines up to a length, or all for a negative one.
func (c *collector) lines(lines []string, most int) {
	if most == 0 {
		return
	}
	start, parts := c.total, c.parts
	for _, line := range lines {
		if c.full() {
			return
		}
		if most < 0 {
			c.push(line)
			continue
		}
		left := most - (c.total - start)
		if c.parts > parts && parts == 0 {
			left--
		}
		if left <= 0 {
			return
		}
		if line = js.Trim(line); line != "" && !c.seen[line] {
			line, _ = cut(line, left)
			c.push(line)
		}
	}
}
