package store

import (
	"encoding/base64"
	"math"
	"slices"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
)

// How far a page reaches: src/agent-host/threads/model.ts.
const (
	// pageEntries is how many entries a page reaches back at least, then on to the start of their turn.
	pageEntries = 60
	// pageLimit is where a longer turn is cut.
	pageLimit = 500
)

// end is above every position.
const end = math.MaxInt64

// View is what every read of a conversation begins with.
type View struct {
	Head    Head     `json:"head"`
	Session js.Value `json:"session,omitzero"`
	// CostCleared is set when the session's cost is another agent's or provider's, and counts no more.
	CostCleared bool `json:"costCleared,omitzero"`

	next, updated int64
}

// bare leaves out the session's view.
func (v *View) bare() *View { return &View{Head: v.Head} }

// view is nil for a session without a stored conversation, or one whose view is damaged.
func (s *Store) view(session string) (*View, error) {
	row, err := s.thread(session)
	if err != nil || row == nil {
		return nil, err
	}
	stored := js.ParseObject([]byte(row.session))
	if stored == nil {
		s.log("error", "The stored session view of %s does not parse", session)
		return nil, nil
	}
	view := &View{Head: row.Head, Session: js.Value(row.session), next: row.next, updated: row.updated}
	if stored.Object("usage")["cost"].IsNull() {
		return view, nil
	}
	view.CostCleared, err = s.exists("SELECT 1 FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = 'takeover' LIMIT 1", session)
	if err != nil || view.CostCleared {
		return view, err
	}
	err = s.each(`SELECT pos, CAST(json AS BLOB), json_zstd FROM entries INDEXED BY entries_by_kind
		WHERE session_id = ? AND kind = 'notice' AND (json_zstd IS NOT NULL OR instr(json, '"runsOn"') > 0)`,
		func(_ int64, raw []byte) error {
			if notice := js.ParseObject(raw); !notice["runsOn"].IsNull() {
				view.CostCleared = true
				return enough
			}
			return nil
		}, session)
	return view, err
}

// each calls `use` with the JSON of every entry of a query for its position and its two columns, nil
// for one that is damaged. `enough` ends it without an error.
func (s *Store) each(query string, use func(pos int64, raw []byte) error, values ...any) error {
	err := s.db.Each(query, func(row []any) error {
		raw, ok := s.codec.unpacked(row[1], row[2])
		if !ok {
			raw = nil
		}
		return use(sqlite.Int(row[0]), raw)
	}, values...)
	if err == enough {
		return nil
	}
	return err
}

// shown is an entry as the app reads it, with its sounds and clips put back, and its images too when
// they are `inline`; else they name their bytes. It is nil for a damaged one.
func (s *Store) shown(session string, pos int64, raw []byte, inline bool) (*entry, error) {
	e, ok := readEntry(raw)
	if !ok {
		s.log("error", "Entry %d of session %s does not parse", pos, session)
		return nil, nil
	}
	var failure error
	e = e.eachReference(func(raw js.Value) js.Value {
		if failure != nil || !contains(raw, `"blob"`) {
			return nil
		}
		ref := raw.Object()
		hash, ok := ref["blob"].String()
		if !ok {
			return nil
		}
		if kind, _ := ref["kind"].String(); kind == "image" && !inline {
			var there bool
			if there, failure = s.HasMedia(session, hash); there {
				return written([]js.Member{{Name: "kind", Value: ref["kind"]}, {Name: "mimeType", Value: ref["mimeType"]}, {Name: "blob", Value: ref["blob"]}})
			}
		} else {
			var media *Media
			if media, failure = s.media(session, hash); media != nil {
				data := jsonOf(base64.StdEncoding.EncodeToString(media.Data))
				return withMember(written(without(raw.Members(), "blob")), "data", data)
			}
		}
		s.log("warn", "Media %s of session %s is missing", hash, session)
		label, ok := ref["mimeType"].String()
		if !ok {
			label = "undefined"
		}
		return jsonOf(map[string]string{"kind": "unsupported", "label": label})
	})
	return e, failure
}

// Page is a stretch of a conversation.
type Page struct {
	*View
	Entries []Positioned `json:"entries"`
	// From is the position of the first entry, or the bound the page was read below when it is empty.
	From int64 `json:"from"`
	// Older is where the page before this one ends, nil at the start of the conversation.
	Older *int64 `json:"older"`
	// Newer is the next entry left out below the bound, nil when there is none.
	Newer *int64 `json:"newer"`
	// Plan is the latest plan when it lies before the page.
	Plan *Positioned `json:"plan"`
}

// Form is how the entries of a page come.
type Form struct {
	// Images is "inline" for an app that reads only the bytes.
	Images string `json:"images"`
	// Digest shortens the tool calls.
	Digest bool `json:"digest"`
}

