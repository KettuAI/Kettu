// Package devin reads Devin CLI's usage from its SQLite database, whose messages are JSON: an
// assistant's holds its request, with an input that is already without the cache. A message is
// stored again under another node each time its conversation is rebuilt, so a request is one row by
// its id.
package devin

import (
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const (
	agent    = "devin"
	fileName = "sessions.db"
)

type reader struct{ shared.Databases }

// New is the reader of Devin CLI's own database, or of an added instance's.
func New(agentID string) logs.Reader {
	return &reader{shared.Databases{Harness: agent, Agent: agentID}}
}

func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

func databases(scan *logs.Scan) []string {
	data := shared.DataHome(scan.Home, scan.Env.Get("XDG_DATA_HOME"))
	if runtime.GOOS == "windows" {
		data = filepath.Join(scan.Home, "AppData", "Roaming")
		if moved := scan.Env.Get("APPDATA"); moved != "" {
			data = logs.Resolve(scan.Home, moved)
		}
	}
	files := []string{filepath.Join(data, "devin", "cli", fileName)}
	for _, extra := range scan.ExtraPaths {
		if extra = js.Trim(extra); extra == "" {
			continue
		}
		path := logs.Resolve(scan.Home, extra)
		if !strings.HasSuffix(path, ".db") {
			path = filepath.Join(path, fileName)
		}
		files = logs.AddPath(files, path)
	}
	return files
}

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	changed, found, err := r.Changed(scan, databases(scan))
	if err != nil || !found {
		return found, err
	}
	// Unlike ReadEach, as in the app: a database that ends the scan is not reported as done.
	shared.Announce(scan, changed)
	for _, file := range changed {
		if err := scan.Err(); err != nil {
			return true, err
		}
		if err := r.ReadOne(scan, file, r.read); err != nil {
			return true, err
		}
		scan.Finish(file.Bytes)
	}
	return true, nil
}

// requests selects the requests of the sessions active since a time, in seconds. Only these fields
// leave SQLite, never what a message says.
const requests = `
	SELECT s.id, s.working_directory, s.model, +n.created_at,
		json_extract(n.chat_message, '$.message_id'),
		json_extract(n.chat_message, '$.metadata.request_id'),
		json_extract(n.chat_message, '$.metadata.generation_model'),
		json_extract(n.chat_message, '$.metadata.created_at'),
		json_extract(n.chat_message, '$.metadata.metrics.input_tokens'),
		json_extract(n.chat_message, '$.metadata.metrics.output_tokens'),
		json_extract(n.chat_message, '$.metadata.metrics.cache_read_tokens'),
		json_extract(n.chat_message, '$.metadata.metrics.cache_creation_tokens')
	FROM sessions s JOIN message_nodes n ON n.session_id = s.id
	WHERE s.last_activity_at >= ? AND json_valid(n.chat_message)
		AND json_type(n.chat_message, '$.metadata.metrics') = 'object'
	ORDER BY n.row_id`

func (r *reader) read(scan *logs.Scan, db *sqlite.DB, file *shared.Changed) (whole bool, err error) {
	// The offset is the latest activity, so that the sessions active since are read again whole.
	next := r.CursorAt(file)
	var rows []logs.Row
	sessions, err := shared.ColumnsOf(db, "sessions")
	if err != nil {
		return false, err
	}
	nodes, err := shared.ColumnsOf(db, "message_nodes")
	if err != nil {
		return false, err
	}
	if len(sessions) > 0 && len(nodes) > 0 {
		var since int64
		if file.Cursor != nil {
			since = file.Cursor.Offset
		}
		if rows, next.Offset, err = r.requests(scan, db, since); err != nil {
			return false, err
		}
	}
	return true, scan.Commit(rows, next, nil)
}

// requests lists the requests of the sessions active since then, and gives the latest activity.
func (r *reader) requests(scan *logs.Scan, db *sqlite.DB, since int64) (rows []logs.Row, latest int64, err error) {
	err = shared.Each(scan, db, "SELECT MAX(last_activity_at) FROM sessions", func(v []any) {
		latest = count(v[0])
	})
	if err != nil {
		return nil, 0, err
	}
	if latest < since {
		// Activity that went back means another database took the file's place.
		since = 0
	}
	byKey := map[string]int{}
	err = shared.Each(scan, db, requests, func(v []any) {
		row, ok := r.row(v)
		if !ok {
			return
		}
		if at, known := byKey[row.Key]; known {
			rows[at] = row
			return
		}
		byKey[row.Key] = len(rows)
		rows = append(rows, row)
	}, since)
	return rows, latest, err
}

func (r *reader) row(v []any) (row logs.Row, ok bool) {
	session, project, sessionModel, written, message := v[0], v[1], v[2], v[3], v[4]
	request, model, created, tokens := v[5], v[6], v[7], v[8:]
	id := text(request)
	if id == nil {
		id = text(message)
	}
	if id == nil {
		return row, false
	}
	name := text(model)
	if name == nil {
		name = text(sessionModel)
	}
	at := count(written) * 1000
	if date := text(created); date != nil {
		if ms, ok := js.ParseDate(*date); ok {
			at = ms
		}
	}
	row = logs.Row{
		Key: "devin:" + *id, Source: "log", AgentID: r.Agent, SessionID: text(session), Project: text(project),
		Model: effort.ReplaceAllString(logs.ModelOf(name), ""), At: at,
		Input: count(tokens[0]), Output: count(tokens[1]), CacheRead: count(tokens[2]), CacheWrite: count(tokens[3]),
	}
	return row, row.Total() > 0
}

// effort ends the names Devin gives its models, as in `swe-2-flash-medium`.
var effort = regexp.MustCompile(`-(?:minimal|low|medium|high|xhigh|max)$`)

func count(value any) int64 { return shared.Count(shared.Number(value)) }

// text is a column's text as it is written, or nil when it is empty.
func text(value any) *string {
	if text, _ := sqlite.Text(value); text != "" {
		return &text
	}
	return nil
}
