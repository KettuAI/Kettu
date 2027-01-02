package store

import (
	"fmt"
	"strconv"
	"time"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
)

const (
	// mostAtOnce is how many entries a step looks at, and longestStep when it stops before.
	mostAtOnce  = 16
	longestStep = 20 * time.Millisecond
	// mostEmpty is how many sessions without any a step goes past.
	mostEmpty = 32
	// pagesAtOnce is how many free pages a step gives back.
	pagesAtOnce = 500
)

// Tidying goes once through what earlier versions stored and makes it smaller, a short step at a time.
// `maintenance_state` keeps how far it came, so that any version goes on where another stopped.
type Tidying struct {
	store  *Store
	passes []*pass
}

// Tidy begins with the work, or goes on with it.
func (s *Store) Tidy() *Tidying {
	return &Tidying{s, []*pass{
		{
			store: s, key: "diff_compaction_v1", counted: "compacted", kinds: []string{"tool"},
			query: `SELECT pos, CAST(json AS BLOB), json_zstd FROM entries INDEXED BY entries_by_kind
				WHERE session_id = ? AND kind = ? AND pos > ?
					AND (json_zstd IS NOT NULL OR octet_length(json) > ` + strconv.Itoa(wholeFrom) + ` OR substr(json, 1, 5) = 'KTGZ:')
				ORDER BY pos LIMIT ` + strconv.Itoa(mostAtOnce),
			change: func(e *entry) (columns, int, bool) {
				shorter := e.compacted()
				if shorter == nil {
					return columns{}, 0, false
				}
				return s.codec.columns(shorter, s.options.LegacyEntries), unitsOf(e.raw) - unitsOf(shorter.raw), true
			},
			done: func(p *pass) {
				s.log("info", "Compacted %d legacy edit diff(s) (saved %s raw, %s stored)", p.changed, sizeOf(p.raw), sizeOf(p.stored))
			},
		},
		{
			store: s, key: "ktgz_backfill_v1", counted: "compressed", kinds: []string{"tool", "thought", "agent"},
			query: `SELECT pos, CAST(json AS BLOB), json_zstd FROM entries INDEXED BY entries_by_kind
				WHERE session_id = ? AND kind = ? AND pos > ?
					AND json_zstd IS NULL AND substr(json, 1, 5) <> 'KTGZ:' AND octet_length(json) >= ` + strconv.Itoa(packFrom) + `
				ORDER BY pos LIMIT ` + strconv.Itoa(mostAtOnce),
			change: func(e *entry) (columns, int, bool) {
				text := s.codec.legacy(e)
				return columns{text: text}, 0, len(text) < len(e.raw)
			},
			done: func(p *pass) {
				s.log("info", "Backfilled KTGZ compression for %d legacy entry(ies) (saved %s stored)", p.changed, sizeOf(p.stored))
			},
		},
	}}
}

// Step does some of the work and tells whether all of it is done.
func (t *Tidying) Step() (done bool, err error) {
	for _, p := range t.passes {
		if done, err := p.step(); err != nil || !done {
			return false, err
		}
	}
	return true, nil
}

// pass is one way through every session, by their ids, with those of its entries that `query` finds.
type pass struct {
	store *Store
	key   string
	kinds []string
	query string
	// change gives an entry's new columns and how much shorter its JSON is; ok is false when it stays.
	change func(e *entry) (row columns, shorter int, ok bool)
	done   func(p *pass)

	// counted is the name of the number of changed entries where the progress is kept.
	counted string
	read    bool
	progress
}

// progress is how far a pass came: after the entry at `pos` of one kind in the session, or when there
// is none, after the last session that was finished.
type progress struct {
	status        string
	session, last *string
	kind          int
	pos           int64

	scanned, changed, raw, stored int64
}

const (
	running = "running"
	// vacuuming gives the pages that got free back to the file system.
	vacuuming = "vacuuming"
	finished  = "done"
)

func (p *pass) step() (done bool, err error) {
	if !p.read {
		if err := p.resume(); err != nil {
			return false, err
		}
		p.read = true
	}
	switch p.status {
	case running:
		for range mostEmpty {
			if p.session == nil {
				if more, err := p.next(); err != nil || !more {
					return p.status == finished, err
				}
			}
			if seen, err := p.batch(); err != nil || seen {
				return false, err
			}
		}
		return false, p.keep()
	case vacuuming:
		var pages sqlite.Reclaimed
		if err := p.store.attempt(func() (err error) {
			pages, err = p.store.db.Reclaim(pagesAtOnce)
			return err
		}); err != nil {
			return false, err
		}
		if pages.Possible && pages.After > 0 && pages.After < pages.Before {
			return false, nil
		}
		if err := p.store.attempt(p.store.db.CheckpointPassive); err != nil {
			return false, err
		}
		p.status = finished
		if err := p.keep(); err != nil {
			return false, err
		}
		if p.changed > 0 {
			p.done(p)
		}
	}
	return true, nil
}

// next goes on to the next session; more is false when there is none.
func (p *pass) next() (more bool, err error) {
	var id any
	if err := p.store.attempt(func() (err error) {
		if p.last == nil {
			id, err = p.store.db.Value("SELECT session_id FROM threads ORDER BY session_id LIMIT 1")
		} else {
			id, err = p.store.db.Value("SELECT session_id FROM threads WHERE session_id > ? ORDER BY session_id LIMIT 1", *p.last)
		}
		return err
	}); err != nil {
		return false, err
	}
	if p.session = sqlite.TextOrNil(id); p.session != nil {
		p.kind, p.pos = 0, -1
		return true, nil
	}
	p.status = finished
	if p.changed > 0 {
		p.status = vacuuming
	}
	return false, p.keep()
}