func (s *Store) pageOf(session string, from, before int64, form Form) (page *Page, err error) {
	view, err := s.view(session)
	if err != nil || view == nil {
		return nil, err
	}
	page = &Page{View: view, Entries: []Positioned{}, From: from}
	whole := true
	show := func(pos int64, raw []byte) (*Positioned, error) {
		e, err := s.shown(session, pos, raw, form.Images == "inline")
		if err != nil || e == nil {
			whole = whole && err != nil
			return nil, err
		}
		if form.Digest {
			return &Positioned{pos, e.digested()}, nil
		}
		return &Positioned{pos, e.raw}, nil
	}
	err = s.each("SELECT pos, CAST(json AS BLOB), json_zstd FROM entries WHERE session_id = ? AND pos >= ? AND pos < ? ORDER BY pos",
		func(pos int64, raw []byte) error {
			item, err := show(pos, raw)
			if item == nil && err == nil {
				return enough
			}
			if item != nil {
				page.Entries = append(page.Entries, *item)
			}
			return err
		}, session, from, before)
	if err != nil || !whole {
		return nil, err
	}
	if page.Older, err = s.older(session, from); err != nil {
		return nil, err
	}
	err = s.each(latestPlan, func(pos int64, raw []byte) (err error) {
		if pos < from {
			page.Plan, err = show(pos, raw)
		}
		return err
	}, session)
	return page, err
}

const latestPlan = "SELECT pos, CAST(json AS BLOB), json_zstd FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = 'plan' ORDER BY pos DESC LIMIT 1"

// older is `from` when something is stored before it.
func (s *Store) older(session string, from int64) (*int64, error) {
	there, err := s.exists("SELECT 1 FROM entries WHERE session_id = ? AND pos < ? LIMIT 1", session, from)
	if !there {
		return nil, err
	}
	return &from, nil
}

func (s *Store) emptyPage(session string, at *int64, older bool) (*Page, error) {
	view, err := s.view(session)
	if err != nil || view == nil {
		return nil, err
	}
	page := &Page{View: view, Entries: []Positioned{}, From: view.next}
	if at != nil {
		page.From = *at
	}
	if older {
		page.Older, err = s.older(session, page.From)
	}
	return page, err
}

// number reads one number, nil without a row or for NULL.
func (s *Store) number(query string, values ...any) (*int64, error) {
	value, err := s.db.Value(query, values...)
	return sqlite.IntOrNil(value), err
}

// back is the position `most` entries before `before`, nil when there are fewer.
func (s *Store) back(session string, before int64, most int) (*int64, error) {
	return s.number("SELECT pos FROM entries WHERE session_id = ? AND pos < ? ORDER BY pos DESC LIMIT 1 OFFSET ?", session, before, most-1)
}

// turnFrom is the start of the turn that holds the first entry from `pos` on.
func (s *Store) turnFrom(session string, pos int64) (*int64, error) {
	return s.number("SELECT turn FROM entries WHERE session_id = ? AND pos >= ? ORDER BY pos LIMIT 1", session, pos)
}

// Page reads the page that ends below `before`, or the latest one: at least pageEntries entries back
// to the start of their turn, cut at pageLimit. With `reach` it goes back toward the start of the
// turn that holds that position. It is nil without a stored conversation, or when an entry is
// damaged.
func (s *Store) Page(session string, before, reach *int64, form Form) (page *Page, err error) {
	err = s.read(func() error {
		bound := int64(end)
		if before != nil {
			bound = *before
		}
		var from *int64
		if reach != nil && *reach < bound {
			if from, err = s.turnFrom(session, *reach); err != nil {
				return err
			}
			if from == nil || *from > *reach {
				from = reach
			}
		} else if from, err = s.number(`SELECT MIN(turn) FROM (
			SELECT turn FROM entries WHERE session_id = ? AND pos < ? ORDER BY pos DESC LIMIT ?)`, session, bound, pageEntries); err != nil {
			return err
		}
		if from == nil {
			page, err = s.emptyPage(session, before, false)
			return err
		}
		floor, err := s.back(session, bound, pageLimit)
		if err != nil {
			return err
		}
		if floor != nil {
			from = new(max(*from, *floor))
		}
		page, err = s.pageOf(session, *from, bound, form)
		return err
	})
	return page, err
}

// Tail reads everything from a position on.
func (s *Store) Tail(session string, from int64, form Form) (page *Page, err error) {
	err = s.read(func() error {
		page, err = s.pageOf(session, from, end, form)
		return err
	})
	return page, err
}

// Around is where a window starts: a position or an entry, and back from there to the start of its
// turn unless that is refused.
type Around struct {
	From  *int64  `json:"from"`
	Entry *string `json:"entryId"`
	Align *bool   `json:"alignTurn"`
}

