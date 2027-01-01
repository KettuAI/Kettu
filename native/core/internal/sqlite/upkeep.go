package sqlite

import (
	"errors"
	"fmt"
	"os"
)

const (
	incremental = 2       // PRAGMA auto_vacuum's value for INCREMENTAL.
	foldBytes   = 8 << 20 // A write-ahead log over this is folded into the database.
	closeWaitMs = 250     // How long the fold of a close waits for a reader.
)

// Reclaimed is how many free pages there were before and after giving some back.
type Reclaimed struct {
	Before, After int64
	// Possible is false for a database made without incremental vacuum.
	Possible bool
}

// Reclaim gives up to `pages` free pages back to the file system.
func (db *DB) Reclaim(pages int) (Reclaimed, error) {
	mode, err := db.Pragma("auto_vacuum")
	if err != nil {
		return Reclaimed{}, err
	}
	free, err := db.Pragma("freelist_count")
	result := Reclaimed{Before: free, After: free, Possible: mode == incremental}
	if err != nil || !result.Possible || free <= 0 {
		return result, err
	}
	if err := db.Script(fmt.Sprintf("PRAGMA incremental_vacuum(%d)", max(1, pages))); err != nil {
		return result, err
	}
	result.After, err = db.Pragma("freelist_count")
	return result, err
}

func (db *DB) checkpoint(mode string) (complete bool, err error) {
	err = db.Each("PRAGMA wal_checkpoint("+mode+")", func(v []any) error {
		complete = Int(v[0]) == 0 && Int(v[2]) >= Int(v[1])
		return nil
	})
	return complete, err
}

func (db *DB) withBusyTimeout(ms int64, run func() error) error {
	before, err := db.Pragma("busy_timeout")
	if err != nil {
		return err
	}
	if err := db.Script(fmt.Sprintf("PRAGMA busy_timeout = %d", ms)); err != nil {
		return err
	}
	return errors.Join(run(), db.Script(fmt.Sprintf("PRAGMA busy_timeout = %d", before)))
}

// CheckpointPassive copies what it can of the write-ahead log into the database, so that pages
// given back leave the file.
func (db *DB) CheckpointPassive() error {
	_, err := db.checkpoint("PASSIVE")
	return err
}

// FoldWAL copies the write-ahead log of `file` into the database and empties it once it is large.
// It waits for no other connection: with a reader in the way the next call tries again.
func (db *DB) FoldWAL(file string) error {
	info, err := os.Stat(file + "-wal")
	if err != nil || info.Size() <= foldBytes {
		return nil
	}
	return db.withBusyTimeout(0, func() error {
		complete, err := db.checkpoint("PASSIVE")
		if err != nil || !complete {
			return err
		}
		_, err = db.checkpoint("TRUNCATE")
		return err
	})
}

// FoldToClose empties the write-ahead log before the database is closed.
func (db *DB) FoldToClose() error {
	return db.withBusyTimeout(closeWaitMs, func() error {
		_, err := db.checkpoint("TRUNCATE")
		return err
	})
}

// ShrinkMemory gives back SQLite's unused page cache.
func (db *DB) ShrinkMemory() {
	_ = db.Script("PRAGMA shrink_memory") // Only a saving; the next query works either way.
}
