// Package search finds words in the app's conversations. It keeps the text of every thread in a file
// of its own beside the thread database, without case or accents and packed in blocks, and looks
// through it: all that the user and the agents wrote is read faster than an index of words is asked.
// The file holds nothing of its own, so a damaged one is made again. The answers are those of
// src/agent-host/search.
package search

import (
	"bytes"
	"cmp"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/fold"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/threads"
)

// format is raised when the file changes in a way this program could not read.
const format = 1

// reclaimPages is how many free pages one step gives back.
const reclaimPages = 200

// session is what is known of a thread in the index. `mark` is when the thread last changed as far
// as the index holds it, and NULL until all of it was read; `changed` orders the sessions, and is
// NULL while the first reading goes on.
const sessionTable = `CREATE TABLE session (
  key     INTEGER PRIMARY KEY,
  id      TEXT NOT NULL UNIQUE,
  mark    INTEGER,
  changed INTEGER
) STRICT;`

var errOtherFormat = errors.New("the search index is of another format")

// Index is the file. It is not safe for use by several goroutines at once.
type Index struct {
	file string
	fold fold.Folder
	db   *sqlite.DB
	// said holds what a search of all sessions looks through, as it is, and steps the tool calls and
	// thoughts, which are most of the text and are looked through one session at a time.
	said, steps *store
}

// OpenIndex opens the file, making it when there is none or when it cannot be used.
func OpenIndex(file string, folder fold.Folder) (*Index, error) {
	index, err := connect(file, folder)
	if !isUnusable(err) {
		return index, err
	}
	if err := RemoveIndex(file); err != nil {
		return nil, err
	}
	return connect(file, folder)
}