// Window reads at most pageLimit entries below `before` around a target, with room after it.
func (s *Store) Window(session string, before int64, around Around, form Form) (page *Page, err error) {
	err = s.read(func() error {
		page, err = s.window(session, before, around, form)
		return err
	})
	return page, err
}

func (s *Store) window(session string, before int64, around Around, form Form) (*Page, error) {
	target := around.From
	if target == nil && around.Entry != nil {
		var err error
		if target, err = s.position(session, *around.Entry); err != nil {
			return nil, err
		}
	}
	if target == nil || *target >= before {
		return s.emptyPage(session, &before, true)
	}
	start := *target
	if around.Align == nil || *around.Align {
		turn, err := s.turnFrom(session, *target)
		if err != nil {
			return nil, err
		}
		if turn != nil {
			start = min(start, *turn)
		}
		floor, err := s.back(session, *target, pageLimit-pageEntries)
		if err != nil {
			return nil, err
		}
		if floor != nil {
			start = max(start, *floor)
		}
	}
	type place struct{ pos, turn int64 }
	var places []place
	if err := s.db.Each("SELECT pos, turn FROM entries WHERE session_id = ? AND pos >= ? AND pos < ? ORDER BY pos LIMIT ?", func(v []any) error {
		places = append(places, place{sqlite.Int(v[0]), sqlite.Int(v[1])})
		return nil
	}, session, start, before, pageLimit+1); err != nil {
		return nil, err
	}
	if len(places) == 0 {
		return s.emptyPage(session, &start, true)
	}
	most := min(len(places), pageLimit)
	at := max(0, slices.IndexFunc(places[:most], func(p place) bool { return p.pos >= *target }))
	last := min(most, at+pageEntries)
	for last < most && places[last].turn == places[last-1].turn {
		last++
	}
	// What is left before `before` is not worth a page of its own when it is short.
	if len(places) <= pageLimit && most-last <= pageEntries {
		last = most
	}
	bound := before
	var newer *int64
	if last < len(places) {
		bound = places[last].pos
		newer = &bound
	}
	page, err := s.pageOf(session, places[0].pos, bound, form)
	if page != nil {
		page.Newer = newer
	}
	return page, err
}

func (s *Store) position(session, id string) (*int64, error) {
	return s.number("SELECT pos FROM entries WHERE session_id = ? AND entry_id = ?", session, id)
}

// View reads the session's view alone.
func (s *Store) View(session string) (view *View, err error) {
	err = s.read(func() error { view, err = s.view(session); return err })
	return view, err
}

// Part is some of a conversation's entries, by the head of its session.
type Part struct {
	*View
	Entries []Positioned `json:"entries"`
}

// some reads entries of a conversation, those of several queries in turn. Damaged ones are left out.
func (s *Store) some(session string, inline bool, read func(add func(pos int64, raw []byte) error) error) (part *Part, err error) {
	err = s.read(func() error {
		view, err := s.view(session)
		if err != nil || view == nil {
			return err
		}
		part = &Part{view.bare(), []Positioned{}}
		return read(func(pos int64, raw []byte) error {
			e, err := s.shown(session, pos, raw, inline)
			if e != nil {
				part.Entries = append(part.Entries, Positioned{pos, e.raw})
			}
			return err
		})
	})
	return part, err
}

// Entry reads one entry by its id.
func (s *Store) Entry(session, id string, form Form) (*Part, error) {
	return s.some(session, form.Images == "inline", func(add func(int64, []byte) error) error {
		return s.each("SELECT pos, CAST(json AS BLOB), json_zstd FROM entries WHERE session_id = ? AND entry_id = ?", add, session, id)
	})
}

// OfKind reads the entries of one kind, newest first.
func (s *Store) OfKind(session, kind string) (*Part, error) {
	return s.some(session, false, func(add func(int64, []byte) error) error {
		return s.each("SELECT pos, CAST(json AS BLOB), json_zstd FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = ? ORDER BY pos DESC", add, session, kind)
	})
}

// titleTurns is how many of the last turns a title is made from, besides the first.
const titleTurns = 12

// ForTitle reads what the user and the agent wrote in the first turn and the last ones.
func (s *Store) ForTitle(session string) (*Part, error) {
	return s.some(session, false, func(add func(int64, []byte) error) error {
		var turns []int64
		turn := func(v []any) error { turns = append(turns, sqlite.Int(v[0])); return nil }
		if err := s.db.Each("SELECT turn FROM entries WHERE session_id = ? AND kind IN ('user', 'agent') ORDER BY pos LIMIT 1", turn, session); err != nil {
			return err
		}
		if err := s.db.Each("SELECT DISTINCT turn FROM entries WHERE session_id = ? AND kind IN ('user', 'agent') ORDER BY pos DESC LIMIT ?", turn, session, titleTurns); err != nil {
			return err
		}
		slices.Sort(turns)
		for _, turn := range slices.Compact(turns) {
			if err := s.each("SELECT pos, CAST(json AS BLOB), json_zstd FROM entries WHERE session_id = ? AND turn = ? AND kind IN ('user', 'agent') ORDER BY pos", add, session, turn); err != nil {
				return err
			}
		}
		return nil
	})
}

