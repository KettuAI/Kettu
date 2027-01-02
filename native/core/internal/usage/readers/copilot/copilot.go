// Package copilot reads GitHub Copilot CLI's usage from the events of its sessions,
// `session-state/<session>/events.jsonl`: one `session.usage_record` for each request.
package copilot

import (
	"os"
	"path/filepath"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const (
	agent      = "copilot"
	eventsFile = "events.jsonl"
)

type reader struct {
	agentID string
	failed  logs.FailedReads
}

// New is the reader of Copilot CLI's own logs, or of an added instance's.
func New(agentID string) logs.Reader { return &reader{agentID: agentID} }

func (r *reader) AgentID() string                { return r.agentID }
func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	own := filepath.Join(logs.ConfigFolder(agent, scan.Env, scan.Home), "session-state")
	var files []string
	seen := map[string]bool{}
	for _, folder := range shared.WithExtras(scan, []string{own}, shared.Inside("session-state")) {
		entries, err := os.ReadDir(folder)
		if err != nil {
			if logs.IsMissing(err) {
				continue
			}
			return false, err
		}
		found = true
		for _, entry := range entries {
			file := filepath.Join(folder, entry.Name())
			switch {
			case entry.Name() == ".session-operation-locks":
				continue
			case entry.Name() == eventsFile && !entry.IsDir(): // The folder is one session's.
			case logs.MayBeFolder(entry):
				file = filepath.Join(file, eventsFile)
			default:
				continue
			}
			if key := logs.FileKey(file); !seen[key] {
				seen[key] = true
				files = append(files, file)
			}
		}
	}
	if !found {
		return false, nil
	}
	changed, err := scan.Changed(r.agentID, files, &r.failed)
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

// state is what the events before a cursor say of those after it.
type state struct {
	Version int     `json:"v"`
	Project *string `json:"project"`
	Model   *string `json:"selectedModel"`
}

const stateVersion = 1

// restore is the state of a cursor, or nil when it has none this version can go on from.
func restore(cursor *logs.Cursor) *state {
	if cursor == nil || cursor.State == nil {
		return nil
	}
	stored := js.ParseObject([]byte(*cursor.State))
	if version, _ := stored["v"].Number(); version != stateVersion {
		return nil
	}
	s := &state{Version: stateVersion}
	if project, ok := stored["project"].String(); ok {
		s.Project = &project
	}
	if model, ok := stored["selectedModel"].String(); ok {
		s.Model = &model
	}
	return s
}

// Lines without one of these are messages, tool output and the like, and are never decoded.
var needles = [][]byte{
	[]byte(`"session.usage_record"`), []byte(`"session.start"`), []byte(`"session.resume"`),
	[]byte(`"session.model_change"`),
}

func (r *reader) read(scan *logs.Scan, item logs.Pending) (rows []logs.Row, next *logs.Cursor, err error) {
	known := restore(item.Cursor)
	if known == nil {
		item.Cursor = nil
	}
	log, start, err := shared.Resume(item.File, item.Cursor)
	if err != nil {
		return nil, nil, err
	}
	if start == 0 {
		known = &state{Version: stateVersion}
	}
	session := filepath.Base(filepath.Dir(item.File))
	offset, _, err := log.Lines(scan, start, func(text []byte, end int64) {
		event := js.ParseObject(text)
		data := event.Object("data")
		switch kind, _ := event["type"].String(); kind {
		case "session.start", "session.resume":
			if model := data["selectedModel"].Trimmed(); model != nil {
				known.Model = model
			}
			context := data.Object("context")
			for _, folder := range []js.Value{data["cwd"], context["cwd"], context["workingDirectory"]} {
				if project := folder.Trimmed(); project != nil {
					known.Project = project
					break
				}
			}
		case "session.model_change":
			if model := data["newModel"].Trimmed(); model != nil {
				known.Model = model
			}
		case "session.usage_record":
			if row := known.row(event, data.Object("usage")); row.Total() > 0 {
				row.AgentID, row.SessionID = r.agentID, &session
				at, ok := event["timestamp"].Date()
				if !ok {
					at = log.Changed()
				}
				row.At = at
				if row.Key == "" {
					row.Key = "line" + js.FormatInt(end)
				}
				row.Key = "copilot:" + session + ":" + row.Key
				rows = append(rows, row)
			}
		}
	}, needles...)
	if err != nil {
		return nil, nil, err
	}
	next, err = shared.CursorAt(log, r.agentID, offset, new(js.Stringify(known)))
	return rows, next, err
}

// row is what a request used. Its key is the event's own id, or empty when it has none.
func (s *state) row(event, usage js.Object) logs.Row {
	model := usage["model"].Trimmed()
	if model == nil {
		model = s.Model
	}
	row := logs.Row{Source: "log", Project: s.Project, Model: logs.ModelOf(model)}
	if id := event["id"].Trimmed(); id != nil {
		row.Key = *id
	} else if sequence, ok := usage.Object("accounting")["sequence"].SafeInteger(); ok {
		row.Key = "seq" + js.FormatInt(sequence)
	}

	// The details count each kind of token apart, while the usage's own input includes the cache.
	details := map[string]js.Value{}
	for _, value := range usage.Object("copilotUsage")["tokenDetails"].Array() {
		detail := value.Object()
		kind, ok := detail["tokenType"].String()
		if _, there := details[kind]; ok && !there {
			details[kind] = detail["tokenCount"]
		}
	}
	count := func(kind string, otherwise int64) int64 {
		if detail, ok := details[kind]; ok {
			return detail.Count()
		}
		return otherwise
	}
	row.CacheRead = count("cache_read", usage["cacheReadTokens"].Count())
	row.CacheWrite = count("cache_write", usage["cacheWriteTokens"].Count())
	row.Input = count("input", max(0, usage["inputTokens"].Count()-row.CacheRead-row.CacheWrite))
	row.Output = count("output", usage["outputTokens"].Count())
	return row
}
