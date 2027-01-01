// Package goose reads Goose's usage from its session database: one row per request of
// `usage_ledger`, read on from the last id. What a session used before the ledger existed is only
// in its running totals; the part the ledger does not hold becomes one more row per session,
// written again as it changes. Goose's input includes the cache, both reads and writes.
package goose

import (
	"fmt"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const (
	agent    = "goose"
	fileName = "sessions.db"
	version  = 1
	// carriedForward marks the ledger rows that make up for what was used before the ledger.
	carriedForward = "carried_forward"
	// sessionModel is the model of a session's settings.
	sessionModel = "CASE WHEN json_valid(s.model_config_json) THEN json_extract(s.model_config_json, '$.model_name') END"
)

type reader struct{ shared.Databases }

// New is the reader of Goose's own database, or of an added instance's.
func New(agentID string) logs.Reader {
	return &reader{shared.Databases{Harness: agent, Agent: agentID, GoOn: true}}
}

func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

// dataFolder is where Goose keeps its data; it takes only absolute paths from the variables.
func dataFolder(scan *logs.Scan) string {
	if root := scan.Env.Get("GOOSE_PATH_ROOT"); filepath.IsAbs(root) {
		return filepath.Join(root, "data")
	}
	if runtime.GOOS == "windows" {
		data := scan.Env.Get("APPDATA")
		if data == "" {
			data = filepath.Join(scan.Home, "AppData", "Roaming")
		}
		return filepath.Join(data, "Block", "goose", "data")
	}
	xdg := scan.Env.Get("XDG_DATA_HOME")
	if !filepath.IsAbs(xdg) {
		xdg = ""
	}
	return filepath.Join(shared.DataHome(scan.Home, xdg), "goose")
}

// within finds the database in Goose's root, its data folder or the folder of its sessions.
func within(folder string) string {
	for _, inside := range []string{"sessions", filepath.Join("data", "sessions")} {
		if path := filepath.Join(folder, inside, fileName); logs.Exists(path) {
			return path
		}
	}
	return filepath.Join(folder, fileName)
}

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	own := filepath.Join(dataFolder(scan), "sessions", fileName)
	changed, found, err := r.Changed(scan, shared.DatabasePaths(scan, own, within))
	if err != nil || !found {
		return found, err
	}
	return true, r.ReadEach(scan, changed, r.read)
}

// state holds, per session, what was last stored of its use before the ledger, as
// `input,output,cacheRead,cacheWrite`.
type state struct {
	Version int               `json:"v"`
	Carried map[string]string `json:"carried"`
}

// restore reads the state of a cursor; ok is false for one that is not there or of another version.
func restore(cursor *logs.Cursor) (carried js.Object, ok bool) {
	if cursor == nil || cursor.State == nil {
		return nil, false
	}
	kept := js.ParseObject([]byte(*cursor.State))
	if v, _ := kept["v"].Number(); v != version || !kept["carried"].IsObject() {
		return nil, false
	}
	return kept.Object("carried"), true
}

func (r *reader) read(scan *logs.Scan, db *sqlite.DB, file *shared.Changed) (whole bool, err error) {
	sessions, err := shared.ColumnsOf(db, "sessions")
	if err != nil || len(sessions) == 0 {
		return true, err
	}
	ledger, err := shared.ColumnsOf(db, "usage_ledger")
	if err != nil {
		return false, err
	}
	next := r.CursorAt(file)
	before, resumed := restore(file.Cursor)
	var rows []logs.Row
	if len(ledger) > 0 {
		if resumed && file.Cursor.Offset > 0 {
			last, err := lastID(scan, db)
			if err != nil {
				return false, err
			}
			// A database made anew under the same path starts its ids again.
			if resumed = last >= file.Cursor.Offset; !resumed {
				before = nil
			}
		}
		if resumed {
			next.Offset = file.Cursor.Offset
		}
		if rows, next.Offset, err = r.requests(scan, db, file, sessions, ledger, next.Offset); err != nil {
			return false, err
		}
	}
	rest, carried, err := r.carried(scan, db, file, sessions, len(ledger) > 0, before)
	if err != nil {
		return false, err
	}
	next.State = new(js.Stringify(state{version, carried}))
	return true, scan.Commit(append(rows, rest...), next, nil)
}

func lastID(scan *logs.Scan, db *sqlite.DB) (last int64, err error) {
	err = shared.Each(scan, db, "SELECT MAX(id) FROM usage_ledger", func(v []any) {
		last = shared.Count(shared.Number(v[0]))
	})
	return last, err
}

// modelOf selects the model of a session's settings.
func modelOf(sessions shared.Columns) string {
	if !sessions["model_config_json"] {
		return "NULL"
	}
	return sessionModel
}

