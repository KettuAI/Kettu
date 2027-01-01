// Package hermes reads Hermes Agent's usage from the SQLite databases of its home and of each named
// profile in it. Hermes keeps running totals rather than requests: one per session, model, billing
// route and task, and the session's own. Each becomes one row, written again as it grows, and what
// a session counted beyond its routes, as before those existed, becomes one more. Hermes keeps the
// input apart from the cache, and the reasoning inside the output.
package hermes

import (
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const (
	agent    = "hermes"
	fileName = "state.db"
	version  = 1
	// restMark ends the digest of a session stored with a row for the rest, so that an empty one
	// is stored over it later.
	restMark = "+"
)

type reader struct{ shared.Databases }

// New is the reader of Hermes's own databases, or of an added instance's.
func New(agentID string) logs.Reader {
	return &reader{shared.Databases{Harness: agent, Agent: agentID, GoOn: true}}
}

func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

// ownHomes are the homes Hermes may use without the user naming one: on Windows it has two.
func ownHomes(scan *logs.Scan) []string {
	homes := []string{logs.ConfigFolder(agent, scan.Env, scan.Home)}
	if runtime.GOOS == "windows" && scan.Env.Get("HERMES_HOME") == "" && scan.Env.Get("HERMES_CONFIG_DIR") == "" {
		data := filepath.Join(scan.Home, "AppData", "Local")
		if moved := scan.Env.Get("LOCALAPPDATA"); moved != "" {
			data = logs.Resolve(scan.Home, moved)
		}
		homes = append(homes, filepath.Join(data, "hermes"))
	}
	return homes
}

// databases lists those of each home and its profiles, then the files the user added.
func databases(scan *logs.Scan) []string {
	homes := ownHomes(scan)
	var added []string
	for _, extra := range scan.ExtraPaths {
		if extra = js.Trim(extra); extra == "" {
			continue
		}
		if path := logs.Resolve(scan.Home, extra); shared.IsDatabase(path) {
			added = append(added, path)
		} else {
			homes = append(homes, path)
		}
	}
	var files []string
	for _, home := range homes {
		files = append(files, filepath.Join(home, fileName))
		profiles := filepath.Join(home, "profiles")
		for _, profile := range scan.List(profiles) {
			if !strings.HasPrefix(profile.Name(), ".") && logs.MayBeFolder(profile) {
				files = append(files, filepath.Join(profiles, profile.Name(), fileName))
			}
		}
	}
	seen := map[string]bool{}
	return slices.DeleteFunc(append(files, added...), func(file string) bool {
		key := logs.NameKey(file)
		known := seen[key]
		seen[key] = true
		return known
	})
}

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	changed, found, err := r.Changed(scan, databases(scan))
	if err != nil || !found {
		return found, err
	}
	return true, r.ReadEach(scan, changed, r.read)
}

type counts struct {
	input, output, cacheRead, cacheWrite int64
	// cost is what the provider charged, in USD.
	cost float64
}

func (c *counts) isEmpty() bool { return c.input+c.output+c.cacheRead+c.cacheWrite == 0 }

func (c *counts) String() string {
	return fmt.Sprintf("%d,%d,%d,%d,%s", c.input, c.output, c.cacheRead, c.cacheWrite, js.FormatNumber(c.cost))
}

func (c *counts) add(more *counts) {
	c.input += more.input
	c.output += more.output
	c.cacheRead += more.cacheRead
	c.cacheWrite += more.cacheWrite
	c.cost += more.cost
}

// beyond is what these counts hold that the others do not.
func (c *counts) beyond(others *counts) counts {
	return counts{
		max(0, c.input-others.input), max(0, c.output-others.output), max(0, c.cacheRead-others.cacheRead),
		max(0, c.cacheWrite-others.cacheWrite), max(0, c.cost-others.cost),
	}
}

type session struct {
	counts
	id         string
	folder     *string
	model      *string
	started    *int64
	costStatus string
	routes     []route
}

// route is what a session used of one model, by who bills it and for what task.
type route struct {
	counts
	name       string
	model      *string
	first      *int64
	costStatus string
}

type state struct {
	Version int `json:"v"`
	// Sessions holds a digest of each session's counters as last stored.
	Sessions map[string]string `json:"sessions"`
}

// restore reads the digests of a cursor; nil when it has none, or those of another version.
func restore(cursor *logs.Cursor) js.Object {
	if cursor == nil || cursor.State == nil {
		return nil
	}
	kept := js.ParseObject([]byte(*cursor.State))
	if v, _ := kept["v"].Number(); v != version {
		return nil
	}
	return kept.Object("sessions")
}

