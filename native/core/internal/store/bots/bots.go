// Package bots owns the Bots' database: chats, requests, webhook calls and a channel's groups.
// src/agent-host/bots/records/db.ts does the same where this program does not run.
package bots

import (
	"encoding/json/v2"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/store"
)

const fileName = "bots.db"

// Records is the database, which opens with the first call.
type Records struct {
	file   string
	schema []string
	log    store.Log
	db     *sqlite.DB
	// failed is why it did not open. Only the next start tries again.
	failed *store.Failure
}

// In keeps the database in `folder`. The schema is what brings it from each version to the next.
func In(folder string, schema []string, log store.Log) *Records {
	return &Records{file: filepath.Join(folder, fileName), schema: schema, log: log}
}

func (r *Records) open() error {
	if r.db != nil {
		return nil
	}
	if r.failed != nil {
		return r.failed
	}
	err := os.MkdirAll(filepath.Dir(r.file), 0o777)
	if err == nil {
		err = r.connect()
	}
	if store.IsDamage(err) {
		err = r.recover(err)
	}
	if err != nil {
		r.failed = &store.Failure{Code: "unavailable", Message: fmt.Sprintf("The Bots database did not open: %v", err)}
		return r.failed
	}
	return nil
}

func (r *Records) connect() (err error) {
	db, err := sqlite.Open(r.file)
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
	known := int64(len(r.schema))
	if found > known {
		return fmt.Errorf("%s has schema version %d, newer than this app understands (%d)", filepath.Base(r.file), found, known)
	}
	if err := db.Script("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000"); err != nil {
		return err
	}
	if found < known {
		if err := db.Transaction(func() error {
			return db.Script(strings.Join(r.schema[found:], "\n") + fmt.Sprintf("\nPRAGMA user_version = %d;", known))
		}); err != nil {
			return err
		}
	}
	r.db = db
	return nil
}

// recover moves the damaged file aside and starts empty.
func (r *Records) recover(damage error) error {
	if r.db != nil {
		r.db.Close() // A damaged file may refuse to close cleanly; it is moved aside either way.
		r.db = nil
	}
	target, _, err := store.MoveAside(r.file, time.Now().UnixMilli())
	if err != nil {
		return err
	}
	r.log("error", "%s is damaged (%v); it was moved to %s", fileName, damage, target)
	return r.connect()
}

// Fold copies a large write-ahead log into the database.
func (r *Records) Fold() error {
	if r.db == nil {
		return nil
	}
	return r.db.FoldWAL(r.file)
}

// Shrink gives back the page cache.
func (r *Records) Shrink() {
	if r.db != nil {
		r.db.ShrinkMemory()
	}
}

// Close ends the connection for good.
func (r *Records) Close() {
	if r.failed == nil {
		r.failed = &store.Failure{Code: "unavailable", Message: "The Bots database is closed"}
	}
	if r.db == nil {
		return
	}
	err := errors.Join(r.db.FoldToClose(), r.db.Close())
	r.db = nil
	if err != nil {
		r.log("warn", "Closing the Bots database failed: %v", err)
	}
}

// Call answers a call by its name in src/agent-host/bots/records/calls.ts.
func (r *Records) Call(name string, params js.Value) (any, error) {
	if err := r.open(); err != nil {
		return nil, err
	}
	var p callParams
	if err := json.Unmarshal(params, &p, js.Lenient); err != nil {
		return nil, err
	}
	value, err := r.answer(name, &p)
	if store.IsDamage(err) {
		message := fmt.Sprintf("The Bots database was damaged: %v", err)
		if again := r.recover(err); again != nil {
			return nil, again
		}
		return nil, &store.Failure{Code: "corrupt", Message: message}
	}
	return value, err
}