// batch changes the next entries of a session and tells whether there were any. What they become is
// written together with how far that is.
func (p *pass) batch() (seen bool, err error) {
	s := p.store
	type change struct {
		pos int64
		columns
	}
	after := p.progress
	err = s.attempt(func() error {
		return s.db.Transaction(func() error {
			var changes []change
			scanned := 0
			began := time.Now()
			err := s.db.Each(p.query, func(v []any) error {
				scanned++
				after.pos = sqlite.Int(v[0])
				if raw, ok := s.codec.unpacked(v[1], v[2]); ok {
					if e, ok := readEntry(raw); ok {
						if row, shorter, ok := p.change(e); ok {
							changes = append(changes, change{after.pos, row})
							after.changed++
							after.raw += int64(shorter)
							before, _ := v[1].([]byte)
							after.stored += max(0, int64(storedLength(len(before), v[2])-storedLength(len(row.text), row.packed)))
						}
					}
				}
				if time.Since(began) > longestStep {
					return enough
				}
				return nil
			}, *p.session, p.kinds[p.kind], p.pos)
			if err != nil && err != enough {
				return err
			}
			for _, c := range changes {
				if _, err := s.db.Exec("UPDATE entries SET json = ?, json_zstd = ? WHERE session_id = ? AND pos = ?", c.text, c.packed, *p.session, c.pos); err != nil {
					return err
				}
			}
			seen = scanned > 0
			after.scanned += int64(scanned)
			more := err == enough || scanned == mostAtOnce
			if !more {
				after.pos = -1
				if after.kind++; after.kind == len(p.kinds) {
					after.kind, after.session, after.last = 0, nil, p.session
				}
			}
			if len(changes) > 0 || more {
				return p.write(after)
			}
			return nil
		})
	})
	if err != nil {
		return false, err
	}
	freed := after.changed > p.changed
	p.progress = after
	if freed {
		err = s.attempt(func() error {
			_, err := s.db.Reclaim(pagesAtOnce)
			return err
		})
	}
	return seen, err
}

// storedLength is how many bytes an entry takes in the database: its packed form or else its text.
func storedLength(text int, packed any) int {
	if data, _ := packed.([]byte); len(data) > 0 {
		return len(data)
	}
	return text
}

// resume reads how far the pass came. What does not read starts it over, which changes nothing twice.
func (p *pass) resume() error {
	p.progress = progress{status: running, pos: -1}
	var kept any
	if err := p.store.attempt(func() (err error) {
		kept, err = p.store.db.Value("SELECT value FROM maintenance_state WHERE key = ?", p.key)
		return err
	}); err != nil {
		return err
	}
	text, _ := sqlite.Text(kept)
	value, err := js.Parse([]byte(text))
	o := value.Object()
	status, _ := o["status"].String()
	if err != nil || status != running && status != vacuuming && status != finished {
		return nil
	}
	p.status = status
	if id, ok := o["sessionId"].String(); ok {
		p.session = &id
	}
	if id, ok := o["lastSessionId"].String(); ok {
		p.last = &id
	}
	if pos, ok := o["pos"].SafeInteger(); ok && pos >= -1 {
		p.pos = pos
	}
	if kind, ok := o["kindIndex"].SafeInteger(); ok && kind >= 0 && kind < int64(len(p.kinds)) {
		p.kind = int(kind)
	}
	p.scanned, p.changed = o["scanned"].Count(), o[p.counted].Count()
	p.raw, p.stored = o["rawBytesSaved"].Count(), o["storedBytesSaved"].Count()
	return nil
}

func (p *pass) keep() error {
	return p.store.attempt(func() error { return p.write(p.progress) })
}

func (p *pass) write(at progress) error {
	id := func(id *string) js.Value {
		if id == nil {
			return js.Value("null")
		}
		return quoted(*id)
	}
	number := func(n int64) js.Value { return strconv.AppendInt(nil, n, 10) }
	value := []js.Member{{Name: "status", Value: quoted(at.status)}, {Name: "sessionId", Value: id(at.session)}}
	if len(p.kinds) > 1 {
		value = append(value, js.Member{Name: "kindIndex", Value: number(int64(at.kind))})
	}
	value = append(value,
		js.Member{Name: "pos", Value: number(at.pos)},
		js.Member{Name: "lastSessionId", Value: id(at.last)},
		js.Member{Name: "scanned", Value: number(at.scanned)},
		js.Member{Name: p.counted, Value: number(at.changed)})
	if len(p.kinds) == 1 {
		value = append(value, js.Member{Name: "rawBytesSaved", Value: number(at.raw)})
	}
	value = append(value, js.Member{Name: "storedBytesSaved", Value: number(at.stored)})
	_, err := p.store.db.Exec(`INSERT INTO maintenance_state (key, value, updated_at) VALUES (?, ?, ?)
		ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, p.key, string(written(value)), p.store.now())
	return err
}

func sizeOf(bytes int64) string {
	switch {
	case bytes >= 1<<20:
		return fmt.Sprintf("%.1f MiB", float64(bytes)/(1<<20))
	case bytes >= 1<<10:
		return fmt.Sprintf("%.1f KiB", float64(bytes)/(1<<10))
	}
	return fmt.Sprintf("%d B", bytes)
}
