// Package deepseek reads the usage of DeepSeek Harness (dsh) from its session logs,
// `<DSH_HOME>/sessions/<workspace>/<session>/session.*.jsonl`, and the same with `.zstd` added, to
// which it appends each batch of events as a zstd frame of its own. The input it logs leaves out
// the cached part, and reasoning is part of the output.
package deepseek

import (
	"encoding/json/v2"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const (
	agent        = "deepseek"
	stateVersion = 1
)

// needles are the records that count, as the harness writes them.
var needles = [][]byte{[]byte(`"assistant/message"`), []byte(`"compaction/summary"`), []byte(`"type":"session"`)}

type reader struct {
	agentID string
	failed  logs.FailedReads
}

// New is the reader of the harness's own logs, or of an added instance's.
func New(agentID string) logs.Reader { return &reader{agentID: agentID} }

func (r *reader) AgentID() string                { return r.agentID }
func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	var files []string
	seen := map[string]bool{}
	own := filepath.Join(logs.ConfigFolder(agent, scan.Env, scan.Home), "sessions")
	for _, folder := range shared.WithExtras(scan, []string{own}, shared.Inside("sessions")) {
		there, err := list(scan, folder, func(path, key string) {
			if !seen[key] {
				seen[key] = true
				files = append(files, path)
			}
		})
		if err != nil {
			return false, err
		}
		found = found || there
	}
	if !found {
		return false, nil
	}
	changed, err := scan.Changed(r.agentID, files, &r.failed)
	if err != nil {
		return true, err
	}
	return true, scan.ReadEach(changed, &r.failed, func(item logs.Pending) (
		rows []logs.Row, next *logs.Cursor, _ *logs.SessionTotals, err error,
	) {
		if strings.HasSuffix(item.File, ".zstd") {
			rows, next, err = r.readFrames(scan, item)
		} else {
			rows, next, err = r.readLines(scan, item)
		}
		return rows, next, nil, err
	})
}

// list finds the logs of every session in a folder.
func list(scan *logs.Scan, root string, add func(path, key string)) (there bool, err error) {
	workspaces, err := os.ReadDir(root)
	if err != nil {
		if logs.IsMissing(err) {
			err = nil
		}
		return false, err
	}
	rootKey := logs.FileKey(root)
	for _, workspace := range workspaces {
		if !logs.MayBeFolder(workspace) {
			continue
		}
		if err := scan.Err(); err != nil {
			return true, err
		}
		folder := filepath.Join(root, workspace.Name())
		folderKey := shared.EntryKey(rootKey, folder, workspace)
		for _, session := range scan.List(folder) {
			if !logs.MayBeFolder(session) {
				continue
			}
			folder := filepath.Join(folder, session.Name())
			folderKey := shared.EntryKey(folderKey, folder, session)
			for _, entry := range scan.List(folder) {
				if !entry.IsDir() && isLog(entry.Name()) {
					path := filepath.Join(folder, entry.Name())
					add(path, shared.EntryKey(folderKey, path, entry))
				}
			}
		}
	}
	return true, nil
}

func isLog(name string) bool {
	return strings.HasPrefix(name, "session.") &&
		(strings.HasSuffix(name, ".jsonl") || strings.HasSuffix(name, ".jsonl.zstd"))
}

// state is what a log says about its session, for the lines a later scan reads.
type state struct {
	Version   int     `json:"v"`
	SessionID string  `json:"sessionId"`
	Project   *string `json:"project"`
}

// newState is that of a log read from its start: its folder is named after the session.
func newState(file string) *state {
	return &state{Version: stateVersion, SessionID: filepath.Base(filepath.Dir(file))}
}

func restore(cursor *logs.Cursor) *state {
	if cursor == nil || cursor.State == nil {
		return nil
	}
	known := js.ParseObject([]byte(*cursor.State))
	version, _ := known["v"].Number()
	session, ok := known["sessionId"].String()
	if version != stateVersion || !ok {
		return nil
	}
	return &state{Version: stateVersion, SessionID: session, Project: known["project"].Text()}
}