// RemoveIndex deletes the file.
func RemoveIndex(file string) error {
	for _, suffix := range []string{"", "-wal", "-shm"} {
		if err := os.Remove(file + suffix); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

// isUnusable tells whether the file has to be made again.
func isUnusable(err error) bool {
	code := sqlite.Code(err)
	return code == sqlite.Corrupt || code == sqlite.NotADB ||
		errors.Is(err, errDamaged) || errors.Is(err, errOtherFormat)
}

func connect(file string, folder fold.Folder) (*Index, error) {
	if err := os.MkdirAll(filepath.Dir(file), 0o777); err != nil {
		return nil, err
	}
	db, err := sqlite.Open(file)
	if err != nil {
		return nil, err
	}
	index := &Index{file, folder, db, plain(db, "said"), compressed(db, "steps")}
	if err := index.prepare(); err != nil {
		db.Close()
		return nil, err
	}
	return index, nil
}

func (x *Index) prepare() error {
	// The text is folded by the rules of one language.
	wanted := int64(format << 1)
	if x.fold.Dotless {
		wanted++
	}
	version, err := x.db.Pragma("user_version")
	if err != nil {
		return err
	}
	tables, err := x.db.Value("SELECT count(*) FROM sqlite_master")
	if err != nil {
		return err
	}
	if sqlite.Int(tables) == 0 {
		// auto_vacuum takes effect only before the first table exists.
		if err := x.db.Script("PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL"); err != nil {
			return err
		}
		if err := x.db.Transaction(func() error {
			return x.db.Script(sessionTable + x.said.table() + x.steps.table() + fmt.Sprintf("PRAGMA user_version = %d", wanted))
		}); err != nil {
			return err
		}
	} else if version != wanted {
		return errOtherFormat
	}
	return x.db.Script("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -2000; PRAGMA temp_store = FILE")
}

// Close folds the write-ahead log into the file and closes it.
func (x *Index) Close() error { return errors.Join(x.db.FoldToClose(), x.db.Close()) }

// thread is a session's row.
type thread struct {
	key           int64
	mark, changed *int64
}

func (x *Index) thread(id string) (t *thread, err error) {
	err = x.db.Each("SELECT key, mark, changed FROM session WHERE id = ?", func(row []any) error {
		t = &thread{sqlite.Int(row[0]), sqlite.IntOrNil(row[1]), sqlite.IntOrNil(row[2])}
		return nil
	}, id)
	return t, err
}

func (x *Index) makeThread(id string) (*thread, error) {
	t, err := x.thread(id)
	if t != nil || err != nil {
		return t, err
	}
	if _, err := x.db.Exec("INSERT INTO session (id) VALUES (?)", id); err != nil {
		return nil, err
	}
	return x.thread(id)
}

// Marks is when each thread last changed as far as the index holds it; 0 for one not read whole.
func (x *Index) Marks() (map[string]int64, error) {
	marks := map[string]int64{}
	err := x.db.Each("SELECT id, mark FROM session", func(row []any) error {
		id, _ := sqlite.Text(row[0])
		marks[id] = sqlite.Int(row[1])
		return nil
	})
	return marks, err
}

// Remove drops sessions.
func (x *Index) Remove(ids []string) error {
	removed := false
	err := x.db.Transaction(func() error {
		for _, id := range ids {
			t, err := x.thread(id)
			if err != nil {
				return err
			}
			if t == nil {
				continue
			}
			removed = true
			if err := x.clear(t.key); err != nil {
				return err
			}
			if _, err := x.db.Exec("DELETE FROM session WHERE key = ?", t.key); err != nil {
				return err
			}
		}
		return nil
	})
	if err == nil && removed {
		_, err = x.db.Reclaim(reclaimPages)
	}
	return err
}

func (x *Index) clear(key int64) error {
	return errors.Join(x.said.cut(key, 0), x.steps.cut(key, 0))
}

func (x *Index) keep(m *threads.Message) kept {
	k := kept{pos: m.Pos, id: []byte(m.ID), text: []byte(x.fold.Text(m.Text))}
	if m.User {
		k.flags |= isUser
	}
	if m.Written {
		k.flags |= isWritten
	}
	return k
}

// Change is what became of a thread since the index was last told.
type Change struct {
	// Cut is the position from which on everything was dropped first, or negative for none.
	Cut int64
	// At are the positions written, in order. They are read from the thread database, so what they
	// hold may be newer than the change.
	At []int64
	// From and To are when the thread had last changed before and after. From is nil when the index
	// needs nothing of what was before: the thread is new, or all of it was written.
	From *int64
	To   int64
	// Open is set while the thread holds entries that were left out because they still run. The index
	// then stays behind, so that it reads the thread again should it never hear more. What follows
	// such a change begins from `From`, or from just before `To` without one.
	Open bool
}

// Apply brings a session up to a change. It tells whether the index lacks something from before.
func (x *Index) Apply(id string, c *Change, db *threads.DB) (behind bool, err error) {
	said, steps := make([]kept, len(c.At)), make([]kept, len(c.At))
	for i, pos := range c.At {
		said[i].pos, steps[i].pos = pos, pos
	}
	for from := 0; from < len(c.At); {
		to := from + 1
		for to < len(c.At) && c.At[to] == c.At[to-1]+1 {
			to++
		}
		start := c.At[from]
		if err := db.Each(id, start, c.At[to-1]+1, func(m threads.Message) error {
			into := steps
			if m.Everywhere {
				into = said
			}
			into[from+int(m.Pos-start)] = x.keep(&m)
			return nil
		}); err != nil {
			return false, err
		}
		from = to
	}
	err = x.db.Transaction(func() error {
		t, err := x.makeThread(id)
		if err != nil {
			return err
		}
		if c.Cut >= 0 {
			if err := errors.Join(x.said.cut(t.key, c.Cut), x.steps.cut(t.key, c.Cut)); err != nil {
				return err
			}
		}
		if err := errors.Join(x.said.change(t.key, said), x.steps.change(t.key, steps)); err != nil {
			return err
		}
		mark, reached := t.mark, c.To
		if c.Open {
			reached-- // No thread stays at this mark, so the index is behind until it hears more.
		}
		if behind = c.From != nil && (mark == nil || *mark < *c.From); !behind && (!c.Open || c.From == nil) &&
			(mark == nil || *mark < reached) {
			mark = &reached
		}
		changed := c.To
		if t.changed != nil {
			changed = max(changed, *t.changed)
		}
		_, err = x.db.Exec("UPDATE session SET mark = ?, changed = ? WHERE key = ?", value(mark), changed, t.key)
		return err
	})
	return behind, err
}

func value(n *int64) any {
	if n == nil {
		return nil
	}
	return *n
}

// Reading reads a whole thread in again, some of it at a time.
type Reading struct {
	index       *Index
	key         int64
	said, steps []kept
	sizes       [2]int
}

// Read begins with a session, whose text is dropped first. Its mark stays until the end.
func (x *Index) Read(id string) (r *Reading, err error) {
	err = x.db.Transaction(func() error {
		t, err := x.makeThread(id)
		if err != nil {
			return err
		}
		r = &Reading{index: x, key: t.key}
		return x.clear(t.key)
	})
	return r, err
}

// Add takes the next message.
func (r *Reading) Add(m *threads.Message) error {
	list, size, into := &r.steps, &r.sizes[1], r.index.steps
	if m.Everywhere {
		list, size, into = &r.said, &r.sizes[0], r.index.said
	}
	k := r.index.keep(m)
	*list = append(*list, k)
	if *size += len(k.text) + len(k.id) + 8; *size < blockSize {
		return nil
	}
	err := into.write(r.key, *list)
	*list, *size = (*list)[:0], 0
	return err
}

// End stores the rest. The index now holds the thread as it was at `mark`.
func (r *Reading) End(mark int64) error {
	x := r.index
	return x.db.Transaction(func() error {
		if err := errors.Join(x.said.write(r.key, r.said), x.steps.write(r.key, r.steps)); err != nil {
			return err
		}
		_, err := x.db.Exec("UPDATE session SET mark = ?, changed = max(ifnull(changed, 0), ?) WHERE key = ?", mark, mark, r.key)
		return err
	})
}

// Candidate is a session with messages that hold every word, and the latest of them.
type Candidate struct {
	Session string `json:"sessionId"`
	Pos     int64  `json:"pos"`
	// Matches is how many of its messages hold every word.
	Matches int   `json:"matches"`
	Updated int64 `json:"updatedAt"`
}

func asBytes(words []string) [][]byte {
	list := make([][]byte, len(words))
	for i, word := range words {
		list[i] = []byte(fold.Word(word))
	}
	return list
}

func holds(text []byte, words [][]byte) bool {
	for _, word := range words {
		if !bytes.Contains(text, word) {
			return false
		}
	}
	return true
}

// eachWith calls `use` with the messages of a block that hold every word.
func eachWith(block []byte, words [][]byte, use func(m *kept)) error {
	if !holds(block, words) {
		return nil
	}
	for len(block) > 0 {
		m, rest, err := nextKept(block)
		if err != nil {
			return err
		}
		if block = rest; holds(m.text, words) {
			use(&m)
		}
	}
	return nil
}

// Search finds the sessions with a message that holds every word, the last changed first. The words
// are folded.
func (x *Index) Search(words []string) ([]Candidate, error) {
	list := []Candidate{}
	if len(words) == 0 {
		return list, nil
	}
	looked := asBytes(words)
	found := map[int64]*Candidate{}
	if err := x.said.each(0, math.MaxInt64, false, func(id int64, block []byte) error {
		return eachWith(block, looked, func(m *kept) {
			c := found[id>>32]
			if c == nil {
				c = &Candidate{}
				found[id>>32] = c
			}
			c.Pos = m.pos
			c.Matches++
		})
	}); err != nil {
		return nil, err
	}
	for key, c := range found {
		if err := x.db.Each("SELECT id, changed FROM session WHERE key = ? AND changed IS NOT NULL", func(row []any) error {
			c.Session, _ = sqlite.Text(row[0])
			c.Updated = sqlite.Int(row[1])
			list = append(list, *c)
			return nil
		}, key); err != nil {
			return nil, err
		}
	}
	slices.SortFunc(list, func(a, b Candidate) int {
		return cmp.Or(cmp.Compare(b.Updated, a.Updated), strings.Compare(a.Session, b.Session))
	})
	return list, nil
}

// Match is a message of one session that holds every word.
type Match struct {
	Pos  int64  `json:"pos"`
	ID   string `json:"entryId"`
	Role string `json:"role"`
	// Times is how often it holds any of them.
	Times int `json:"occurrences"`
}

func role(user bool) string {
	if user {
		return "user"
	}
	return "agent"
}

func match(pos int64, id, text string, user bool, words []string) Match {
	return Match{pos, id, role(user), max(1, fold.Count(text, words))}
}

var errEnough = errors.New("enough")

// Find finds the messages of one session that hold every word, the oldest first. Of more than
// `limit` it keeps the newest and says so. With `written` it looks only at what the user and the
// agent wrote. `known` is false for a session the index does not hold.
func (x *Index) Find(id string, words []string, limit int, written bool) (list []Match, capped, known bool, err error) {
	t, err := x.thread(id)
	if err != nil || t == nil || t.changed == nil {
		return nil, false, false, err
	}
	looked := asBytes(words)
	folded := make([]string, len(looked))
	for i, word := range looked {
		folded[i] = string(word)
	}
	tables := []*store{x.said, x.steps}
	if written {
		tables = tables[:1]
	}
	for _, table := range tables {
		var found []Match
		err := table.each(first(t.key), first(t.key+1), true, func(_ int64, block []byte) error {
			var inBlock []Match
			if err := eachWith(block, looked, func(m *kept) {
				if !written || m.flags&isWritten != 0 {
					inBlock = append(inBlock, match(m.pos, string(m.id), string(m.text), m.flags&isUser != 0, folded))
				}
			}); err != nil {
				return err
			}
			slices.Reverse(inBlock)
			if found = append(found, inBlock...); len(found) > limit {
				return errEnough
			}
			return nil
		})
		if err != nil && err != errEnough {
			return nil, false, true, err
		}
		list = append(list, found...)
	}
	list, capped = newest(list, limit)
	return list, capped, true, nil
}

// newest keeps the last `limit` matches, in order.
func newest(list []Match, limit int) ([]Match, bool) {
	slices.SortFunc(list, func(a, b Match) int { return int(a.Pos - b.Pos) })
	if len(list) > limit {
		return list[len(list)-limit:], true
	}
	return list, false
}

// FindIn finds the same in a thread the index does not hold, straight from the thread database.
func FindIn(db *threads.DB, folder fold.Folder, id string, words []string, limit int, written bool) ([]Match, bool, error) {
	end, _, ok, err := db.State(id)
	if err != nil || !ok {
		return nil, false, err
	}
	looked := asBytes(words)
	folded := make([]string, len(looked))
	for i, word := range looked {
		folded[i] = string(word)
	}
	var list []Match
	for to := end; to > 0 && len(list) <= limit; to -= window {
		if err := db.Each(id, max(0, to-window), to, func(m threads.Message) error {
			if written && !m.Written {
				return nil
			}
			if text := folder.Text(m.Text); holds([]byte(text), looked) {
				list = append(list, match(m.Pos, m.ID, text, m.User, folded))
			}
			return nil
		}); err != nil {
			return nil, false, err
		}
	}
	list, capped := newest(list, limit)
	return list, capped, nil
}
