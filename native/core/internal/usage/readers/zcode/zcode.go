// Package zcode reads ZCode's usage, of its desktop app and its CLI, from their SQLite database:
// one row per request of `model_usage`, with the project of its session. ZCode counts the cache in
// the input or apart from it, by the provider; the total it reports tells which.
package zcode

import (
	"math"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const agent = "zcode"

type reader struct{ shared.Databases }

// New is the reader of ZCode's own database, or of an added instance's.
func New(agentID string) logs.Reader {
	return &reader{shared.Databases{Harness: agent, Agent: agentID, GoOn: true}}
}

func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

// within is where ZCode keeps its database in a folder, which may be one of its own.
func within(folder string) string {
	switch filepath.Base(folder) {
	case "db":
		return filepath.Join(folder, "db.sqlite")
	case "cli":
		return filepath.Join(folder, "db", "db.sqlite")
	case ".zcode":
		return filepath.Join(folder, "cli", "db", "db.sqlite")
	}
	return filepath.Join(folder, ".zcode", "cli", "db", "db.sqlite")
}

func database(scan *logs.Scan) string {
	base := scan.Home
	if moved := scan.Env.Get("ZCODE_DATA_BASE_DIR"); moved != "" {
		base = logs.Resolve(scan.Home, moved)
	}
	if filepath.Base(base) != ".zcode" {
		base = filepath.Join(base, ".zcode")
	}
	return within(base)
}

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	changed, found, err := r.Changed(scan, shared.DatabasePaths(scan, database(scan), within))
	if err != nil || len(changed) == 0 {
		return found, err
	}
	return true, r.ReadEach(scan, changed, r.read)
}

// session is a session as the last scan is compared with it: a running request or another
// watermark, its number of requests and its latest time, tells that it changed.
type session struct {
	id        string
	running   bool
	watermark string
}

type state struct {
	Watermark string `json:"watermark"`
}

func (r *reader) read(scan *logs.Scan, db *sqlite.DB, file *shared.Changed) (whole bool, err error) {
	usage, err := shared.ColumnsOf(db, "model_usage")
	if err != nil {
		return false, err
	}
	whole = true
	if has(usage, "id") {
		if whole, err = r.readSessions(scan, db, file, usage); err != nil || !whole {
			return false, err
		}
	}
	return true, scan.Commit(nil, r.CursorAt(file), nil)
}

// has tells whether a table has a column, declared in whatever case.
func has(columns shared.Columns, name string) bool {
	for column := range columns {
		if strings.EqualFold(column, name) {
			return true
		}
	}
	return false
}

func (r *reader) readSessions(
	scan *logs.Scan, db *sqlite.DB, file *shared.Changed, usage shared.Columns,
) (whole bool, err error) {
	query, err := requests(db, usage)
	if err != nil {
		return false, err
	}
	var sessions []session
	err = shared.Each(scan, db, `
		SELECT COALESCE(session_id, ''), COUNT(*), MAX(COALESCE(completed_at, started_at, '')),
			SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END)
		FROM model_usage
		GROUP BY COALESCE(session_id, '')`,
		func(v []any) {
			id, _ := sqlite.Text(v[0])
			sessions = append(sessions, session{
				id: id, running: sqlite.Int(v[3]) > 0,
				watermark: strconv.FormatInt(sqlite.Int(v[1]), 10) + ":" + shared.Written(v[2]),
			})
		})
	if err != nil {
		return false, err
	}
	whole = true
	for _, session := range sessions {
		read, err := r.ReadSession(scan, file, shared.Session{
			ID: session.id,
			Seen: func(state js.Object) bool {
				seen, ok := state["watermark"].String()
				return ok && !session.running && seen == session.watermark
			},
			Read:  func() ([]logs.Row, bool, error) { return r.readRequests(scan, db, query, session.id, file) },
			State: state{session.watermark},
		})
		if err != nil {
			return false, err
		}
		whole = whole && read
	}
	return whole, nil
}

// The columns of requests.
const (
	colID = iota
	colSession
	colModel
	colStatus
	colStarted
	colCompleted
	colInput
	colOutput
	colCacheRead
	colCacheWrite
	colProviderTotal
	colComputedTotal
	colDirectory
	colSessionUpdated
)