func (r *reader) read(scan *logs.Scan, db *sqlite.DB, file *shared.Changed) (whole bool, err error) {
	columns, err := shared.ColumnsOf(db, "sessions")
	if err != nil || len(columns) == 0 {
		return true, err
	}
	sessions, err := listSessions(scan, db, columns)
	if err != nil {
		return false, err
	}
	before := restore(file.Cursor)
	digests := make(map[string]string, len(sessions))
	var rows []logs.Row
	for _, session := range sessions {
		var routed counts
		for i := range session.routes {
			routed.add(&session.routes[i].counts)
		}
		rest := session.beyond(&routed)
		digest := session.digest()
		if !rest.isEmpty() {
			digest += restMark
		}
		digests[session.id] = digest
		known, _ := before[session.id].String()
		if known == digest {
			continue
		}
		at := file.ChangedMs()
		if session.started != nil {
			at = *session.started
		}
		for i := range session.routes {
			route := &session.routes[i]
			if route.isEmpty() {
				continue
			}
			first := at
			if route.first != nil {
				first = *route.first
			}
			rows = append(rows, r.row(session, route.name, route.model, first, &route.counts, route.costStatus))
		}
		// Nothing left is stored only over what was stored before, so that the total stays right.
		if !rest.isEmpty() || strings.HasSuffix(known, restMark) {
			rows = append(rows, r.row(session, "session", session.model, at, &rest, session.costStatus))
		}
	}
	next := r.CursorAt(file)
	next.State = new(js.Stringify(state{version, digests}))
	return true, scan.Commit(rows, next, nil)
}

func (r *reader) row(session *session, name string, model *string, at int64, used *counts, costStatus string) logs.Row {
	row := logs.Row{
		Key: "hermes:" + session.id + ":" + name, Source: "log", AgentID: r.Agent,
		SessionID: &session.id, Project: session.folder, At: at,
		Input: used.input, Output: used.output, CacheRead: used.cacheRead, CacheWrite: used.cacheWrite,
	}
	// Hermes writes `unknown` for a call whose model it was not told.
	if model != nil && js.Lower(*model) != "unknown" {
		row.Model = logs.NormalizeModel(*model)
	}
	// An estimate comes from Hermes's own prices; only what the provider reported is a cost.
	if costStatus == "actual" && used.cost > 0 {
		row.Cost = &used.cost
	}
	return row
}

// digest tells whether anything a session's rows are made of changed.
func (s *session) digest() string {
	started := func(at *int64) string {
		if at == nil {
			return "null"
		}
		return fmt.Sprint(*at)
	}
	parts := []string{s.id, orEmpty(s.folder), orEmpty(s.model), started(s.started), s.counts.String(), s.costStatus}
	routes := slices.Clone(s.routes)
	slices.SortStableFunc(routes, func(a, b route) int { return js.Compare(a.name, b.name) })
	for i := range routes {
		route := &routes[i]
		parts = append(parts, route.name, route.counts.String(), route.costStatus, started(route.first))
	}
	sum := sha1.Sum([]byte(strings.Join(parts, "\n")))
	return hex.EncodeToString(sum[:8])
}

func orEmpty(text *string) string {
	if text == nil {
		return ""
	}
	return *text
}

func countsOf(v []any) counts {
	cost, ok := shared.Number(v[4])
	if !ok {
		cost = 0
	}
	return counts{
		shared.Count(shared.Number(v[0])), shared.Count(shared.Number(v[1])),
		shared.Count(shared.Number(v[2])), shared.Count(shared.Number(v[3])), max(0, cost),
	}
}

func timeOf(value any) *int64 {
	if ms, ok := shared.Time(shared.Number(value)); ok {
		return &ms
	}
	return nil
}

// columnsOf selects what countsOf reads, and whose cost it is.
func columnsOf(columns shared.Columns, alias string) string {
	var names []string
	for _, name := range []string{
		"input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "actual_cost_usd", "cost_status",
	} {
		names = append(names, columns.Of(alias, name))
	}
	return strings.Join(names, ", ")
}

func listSessions(scan *logs.Scan, db *sqlite.DB, columns shared.Columns) (sessions []*session, err error) {
	byID := map[string]*session{}
	query := "SELECT " + columnsOf(columns, "s") + ", s.id, " + columns.Of("s", "cwd") + ", " +
		columns.Of("s", "model") + ", " + columns.Of("s", "started_at") + " FROM sessions s"
	err = shared.Each(scan, db, query, func(v []any) {
		id := shared.Text(v[6])
		if id == nil {
			return
		}
		found := byID[*id]
		if found == nil {
			found = &session{}
			byID[*id] = found
			sessions = append(sessions, found)
		}
		*found = session{
			counts: countsOf(v), id: *id, folder: shared.Text(v[7]), model: shared.Text(v[8]),
			started: timeOf(v[9]), costStatus: orEmpty(shared.Text(v[5])),
		}
	})
	if err != nil {
		return nil, err
	}
	usage, err := shared.ColumnsOf(db, "session_model_usage")
	if err != nil || len(usage) == 0 {
		return sessions, err
	}
	query = "SELECT " + columnsOf(usage, "u") + ", u.session_id, " + usage.Of("u", "first_seen") + ", " +
		usage.Of("u", "model")
	for _, name := range []string{"billing_provider", "billing_base_url", "billing_mode", "task"} {
		query += ", COALESCE(" + usage.Of("u", name) + ", '')"
	}
	err = shared.Each(scan, db, query+" FROM session_model_usage u", func(v []any) {
		session := byID[orEmpty(shared.Text(v[6]))]
		if session == nil {
			return
		}
		model, _ := sqlite.Text(v[8])
		name := model
		for _, part := range v[9:] {
			name += "|" + shared.Written(part)
		}
		session.routes = append(session.routes, route{
			counts: countsOf(v), name: name, model: shared.Text(v[8]),
			first: timeOf(v[7]), costStatus: orEmpty(shared.Text(v[5])),
		})
	})
	return sessions, err
}