// Reply is what the agent wrote last.
type Reply struct {
	*View
	Reply *string `json:"reply"`
}

// LatestReply reads the agent's messages of the last turn that has any, and nothing when the user
// has written since.
func (s *Store) LatestReply(session string) (reply *Reply, err error) {
	err = s.read(func() error {
		view, err := s.view(session)
		if err != nil || view == nil {
			return err
		}
		reply = &Reply{View: view.bare()}
		var parts []string
		err = s.db.Each("SELECT kind, CAST(json AS BLOB), json_zstd FROM entries WHERE session_id = ? ORDER BY pos DESC", func(v []any) error {
			kind, _ := sqlite.Text(v[0])
			if len(parts) > 0 && kind != "agent" && kind != "thought" {
				return enough
			}
			if kind != "agent" && kind != "user" {
				return nil
			}
			raw, _ := s.codec.unpacked(v[1], v[2])
			e, ok := readEntry(raw)
			if !ok {
				return nil
			}
			if kind == "user" {
				if !e.member("steered").IsTrue() {
					return enough
				}
			} else if text, _ := js.ParseObject(raw)["markdown"].String(); js.Trim(text) != "" {
				parts = append(parts, text)
			}
			return nil
		}, session)
		if err == enough {
			err = nil
		}
		if len(parts) > 0 {
			slices.Reverse(parts)
			reply.Reply = new(strings.Join(parts, "\n\n"))
		}
		return err
	})
	return reply, err
}

// History is some of a session's turns.
type History struct {
	*View
	// Total is how many turns the session has, and First the number of the first one read, from 1.
	Total int `json:"total"`
	First int `json:"first"`
	// Agent had the session when the first turn read began, nil for its first one.
	Agent   *string      `json:"agentId"`
	Entries []Positioned `json:"entries"`
}

// Turns reads the `limit` turns before turn `before`, which messages of the user open that were not
// sent into a running one. Entries from `cut` on, an edit's that was not stored, are left out.
func (s *Store) Turns(session string, before *int64, limit int, cut *string) (history *History, err error) {
	err = s.read(func() error {
		view, err := s.view(session)
		if err != nil || view == nil {
			return err
		}
		bound := int64(end)
		if cut != nil {
			at, err := s.position(session, *cut)
			if err != nil {
				return err
			}
			if at != nil {
				bound = *at
			}
		}
		type takeover struct {
			pos   int64
			agent string
		}
		var starts []int64
		var takeovers []takeover
		err = s.each(`SELECT pos, CAST(json AS BLOB), json_zstd FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = 'user'
			UNION ALL SELECT pos, CAST(json AS BLOB), json_zstd FROM entries INDEXED BY entries_by_kind WHERE session_id = ? AND kind = 'takeover'
			ORDER BY pos`, func(pos int64, raw []byte) error {
			if pos >= bound {
				return enough
			}
			e, ok := readEntry(raw)
			if !ok {
				s.log("error", "Entry %d of session %s does not parse", pos, session)
			} else if e.kind == "takeover" {
				agent, _ := e.member("agentId").String()
				takeovers = append(takeovers, takeover{pos, agent})
			} else if e.kind == "user" && !e.member("steered").IsTrue() {
				starts = append(starts, pos)
			}
			return nil
		}, session, session)
		if err != nil {
			return err
		}
		last := len(starts)
		if before != nil {
			last = min(last, int(*before-1))
		}
		first := max(0, last-limit)
		history = &History{View: view.bare(), Total: len(starts), First: first + 1, Entries: []Positioned{}}
		if first >= last {
			return nil
		}
		from := starts[first]
		if last < len(starts) {
			bound = starts[last]
		}
		for _, t := range takeovers {
			if t.pos < from {
				history.Agent = &t.agent
			}
		}
		return s.each("SELECT pos, CAST(json AS BLOB), json_zstd FROM entries WHERE session_id = ? AND pos >= ? AND pos < ? ORDER BY pos", func(pos int64, raw []byte) error {
			e, err := s.shown(session, pos, raw, false)
			if e != nil {
				history.Entries = append(history.Entries, Positioned{pos, e.raw})
			}
			return err
		}, session, from, bound)
	})
	return history, err
}
