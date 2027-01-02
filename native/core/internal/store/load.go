package store

import (
	"cmp"
	"math"
	"slices"
	"time"

	"github.com/kettuai/kettu/native/core/internal/sqlite"
)

const (
	// windowTurns is how many recent turns a window holds at least, besides pageLimit entries.
	windowTurns = 3
	// partSize is about how much JSON the app gets at once, which it reads in a few milliseconds.
	partSize = 1 << 20
)

// Listing is an answer with entries.
type Listing interface{ list() *[]Positioned }

func (p *Page) list() *[]Positioned    { return &p.Entries }
func (p *Part) list() *[]Positioned    { return &p.Entries }
func (h *History) list() *[]Positioned { return &h.Entries }

// InParts hands the entries of a long answer to `part`, about as much at a time as Load does, and
// leaves the last of them in it.
func InParts(answer Listing, part func([]Positioned)) {
	entries := answer.list()
	from, size := 0, 0
	for i, item := range *entries {
		if size > 0 && size+len(item.Entry) > partSize {
			part((*entries)[from:i])
			from, size = i, 0
		}
		size += len(item.Entry)
	}
	*entries = (*entries)[from:]
}

// linksBefore is when a conversation must have been written last to still hold links that were kept
// as artifacts, which the app finds only in all of it.
var linksBefore = time.Date(2026, time.December, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

// Loaded is what a conversation has besides its entries.
type Loaded struct {
	*View
	// SetAside is what an edit took out, until the next message is sent.
	SetAside []Positioned `json:"setAside"`
	// Window is set for a conversation that was not read whole.
	Window *Left `json:"window,omitzero"`
}

// Left is what a window leaves out: before From all but the small entries, by their ids and positions.
type Left struct {
	From int64    `json:"from"`
	Left [][2]any `json:"left"`
}

// Load reads a conversation for a session whose agent connects and hands its entries to `part`, some
// at a time. With `recent` it reads only the small entries before the last turns, unless the
// conversation may hold links kept as artifacts, which it does not when `linkless`. It is nil
// without a stored conversation, or when an entry is damaged.
func (s *Store) Load(session string, recent, linkless bool, part func([]Positioned)) (loaded *Loaded, err error) {
	err = s.read(func() error {
		view, err := s.view(session)
		if err != nil || view == nil {
			return err
		}
		found := &Loaded{View: view, SetAside: []Positioned{}}
		// What is damaged of it is only gone when the edit is undone.
		err = s.each("SELECT pos, CAST(json AS BLOB), NULL FROM set_aside WHERE session_id = ? ORDER BY pos", func(pos int64, raw []byte) error {
			e, err := s.shown(session, pos, raw, false)
			if e != nil {
				found.SetAside = append(found.SetAside, Positioned{pos, e.raw})
			}
			return err
		}, session)
		if err != nil {
			return err
		}
		if recent {
			found.Window = &Left{Left: [][2]any{}}
			if linkless || view.updated >= linksBefore {
				if found.Window.From, err = s.windowStart(session); err != nil {
					return err
				}
			}
		}
		whole, err := s.loadEntries(session, found.Window, part)
		if whole {
			loaded = found
		}
		return err
	})
	return loaded, err
}

func (s *Store) loadEntries(session string, window *Left, part func([]Positioned)) (whole bool, err error) {
	var items []Positioned
	size := 0
	light := map[int64]bool{}
	whole = true
	add := func(pos int64, raw []byte) error {
		e, err := s.shown(session, pos, raw, false)
		if err != nil {
			return err
		}
		if e == nil {
			whole = false
			return enough
		}
		if size > 0 && size+len(e.raw) > partSize {
			part(items)
			items, size = items[:0], 0
		}
		items = append(items, Positioned{pos, e.raw})
		size += len(e.raw)
		return nil
	}
	from := int64(0)
	if window != nil && window.From > 0 {
		from = window.From
		err = s.each("SELECT pos, CAST(json AS BLOB), json_zstd FROM entries WHERE session_id = ? AND pos < ? AND kind NOT IN ('agent', 'thought', 'tool') ORDER BY pos", func(pos int64, raw []byte) error {
			light[pos] = true
			return add(pos, raw)
		}, session, from)
	}
	if err == nil && whole {
		err = s.each("SELECT pos, CAST(json AS BLOB), json_zstd FROM entries WHERE session_id = ? AND pos >= ? ORDER BY pos", add, session, from)
	}
	if err != nil || !whole {
		return false, err
	}
	if len(items) > 0 {
		part(items)
	}
	if from > 0 {
		err = s.db.Each("SELECT entry_id, pos FROM entries INDEXED BY entries_by_id WHERE session_id = ?", func(v []any) error {
			if pos := sqlite.Int(v[1]); pos < from && !light[pos] {
				window.Left = append(window.Left, [2]any{v[0], pos})
			}
			return nil
		}, session)
		slices.SortFunc(window.Left, func(a, b [2]any) int { return cmp.Compare(a[1].(int64), b[1].(int64)) })
	}
	return err == nil, err
}

// windowStart is the start of the turn that holds the pageLimit-th entry from the end, or of the
// windowTurns-th turn, whichever is earlier; 0 for a conversation that is not longer.
func (s *Store) windowStart(session string) (int64, error) {
	count, turns := 0, 0
	last, start := int64(-1), int64(math.MaxInt64)
	err := s.db.Each("SELECT turn FROM entries WHERE session_id = ? ORDER BY pos DESC", func(v []any) error {
		turn := sqlite.Int(v[0])
		if turn != last {
			turns++
			last = turn
		}
		count++
		start = min(start, turn)
		if count >= pageLimit && turns >= windowTurns {
			return enough
		}
		return nil
	}, session)
	if err == enough {
		return start, nil
	}
	return 0, err
}
