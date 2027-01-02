package store

import (
	"encoding/base64"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
)

// mostInside is how long the base64 of an image, a sound or a clip may be to stay in its entry.
const mostInside = 32 << 10

const emptySession = `{"title":null,"config":[],"commands":[],"usage":null,"subagent":null,"context":null,"sideChat":null,"speed":null,"lastRequest":null,"turnCache":null}`

// Positioned is an entry and its place in the conversation, in the order things came.
type Positioned struct {
	Pos   int64    `json:"pos"`
	Entry js.Value `json:"entry"`
}

// Head is the agent of a conversation and its own name for it.
type Head struct {
	AgentID      string `json:"agentId"`
	AcpSessionID string `json:"acpSessionId"`
}

// Change is one write of a conversation: ThreadWrite in src/agent-host/threads/model.ts.
type Change struct {
	Head Head `json:"head"`
	// Session is the session's view, kept as it was when absent.
	Session js.Value     `json:"session"`
	Entries []Positioned `json:"entries"`
	// Replace drops everything stored of the conversation first.
	Replace bool `json:"replace"`
	// Cut is the position from which the entries leave first.
	Cut *int64 `json:"cut"`
	// SetAside are the entries an edit took out, written whole; absent when they stay.
	SetAside *[]Positioned `json:"setAside"`
	Media    []Media       `json:"blobs"`
	// Keep are more hashes whose bytes stay.
	Keep []string `json:"keepBlobs"`
	// Checkpoint copies the write-ahead log into the database afterwards.
	Checkpoint bool `json:"checkpoint"`
	// ExpectEmpty refuses the write when the conversation has entries.
	ExpectEmpty bool `json:"expectEmpty"`
}

// Marks tell when a conversation last changed before a write, if it was there, and after it.
type Marks struct {
	Before *int64 `json:"before"`
	After  int64  `json:"after"`
}

// stored is a row of `threads`.
type stored struct {
	Head
	session string
	next    int64
	updated int64
}

func (s *Store) thread(session string) (row *stored, err error) {
	err = s.db.Each("SELECT agent_id, acp_session_id, session_json, next_pos, updated_at FROM threads WHERE session_id = ?", func(v []any) error {
		row = &stored{next: sqlite.Int(v[3]), updated: sqlite.Int(v[4])}
		row.AgentID, _ = sqlite.Text(v[0])
		row.AcpSessionID, _ = sqlite.Text(v[1])
		row.session, _ = sqlite.Text(v[2])
		return nil
	}, session)
	return row, err
}

// writing is one write on its way.
type writing struct {
	*Store
	session string
	made    map[string]bool // Files written for it, which go again when it fails.
	lone    map[string]bool // Files it named before, which go when nothing names them.
}

// Write stores new and changed entries in one transaction. A changed entry has to be at the position
// given: when it is not, or a new one's is taken, nothing changes and it fails with `conflict`.
func (s *Store) Write(session string, change *Change) (marks Marks, err error) {
	s.references.forget(session)
	err = s.read(func() error {
		w := &writing{s, session, map[string]bool{}, map[string]bool{}}
		if err := s.db.Transaction(func() (err error) {
			marks, err = w.write(change)
			return err
		}); err != nil {
			_ = s.pruneMedia(w.made)
			return err
		}
		if err := s.pruneMedia(w.lone); err != nil {
			return err
		}
		if change.Checkpoint {
			_ = s.db.CheckpointPassive() // The write is in the log already.
		}
		return nil
	})
	return marks, err
}

