// Package store owns the thread database: the app's conversations with their media, its artifacts,
// and the records of routines, tasks and pull requests. src/agent-host/threads/db.ts does the same
// where this program does not run.
package store

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/threads"
)

const version = threads.Schema

// How the database opened.
const (
	StatusOK        = "ok"
	StatusCreated   = "created"
	StatusRecovered = "recovered"
	// StatusNewer is a database a newer app wrote, which is left alone.
	StatusNewer       = "newer"
	StatusUnavailable = "unavailable"
)

const (
	busyMs = 5000
	// lowSpace is the free space under which an I/O error is a full disk's.
	lowSpace = 64 << 20
)

// Log tells the app of something worth a line in its log.
type Log func(level, format string, values ...any)

// Options is what the database is opened with.
type Options struct {
	File string `json:"file"`
	// Content is the folder of the artifacts' files; without it no artifact can be written.
	Content string `json:"contentDir"`
	// Media is the folder of the conversations' images, sounds and clips.
	Media string `json:"blobsDir"`
	// Schema is what brings a database from the version before each to it, from version 1 on, so that
	// the app has it once.
	Schema []string `json:"schema"`
	// Legacy writes entries and media as versions before 0.1.112 read them.
	LegacyEntries bool `json:"legacyEntries"`
	MediaInside   bool `json:"mediaInside"`
	// Types are the types of artifacts the app has viewers for; any other is a newer app's.
	Types []string `json:"artifactTypes"`
	// Now is the time in milliseconds, the system's when it is nil.
	Now func() int64 `json:"-"`
}

// Store is one connection to the thread database. It is not safe for use by several goroutines at
// once.
type Store struct {
	Status string
	// Recoveries counts how often a damaged file was moved aside and an empty one started.
	Recoveries int

	options Options
	log     Log
	now     func() int64
	known   *known // While one request is answered.
	reader  bool
	db      *sqlite.DB // nil while the database is not open.
	codec   *codec
	// keepsContent and keepsMedia are set once a folder could not follow a damaged database aside:
	// nothing in it is removed for having no row then.
	keepsContent, keepsMedia bool
	references               references
}

// Failure is an error the app knows how to answer.
type Failure struct {
	Code    string
	Message string
	// State is the artifact the call assumed in another one.
	State any
	// Text is what the user reads, which the app words in their language.
	Text *Text
}

// Text is a message of the app's catalogue.
type Text struct {
	Key    string         `json:"key"`
	Params map[string]any `json:"params,omitzero"`
}

func (f *Failure) Error() string { return f.Message }

func fail(code, key string, params map[string]any, format string, values ...any) *Failure {
	failure := &Failure{Code: code, Message: fmt.Sprintf(format, values...)}
	if key != "" {
		failure.Text = &Text{key, params}
	}
	return failure
}

// Open opens the database, making it when there is none and moving a damaged one aside.
func Open(options Options, log Log) (*Store, error) {
	s := newStore(options, log)
	if err := os.MkdirAll(filepath.Dir(options.File), 0o777); err != nil {
		return nil, err
	}
	err := s.connect()
	if IsDamage(err) {
		err = s.recover(err)
	}
	if err != nil {
		return nil, err
	}
	return s, nil
}

// OpenReader opens the database another connection has made or brought to this version. It never
// changes it.
func OpenReader(options Options, log Log) (*Store, error) {
	s := newStore(options, log)
	s.reader = true
	db, err := sqlite.OpenReadOnly(options.File, busyMs*time.Millisecond)
	if err != nil {
		return nil, err
	}
	found, err := db.Pragma("user_version")
	if err == nil && found != version {
		err = fmt.Errorf("%s is at schema version %d, not %d", filepath.Base(options.File), found, version)
	}
	if err == nil {
		err = db.Script(cachePragmas)
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	s.db = db
	return s, nil
}

const (
	cacheSize    = "PRAGMA cache_size = -8000; "
	cachePragmas = cacheSize + "PRAGMA temp_store = MEMORY; PRAGMA mmap_size = 268435456"
)

// MakeRoom keeps the pages of the last reads and leaves room for those of the next writes. All
// connections of the program share one cache, as large as theirs together. Once the reads of one have
// filled it, another with less than its own share would lose each page right after its use, and read
// the same ones from the file for every write. So this one's share is taken away and given back,
// for which those pages go that were not used for the longest time.
func (s *Store) MakeRoom() {
	if s.db != nil {
		_ = s.db.Script("PRAGMA cache_size = 1; " + cacheSize) // Only a saving.
	}
}

func newStore(options Options, log Log) *Store {
	now := options.Now
	if now == nil {
		now = func() int64 { return time.Now().UnixMilli() }
	}
	return &Store{Status: StatusOK, options: options, log: log, codec: newCodec(), now: now}
}

func (s *Store) connect() (err error) {
	db, err := sqlite.Open(s.options.File)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			db.Close()
		}
	}()
	found, err := db.Pragma("user_version")
	if err != nil {
		return err
	}
	name := filepath.Base(s.options.File)
	switch {
	case found > version:
		s.Status = StatusNewer
		s.log("warn", "%s has schema version %d, newer than this app understands (%d); threads and artifacts are neither read nor written this run", name, found, version)
		return db.Close()
	case found == 0:
		// auto_vacuum takes effect only before the first table exists.
		if err := db.Script("PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL"); err != nil {
			return err
		}
		if err := s.upgrade(db, 0); err != nil {
			return err
		}
		if s.Status == StatusOK {
			s.Status = StatusCreated
		}
	case found < version:
		if err := s.upgrade(db, found); err != nil {
			return err
		}
		s.log("info", "Migrated %s from schema version %d", name, found)
	}
	if err := db.Script(fmt.Sprintf("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = %d; ", busyMs) + cachePragmas); err != nil {
		return err
	}
	s.db = db
	return nil
}