// requests selects a session's requests, up to the condition that names it.
func requests(db *sqlite.DB, usage shared.Columns) (query string, err error) {
	var names []string
	for _, name := range []string{
		"id", "session_id", "model_id", "status", "started_at", "completed_at", "input_tokens", "output_tokens",
		"cache_read_input_tokens", "cache_creation_input_tokens", "provider_total_tokens", "computed_total_tokens",
	} {
		names = append(names, usage.Of("u", name))
	}
	session, err := shared.ColumnsOf(db, "session") // Without it, a request has no project.
	if err != nil {
		return "", err
	}
	join := ""
	directory, updated := "NULL", "NULL"
	if has(session, "id") {
		join = " LEFT JOIN session s ON s.id = u.session_id"
		if has(session, "directory") {
			directory = "+s.directory"
		}
		if has(session, "time_updated") {
			updated = "+s.time_updated"
		}
	}
	names = append(names, directory, updated)
	return "SELECT " + strings.Join(names, ", ") + " FROM model_usage u" + join + " WHERE ", nil
}

func (r *reader) readRequests(
	scan *logs.Scan, db *sqlite.DB, query, session string, file *shared.Changed,
) (rows []logs.Row, running bool, err error) {
	each := func(v []any) {
		if status := shared.Text(v[colStatus]); status != nil && js.Lower(*status) == "running" {
			running = true
			return
		}
		if row, ok := r.row(v, file); ok {
			rows = append(rows, row)
		}
	}
	if session == "" {
		err = shared.Each(scan, db, query+"u.session_id IS NULL OR u.session_id = ''", each)
	} else {
		err = shared.Each(scan, db, query+"u.session_id = ?", each, session)
	}
	return rows, running, err
}

func (r *reader) row(v []any, file *shared.Changed) (row logs.Row, ok bool) {
	id := shared.Text(v[colID])
	if id == nil {
		return row, false
	}
	count := func(column int) int64 { return shared.Count(shared.NumberIn(v[column])) }
	total, hasTotal := shared.NumberIn(v[colProviderTotal])
	if !hasTotal {
		total, _ = shared.NumberIn(v[colComputedTotal])
	}
	at, ok := timeOf(v[colCompleted])
	for _, column := range []int{colStarted, colSessionUpdated} {
		if !ok {
			at, ok = timeOf(v[column])
		}
	}
	if !ok {
		at = file.ChangedMs()
	}
	// The reasoning is part of the output.
	row = logs.Row{
		Key: "zcode:" + *id, Source: "log", AgentID: r.Agent,
		SessionID: shared.Text(v[colSession]), Project: shared.Text(v[colDirectory]),
		Model: logs.ModelOf(shared.Text(v[colModel])), At: at,
		Output: count(colOutput), CacheRead: count(colCacheRead), CacheWrite: count(colCacheWrite),
	}
	row.Input = withoutCache(count(colInput), row.Output, row.CacheRead, row.CacheWrite, total)
	return row, row.Total() > 0
}

// withoutCache takes the cache out of an input that includes it, as for OpenAI and BigModel, and
// leaves one that does not, as for Anthropic: whichever comes closer to the reported total.
func withoutCache(input, output, cacheRead, cacheWrite int64, total float64) int64 {
	cache := cacheRead + cacheWrite
	switch {
	case cache == 0 || input == 0:
		return input
	case total > 0:
		apart := math.Abs(float64(input+cache+output) - total)
		included := math.Abs(float64(input+output) - total)
		if apart < included {
			return input
		}
		return max(0, input-cache)
	case input >= cacheRead:
		return input - cacheRead
	}
	return input
}

// timeOf reads seconds or ms since the epoch, as a number or as text, or a date.
func timeOf(value any) (ms int64, ok bool) {
	text := shared.Text(value)
	if text == nil {
		return shared.Time(shared.Number(value))
	}
	if ms, ok = shared.Time(shared.PlainNumber(*text)); ok {
		return ms, true
	}
	return js.ParseDate(*text)
}