func (r *reader) readLines(scan *logs.Scan, item logs.Pending) ([]logs.Row, *logs.Cursor, error) {
	log, err := logs.Open(item.File)
	if err != nil {
		return nil, nil, err
	}
	start, err := log.Resume(item.Cursor)
	if err != nil {
		return nil, nil, err
	}
	session := restore(item.Cursor)
	if start == 0 || session == nil {
		start, session = 0, newState(item.File)
	}
	var rows []logs.Row
	offset, _, err := log.Lines(scan, start, func(text []byte, _ int64) {
		if row := r.parse(text, session, log.MtimeNs/1e6); row != nil {
			rows = append(rows, *row)
		}
	}, needles...)
	if err != nil {
		return nil, nil, err
	}
	tail, err := log.Tail(offset)
	if err != nil {
		return nil, nil, err
	}
	return rows, &logs.Cursor{
		ID: item.File, AgentID: r.agentID, Size: log.Size, MtimeNs: log.MtimeNs,
		Offset: offset, Tail: tail, State: new(js.Stringify(session)),
	}, nil
}

// record is one event; what else it holds, such as the text of a message, is skipped.
type record struct {
	Type js.Value `json:"type"`
	Time js.Value `json:"time"`
	Data js.Value `json:"data"`
	ID   js.Value `json:"id"`
	Cwd  js.Value `json:"cwd"`
}

type event struct {
	Usage        js.Value `json:"usage"`
	Model        js.Value `json:"model"`
	Message      js.Value `json:"message"`
	Turn         js.Value `json:"turn"`
	Step         js.Value `json:"step"`
	CompactionID js.Value `json:"compactionId"`
}

type message struct {
	ID     js.Value `json:"id"`
	Source js.Value `json:"source"`
}

// parse reads the usage of one line, or nil, and keeps what the line says about the session.
func (r *reader) parse(text []byte, session *state, fallback int64) *logs.Row {
	var line record
	if json.Unmarshal(text, &line, js.Lenient) != nil {
		return nil
	}
	kind, _ := line.Type.String()
	switch kind {
	case "session":
		if id := line.ID.Trimmed(); id != nil {
			session.SessionID = *id
		}
		if folder := line.Cwd.Trimmed(); folder != nil {
			session.Project = folder
		}
		return nil
	case "assistant/message", "compaction/summary":
	default:
		return nil
	}
	var data event
	if json.Unmarshal(line.Data, &data, js.Lenient) != nil {
		return nil
	}
	used := data.Usage.Object()
	row := &logs.Row{
		Source: "log", AgentID: r.agentID, SessionID: new(session.SessionID), Project: session.Project,
		At:         timeOf(line.Time, fallback),
		Input:      used["inputTokens"].Count(),
		Output:     used["outputTokens"].Count(),
		CacheRead:  used["cacheReadTokens"].Count(),
		CacheWrite: used["cacheWriteTokens"].Count(),
	}
	if row.Total() == 0 {
		return nil
	}
	model := data.Model.Trimmed()
	if kind == "compaction/summary" {
		if id := data.CompactionID.Trimmed(); id != nil {
			row.Key = "deepseek:compact:" + *id
		} else {
			row.Key = fmt.Sprintf("deepseek:compact:%s:%d", session.SessionID, row.At)
		}
		row.Model = logs.ModelOf(model)
		return row
	}
	var sent message
	if data.Message.IsObject() {
		_ = json.Unmarshal(data.Message, &sent, js.Lenient) // It was read once, as part of the line.
	}
	if source := sent.Source.Object()["model"].Trimmed(); source != nil {
		model = source
	}
	row.Model = logs.ModelOf(model)
	if id := sent.ID.Trimmed(); id != nil {
		row.Key = "deepseek:" + *id
	} else {
		turn, _ := data.Turn.Number()
		step, _ := data.Step.Number()
		row.Key = fmt.Sprintf("deepseek:%s:t%s:s%s:%d",
			session.SessionID, js.FormatNumber(turn), js.FormatNumber(step), row.At)
	}
	return row
}

func timeOf(value js.Value, fallback int64) int64 {
	if ms, ok := shared.TimeOf(value); ok {
		return ms
	}
	return fallback
}