func (s *Store) upgrade(db *sqlite.DB, from int64) error {
	if len(s.options.Schema) != version {
		return fmt.Errorf("the app's schema has %d versions, not %d", len(s.options.Schema), version)
	}
	return db.Transaction(func() error {
		return db.Script(strings.Join(s.options.Schema[from:], "\n") + fmt.Sprintf("\nPRAGMA user_version = %d;", version))
	})
}

// recover moves the damaged file aside with its write-ahead log and everything only it names, and
// starts empty.
func (s *Store) recover(damage error) error {
	if s.db != nil {
		s.db.Close() // A damaged file may refuse to close cleanly; it is moved aside either way.
		s.db = nil
	}
	target, stamp, err := MoveAside(s.options.File, s.now())
	if err != nil {
		return err
	}
	s.log("error", "%s is damaged (%v); it was moved to %s and threads and artifacts start empty", filepath.Base(s.options.File), damage, target)
	// The files go with the records that name them, or the next sweep would remove every one.
	s.keepsContent = s.moveAside(s.options.Content, stamp, "The artifacts' content", "the purge leaves it alone this run") || s.keepsContent
	s.keepsMedia = s.moveAside(s.options.Media, stamp, "The thread media blobs", "the sweep leaves them alone this run") || s.keepsMedia
	s.Status = StatusRecovered
	s.Recoveries++
	s.references.clear()
	return s.connect()
}

// MoveAside renames a damaged database with its write-ahead log and gives its new name, which ends in
// the time.
func MoveAside(file string, now int64) (name, stamp string, err error) {
	stamp = strings.NewReplacer(":", "-", ".", "-").Replace(time.UnixMilli(now).UTC().Format("2006-01-02T15:04:05.000Z"))
	target := file + ".corrupt-" + stamp
	for _, suffix := range []string{"", "-wal", "-shm"} {
		if err := rename(file+suffix, target+suffix); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return "", "", err
		}
	}
	return filepath.Base(target), stamp, nil
}

// moveAside tells whether the folder is still where it was, with what belongs to the old database.
func (s *Store) moveAside(folder, stamp, what, then string) (stays bool) {
	if folder == "" {
		return false
	}
	target := folder + ".corrupt-" + stamp
	err := rename(folder, target)
	switch {
	case err == nil:
		s.log("error", "%s was moved to %s", what, filepath.Base(target))
	case !errors.Is(err, fs.ErrNotExist):
		s.log("error", "%s could not be moved aside (%v); %s", what, err, then)
		return true
	}
	return false
}

// NotOpen is the answer while the database is not open.
var NotOpen = &Failure{Code: "unavailable", Message: "The thread database is not open", Text: &Text{Key: "threadDb.notOpen"}}

// read is attempt for what has an answer without a database: none.
func (s *Store) read(run func() error) error {
	if s.db == nil {
		return nil
	}
	return s.attempt(run)
}

// attempt runs work on the open database and turns SQLite's errors into ours: damage starts an empty
// database, which the app is told of.
func (s *Store) attempt(run func() error) error {
	if s.db == nil {
		return NotOpen
	}
	s.known = nil
	err := run()
	var known *Failure
	if err == nil || errors.As(err, &known) {
		return err
	}
	if IsDamage(err) {
		if s.reader { // The connection that writes recovers it, which the app asks next.
			return &Failure{Code: "corrupt", Message: err.Error()}
		}
		if again := s.recover(err); again != nil {
			s.log("error", "The thread database could not be started again: %v", again)
		}
		return fail("corrupt", "threadDb.damaged", map[string]any{"reason": err.Error()}, "The thread database was damaged: %v", err)
	}
	switch code := sqlite.Code(err); {
	case code == sqlite.Constraint:
		return &Failure{Code: "conflict", Message: err.Error()}
	case isFull(err), code == sqlite.Full, code == sqlite.IOErr && freeSpace(filepath.Dir(s.options.File)) < lowSpace:
		return &Failure{Code: "full", Message: err.Error()}
	}
	return err
}

// IsDamage tells an error of a file that is no database any more.
func IsDamage(err error) bool {
	code := sqlite.Code(err)
	return code == sqlite.Corrupt || code == sqlite.NotADB
}

// IsOpen tells whether the database can be used: not one a newer app wrote.
func (s *Store) IsOpen() bool { return s.db != nil }

// Close folds the write-ahead log into the file and ends the connection.
func (s *Store) Close() error {
	if s.db == nil {
		return nil
	}
	db := s.db
	s.db = nil
	if !s.reader {
		_ = db.FoldToClose() // The next start folds what stays.
	}
	return db.Close()
}

// Fold copies a large write-ahead log into the database.
func (s *Store) Fold() error {
	return s.read(func() error { return s.db.FoldWAL(s.options.File) })
}

// Shrink gives back SQLite's page cache and the buffers of the last entries.
func (s *Store) Shrink() {
	if s.db != nil {
		s.db.ShrinkMemory()
	}
	s.codec.shrink()
}
