// Package threads reads the app's conversations from its thread database, which the app alone
// writes: src/agent-host/threads/db.ts.
package threads

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"time"

	"github.com/klauspost/compress/gzip"
	"github.com/klauspost/compress/zstd"

	"github.com/kettuai/kettu/native/core/internal/sqlite"
)

// Schema is the version of the database this program knows: SCHEMA_VERSION in schema.ts.
const Schema = 20

// packed is what an entry begins with that is stored as gzip in base64, as earlier versions did.
var packed = []byte("KTGZ:")

// found are the kinds of entries a search may find.
const found = `kind IN ('user', 'agent', 'tool', 'thought', 'genui', 'decision')`

// mostKept is the largest buffer that is used again.
const mostKept = 1 << 20

// DB is the thread database, opened only to read. It is not safe for use by several goroutines at
// once.
type DB struct {
	db   *sqlite.DB
	zstd *zstd.Decoder
	gzip gzip.Reader
	// These are used again for the next entry.
	packed, unpacked []byte
}

// Open opens the database once the app has made it or brought it to this version.
func Open(file string) (*DB, error) {
	db, err := sqlite.OpenReadOnly(file, 5*time.Second)
	if err != nil {
		return nil, err
	}
	version, err := db.Pragma("user_version")
	if err == nil && version != Schema {
		err = fmt.Errorf("the thread database is at version %d, not %d", version, Schema)
	}
	if err == nil {
		err = db.Script("PRAGMA cache_size = -2000")
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	decoder, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1), zstd.WithDecoderLowmem(true))
	if err != nil {
		db.Close()
		return nil, err
	}
	return &DB{db: db, zstd: decoder}, nil
}

// Close ends the connection.
func (d *DB) Close() error {
	d.zstd.Close()
	return d.db.Close()
}

// Shrink gives back SQLite's page cache.
func (d *DB) Shrink() { d.db.ShrinkMemory() }

// Mark is when a thread last changed.
type Mark struct {
	Session string
	// Updated only ever grows for one thread.
	Updated int64
	row     int64
}

// Marks reads the marks of the next threads after `last`, which is the zero Mark at first. Their
// rows are large, so all at once would take long.
func (d *DB) Marks(last Mark, limit int) (marks []Mark, err error) {
	err = d.db.Each("SELECT rowid, session_id, updated_at FROM threads WHERE rowid > ? ORDER BY rowid LIMIT ?",
		func(row []any) error {
			session, _ := sqlite.Text(row[1])
			marks = append(marks, Mark{session, sqlite.Int(row[2]), sqlite.Int(row[0])})
			return nil
		}, last.row, limit)
	return marks, err
}

// Count is how many threads there are.
func (d *DB) Count() (int, error) {
	n, err := d.db.Value("SELECT count(*) FROM threads")
	return int(sqlite.Int(n)), err
}

// State is where a thread's positions end and when it last changed; ok is false without a thread.
func (d *DB) State(session string) (end, updated int64, ok bool, err error) {
	err = d.db.Each("SELECT next_pos, updated_at FROM threads WHERE session_id = ?", func(row []any) error {
		end, updated, ok = sqlite.Int(row[0]), sqlite.Int(row[1]), true
		return nil
	}, session)
	return end, updated, ok, err
}

// Each calls `use` with what a search may find at the positions from `from` up to `to`.
func (d *DB) Each(session string, from, to int64, use func(Message) error) error {
	return d.db.Each("SELECT pos, CAST(json AS BLOB), json_zstd FROM entries WHERE session_id = ? AND pos >= ? AND pos < ? AND "+found+" ORDER BY pos",
		func(row []any) error {
			if message, ok := d.read(row); ok {
				return use(message)
			}
			return nil
		}, session, from, to)
}

// At reads one entry; ok is false when a search finds nothing in it.
func (d *DB) At(session string, pos int64) (message Message, ok bool, err error) {
	err = d.Each(session, pos, pos+1, func(m Message) error {
		message, ok = m, true
		return nil
	})
	return message, ok, err
}

func (d *DB) read(row []any) (Message, bool) {
	stored, _ := row[1].([]byte)
	var err error
	if compressed, ok := row[2].([]byte); ok {
		stored, err = d.zstd.DecodeAll(compressed, d.unpacked[:0])
		d.keep(stored)
	} else if text, ok := bytes.CutPrefix(stored, packed); ok {
		stored, err = d.gunzip(text)
	}
	if err != nil {
		return Message{}, false
	}
	return read(sqlite.Int(row[0]), stored)
}

func (d *DB) gunzip(text []byte) ([]byte, error) {
	var err error
	if d.packed, err = base64.StdEncoding.AppendDecode(d.packed[:0], text); err != nil {
		return nil, err
	}
	if err := d.gzip.Reset(bytes.NewReader(d.packed)); err != nil {
		return nil, err
	}
	out := bytes.NewBuffer(d.unpacked[:0])
	_, err = out.ReadFrom(&d.gzip)
	d.keep(out.Bytes())
	return out.Bytes(), err
}

func (d *DB) keep(unpacked []byte) {
	if d.unpacked = unpacked; cap(unpacked) > mostKept {
		d.unpacked = nil
	}
}
