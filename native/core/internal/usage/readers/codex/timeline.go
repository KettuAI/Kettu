package codex

import (
	"cmp"
	"errors"
	"path/filepath"
	"slices"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

// timeline is a parent's token counts, read in full since times need not be in order.
type timeline struct {
	events []moment
	// last is the latest time in it; nil without any.
	last *int64
	// untimed tells of a token count without a time, which leaves a fork's cutoff undecidable.
	untimed bool
	high    *tokens
	err     error
}

type moment struct {
	at        int64
	signature string
}

func (s *scan) timeline(file *rollout) (*timeline, error) {
	if known := s.timelines[file.path]; known != nil {
		return known, known.err
	}
	t := &timeline{}
	s.timelines[file.path] = t
	if t.err = s.reader.failedParents.Recall(file.path, file.stamp); t.err != nil {
		return t, t.err
	}
	cursor := s.CursorOf(s.reader.cursorID(file.name), s.reader.agentID)
	if cursor.Unchanged(file.stamp.Size, file.stamp.MtimeNs) {
		// Its own reading ended at the limit, and so would this one.
		if state := restore(cursor.State); state != nil && state.Cut {
			t.err = logs.ErrTooLarge
		}
	}
	if t.err == nil {
		t.err = t.load(s, file.path)
	}
	if t.err != nil && s.Err() == nil {
		s.reader.failedParents.Add(file.path, t.err, file.stamp)
	}
	return t, t.err
}

func (t *timeline) load(s *scan, path string) error {
	log, err := logs.Open(path)
	if err != nil {
		return err
	}
	_, rest, err := log.Lines(s, 0, func(line []byte, _ int64) { t.add(line, false) })
	if err == nil && len(rest) > 0 {
		// A complete last record without its line break counts here, as in cc-switch.
		t.add(rest, true)
	}
	return err
}

func (t *timeline) reach(at int64, ok bool) {
	if ok && (t.last == nil || at > *t.last) {
		t.last = &at
	}
}

func (t *timeline) add(line []byte, strict bool) {
	if !strict {
		if head, ok := readEnvelope(line); ok &&
			(head.kind != "event_msg" || (head.event != "" && head.event != "token_count")) {
			t.reach(parseTime(head.timestamp))
			return
		}
	}
	value := js.ParseObject(line)
	if value == nil {
		return
	}
	at, timed := timeOf(value["timestamp"])
	t.reach(at, timed)
	payload := value.Object("payload")
	kind, _ := value["type"].String()
	event, _ := payload["type"].String()
	if kind != "event_msg" || event != "token_count" {
		return
	}
	info := payload.Object("info")
	mark := signature(info)
	if mark == "" {
		return
	}
	if !timed {
		t.untimed = true
		return
	}
	t.events = append(t.events, moment{at, mark})
	if total := readTokens(info.Object("total_token_usage")); total != nil {
		t.high = total.highest(t.high)
	}
}

func (t *timeline) before(cutoff int64) []string {
	var marks []string
	for _, event := range t.events {
		if event.at <= cutoff {
			marks = append(marks, event.signature)
		}
	}
	return marks
}

// unreadable defers a rollout for one it needs. One that is too large stays so until it changes;
// what else is wrong with it may pass.
func unreadable(what string, err error, waitsFor ...string) error {
	reason := "cannot read " + what + ": " + err.Error()
	return &deferral{reason: reason, waitsFor: waitsFor, later: !errors.Is(err, logs.ErrTooLarge)}
}

// baseline is the totals where the page before this one ended, for a page whose token counts carry
// no `last` usage; without them its first total would count the whole thread again.
func (s *scan) baseline(file *rollout, state *state) (*tokens, error) {
	thread, base := orEmpty(state.ThreadID), orEmpty(state.HistoryBaseID)
	name := filepath.Base(file.path)
	earlier := func(thread string) (*tokens, error) {
		for _, page := range slices.Backward(s.byThread[thread]) {
			if filepath.Base(page.path) >= name {
				continue
			}
			line, err := s.timeline(page)
			if err != nil {
				return nil, unreadable("the page before it, "+page.path, err, thread, base)
			}
			if line.high != nil {
				return line.high, nil
			}
		}
		return nil, nil
	}
	if found, err := earlier(thread); found != nil || err != nil {
		return found, err
	}
	if base == "" {
		return nil, nil
	}
	if base != thread {
		if found, err := earlier(base); found != nil || err != nil {
			return found, err
		}
	}
	return nil, &deferral{reason: "the page it continues is not on disk", waitsFor: []string{thread, base}}
}

// parentMarks lists the parent's token counts up to the fork's cutoff, its pages joined in order.
// Copies of one rollout must agree, and the parent must have been written up to the cutoff.
func (s *scan) parentMarks(parent string, cutoff int64) ([]string, error) {
	wait := func(reason string) error { return &deferral{reason: reason, waitsFor: []string{parent}} }
	files := slices.Clone(s.byThread[parent])
	if len(files) == 0 {
		return nil, wait("its parent " + parent + " is not on disk")
	}
	slices.SortStableFunc(files, func(a, b *rollout) int {
		return cmp.Compare(filepath.Base(a.path), filepath.Base(b.path))
	})
	type page struct {
		id   string
		line *timeline
		last *int64
	}
	var pages []*page
	untimed, settled := false, !s.incomplete
	for _, file := range files {
		// A parent last written before the fork holds all it ever will up to it, as when a finished
		// thread is forked. A compressed `.jsonl.zst` parent is already archived, and compression
		// updates its mtime past the fork cutoff even though its last recorded event predates it.
		settled = settled && (file.compressed || file.stamp.MtimeNs < cutoff)
		line, err := s.timeline(file)
		if err != nil {
			return nil, unreadable("its parent "+file.path, err, parent)
		}
		untimed = untimed || line.untimed
		at := slices.IndexFunc(pages, func(p *page) bool { return p.id == file.id })
		if at < 0 {
			pages = append(pages, &page{file.id, line, line.last})
			continue
		}
		copied := pages[at]
		if !slices.Equal(copied.line.before(cutoff), line.before(cutoff)) {
			return nil, wait("the copies of its parent " + parent + " differ")
		}
		// Every copy must have reached the cutoff.
		if copied.last == nil || line.last == nil {
			copied.last = nil
		} else {
			copied.last = new(min(*copied.last, *line.last))
		}
	}
	if untimed {
		return nil, wait("its parent " + parent + " has a token count without a time")
	}
	reached := false
	var marks []string
	for _, page := range pages {
		reached = reached || (page.last != nil && *page.last >= cutoff)
		marks = append(marks, page.line.before(cutoff)...)
	}
	if !settled && !reached {
		if s.incomplete {
			return nil, &deferral{
				reason: "its parent " + parent + " cannot be confirmed while a session folder could not be listed",
				later:  true,
			}
		}
		return nil, wait("its parent " + parent + " has not been written up to the fork yet")
	}
	return marks, nil
}

func orEmpty(text *string) string {
	if text == nil {
		return ""
	}
	return *text
}