func (w *writing) write(change *Change) (marks Marks, err error) {
	prior, err := w.thread(w.session)
	if err != nil {
		return marks, err
	}
	var aside []Positioned
	if change.SetAside != nil {
		aside = *change.SetAside
	}
	keep := map[string]bool{}
	for _, hash := range change.Keep {
		keep[hash] = true
	}
	// Writing it whole drops the session's bytes and the outline's titles with its rows; those its
	// entries name stay, and so do the titles of messages that keep their position.
	var media kept
	var titles []Title
	before := prior
	if change.Replace {
		before = nil
		if media, titles, err = w.drop(change, prior, aside, keep); err != nil {
			return marks, err
		}
	}
	if change.ExpectEmpty && before != nil && before.next > 0 {
		return marks, &Failure{Code: "conflict", Message: fmt.Sprintf("Refusing to overwrite non-empty stored thread of session %s from an empty live session", w.session)}
	}
	row := stored{Head: change.Head, session: emptySession, updated: w.now()}
	if before != nil {
		row.session, row.next = before.session, before.next
	}
	if change.Session.IsObject() {
		row.session = string(change.Session)
	}
	for _, item := range change.Entries {
		row.next = max(row.next, item.Pos+1)
	}
	if prior != nil { // It only ever grows, so that the search index and every cache see each write.
		marks.Before = &prior.updated
		row.updated = max(row.updated, prior.updated+1)
	}
	marks.After = row.updated
	if _, err = w.db.Exec(`INSERT INTO threads (session_id, agent_id, acp_session_id, session_json, next_pos, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (session_id) DO UPDATE SET agent_id = excluded.agent_id, acp_session_id = excluded.acp_session_id,
			session_json = excluded.session_json, next_pos = excluded.next_pos, updated_at = excluded.updated_at`,
		w.session, row.AgentID, row.AcpSessionID, row.session, row.next, row.updated); err != nil {
		return marks, err
	}
	if err = w.restoreMedia(w.session, media); err != nil {
		return marks, err
	}
	for _, blob := range change.Media {
		if err = w.putMedia(w.session, blob, w.made); err != nil {
			return marks, err
		}
		delete(w.lone, blob.Hash)
	}
	if change.Cut != nil && !change.Replace {
		if _, err = w.db.Exec("DELETE FROM entries WHERE session_id = ? AND pos >= ?", w.session, *change.Cut); err != nil {
			return marks, err
		}
	}
	if err = w.entries(change.Entries); err != nil {
		return marks, err
	}
	if change.SetAside != nil {
		if err = w.aside(aside, keep, row.session); err != nil {
			return marks, err
		}
	}
	return marks, w.restoreTitles(titles, aside)
}

// Title is the title the outline shows for the message at a position.
type Title struct {
	Pos   int64  `json:"pos"`
	Title string `json:"title"`
}

// drop takes out everything stored of the conversation and gives back what has to stay.
func (w *writing) drop(change *Change, prior *stored, aside []Positioned, keep map[string]bool) (media kept, titles []Title, err error) {
	names := map[string]bool{}
	for hash := range keep {
		names[hash] = true
	}
	add := func(hash string) { names[hash] = true }
	for _, item := range slices.Concat(change.Entries, aside) {
		if e, ok := readEntry(item.Entry); ok {
			e.mediaNames(add)
		}
	}
	session := change.Session
	if !session.Exists() && prior != nil {
		session = js.Value(prior.session)
	}
	sideChatMedia(session, add)
	if media, err = w.keptMedia(w.session, names); err != nil {
		return media, nil, err
	}
	for _, hash := range media.before {
		w.lone[hash] = true
	}
	for _, row := range media.files {
		delete(w.lone, row.hash)
	}
	err = w.db.Each("SELECT pos, title FROM outline_titles WHERE session_id = ?", func(v []any) error {
		text, _ := sqlite.Text(v[1])
		titles = append(titles, Title{sqlite.Int(v[0]), text})
		return nil
	}, w.session)
	if err == nil {
		_, err = w.db.Exec("DELETE FROM threads WHERE session_id = ?", w.session)
	}
	return media, titles, err
}

