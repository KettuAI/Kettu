package store

import (
	"regexp"
	"strings"
	"time"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
)

const (
	// sentSessions and sentTime are where a page of the copies that are referred to ends, so that
	// the reads of an open session never wait for all of them.
	sentSessions = 500
	sentTime     = 15 * time.Millisecond
	// mostPages is how many free pages are given back after a removal: each is moved first.
	mostPages = 200
)

// A copy of a file a message was sent with is named by the SHA-256 of its bytes, and a message holds
// its link or its path, however its separators are escaped. So the names are found in the JSON as it
// is stored, and every one of them has this in it.
const sentFolder = "attachments"

var sentCopy = regexp.MustCompile(`(?i)attachments(?:[\\/]|%2F|%5C)+sent(?:[\\/]|%2F|%5C)+([0-9a-f]{64})`)

// Sent is which of those copies some of the sessions refer to.
type Sent struct {
	Hashes   []string `json:"hashes"`
	Sessions []string `json:"sessionIds"`
	// After starts the next page, nil at the end.
	After *string `json:"after"`
}

type hashes struct {
	all  []string
	seen map[string]bool
}

func (h *hashes) in(raw []byte) {
	if !contains(raw, sentFolder) {
		return
	}
	for _, match := range sentCopy.FindAllSubmatch(raw, -1) {
		if hash := strings.ToLower(string(match[1])); !h.seen[hash] {
			h.seen[hash] = true
			h.all = append(h.all, hash)
		}
	}
}

func newHashes() *hashes { return &hashes{[]string{}, map[string]bool{}} }

// inMessages looks at the user's messages, the only entries that hold them.
func (h *hashes) inMessages(s *Store, session string) error {
	return s.each(`SELECT pos, CAST(json AS BLOB), json_zstd FROM entries INDEXED BY entries_by_kind
			WHERE session_id = ? AND kind = 'user' AND (json_zstd IS NOT NULL OR instr(json, 'attachments') > 0)
		UNION ALL SELECT pos, CAST(json AS BLOB), NULL FROM set_aside WHERE session_id = ? AND instr(json, 'attachments') > 0`,
		func(_ int64, raw []byte) error { h.in(raw); return nil }, session, session)
}

// SentAfter reads them for the sessions after one, and with the last of them those the workflows'
// tasks refer to, whose steps are given the path of a file the user added.
func (s *Store) SentAfter(after string) (sent *Sent, err error) {
	err = s.attempt(func() error {
		until := time.Now().Add(sentTime)
		found := newHashes()
		sent = &Sent{Sessions: []string{}}
		type row struct {
			session string
			view    []byte
		}
		var rows []row
		if err := s.db.Each(`SELECT session_id, CASE WHEN instr(session_json, 'attachments') > 0 THEN CAST(session_json AS BLOB) END
			FROM threads WHERE session_id > ? ORDER BY session_id LIMIT ?`, func(v []any) error {
			session, _ := sqlite.Text(v[0])
			view, _ := v[1].([]byte)
			rows = append(rows, row{session, view})
			return nil
		}, after, sentSessions); err != nil {
			return err
		}
		for _, row := range rows {
			if err := found.inMessages(s, row.session); err != nil {
				return err
			}
			found.in(row.view)
			sent.Sessions = append(sent.Sessions, row.session)
			if time.Now().After(until) {
				break
			}
		}
		if n := len(sent.Sessions); n < len(rows) || len(rows) == sentSessions {
			sent.After = &sent.Sessions[n-1]
		} else if err := s.db.Each("SELECT CAST(json AS BLOB) FROM workflow_tasks WHERE instr(json, 'attachments') > 0", func(v []any) error {
			raw, _ := v[0].([]byte)
			found.in(raw)
			return nil
		}); err != nil {
			return err
		}
		sent.Hashes = found.all
		return nil
	})
	return sent, err
}

// Remove drops the conversations of these sessions with their media, and tells which copies of sent
// files they referred to.
func (s *Store) Remove(sessions []string) (sent []string, err error) {
	sent = []string{}
	for _, session := range sessions {
		s.references.forget(session)
	}
	err = s.read(func() error {
		found := newHashes()
		media := map[string]bool{}
		if err := s.db.Transaction(func() error {
			for _, session := range sessions {
				if err := found.inMessages(s, session); err != nil {
					return err
				}
				row, err := s.thread(session)
				if err != nil {
					return err
				}
				if row != nil {
					found.in([]byte(row.session))
				}
				named, err := s.texts("SELECT hash FROM blob_refs WHERE session_id = ?", session)
				if err != nil {
					return err
				}
				for _, hash := range named {
					media[hash] = true
				}
			}
			for _, session := range sessions {
				if _, err := s.db.Exec("DELETE FROM threads WHERE session_id = ?", session); err != nil {
					return err
				}
				if _, err := s.db.Exec("DELETE FROM origins WHERE session_id = ?", session); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return err
		}
		sent = found.all
		if err := s.pruneMedia(media); err != nil {
			return err
		}
		_, err := s.db.Reclaim(mostPages)
		return err
	})
	return sent, err
}

// Origin is who sent a message that Kettu marked, which the app reads.
type Origin struct {
	Text   string   `json:"text"`
	Origin js.Value `json:"origin"`
}

// Origins reads who sent a session's marked messages, in the order they were added.
func (s *Store) Origins(session string) (origins []Origin, err error) {
	origins = []Origin{}
	err = s.read(func() error {
		return s.db.Each("SELECT text, CAST(json AS BLOB) FROM origins WHERE session_id = ? ORDER BY seq", func(v []any) error {
			raw, _ := v[1].([]byte)
			if origin, err := js.Parse(raw); err == nil && origin.IsObject() {
				text, _ := sqlite.Text(v[0])
				origins = append(origins, Origin{text, origin})
			}
			return nil
		}, session)
	})
	return origins, err
}

// PutOrigin keeps who sent a message, after the session's others.
func (s *Store) PutOrigin(session string, origin Origin) error {
	return s.read(func() error {
		_, err := s.db.Exec(`INSERT INTO origins (session_id, seq, text, json)
			SELECT ?, COALESCE(MAX(seq), -1) + 1, ?, ? FROM origins WHERE session_id = ?`, session, origin.Text, string(origin.Origin), session)
		return err
	})
}