// requests reads the ledger from the row after `last`, and gives the last id it holds.
func (r *reader) requests(
	scan *logs.Scan, db *sqlite.DB, file *shared.Changed, sessions, ledger shared.Columns, last int64,
) (rows []logs.Row, lastID int64, err error) {
	query := "SELECT " + strings.Join([]string{
		"u.id", "u.session_id", ledger.Of("u", "created_timestamp"), ledger.Of("u", "model"),
		ledger.Of("u", "input_tokens"), ledger.Of("u", "output_tokens"),
		ledger.Of("u", "cache_read_tokens"), ledger.Of("u", "cache_write_tokens"),
		ledger.Of("u", "cost"), ledger.Of("u", "cost_source"), sessions.Of("s", "working_dir"), modelOf(sessions),
	}, ", ") + ` FROM usage_ledger u LEFT JOIN sessions s ON s.id = u.session_id
		WHERE u.id > ? ORDER BY u.id`
	lastID = last
	err = shared.Each(scan, db, query, func(v []any) {
		id, session, written, model := shared.Count(shared.Number(v[0])), shared.Text(v[1]), v[2], shared.Text(v[3])
		tokens, cost, source, project := v[4:8], v[8], v[9], v[10]
		lastID = max(lastID, id)
		if source == carriedForward || session == nil {
			return
		}
		if model == nil {
			model = shared.Text(v[11])
		}
		row := r.row(*session+":"+strconv.FormatInt(id, 10), session, project, model, tokens)
		at, ok := timeOf(written)
		if !ok {
			at = file.ChangedMs()
		}
		row.At = at
		// An estimate comes from Goose's own prices; only what the provider reported is a cost.
		if usd, ok := shared.Number(cost); ok && usd >= 0 && source == "provider_reported" {
			row.Cost = &usd
		}
		if row.Total() > 0 {
			rows = append(rows, row)
		}
	}, last)
	return rows, lastID, err
}

// row makes a row of these tokens: the input with the cache, the output, cache reads and writes.
func (r *reader) row(key string, session *string, project any, model *string, tokens []any) logs.Row {
	count := func(i int) int64 { return shared.Count(shared.Number(tokens[i])) }
	row := logs.Row{
		Key: "goose:" + key, Source: "log", AgentID: r.Agent, SessionID: session,
		Project: shared.Text(project), Model: logs.ModelOf(model),
		Output: count(1), CacheRead: count(2), CacheWrite: count(3),
	}
	row.Input = max(0, count(0)-row.CacheRead-row.CacheWrite)
	return row
}

// carried reads what each session used that the ledger does not hold. `before` is what was stored
// of it, and only what changed since becomes a row.
func (r *reader) carried(
	scan *logs.Scan, db *sqlite.DB, file *shared.Changed, sessions shared.Columns, hasLedger bool, before js.Object,
) (rows []logs.Row, carried map[string]string, err error) {
	carried = map[string]string{}
	var rest, sums []string
	counted := false
	for _, name := range []string{"input", "output", "cache_read", "cache_write"} {
		total, used := "0", "0"
		if column := "accumulated_" + name + "_tokens"; sessions[column] {
			counted = true
			total = "COALESCE(s." + column + ", 0)"
		}
		if hasLedger {
			used = "COALESCE(l." + name + ", 0)"
		}
		rest = append(rest, "MAX("+total+" - "+used+", 0)")
		sums = append(sums, "SUM(COALESCE("+name+"_tokens, 0)) AS "+name)
	}
	if !counted {
		return nil, carried, nil
	}
	query := "SELECT s.id, " + strings.Join(rest, ", ") + ", " + strings.Join([]string{
		sessions.Of("s", "working_dir"), sessions.Of("s", "created_at"), sessions.Of("s", "updated_at"), modelOf(sessions),
	}, ", ") + " FROM sessions s"
	if hasLedger {
		query += " LEFT JOIN (SELECT session_id, " + strings.Join(sums, ", ") + ` FROM usage_ledger
			WHERE COALESCE(cost_source, '') != '` + carriedForward + `'
			GROUP BY session_id) l ON l.session_id = s.id`
	}
	err = shared.Each(scan, db, query, func(v []any) {
		session, tokens, project, created, updated, model := shared.Text(v[0]), v[1:5], v[5], v[6], v[7], v[8]
		if session == nil {
			return
		}
		row := r.row(*session+":carried", session, project, shared.Text(model), tokens)
		signature := fmt.Sprintf("%d,%d,%d,%d",
			shared.Count(shared.Number(tokens[0])), row.Output, row.CacheRead, row.CacheWrite)
		empty := signature == "0,0,0,0"
		if !empty {
			carried[*session] = signature
		}
		// Nothing left is stored only over what was stored before, so that the total stays right.
		if known, _ := before[*session].String(); known == signature || (empty && !before.Has(*session)) {
			return
		}
		at, ok := timeOf(created)
		if !ok {
			at, ok = timeOf(updated)
		}
		if !ok {
			at = file.ChangedMs()
		}
		row.At = at
		rows = append(rows, row)
	})
	return rows, carried, err
}

// bare is a time as SQLite's CURRENT_TIMESTAMP writes it, which is UTC without saying so.
var bare = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$`)

// timeOf reads seconds or ms since the epoch, as a number or as text, or a date.
func timeOf(value any) (ms int64, ok bool) {
	text := shared.Text(value)
	if text == nil {
		return shared.Time(shared.Number(value))
	}
	if n, ok := shared.PlainNumber(*text); ok {
		return shared.Time(n, true)
	}
	if bare.MatchString(*text) {
		*text += "Z"
	}
	return js.ParseDate(*text)
}
