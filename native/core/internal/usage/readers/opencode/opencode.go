// Package opencode reads the usage of OpenCode, and of Kilo CLI, which keeps OpenCode's tables,
// from their SQLite database: one row per completed assistant or compaction message. A fork copies
// its source's messages, tokens and times included, into the new session under new ids, so the
// messages from before their session was created are left out.
//
// Ported from cc-switch, https://github.com/farion1231/cc-switch/blob/7da2553/src-tauri/src/services/session_usage_opencode.rs
// Copyright (c) 2025 Jason Young. MIT License.
package opencode

import (
	"math"
	"path/filepath"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

type reader struct {
	shared.Databases
	// variable names the database: a path, or a file in the agent's data folder.
	variable string
}

// New is the reader of OpenCode's own database, or of an added instance's.
func New(agentID string) logs.Reader { return newReader("opencode", "OPENCODE_DB", agentID) }

// NewKilo is the reader of Kilo CLI's database.
func NewKilo(agentID string) logs.Reader { return newReader("kilo", "KILO_DB", agentID) }

// The harness also names the data folder, the file in it and the rows.
func newReader(harness, variable, agentID string) logs.Reader {
	return &reader{shared.Databases{Harness: harness, Agent: agentID}, variable}
}

func (r *reader) For(agentID string) logs.Reader { return newReader(r.Harness, r.variable, agentID) }

func (r *reader) file() string { return r.Harness + ".db" }

// database is the agent's own; empty for one it keeps in memory.
func (r *reader) database(scan *logs.Scan) string {
	variable := func(name string) string {
		if value := scan.Env[name]; js.Trim(value) != "" {
			return value
		}
		return ""
	}
	file := variable(r.variable)
	switch file {
	case ":memory:":
		return ""
	case "":
		file = r.file()
	}
	data := shared.DataHome(scan.Home, variable("XDG_DATA_HOME"))
	return logs.Resolve(filepath.Join(data, r.Harness), file)
}

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	files := shared.DatabasePaths(scan, r.database(scan), func(folder string) string {
		return filepath.Join(folder, r.file())
	})
	changed, found, err := r.Changed(scan, files)
	if err != nil || len(changed) == 0 {
		return found, err
	}
	return true, r.ReadEach(scan, changed, r.read)
}

// layout is where a version keeps its sessions and messages.
type layout struct {
	sessions, messages string
	// typed tells that a message's kind is in a column; 1.x keeps its role in the data.
	typed bool
}

// OpenCode 2 copies the 1.x tables into its own and stops writing them, so they are read only when
// the 2.x ones are missing.
var layouts = []layout{
	{sessions: "session_v2", messages: "session_message", typed: true},
	{sessions: "session", messages: "message"},
}

type session struct {
	id        string
	directory *string
	// updated is when the session or one of its messages was last written, in ms.
	updated int64
	// created is nil where the database does not tell; no message counts as copied then.
	created *int64
}

type state struct {
	Updated int64 `json:"updated"`
}

func (r *reader) read(scan *logs.Scan, db *sqlite.DB, file *shared.Changed) (whole bool, err error) {
	for _, layout := range layouts {
		sessions, err := shared.ColumnsOf(db, layout.sessions)
		if err != nil {
			return false, err
		}
		messages, err := shared.ColumnsOf(db, layout.messages)
		if err != nil {
			return false, err
		}
		if len(sessions) > 0 && len(messages) > 0 {
			whole, err = r.readSessions(scan, db, file, layout, sessions)
			if err != nil || !whole {
				return false, err
			}
			break
		}
	}
	return true, scan.Commit(nil, r.CursorAt(file), nil)
}

func (r *reader) readSessions(
	scan *logs.Scan, db *sqlite.DB, file *shared.Changed, layout layout, columns shared.Columns,
) (whole bool, err error) {
	query := messagesOf(layout)
	// Tables it does not fit fail the database, not each session.
	if err := db.Prepare(query); err != nil {
		return false, err
	}
	sessions, err := listSessions(scan, db, layout, columns)
	if err != nil {
		return false, err
	}
	whole = true
	for _, session := range sessions {
		read, err := r.ReadSession(scan, file, shared.Session{
			ID: session.id,
			Seen: func(state js.Object) bool {
				seen, ok := state["updated"].Number()
				return ok && float64(session.updated) <= seen
			},
			Read: func() ([]logs.Row, bool, error) {
				return r.readMessages(scan, db, query, layout, &session)
			},
			State: state{session.updated},
		})
		if err != nil {
			return false, err
		}
		whole = whole && read
	}
	return whole, nil
}