func (w *writing) restoreTitles(titles []Title, aside []Positioned) error {
	if len(titles) == 0 {
		return nil
	}
	users := map[int64]bool{}
	for _, item := range aside {
		if e, ok := readEntry(item.Entry); ok && e.kind == "user" {
			users[item.Pos] = true
		}
	}
	for _, t := range titles {
		there := users[t.Pos]
		if !there {
			var err error
			if there, err = w.isUserAt(w.session, t.Pos); err != nil {
				return err
			}
		}
		if there {
			if err := w.putTitle(w.session, t.Pos, t.Title); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Store) isUserAt(session string, pos int64) (bool, error) {
	return s.exists("SELECT 1 FROM entries WHERE session_id = ? AND pos = ? AND kind = 'user'", session, pos)
}

func (s *Store) putTitle(session string, pos int64, text string) error {
	_, err := s.db.Exec(`INSERT INTO outline_titles (session_id, pos, title) VALUES (?, ?, ?)
		ON CONFLICT (session_id, pos) DO UPDATE SET title = excluded.title`, session, pos, text)
	return err
}

func (w *writing) entries(items []Positioned) error {
	items = slices.Clone(items)
	slices.SortStableFunc(items, func(a, b Positioned) int { return int(a.Pos - b.Pos) })
	read := make([]*entry, len(items))
	used := map[string]bool{}
	for i, item := range items {
		if e, ok := readEntry(item.Entry); ok {
			read[i] = e
			used[e.id] = true
		}
	}
	for i, item := range items {
		e := read[i]
		if e == nil {
			w.log("warn", "Skipped malformed entry at pos %d of session %s", item.Pos, w.session)
			continue
		}
		if e.id == "" {
			id, err := w.madeID(item.Pos, "entries", used)
			if err != nil {
				return err
			}
			w.log("warn", "Entry at pos %d of session %s had invalid id; storing as %s", item.Pos, w.session, id)
			e = e.named(id)
		}
		if err := w.entry(item.Pos, e); err != nil {
			return err
		}
	}
	return nil
}

func (w *writing) entry(pos int64, e *entry) error {
	inside, err := w.extract(e, nil)
	if err != nil {
		return err
	}
	row := w.codec.columns(inside, w.options.LegacyEntries)
	at, err := w.db.Value("SELECT pos FROM entries WHERE session_id = ? AND entry_id = ?", w.session, e.id)
	if err != nil {
		return err
	}
	if at != nil {
		if sqlite.Int(at) != pos {
			return &Failure{Code: "conflict", Message: fmt.Sprintf("Entry %s of session %s is stored at %d, not %d", e.id, w.session, sqlite.Int(at), pos)}
		}
		_, err = w.db.Exec("UPDATE entries SET json = ?, json_zstd = ? WHERE session_id = ? AND pos = ?", row.text, row.packed, w.session, pos)
		return err
	}
	previous, err := w.before(w.session, pos)
	if err != nil {
		return err
	}
	_, err = w.db.Exec("INSERT INTO entries (session_id, pos, turn, entry_id, kind, json, json_zstd) VALUES (?, ?, ?, ?, ?, ?, ?)",
		w.session, pos, e.turn(pos, previous), e.id, e.kind, row.text, row.packed)
	return err
}

func (s *Store) before(session string, pos int64) (previous *before, err error) {
	err = s.db.Each("SELECT kind, turn FROM entries WHERE session_id = ? AND pos < ? ORDER BY pos DESC LIMIT 1", func(v []any) error {
		kind, _ := sqlite.Text(v[0])
		previous = &before{kind, sqlite.Int(v[1])}
		return nil
	}, session, pos)
	return previous, err
}

// extract moves large images, sounds and clips out of an entry into the store, and adds their hashes
// to `names`.
func (w *writing) extract(e *entry, names map[string]bool) (*entry, error) {
	var failure error
	out := e.eachReference(func(raw js.Value) js.Value {
		if failure != nil || len(raw) <= mostInside {
			return nil
		}
		ref := raw.Object()
		data, ok := ref["data"].String()
		if !ok || !isMedia(ref["kind"]) || len(data) <= mostInside {
			return nil
		}
		bytes := fromBase64(data)
		mime, ok := ref["mimeType"].String()
		if !ok {
			mime = "undefined"
		}
		hash := hashOf(bytes)
		if failure = w.putMedia(w.session, Media{hash, mime, bytes}, w.made); failure != nil {
			return nil
		}
		if names != nil {
			names[hash] = true
		}
		return withMember(written(without(raw.Members(), "data")), "blob", quoted(hash))
	})
	return out, failure
}

// fromBase64 reads base64 as Buffer.from does: in either alphabet, past what does not belong to it
// and up to the first padding.
func fromBase64(text string) []byte {
	if bytes, err := base64.StdEncoding.DecodeString(text); err == nil {
		return bytes
	}
	text, _, _ = strings.Cut(text, "=")
	clean := make([]byte, 0, len(text))
	for _, c := range []byte(text) {
		switch {
		case c == '-':
			clean = append(clean, '+')
		case c == '_':
			clean = append(clean, '/')
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '+', c == '/':
			clean = append(clean, c)
		}
	}
	if len(clean)%4 == 1 {
		clean = clean[:len(clean)-1]
	}
	bytes, _ := base64.RawStdEncoding.DecodeString(string(clean))
	return bytes
}

// madeID is an id for an entry that has none: the one stored at its position, or a new one. Without
// it the write would fail forever.
func (w *writing) madeID(pos int64, table string, used map[string]bool) (string, error) {
	base := fmt.Sprintf("recovered:aside:%d", pos)
	if table == "entries" {
		base = fmt.Sprintf("recovered:%d", pos)
		there, err := w.db.Value("SELECT entry_id FROM entries WHERE session_id = ? AND pos = ?", w.session, pos)
		if err != nil {
			return "", err
		}
		if id, _ := sqlite.Text(there); id != "" {
			used[id] = true
			return id, nil
		}
	}
	for n := 1; ; n++ {
		id := base
		if n > 1 {
			id = fmt.Sprintf("%s#%d", base, n)
		}
		if used[id] {
			continue
		}
		if table == "entries" {
			taken, err := w.exists("SELECT 1 FROM entries WHERE session_id = ? AND entry_id = ?", w.session, id)
			if err != nil {
				return "", err
			}
			if taken {
				continue
			}
		}
		used[id] = true
		return id, nil
	}
}

// aside writes the entries an edit took out. The bytes and the outline's titles only the earlier
// ones named go, unless the conversation names them again, as after they were put back.
func (w *writing) aside(next []Positioned, keep map[string]bool, session string) error {
	before, err := w.storedAside(w.session)
	if err != nil {
		return err
	}
	names := map[string]bool{}
	add := func(hash string) { names[hash] = true }
	used := map[string]bool{}
	positions := map[int64]bool{}
	type item struct {
		pos int64
		*entry
	}
	var items []item
	for _, p := range next {
		e, ok := readEntry(p.Entry)
		if !ok {
			w.log("warn", "Skipped malformed set-aside entry at pos %d of session %s", p.Pos, w.session)
			continue
		}
		e.mediaNames(add)
		used[e.id] = true
		positions[p.Pos] = true
		items = append(items, item{p.Pos, e})
	}
	if _, err := w.db.Exec("DELETE FROM set_aside WHERE session_id = ?", w.session); err != nil {
		return err
	}
	for _, it := range items {
		e := it.entry
		if e.id == "" {
			id, err := w.madeID(it.pos, "set_aside", used)
			if err != nil {
				return err
			}
			w.log("warn", "Set-aside entry at pos %d of session %s had invalid id; storing as %s", it.pos, w.session, id)
			e = e.named(id)
		}
		inside, err := w.extract(e, names)
		if err != nil {
			return err
		}
		if _, err := w.db.Exec("INSERT INTO set_aside (session_id, pos, entry_id, json) VALUES (?, ?, ?, ?)", w.session, it.pos, e.id, w.codec.legacy(inside)); err != nil {
			return err
		}
	}
	sideChatMedia(js.Value(session), add)
	lone := map[string]bool{}
	for _, b := range before {
		b.mediaNames(func(hash string) {
			if !names[hash] && !keep[hash] {
				lone[hash] = true
			}
		})
	}
	if err := w.keepNamed(lone); err != nil {
		return err
	}
	for hash := range lone {
		if err := w.dropMedia(w.session, hash, w.lone); err != nil {
			return err
		}
	}
	for _, b := range before {
		if b.kind != "user" || positions[b.pos] {
			continue
		}
		if there, err := w.isUserAt(w.session, b.pos); err != nil || there {
			if err != nil {
				return err
			}
			continue
		}
		if _, err := w.db.Exec("DELETE FROM outline_titles WHERE session_id = ? AND pos = ?", w.session, b.pos); err != nil {
			return err
		}
	}
	return nil
}

type placed struct {
	pos int64
	*entry
}

// storedAside reads the entries that are set aside. One that cannot be read names nothing to keep.
func (s *Store) storedAside(session string) (all []placed, err error) {
	err = s.db.Each("SELECT pos, CAST(json AS BLOB) FROM set_aside WHERE session_id = ? ORDER BY pos", func(v []any) error {
		if raw, ok := s.codec.unpacked(v[1], nil); ok {
			if e, ok := readEntry(raw); ok {
				all = append(all, placed{sqlite.Int(v[0]), e})
			}
		}
		return nil
	}, session)
	return all, err
}

// enough ends a query early.
var enough = errors.New("enough")

// keepNamed takes out of `hashes` those an entry of the conversation names.
func (w *writing) keepNamed(hashes map[string]bool) error {
	if len(hashes) == 0 {
		return nil
	}
	err := w.db.Each("SELECT CAST(json AS BLOB), json_zstd FROM entries WHERE session_id = ?", func(v []any) error {
		raw, ok := w.codec.unpacked(v[0], v[1])
		if !ok {
			return nil
		}
		for hash := range hashes {
			if contains(raw, hash) {
				delete(hashes, hash)
			}
		}
		if len(hashes) == 0 {
			return enough
		}
		return nil
	}, w.session)
	if err == enough {
		return nil
	}
	return err
}
