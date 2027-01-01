// Package qwen reads Qwen Code's usage from the `qwen-code.api_response` events it records for its
// own /stats, one for each response, under `projects/<folder>/chats/`: in the session's own
// `<session>.jsonl`, or since December 2026 in `<session>.telemetry.json` beside it. Archived
// sessions are in `chats/archive/`.
package qwen

import (
	"bytes"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const event = "qwen-code.api_response"

// A line without it holds no response's usage, and is never decoded.
var needle = []byte(`"` + event + `"`)

// thoughtsInOutput are the providers whose count of the output holds the thoughts.
var thoughtsInOutput = map[string]bool{
	"openai": true, "openai-responses": true, "qwen-oauth": true, "qwen-subscription": true,
}

type reader struct {
	agentID string
	failed  logs.FailedReads
}

// New is the reader of Qwen Code's own logs, or of an added instance's.
func New(agentID string) logs.Reader { return &reader{agentID: agentID} }

func (r *reader) AgentID() string                { return r.agentID }
func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

// resolve is a folder as Qwen Code takes it: `~` is the home, and a relative one is taken from it.
func resolve(home, folder string) string {
	if folder == "~" {
		return home
	}
	if strings.HasPrefix(folder, "~/") || strings.HasPrefix(folder, `~\`) {
		return filepath.Join(home, folder[2:])
	}
	return logs.Resolve(home, folder)
}

func folders(scan *logs.Scan) []string {
	global := filepath.Join(scan.Home, ".qwen")
	if folder := scan.Env.Get("QWEN_HOME"); folder != "" {
		global = resolve(scan.Home, folder)
	}
	runtime := global
	if folder := scan.Env.Get("QWEN_RUNTIME_DIR"); folder != "" {
		runtime = resolve(scan.Home, folder)
	}
	// Sessions from before the runtime folder was moved stay in the default one.
	found := logs.AddPath([]string{filepath.Join(runtime, "projects")}, filepath.Join(global, "projects"))
	for _, extra := range scan.ExtraPaths {
		if extra = js.Trim(extra); extra == "" {
			continue
		}
		folder := resolve(scan.Home, extra)
		if name := filepath.Base(folder); name != "chats" && name != "archive" {
			folder = shared.Inside("projects")(folder)
		}
		found = logs.AddPath(found, folder)
	}
	return found
}

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	var files shared.Files
	for _, folder := range folders(scan) {
		entries, err := os.ReadDir(folder)
		if err != nil {
			if logs.IsMissing(err) {
				continue
			}
			return false, err
		}
		found = true
		isChats := func(entry os.DirEntry) bool { return entry.Name() == "chats" && logs.MayBeFolder(entry) }
		switch name := filepath.Base(folder); {
		case name == "chats" || name == "archive":
			list(scan, folder, &files)
		case slices.ContainsFunc(entries, isChats): // One project's.
			list(scan, filepath.Join(folder, "chats"), &files)
		default:
			for _, project := range entries {
				if logs.MayBeFolder(project) {
					list(scan, filepath.Join(folder, project.Name(), "chats"), &files)
				}
			}
		}
	}
	if !found {
		return false, nil
	}
	scan = shared.OwnCursors(scan, r.agentID)
	changed, err := scan.Changed(r.agentID, files.Paths, &r.failed)
	if err != nil {
		return true, err
	}
	return true, scan.ReadEach(changed, &r.failed, func(item logs.Pending) (
		[]logs.Row, *logs.Cursor, *logs.SessionTotals, error,
	) {
		rows, cursor, err := r.read(scan, item)
		return rows, cursor, nil, err
	})
}

// list adds the sessions of a `chats` folder and of its archive.
func list(scan *logs.Scan, chats string, files *shared.Files) {
	for _, folder := range []string{chats, filepath.Join(chats, "archive")} {
		for _, entry := range scan.List(folder) {
			if !entry.IsDir() && sessionOf(entry.Name()) != "" {
				files.Add(folder, entry)
			}
		}
	}
}

// sessionOf is the session a file is named after; empty for any other file.
func sessionOf(name string) string {
	session, ok := strings.CutSuffix(name, ".jsonl")
	if !ok {
		session, ok = strings.CutSuffix(name, ".telemetry.json")
	}
	if !ok || len(session) < 32 || len(session) > 36 || strings.Trim(session, "0123456789abcdefABCDEF-") != "" {
		return ""
	}
	return session
}

func (r *reader) read(scan *logs.Scan, item logs.Pending) (rows []logs.Row, next *logs.Cursor, err error) {
	log, start, err := shared.Resume(item.File, item.Cursor)
	if err != nil {
		return nil, nil, err
	}
	session := sessionOf(filepath.Base(item.File))
	offset, _, err := log.Lines(scan, start, func(text []byte, _ int64) {
		for _, record := range records(text) {
			if row := r.parse(record, session, log.Changed()); row != nil {
				rows = append(rows, *row)
			}
		}
	}, needle)
	if err != nil {
		return nil, nil, err
	}
	next, err = shared.CursorAt(log, r.agentID, offset, nil)
	return rows, next, err
}

// records are the objects of a line: one, or several where the end of an interrupted write has the
// next record right behind it.
func records(line []byte) []js.Object {
	if record := js.ParseObject(line); record != nil {
		return []js.Object{record}
	}
	if !bytes.Contains(line, []byte("}{")) {
		return nil
	}
	var found []js.Object
	depth, start := 0, -1
	inString, escaped := false, false
	for i, c := range line {
		switch {
		case escaped:
			escaped = false
		case inString:
			escaped, inString = c == '\\', c != '"'
		case c == '"':
			inString = true
		case c == '{' || c == '[':
			if c == '{' && depth == 0 {
				start = i
			}
			depth++
		case (c == '}' || c == ']') && depth > 0:
			depth--
			if depth == 0 && start >= 0 {
				if record := js.ParseObject(line[start : i+1]); record != nil {
					found = append(found, record)
				}
				start = -1
			}
		}
	}
	return found
}

// parse reads the usage of one record; nil for a record that has none.
func (r *reader) parse(record js.Object, session string, fallback int64) *logs.Row {
	kind, _ := record["type"].String()
	subtype, _ := record["subtype"].String()
	// A fork copies the records of the session it comes from, which counts them.
	if kind != "system" || subtype != "ui_telemetry" || record.Has("forkedFrom") {
		return nil
	}
	response := record.Object("systemPayload").Object("uiEvent")
	if name, _ := response["event.name"].String(); name != event {
		return nil
	}
	id := response["execution_id"].Trimmed()
	if id == nil {
		id = record["uuid"].Trimmed()
	}
	if id == nil {
		return nil
	}
	if own := record["sessionId"].Trimmed(); own != nil {
		session = *own
	}
	count := func(name string) int64 { return response[name].CountOf(math.Trunc) }
	prompt, cached := count("input_token_count"), count("cached_content_token_count")
	if prompt == 0 {
		// Some providers leave the prompt out but report the cached part of it.
		prompt = cached
	}
	row := logs.Row{
		Key: "qwen:" + session + ":" + *id, Source: "log", AgentID: r.agentID, SessionID: &session,
		Project: record["cwd"].Trimmed(), Model: logs.ModelOf(response["model"].Trimmed()),
		Output: count("output_token_count"), CacheRead: min(cached, prompt),
	}
	row.Input = prompt - row.CacheRead
	if thoughts := count("thoughts_token_count"); thoughts > 0 {
		apart := false
		// The total tells whether the thoughts come on top of the output, or else the provider does.
		// These are compared as the floats JavaScript has.
		switch float64(count("total_token_count") - prompt) {
		case float64(row.Output):
		case float64(row.Output + thoughts):
			apart = true
		default:
			provider := response["auth_type"].Trimmed()
			apart = provider == nil || !thoughtsInOutput[*provider]
		}
		if apart {
			row.Reasoning = &thoughts
		}
	}
	if row.Total() == 0 {
		return nil
	}
	at, ok := response["event.timestamp"].Date()
	if !ok {
		at, ok = record["timestamp"].Date()
	}
	if !ok {
		at = fallback
	}
	row.At = at
	return &row
}
