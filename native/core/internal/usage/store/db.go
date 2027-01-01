// Package store is the usage database: Kettu's own record and the rows read from the agents' logs,
// summed per quarter of an hour.
package store

import (
	"encoding/json/v2"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/kettuai/kettu/native/core/internal/agy"
	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/usage/guess"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

// Status is how the database opened.
type Status string

const (
	OK          Status = "ok"
	Created     Status = "created"
	Recovered   Status = "recovered"
	Newer       Status = "newer"
	Unavailable Status = "unavailable"
)

const (
	incremental = 2 // PRAGMA auto_vacuum's value for INCREMENTAL.
	// ReclaimPages is how many free pages one step gives back, so that queries are not held up.
	ReclaimPages = 500
	// After this many rows written, free pages are given back if there are enough of them.
	reclaimRows = 500
	reclaimFree = 64
	foldBytes   = 8 << 20 // A write-ahead log over this is folded into the database.
	closeWaitMs = 250     // How long the fold of a close waits for a reader.

)

// DB is the usage database. It is not safe for use by several goroutines at once.
type DB struct {
	file string
	log  func(level logs.Level, message string)
	now  func() time.Time
	db   *sqlite.DB // nil while the database is not open.
	// known are the models whose price was looked up, by the name they are stored under.
	known map[string]bool
	// added are the ones the change under way looked up.
	added   []string
	written int64
	Status  Status
}

// Open opens the file, creates it, or moves a damaged one aside and starts empty. One of a later
// version is left alone: IsOpen is then false.
func Open(file string, log func(logs.Level, string), now func() time.Time) (*DB, error) {
	s := &DB{file: file, log: log, now: now, Status: OK}
	if err := os.MkdirAll(filepath.Dir(file), 0o777); err != nil {
		return nil, err
	}
	err := s.connect()
	if isCorrupt(err) {
		err = s.recover(err)
	}
	if err != nil {
		return nil, err
	}
	return s, nil
}

// IsOpen tells whether there is a database to read and write.
func (s *DB) IsOpen() bool { return s.db != nil }

func isCorrupt(err error) bool {
	code := sqlite.Code(err)
	return code == sqlite.Corrupt || code == sqlite.NotADB
}

func (s *DB) connect() error {
	db, err := sqlite.Open(s.file)
	if err != nil {
		return err
	}
	if err := s.prepare(db); err != nil {
		db.Close()
		return err
	}
	if s.Status == Newer {
		return db.Close()
	}
	s.db = db
	return nil
}

func (s *DB) prepare(db *sqlite.DB) error {
	version, err := db.Pragma("user_version")
	if err != nil {
		return err
	}
	switch {
	case version > SchemaVersion:
		s.Status = Newer
		s.log(logs.Warn, fmt.Sprintf(
			"%s has schema version %d, newer than this app understands (%d); usage is neither read nor written this run",
			filepath.Base(s.file), version, SchemaVersion))
		return nil
	case version == 0:
		// auto_vacuum takes effect only before the first table exists.
		err := db.Script("PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL")
		if err != nil {
			return err
		}
		if err := db.Transaction(func() error {
			return db.Script(fmt.Sprintf("%s; %s; PRAGMA user_version = %d", schema, gapSchema, SchemaVersion))
		}); err != nil {
			return err
		}
		if s.Status == OK {
			s.Status = Created
		}
	case version < SchemaVersion:
		if err := upgrade(db, version); err != nil {
			return err
		}
		if _, err := reclaim(db, ReclaimPages); err != nil {
			return err
		}
	}
	if err := db.Script("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL"); err != nil {
		return err
	}
	return s.fillPrices(db)
}

// recover moves the damaged file and its write-ahead log aside, together, and starts empty.
func (s *DB) recover(reason error) error {
	if s.db != nil {
		_ = s.db.Close() // A damaged file may refuse to close cleanly.
		s.db = nil
	}
	stamp := strings.NewReplacer(":", "-", ".", "-").Replace(
		s.now().UTC().Format("2006-01-02T15:04:05.000Z"))
	aside := s.file + ".corrupt-" + stamp
	for _, suffix := range []string{"", "-wal", "-shm"} {
		if err := os.Rename(s.file+suffix, aside+suffix); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	s.log(logs.Error, fmt.Sprintf("%s is damaged (%s); it was moved to %s and usage starts empty",
		filepath.Base(s.file), reason, filepath.Base(aside)))
	s.Status = Recovered
	return s.connect()
}

// guard runs `run` on the open database and turns damage into a fresh one.
func (s *DB) guard(run func(db *sqlite.DB) error) error {
	if s.db == nil {
		return nil
	}
	err := run(s.db)
	if isCorrupt(err) {
		if failure := s.recover(err); failure != nil {
			return failure
		}
	}
	return err
}

// change runs `run` in one transaction, all of it or nothing.
func (s *DB) change(run func(db *sqlite.DB) error) error {
	s.added = s.added[:0]
	err := s.guard(func(db *sqlite.DB) error {
		return db.Transaction(func() error { return run(db) })
	})
	if err != nil {
		// Their prices went with the rest, so they are looked up again.
		for _, model := range s.added {
			delete(s.known, model)
		}
	}
	return err
}

const putPrice = `
	INSERT OR REPLACE INTO temp.prices (model, input, output, cache_read, cache_write, cache_write_1h)
	VALUES (?, ?, ?, ?, ?, ?)`

// fillPrices puts the price list the queries join into a temporary table of this connection.
func (s *DB) fillPrices(db *sqlite.DB) error {
	s.known = map[string]bool{}
	return db.Transaction(func() error {
		if err := db.Script(`CREATE TEMP TABLE IF NOT EXISTS prices (
			model TEXT PRIMARY KEY,
			input REAL NOT NULL,
			output REAL NOT NULL,
			cache_read REAL NOT NULL,
			cache_write REAL NOT NULL,
			cache_write_1h REAL
		)`); err != nil {
			return err
		}
		for model, price := range logs.Prices().Models {
			s.known[model] = true
			if err := addPrice(db, model, &price); err != nil {
				return err
			}
		}
		var stored []string
		err := db.Each("SELECT DISTINCT model FROM buckets", func(row []any) error {
			model, _ := sqlite.Text(row[0])
			stored = append(stored, model)
			return nil
		})
		for _, model := range stored {
			if err == nil {
				err = s.addModel(db, model)
			}
		}
		return err
	})
}

func addPrice(db *sqlite.DB, model string, price *logs.Price) error {
	var hour any
	if price.CacheWrite1h != nil {
		hour = *price.CacheWrite1h
	}
	_, err := db.Exec(putPrice, model, price.Input, price.Output, price.CacheRead, price.CacheWrite, hour)
	return err
}

// addModel finds the price of a stored name the list does not have as it is, such as one with an
// effort.
func (s *DB) addModel(db *sqlite.DB, model string) error {
	if model == "" || s.known[model] {
		return nil
	}
	s.known[model] = true
	s.added = append(s.added, model)
	if price := logs.PriceFor(model); price != nil {
		return addPrice(db, model, price)
	}
	return nil
}

func quarterOf(ms int64) int64 {
	quarter := ms / logs.QuarterMs
	if ms%logs.QuarterMs < 0 {
		quarter--
	}
	return quarter
}

func orNil[T any](value *T) any {
	if value == nil {
		return nil
	}
	return *value
}

func orEmpty(text *string) string {
	if text == nil {
		return ""
	}
	return *text
}

func flag(on bool) int64 {
	if on {
		return 1
	}
	return 0
}

const rowColumns = `key, source, agent_id, session_id, project, model, at, input, output,
	reasoning, cache_read, cache_write, cache_write_1h, turn, cost, model_turn, usage_unknown`

func readRow(v []any) logs.Row {
	text := func(i int) string { t, _ := sqlite.Text(v[i]); return t }
	row := logs.Row{
		Key: text(0), Source: text(1), AgentID: text(2),
		SessionID: sqlite.TextOrNil(v[3]), Project: sqlite.TextOrNil(v[4]), Model: text(5),
		At: sqlite.Int(v[6]), Input: sqlite.Int(v[7]), Output: sqlite.Int(v[8]),
		Reasoning: sqlite.IntOrNil(v[9]), CacheRead: sqlite.Int(v[10]),
		CacheWrite: sqlite.Int(v[11]), CacheWrite1h: sqlite.Int(v[12]), Turn: sqlite.Int(v[13]),
		ModelTurn: new(sqlite.Int(v[15])), Unknown: sqlite.Int(v[16]) == 1,
	}
	if v[14] != nil {
		row.Cost = new(sqlite.Float(v[14]))
	}
	return row
}

func rows(db *sqlite.DB, where string, values ...any) ([]logs.Row, error) {
	var found []logs.Row
	err := db.Each("SELECT "+rowColumns+" FROM usage WHERE "+where, func(v []any) error {
		found = append(found, readRow(v))
		return nil
	}, values...)
	return found, err
}

func row(db *sqlite.DB, key string) (*logs.Row, error) {
	found, err := rows(db, "key = ?", key)
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return &found[0], nil
}

func rowCost(row *logs.Row) *float64 {
	if row.Cost == nil {
		return nil
	}
	return logs.Cost(*row.Cost, true)
}

// bucket adds a row to its quarter of an hour, or takes it out with sign -1.
func bucket(db *sqlite.DB, row *logs.Row, sign int64) error {
	quarter := quarterOf(row.At)
	project := orEmpty(row.Project)
	cost := rowCost(row)
	if row.Unknown {
		cost = nil
	}
	reported := flag(cost != nil)
	var counts [9]int64
	var usd float64
	if !row.Unknown {
		counts = [9]int64{
			1, row.Input, row.Output, row.ReasoningOr0(), row.CacheRead, row.CacheWrite,
			row.CacheWrite1h, row.Turn, row.ModelTurns(),
		}
		if cost != nil {
			usd = *cost * float64(sign)
		}
	}
	for i := range counts {
		counts[i] *= sign
	}
	if _, err := db.Exec(`
		INSERT INTO buckets (quarter, source, agent_id, model, project, reported, rows, input, output,
			reasoning, cache_read, cache_write, cache_write_1h, turns, cost, model_turns,
			unknown_requests)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (quarter, source, agent_id, model, project, reported) DO UPDATE SET
			rows = rows + excluded.rows,
			input = input + excluded.input,
			output = output + excluded.output,
			reasoning = reasoning + excluded.reasoning,
			cache_read = cache_read + excluded.cache_read,
			cache_write = cache_write + excluded.cache_write,
			cache_write_1h = cache_write_1h + excluded.cache_write_1h,
			turns = turns + excluded.turns,
			cost = cost + excluded.cost,
			model_turns = model_turns + excluded.model_turns,
			unknown_requests = unknown_requests + excluded.unknown_requests`,
		quarter, row.Source, row.AgentID, row.Model, project, reported, counts[0], counts[1],
		counts[2], counts[3], counts[4], counts[5], counts[6], counts[7], usd, counts[8],
		sign*flag(row.Unknown)); err != nil {
		return err
	}
	if sign > 0 {
		return nil
	}
	_, err := db.Exec(`
		DELETE FROM buckets
		WHERE quarter = ? AND source = ? AND agent_id = ? AND model = ? AND project = ? AND reported = ?
			AND rows <= 0 AND unknown_requests <= 0`,
		quarter, row.Source, row.AgentID, row.Model, project, reported)
	return err
}

func (s *DB) insert(db *sqlite.DB, row *logs.Row) error {
	if err := s.addModel(db, row.Model); err != nil {
		return err
	}
	if _, err := db.Exec(
		"INSERT INTO usage ("+rowColumns+") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		row.Key, row.Source, row.AgentID, orNil(row.SessionID), orNil(row.Project), row.Model, row.At,
		row.Input, row.Output, orNil(row.Reasoning), row.CacheRead, row.CacheWrite, row.CacheWrite1h,
		row.Turn, orNil(rowCost(row)), row.ModelTurns(), flag(row.Unknown)); err != nil {
		return err
	}
	return bucket(db, row, 1)
}

func remove(db *sqlite.DB, row *logs.Row) error {
	if _, err := db.Exec("DELETE FROM usage WHERE key = ?", row.Key); err != nil {
		return err
	}
	return bucket(db, row, -1)
}

// unsettle marks a Claude Code session whose usage changed, so that what its messages leave out is
// worked out again.
func unsettle(db *sqlite.DB, row *logs.Row) error {
	if orEmpty(row.SessionID) == "" || logs.HarnessOf(row.AgentID) != "claude-code" || isHidden(row.Key) {
		return nil
	}
	return unsettleSession(db, *row.SessionID, row.AgentID)
}

func unsettleSession(db *sqlite.DB, sessionID, agentID string) error {
	_, err := db.Exec("INSERT OR IGNORE INTO unsettled (session_id, agent_id) VALUES (?, ?)", sessionID, agentID)
	return err
}

// placeCopy keeps a message two logs hold, which a fork's copy makes, with the session it came
// from. Where the copy does not say, the session it is missing from remembers which one has it.
func placeCopy(db *sqlite.DB, stored, row *logs.Row) error {
	from, to := orEmpty(stored.SessionID), orEmpty(row.SessionID)
	if row.Source != "log" || from == "" || to == "" || from == to ||
		logs.HarnessOf(row.AgentID) != "claude-code" {
		return nil
	}
	if !row.Copied {
		if _, err := db.Exec("INSERT OR IGNORE INTO kin (session_id, other) VALUES (?, ?)", to, from); err != nil {
			return err
		}
		return unsettle(db, row)
	}
	if _, err := db.Exec("UPDATE usage SET session_id = ? WHERE key = ?", to, row.Key); err != nil {
		return err
	}
	if _, err := db.Exec("DELETE FROM kin WHERE session_id = ? AND other = ?", to, from); err != nil {
		return err
	}
	if err := unsettle(db, stored); err != nil {
		return err
	}
	return unsettle(db, row)
}

func isUnresolved(model string) bool { return model == "" || agy.IsPlaceholder(model) }

// Replaces tells whether `next` takes the place of the row stored under its key: a message read
// half-written grows when a later scan finds more of it, or gains a model or a cost once later
// records give them.
func Replaces(stored, next *logs.Row) bool {
	if next.Output != stored.Output {
		return next.Output > stored.Output
	}
	if a, b := next.Total(), stored.Total(); a != b {
		return a > b
	}
	if next.CacheWrite1h != stored.CacheWrite1h {
		return next.CacheWrite1h > stored.CacheWrite1h
	}
	if !stored.Unknown && next.Unknown {
		return true
	}
	if isUnresolved(stored.Model) && !isUnresolved(next.Model) {
		return true
	}
	return stored.Cost == nil && next.Cost != nil
}

func writeTotals(db *sqlite.DB, read *logs.SessionTotals) error {
	if read.Whole {
		if _, err := db.Exec("DELETE FROM totals WHERE session_id = ?", read.SessionID); err != nil {
			return err
		}
	} else if read.Next != nil {
		if _, err := db.Exec("UPDATE totals SET until = ? WHERE session_id = ? AND until IS NULL",
			*read.Next, read.SessionID); err != nil {
			return err
		}
	}
	for i := range read.Totals {
		total := &read.Totals[i]
		models := total.Models
		if models == nil {
			models = []logs.ModelTotal{}
		}
		var start any
		if total.Start != nil {
			// The column takes whole numbers only, and refuses any other as it did before.
			start = *total.Start
			if whole := int64(*total.Start); float64(whole) == *total.Start {
				start = whole
			}
		}
		if _, err := db.Exec(`
			INSERT OR REPLACE INTO totals (session_id, seq, agent_id, project, at, until, start, base, models)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			read.SessionID, total.Seq, read.AgentID, orNil(read.Project), total.At, orNil(total.Until),
			start, flag(total.Base), js.Stringify(models)); err != nil {
			return err
		}
	}
	return unsettleSession(db, read.SessionID, read.AgentID)
}

// Write stores rows, adding each new one to its quarter of an hour and moving a grown one by the
// difference, with the running totals read beside them and the cursor they were read up to, in one
// transaction. It returns how many rows changed.
func (s *DB) Write(rows []logs.Row, cursor *logs.Cursor, totals *logs.SessionTotals) (changed int64, err error) {
	err = s.change(func(db *sqlite.DB) error {
		if totals != nil {
			if err := writeTotals(db, totals); err != nil {
				return err
			}
		}
		for i := range rows {
			did, err := s.writeRow(db, &rows[i])
			if err != nil {
				return err
			}
			changed += flag(did)
		}
		if cursor == nil {
			return nil
		}
		var tail any
		if cursor.Tail != nil {
			tail = int64(*cursor.Tail)
		}
		_, err := db.Exec(`
			INSERT INTO cursors (id, agent_id, size, mtime_ns, offset, tail, state, seen_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET
				agent_id = excluded.agent_id,
				size = excluded.size,
				mtime_ns = excluded.mtime_ns,
				offset = excluded.offset,
				tail = excluded.tail,
				state = excluded.state,
				seen_at = excluded.seen_at`,
			cursor.ID, cursor.AgentID, cursor.Size, cursor.MtimeNs, cursor.Offset, tail,
			orNil(cursor.State), s.now().UnixMilli())
		return err
	})
	if err != nil {
		return 0, err
	}
	if s.written += changed; s.written >= reclaimRows {
		s.written = 0
		err = s.guard(func(db *sqlite.DB) error {
			free, err := db.Pragma("freelist_count")
			if err != nil || free < reclaimFree {
				return err
			}
			_, err = reclaim(db, ReclaimPages)
			return err
		})
	}
	return changed, err
}

func (s *DB) writeRow(db *sqlite.DB, next *logs.Row) (changed bool, err error) {
	if err := s.addModel(db, next.Model); err != nil {
		return false, err
	}
	stored, err := row(db, next.Key)
	if err != nil {
		return false, err
	}
	if stored == nil {
		if err := s.insert(db, next); err != nil {
			return false, err
		}
		return true, unsettle(db, next)
	}
	if next.InsertOnly {
		return false, nil
	}
	if err := placeCopy(db, stored, next); err != nil {
		return false, err
	}
	fromLog := next.Source == "log"
	updated := *next
	updated.Cost = rowCost(next)
	updated.Source, updated.AgentID = stored.Source, stored.AgentID
	if stored.Source == "log" && fromLog {
		updated.AgentID = next.AgentID
	}
	if updated.AgentID == stored.AgentID && !Replaces(stored, &updated) {
		return false, nil
	}
	if err := unsettle(db, next); err != nil {
		return false, err
	}
	sessionID := next.SessionID
	if !next.Copied && fromLog && stored.SessionID != nil {
		sessionID = stored.SessionID
	}
	if _, err := db.Exec(`
		UPDATE usage SET agent_id = ?, session_id = ?, project = ?, model = ?, at = ?, input = ?,
			output = ?, reasoning = ?, cache_read = ?, cache_write = ?, cache_write_1h = ?, turn = ?,
			cost = ?, model_turn = ?, usage_unknown = ?
		WHERE key = ?`,
		updated.AgentID, orNil(sessionID), orNil(next.Project), next.Model, next.At, next.Input,
		next.Output, orNil(next.Reasoning), next.CacheRead, next.CacheWrite, next.CacheWrite1h,
		next.Turn, orNil(updated.Cost), next.ModelTurns(), flag(next.Unknown), next.Key); err != nil {
		return false, err
	}
	if err := bucket(db, stored, -1); err != nil {
		return false, err
	}
	return true, bucket(db, &updated, 1)
}

// Cursor is how far a file was read, or nil.
func (s *DB) Cursor(id string) (cursor *logs.Cursor, err error) {
	err = s.guard(func(db *sqlite.DB) error {
		return db.Each(
			"SELECT id, agent_id, size, mtime_ns, offset, tail, state FROM cursors WHERE id = ?",
			func(v []any) error {
				name, _ := sqlite.Text(v[0])
				agentID, _ := sqlite.Text(v[1])
				cursor = &logs.Cursor{
					ID: name, AgentID: agentID, Size: sqlite.Int(v[2]), MtimeNs: sqlite.Int(v[3]),
					Offset: sqlite.Int(v[4]), State: sqlite.TextOrNil(v[6]),
				}
				if v[5] != nil {
					cursor.Tail = new(uint32(sqlite.Int(v[5])))
				}
				return nil
			}, id)
	})
	return cursor, err
}

// StoredCursor names a file an agent has read.
type StoredCursor struct{ ID, AgentID string }

// CursorsOf lists the files a harness has read, its added instances' included.
func (s *DB) CursorsOf(harness string) (list []StoredCursor, err error) {
	err = s.guard(func(db *sqlite.DB) error {
		list, err = cursorsOf(db, harness)
		return err
	})
	return list, err
}

func cursorsOf(db *sqlite.DB, harness string) (list []StoredCursor, err error) {
	err = db.Each("SELECT id, agent_id FROM cursors WHERE agent_id = ? OR agent_id LIKE ?",
		func(v []any) error {
			id, _ := sqlite.Text(v[0])
			agentID, _ := sqlite.Text(v[1])
			list = append(list, StoredCursor{id, agentID})
			return nil
		}, harness, harness+"~%")
	return list, err
}

// Settle works out what the messages of up to `limit` changed sessions leave out of their usage and
// brings the rows that hold it up to date. `more` tells that more sessions wait. An agent no log was
// read for is left alone: Kettu's own record counts for it.
func (s *DB) Settle(limit int) (changed int64, more bool, err error) {
	done := 0
	err = s.change(func(db *sqlite.DB) error {
		agents, err := texts(db, "SELECT DISTINCT agent_id FROM unsettled")
		if err != nil {
			return err
		}
		for _, agentID := range agents {
			if done >= limit {
				break
			}
			if has, err := hasLog(db, agentID); err != nil || !has {
				if err != nil {
					return err
				}
				continue
			}
			sessions, err := texts(db, "SELECT session_id FROM unsettled WHERE agent_id = ? LIMIT ?",
				agentID, limit-done)
			if err != nil {
				return err
			}
			for _, sessionID := range sessions {
				count, err := s.settleSession(db, sessionID, agentID)
				if err != nil {
					return err
				}
				changed += count
				if _, err := db.Exec("DELETE FROM unsettled WHERE session_id = ?", sessionID); err != nil {
					return err
				}
				done++
			}
		}
		return nil
	})
	if err != nil {
		return 0, false, err
	}
	return changed, done >= limit, nil
}

func texts(db *sqlite.DB, query string, values ...any) (list []string, err error) {
	err = db.Each(query, func(v []any) error {
		text, _ := sqlite.Text(v[0])
		list = append(list, text)
		return nil
	}, values...)
	return list, err
}

// hasLog tells whether there is a row an agent's log gave, not one worked out beside it.
func hasLog(db *sqlite.DB, agentID string) (bool, error) {
	found, err := db.Value(`
		SELECT 1 FROM usage WHERE source = 'log' AND agent_id = ?
			AND key NOT GLOB '`+gapPrefix+`*' AND key NOT GLOB '`+hiddenPrefix+`*' LIMIT 1`, agentID)
	return found != nil, err
}

func (s *DB) settleSession(db *sqlite.DB, sessionID, agentID string) (changed int64, err error) {
	of := claudeKeys + " AND session_id = ?"
	own, err := rows(db, of, sessionID)
	if err != nil {
		return 0, err
	}
	current := session{id: sessionID, agentID: agentID}
	stored := map[string]*logs.Row{}
	var order []string
	for i := range own {
		if strings.HasPrefix(own[i].Key, gapPrefix) {
			stored[own[i].Key] = &own[i]
			order = append(order, own[i].Key)
		} else {
			current.messages = append(current.messages, own[i])
		}
	}
	kin, err := texts(db, "SELECT other FROM kin WHERE session_id = ?", sessionID)
	if err != nil {
		return 0, err
	}
	current.shared = len(kin) > 0
	for _, other := range kin {
		theirs, err := rows(db, of, other)
		if err != nil {
			return 0, err
		}
		for _, row := range theirs {
			if !strings.HasPrefix(row.Key, gapPrefix) {
				current.messages = append(current.messages, row)
			}
		}
	}

	usages := make([]guess.Request, len(current.messages))
	for i := range current.messages {
		usages[i] = guess.Of(&current.messages[i])
	}
	unknown := guess.Find(usages, false)
	for i := range current.messages {
		message := &current.messages[i]
		if message.Unknown || !unknown[message.Key] {
			continue
		}
		if _, err := db.Exec("UPDATE usage SET usage_unknown = 1 WHERE key = ?", message.Key); err != nil {
			return 0, err
		}
		if err := bucket(db, message, -1); err != nil {
			return 0, err
		}
		message.Unknown = true
		if err := bucket(db, message, 1); err != nil {
			return 0, err
		}
		changed++
	}

	turns, err := rows(db, "source = 'kettu' AND session_id = ?", sessionID)
	if err != nil {
		return 0, err
	}
	for _, turn := range turns {
		if logs.HarnessOf(turn.AgentID) == "claude-code" && !isHidden(turn.Key) {
			current.turns = append(current.turns, turn)
		}
	}
	if err := current.readTotals(db); err != nil {
		return 0, err
	}
	for _, gap := range current.gaps() {
		old := stored[gap.Key]
		delete(stored, gap.Key)
		if old != nil && sameUsage(old, &gap) {
			continue
		}
		if old != nil {
			if err := remove(db, old); err != nil {
				return 0, err
			}
		}
		if err := s.insert(db, &gap); err != nil {
			return 0, err
		}
		changed++
	}
	for _, key := range order {
		if old := stored[key]; old != nil {
			if err := remove(db, old); err != nil {
				return 0, err
			}
			changed++
		}
	}
	return changed, nil
}

func (s *session) readTotals(db *sqlite.DB) error {
	return db.Each(`
		SELECT agent_id, project, seq, at, until, start, base, models FROM totals WHERE session_id = ?`,
		func(v []any) error {
			if len(s.totals) == 0 {
				s.agentID, _ = sqlite.Text(v[0])
				if project := sqlite.TextOrNil(v[1]); orEmpty(project) != "" {
					s.project = project
				}
			}
			total := logs.RunningTotal{
				Seq: sqlite.Int(v[2]), At: sqlite.Int(v[3]), Until: sqlite.IntOrNil(v[4]),
				Base: sqlite.Int(v[6]) == 1,
			}
			if v[5] != nil {
				total.Start = new(sqlite.Float(v[5]))
			}
			models, _ := sqlite.Text(v[7])
			if err := json.Unmarshal([]byte(models), &total.Models, js.Lenient); err != nil {
				return err
			}
			s.totals = append(s.totals, total)
			return nil
		}, s.id)
}

// sameUsage tells whether a worked-out row still says the same.
func sameUsage(a, b *logs.Row) bool {
	return a.At == b.At && a.AgentID == b.AgentID && a.Input == b.Input && a.Output == b.Output &&
		a.CacheRead == b.CacheRead && a.CacheWrite == b.CacheWrite &&
		a.CacheWrite1h == b.CacheWrite1h && a.Unknown == b.Unknown &&
		(a.Project == nil) == (b.Project == nil) && orEmpty(a.Project) == orEmpty(b.Project)
}

// SettleHidden shows the requests Kettu made of an agent for itself among the agent's logs, where
// those do not hold them. An agent that keeps such a session until Kettu removes it may have it read
// before or after the record is shown; its log counts then. It returns how many rows changed.
func (s *DB) SettleHidden(agentID string) (changed int64, err error) {
	err = s.guard(func(db *sqlite.DB) error {
		has, err := hasLog(db, agentID)
		if err != nil || !has {
			return err
		}
		recorded, err := rows(db, "source = 'kettu' AND agent_id = ?", agentID)
		if err != nil {
			return err
		}
		var hidden []logs.Row
		for _, row := range recorded {
			if isHidden(row.Key) {
				hidden = append(hidden, row)
			}
		}
		if len(hidden) == 0 {
			return nil
		}
		logged := map[string]bool{}
		if !leavesNoLog(agentID) {
			sessions, err := texts(db, `
				SELECT DISTINCT session_id FROM usage WHERE source = 'log' AND agent_id = ?
					AND key NOT GLOB '`+hiddenPrefix+`*'
					AND session_id IN (SELECT session_id FROM usage WHERE source = 'kettu' AND agent_id = ?)`,
				agentID, agentID)
			if err != nil {
				return err
			}
			for _, sessionID := range sessions {
				logged[sessionID] = true
			}
		}
		return db.Transaction(func() error {
			for _, source := range hidden {
				key := hiddenPrefix + source.Key
				shown, err := row(db, key)
				if err != nil {
					return err
				}
				inLog := source.SessionID != nil && logged[*source.SessionID]
				if inLog == (shown == nil) {
					continue
				}
				if shown != nil {
					err = remove(db, shown)
				} else {
					copied := source
					copied.Key, copied.Source, copied.Turn, copied.ModelTurn = key, "log", 0, new(int64)
					err = s.insert(db, &copied)
				}
				if err != nil {
					return err
				}
				changed++
			}
			return nil
		})
	})
	return changed, err
}

// RemoveLogs forgets an agent's imported rows and cursors, so that the next scan reads its logs
// afresh. A reader shared by the instances of a harness also clears those of its added ones.
func (s *DB) RemoveLogs(agentID string, withAdded bool) error {
	var deleted int64
	remove := func(db *sqlite.DB, match, value string) error {
		for _, table := range []string{
			"usage WHERE source = 'log' AND", "buckets WHERE source = 'log' AND", "cursors WHERE",
		} {
			count, err := db.Exec("DELETE FROM "+table+" agent_id "+match, value)
			if err != nil {
				return err
			}
			deleted += count
		}
		_, err := db.Exec("DELETE FROM totals WHERE agent_id "+match, value)
		if err != nil || logs.HarnessOf(agentID) != "claude-code" {
			return err
		}
		_, err = db.Exec(`
			INSERT OR IGNORE INTO unsettled (session_id, agent_id)
			SELECT DISTINCT session_id, agent_id FROM usage
			WHERE source = 'kettu' AND agent_id `+match+` AND session_id IS NOT NULL`, value)
		return err
	}
	err := s.change(func(db *sqlite.DB) error {
		if err := remove(db, "= ?", agentID); err != nil {
			return err
		}
		if withAdded && !strings.Contains(agentID, "~") {
			return remove(db, "LIKE ?", agentID+"~%")
		}
		return nil
	})
	if err != nil || deleted == 0 {
		return err
	}
	_, err = s.Reclaim(ReclaimPages)
	return err
}

// ReleaseLogs removes the rows an agent stored from `files`, which belong to another now, and
// returns how many. A row can stand for a request copied into a file the agent keeps, so all its
// files but the `unread` ones are read again, which restores such a row.
func (s *DB) ReleaseLogs(agentID string, files, keys []string, unread map[string]bool) (removed int64, err error) {
	err = s.change(func(db *sqlite.DB) error {
		for _, key := range keys {
			stored, err := row(db, key)
			if err != nil {
				return err
			}
			if stored == nil || stored.Source != "log" || stored.AgentID != agentID {
				continue
			}
			if err := remove(db, stored); err != nil {
				return err
			}
			removed++
		}
		if removed > 0 {
			read, err := cursorsOf(db, agentID)
			if err != nil {
				return err
			}
			for _, cursor := range read {
				if cursor.AgentID == agentID && !unread[cursor.ID] {
					files = append(files, cursor.ID)
				}
			}
		}
		for _, file := range files {
			if _, err := db.Exec("DELETE FROM cursors WHERE id = ?", file); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return removed, nil
}

// ClearRecord deletes Kettu's own record; the imported logs stay.
func (s *DB) ClearRecord() error {
	var deleted int64
	err := s.change(func(db *sqlite.DB) error {
		// What was worked out from the record goes with it.
		if _, err := db.Exec(`
			INSERT OR IGNORE INTO unsettled (session_id, agent_id)
			SELECT DISTINCT session_id, agent_id FROM usage
			WHERE ` + claudeKeys + ` AND key GLOB '` + gapPrefix + `*'`); err != nil {
			return err
		}
		hidden, err := rows(db, "key GLOB '"+hiddenPrefix+"*'")
		if err != nil {
			return err
		}
		for i := range hidden {
			if err := remove(db, &hidden[i]); err != nil {
				return err
			}
		}
		for _, table := range []string{"usage", "buckets"} {
			count, err := db.Exec("DELETE FROM " + table + " WHERE source = 'kettu'")
			if err != nil {
				return err
			}
			deleted += count
		}
		return nil
	})
	if err != nil || deleted == 0 {
		return err
	}
	_, err = s.Reclaim(ReclaimPages)
	return err
}

// Reclaimed is how many free pages there were before and after giving some back.
type Reclaimed struct {
	Before, After int64
	// Possible is false for a database made without incremental vacuum.
	Possible bool
}

// Reclaim gives up to `pages` free pages back to the file system.
func (s *DB) Reclaim(pages int) (result Reclaimed, err error) {
	err = s.guard(func(db *sqlite.DB) error {
		result, err = reclaim(db, pages)
		return err
	})
	return result, err
}

func reclaim(db *sqlite.DB, pages int) (Reclaimed, error) {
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

func checkpoint(db *sqlite.DB, mode string) (complete bool, err error) {
	err = db.Each("PRAGMA wal_checkpoint("+mode+")", func(v []any) error {
		complete = sqlite.Int(v[0]) == 0 && sqlite.Int(v[2]) >= sqlite.Int(v[1])
		return nil
	})
	return complete, err
}

func withBusyTimeout(db *sqlite.DB, ms int64, run func() error) error {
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
func (s *DB) CheckpointPassive() error {
	return s.guard(func(db *sqlite.DB) error {
		_, err := checkpoint(db, "PASSIVE")
		return err
	})
}

// FoldWAL copies the write-ahead log into the database and empties it once it is large. It waits
// for no other connection: with a reader in the way the next call tries again.
func (s *DB) FoldWAL() error {
	return s.guard(func(db *sqlite.DB) error {
		info, err := os.Stat(s.file + "-wal")
		if err != nil || info.Size() <= foldBytes {
			return nil
		}
		return withBusyTimeout(db, 0, func() error {
			complete, err := checkpoint(db, "PASSIVE")
			if err != nil || !complete {
				return err
			}
			_, err = checkpoint(db, "TRUNCATE")
			return err
		})
	})
}

// ShrinkMemory gives back SQLite's unused page cache.
func (s *DB) ShrinkMemory() {
	if s.db != nil {
		_ = s.db.Script("PRAGMA shrink_memory") // Only a saving; the next query works either way.
	}
}

// Close folds the write-ahead log into the file and closes it.
func (s *DB) Close() error {
	db := s.db
	s.db = nil
	if db == nil {
		return nil
	}
	_, err := reclaim(db, ReclaimPages)
	if err == nil {
		err = withBusyTimeout(db, closeWaitMs, func() error {
			_, err := checkpoint(db, "TRUNCATE")
			return err
		})
	}
	return errors.Join(err, db.Close())
}
