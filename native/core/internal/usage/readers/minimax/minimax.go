// Package minimax reads MiniMax Code's usage from its SQLite database: one row per request of
// `local_runtime_token_usage`, read on from the last id, with the project of its session. The input
// is without the cache, and the reasoning is reported apart from the output.
package minimax

import (
	"path/filepath"
	"strconv"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const (
	agent    = "minimax"
	fileName = "runtime-state.sqlite"
)

type reader struct{ shared.Databases }

// New is the reader of MiniMax Code's own database, or of an added instance's.
func New(agentID string) logs.Reader {
	return &reader{shared.Databases{Harness: agent, Agent: agentID}}
}

func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

// within finds the database in MiniMax Code's folder or in one inside it.
func within(folder string) string {
	for _, inside := range []string{filepath.Join("v2", "sqlite"), "sqlite"} {
		if path := filepath.Join(folder, inside, fileName); logs.Exists(path) {
			return path
		}
	}
	return filepath.Join(folder, fileName)
}

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	own := filepath.Join(logs.ConfigFolder(agent, scan.Env, scan.Home), "v2", "sqlite", fileName)
	changed, found, err := r.Changed(scan, shared.DatabasePaths(scan, own, within))
	if err != nil || len(changed) == 0 {
		return found, err
	}
	return true, r.ReadEach(scan, changed, r.read)
}

// The columns of the requests.
const (
	colID = iota
	colSession
	colModel
	colTime
	colInput
	colOutput
	colReasoning
	colCacheRead
	colCacheWrite
	colCost
	colProject
)

func (r *reader) read(scan *logs.Scan, db *sqlite.DB, file *shared.Changed) (whole bool, err error) {
	usage, err := shared.ColumnsOf(db, "local_runtime_token_usage")
	if err != nil || !usage["id"] {
		return true, err
	}
	sessions, err := shared.ColumnsOf(db, "local_runtime_sessions")
	if err != nil {
		return false, err
	}
	join := " LEFT JOIN local_runtime_sessions s ON s.session_id = u.session_id"
	if !sessions["session_id"] {
		sessions, join = nil, ""
	}
	columns := []string{"u.id"}
	for _, name := range []string{
		"session_id", "model", "ts", "input_tokens", "output_tokens", "reasoning_tokens",
		"cache_read_tokens", "cache_write_tokens", "cost_usd",
	} {
		columns = append(columns, usage.Of("u", name))
	}
	query := "SELECT " + strings.Join(columns, ", ") +
		", COALESCE(" + sessions.Of("s", "project_workspace_dir") + ", " + sessions.Of("s", "workspace_dir") + ")" +
		" FROM local_runtime_token_usage u" + join + " WHERE u.id > ? ORDER BY u.id"

	next := r.CursorAt(file)
	if file.Cursor != nil {
		last, err := db.Value("SELECT MAX(id) FROM local_runtime_token_usage")
		if err != nil {
			return false, err
		}
		// A database made anew under the same path starts its ids again.
		if shared.Count(shared.NumberIn(last)) >= file.Cursor.Offset {
			next.Offset = file.Cursor.Offset
		}
	}
	var rows []logs.Row
	err = shared.Each(scan, db, query, func(v []any) {
		id := shared.Count(shared.NumberIn(v[colID]))
		next.Offset = max(next.Offset, id)
		if row := r.row(v, id, file); row.Total() > 0 {
			rows = append(rows, row)
		}
	}, next.Offset)
	if err != nil {
		return false, err
	}
	return true, scan.Commit(rows, next, nil)
}

func (r *reader) row(v []any, id int64, file *shared.Changed) logs.Row {
	count := func(column int) int64 { return shared.Count(shared.NumberIn(v[column])) }
	session := shared.Text(v[colSession])
	row := logs.Row{
		Source: "log", AgentID: r.Agent, SessionID: session, Project: shared.Text(v[colProject]),
		At: timeOf(v[colTime], file), Input: count(colInput), Output: count(colOutput),
		CacheRead: count(colCacheRead), CacheWrite: count(colCacheWrite),
	}
	name := "unknown"
	if session != nil {
		name = *session
	}
	row.Key = "minimax:" + name + ":" + strconv.FormatInt(id, 10)
	if model := shared.Text(v[colModel]); model != nil {
		row.Model = logs.NormalizeModel(withoutProvider(*model))
	}
	if reasoning := count(colReasoning); reasoning > 0 {
		row.Reasoning = &reasoning
	}
	// A custom provider without prices writes 0; the app's own prices are used then.
	if cost, ok := shared.NumberIn(v[colCost]); ok && cost > 0 {
		row.Cost = &cost
	}
	return row
}

// withoutProvider takes the provider off a model's name, as in `custom_provider:p1/MiniMax-M2.5`.
func withoutProvider(name string) string {
	name = strings.TrimPrefix(name, "custom_provider:")
	if _, model, ok := strings.Cut(name, "/"); ok {
		return model
	}
	return name
}

// timeOf reads seconds or ms since the epoch or a date; without one, it is when the database
// changed.
func timeOf(value any, file *shared.Changed) int64 {
	if ms, ok := shared.Time(shared.NumberIn(value)); ok {
		return ms
	}
	if text := shared.Text(value); text != nil {
		if ms, ok := js.ParseDate(*text); ok {
			return ms
		}
	}
	return file.ChangedMs()
}