func listSessions(
	scan *logs.Scan, db *sqlite.DB, layout layout, columns shared.Columns,
) (sessions []session, err error) {
	// A message can be written after its session's own time_updated.
	query := `SELECT s.id, s.directory, ` + columns.Of("s", "time_created") + `,
			MAX(s.time_updated, COALESCE(MAX(m.time_updated), s.time_updated))
		FROM ` + layout.sessions + ` s
		LEFT JOIN ` + layout.messages + ` m ON m.session_id = s.id
		GROUP BY s.id`
	err = shared.Each(scan, db, query, func(v []any) {
		id, _ := sqlite.Text(v[0])
		if id == "" {
			return
		}
		found := session{id: id, directory: sqlite.TextOrNil(v[1])}
		if created, ok := integer(v[2]); ok {
			found.created = &created
		}
		found.updated, _ = integer(v[3])
		sessions = append(sessions, found)
	})
	return sessions, err
}

// The columns of messagesOf.
const (
	colID = iota
	colType
	colWritten
	colRole
	colTokens
	colInput
	colOutput
	colReasoning
	colCacheRead
	colCacheWrite
	colCreated
	colCompleted
	colStatus
	colModelID
	colModel
)

// messagesOf selects a session's messages. Only these fields leave SQLite, never what a message
// says, and one whose data is no JSON is skipped rather than failing the query.
func messagesOf(layout layout) string {
	kind, only := "NULL", ""
	if layout.typed {
		kind, only = "type", " AND type IN ('assistant', 'compaction')"
	}
	return `SELECT id, ` + kind + `, +time_created,
			json_extract(data, '$.role'),
			json_type(data, '$.tokens'),
			json_extract(data, '$.tokens.input'),
			json_extract(data, '$.tokens.output'),
			json_extract(data, '$.tokens.reasoning'),
			json_extract(data, '$.tokens.cache.read'),
			json_extract(data, '$.tokens.cache.write'),
			json_extract(data, '$.time.created'),
			json_extract(data, '$.time.completed'),
			json_extract(data, '$.status'),
			json_extract(data, '$.modelID'),
			CASE json_type(data, '$.model')
				WHEN 'text' THEN json_extract(data, '$.model')
				WHEN 'object' THEN json_extract(data, '$.model.id')
			END
		FROM ` + layout.messages + `
		WHERE session_id = ?` + only + ` AND json_valid(data)`
}

func (r *reader) readMessages(
	scan *logs.Scan, db *sqlite.DB, query string, layout layout, session *session,
) (rows []logs.Row, running bool, err error) {
	err = shared.Each(scan, db, query, func(v []any) {
		if (!layout.typed && v[colRole] != "assistant") || v[colTokens] == nil {
			return
		}
		created, hasCreated := integer(v[colCreated])
		written, hasWritten := integer(v[colWritten])
		at, hasTime := created, hasCreated
		if !hasTime {
			at, hasTime = written, hasWritten
		}
		// Counted in the session it was copied from.
		if session.created != nil && hasTime && at < *session.created {
			return
		}
		// Its counts are still growing.
		if !isComplete(v) {
			running = true
			return
		}
		id, _ := sqlite.Text(v[colID])
		if id == "" {
			return
		}
		// 1.x names the model in `modelID`, 2.x in `model`, as text or as an object with an `id`.
		model, named := sqlite.Text(v[colModelID])
		if !named {
			model, _ = sqlite.Text(v[colModel])
		}
		if created <= 0 {
			created = written
		}
		row := logs.Row{
			Key: r.Harness + ":" + session.id + ":" + id, Source: "log", AgentID: r.Agent,
			SessionID: &session.id, Project: session.directory,
			Model: logs.NormalizeModel(model), At: created,
			Input: count(v[colInput]), Output: count(v[colOutput]), Reasoning: new(count(v[colReasoning])),
			CacheRead: count(v[colCacheRead]), CacheWrite: count(v[colCacheWrite]),
		}
		if row.Total() > 0 {
			rows = append(rows, row)
		}
	}, session.id)
	return rows, running, err
}

// isComplete tells whether a message has ended: a compaction with a status, whether it worked or
// not, and any other with a time.
func isComplete(v []any) bool {
	if v[colType] == "compaction" {
		return v[colStatus] == "completed" || v[colStatus] == "failed"
	}
	return v[colCompleted] != nil
}

// integer is a column's whole number, also one kept as 12.0; ok is false for anything else.
func integer(value any) (n int64, ok bool) {
	number, ok := shared.Number(value)
	if !ok || number != math.Trunc(number) {
		return 0, false
	}
	return js.Whole(number), true
}

func count(value any) int64 {
	n, _ := integer(value)
	return max(0, n)
}
