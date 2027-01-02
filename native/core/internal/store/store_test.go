package store

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"path/filepath"
	"testing"

	"github.com/kettuai/kettu/native/core/internal/js"
)

// tables are what a conversation is written to. The app gives the real ones; its own tests, which
// `pnpm test:core` runs against this program, cover the rest.
const tables = `
	CREATE TABLE threads (session_id TEXT PRIMARY KEY, agent_id TEXT, acp_session_id TEXT, session_json TEXT, next_pos INTEGER, updated_at INTEGER) STRICT;
	CREATE TABLE entries (session_id TEXT, pos INTEGER, turn INTEGER, entry_id TEXT, kind TEXT, json TEXT, json_zstd BLOB, PRIMARY KEY (session_id, pos)) STRICT, WITHOUT ROWID;
	CREATE UNIQUE INDEX entries_by_id ON entries (session_id, entry_id);
	CREATE INDEX entries_by_kind ON entries (session_id, kind, pos);
	CREATE TABLE blobs (session_id TEXT, hash TEXT, mime TEXT, data BLOB, PRIMARY KEY (session_id, hash)) STRICT, WITHOUT ROWID;
	CREATE TABLE blob_refs (session_id TEXT, hash TEXT, mime TEXT, size INTEGER, PRIMARY KEY (session_id, hash)) STRICT, WITHOUT ROWID;`

func open(t *testing.T) *Store {
	schema := make([]string, version)
	schema[0] = tables
	s, err := Open(Options{File: filepath.Join(t.TempDir(), "threads.db"), Schema: schema}, func(level, format string, values ...any) {
		t.Logf(level+": "+format, values...)
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func reply(pos int64, text string) *Change {
	entry := js.Value(fmt.Sprintf(`{"kind":"agent","id":"a%d","markdown":%q,"attachments":[],"streaming":false}`, pos, text))
	return &Change{Head: Head{AgentID: "codex", AcpSessionID: "a"}, Entries: []Positioned{{pos, entry}}}
}

// A database that gets no page more, as on a full disk, refuses a write and keeps what it has.
func TestNoRoom(t *testing.T) {
	s := open(t)
	if _, err := s.Write("s", reply(0, "first")); err != nil {
		t.Fatal(err)
	}
	pages, err := s.db.Pragma("page_count")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.db.Script(fmt.Sprintf("PRAGMA max_page_count = %d", pages)); err != nil {
		t.Fatal(err)
	}
	long := make([]byte, 750_000)
	rand.Read(long)
	_, err = s.Write("s", reply(1, base64.StdEncoding.EncodeToString(long)))
	if known := (*Failure)(nil); !errors.As(err, &known) || known.Code != "full" {
		t.Fatalf("got %v", err)
	}
	if rows, err := s.db.Value("SELECT count(*) FROM entries"); err != nil || rows != int64(1) {
		t.Fatalf("%v entries, %v", rows, err)
	}
	if _, err := s.Write("s", reply(1, "short")); err != nil {
		t.Fatal(err)
	}
}
