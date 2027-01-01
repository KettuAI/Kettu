package antigravity

import (
	"encoding/json/v2"
	"math"
	"os"
	"path/filepath"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/agy"
	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

// tokensNeedle is in every line that counts tokens.
var tokensNeedle = []byte(`_tokens"`)

// transcriptState is what reading a transcript carries from one scan to the next.
type transcriptState struct {
	Version int64 `json:"v"`
	// NextLine numbers the next line that has no step of its own.
	NextLine int64 `json:"nextLineIndex"`
	// LastModel is the last model that was named.
	LastModel *string `json:"lastResolvedModel"`
	// Unresolved tells that the first lines name no model, so that they are read again once one does.
	Unresolved bool `json:"hasUnresolved"`
}

func transcriptStateOf(cursor *logs.Cursor) *transcriptState {
	if cursor == nil || cursor.State == nil {
		return nil
	}
	state := js.ParseObject([]byte(*cursor.State))
	version, _ := state["v"].Number()
	next, ok := state["nextLineIndex"].SafeInteger()
	model := state["lastResolvedModel"]
	if version != 1 || !ok || next < 0 || !model.Exists() || !(model.IsNull() || model.IsString()) {
		return nil
	}
	known := &transcriptState{Version: 1, NextLine: next, Unresolved: state["hasUnresolved"].IsTrue()}
	if name, _ := model.String(); isResolved(name) {
		known.LastModel = &name
	}
	return known
}

// transcripts lists the transcripts to read: those of the sessions no database counts that changed.
func (r *reader) transcripts(scan *logs.Scan, folders []folder, counted map[string]bool) ([]pending, error) {
	var changed []pending
	seen := map[string]bool{}
	for _, folder := range folders {
		for _, entry := range folder.entries {
			if err := scan.Err(); err != nil {
				return nil, err
			}
			session := strings.ToLower(entry.Name())
			if !logs.MayBeFolder(entry) || !sessionID.MatchString(entry.Name()) || counted[session] {
				continue
			}
			file := filepath.Join(folder.path, entry.Name(), ".system_generated", "logs", "transcript.jsonl")
			info, err := os.Stat(file)
			if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
				continue
			}
			key := logs.RealKey(file)
			if seen[key] {
				continue
			}
			seen[key] = true
			item := pending{
				Pending: logs.Pending{
					File: file, Cursor: scan.CursorOf(file, folder.agentID), Bytes: info.Size(), Stamp: logs.StampOf(info),
				},
				agentID: folder.agentID, session: session,
			}
			if known := transcriptStateOf(item.Cursor); known != nil {
				if item.Cursor.Unchanged(item.Stamp.Size, item.Stamp.MtimeNs) {
					continue
				}
				if item.Cursor.Offset <= item.Bytes {
					item.Bytes -= item.Cursor.Offset
				}
			}
			if !r.failed.Waits(file, item.Stamp) {
				changed = append(changed, item)
			}
		}
	}
	return changed, nil
}

func readTranscript(scan *logs.Scan, item *pending, project *string) ([]logs.Row, *logs.Cursor, error) {
	log, err := logs.Open(item.File)
	if err != nil {
		return nil, nil, err
	}
	start, err := log.Resume(item.Cursor)
	if err != nil {
		return nil, nil, err
	}
	known := transcriptStateOf(item.Cursor)
	if start == 0 || known == nil {
		start, known = 0, &transcriptState{}
	}
	t := transcript{log: log, item: item, project: project}
	rows, next, offset, err := t.read(scan, start, known.NextLine)
	if err != nil {
		return nil, nil, err
	}
	last, unresolved, _ := fillModels(rows, known.LastModel, len(rows))
	if known.Unresolved && last != nil {
		if rows, next, offset, err = t.read(scan, 0, 0); err != nil {
			return nil, nil, err
		}
		last, unresolved, _ = fillModels(rows, nil, len(rows))
		known = &transcriptState{}
	}
	if last == nil {
		last = known.LastModel
	}
	tail, err := log.Tail(offset)
	if err != nil {
		return nil, nil, err
	}
	return rows, &logs.Cursor{
		ID: item.File, AgentID: item.agentID, Size: log.Size, MtimeNs: log.MtimeNs, Offset: offset, Tail: tail,
		State: new(js.Stringify(transcriptState{1, next, last, known.Unresolved || unresolved})),
	}, nil
}

type transcript struct {
	log     *logs.Log
	item    *pending
	project *string
}

// line is what counts of a transcript's line.
type line struct {
	Origin        js.Value `json:"origin_cascade_id"`
	Step          js.Value `json:"step_index"`
	At            js.Value `json:"created_at"`
	Model         js.Value `json:"model"`
	Response      js.Value `json:"response_model"`
	Display       js.Value `json:"model_display_name"`
	Input         js.Value `json:"input_tokens"`
	Output        js.Value `json:"output_tokens"`
	CacheRead     js.Value `json:"cache_read_tokens"`
	CacheWrite    js.Value `json:"cache_write_tokens"`
	CacheCreation js.Value `json:"cache_creation_tokens"`
}

// read reads the requests from an offset. `next` numbers those without a step of their own.
func (t *transcript) read(scan *logs.Scan, start, next int64) (rows []logs.Row, after, offset int64, err error) {
	offset, _, err = t.log.Lines(scan, start, func(text []byte, _ int64) {
		var l line
		if json.Unmarshal(text, &l, js.Lenient) != nil {
			return
		}
		// A step copied from another conversation counts there.
		origin, _ := l.Origin.String()
		if origin = js.Lower(js.Trim(origin)); origin != "" && origin != t.item.session {
			return
		}
		row := logs.Row{
			Source: "log", AgentID: t.item.agentID, SessionID: &t.item.session, Project: t.project,
			At:    t.log.MtimeNs / 1_000_000,
			Input: count(l.Input), Output: count(l.Output),
			CacheRead: count(l.CacheRead), CacheWrite: count(l.CacheWrite),
		}
		if row.CacheWrite == 0 {
			row.CacheWrite = count(l.CacheCreation)
		}
		if row.Input == 0 && row.Output == 0 && row.CacheRead == 0 && row.CacheWrite == 0 {
			return
		}
		if step, ok := l.Step.Number(); ok && !math.IsInf(step, 0) {
			step = math.Trunc(step)
			if step >= 0 && step < js.MaxSafe {
				next = max(next, int64(step)+1)
			}
			row.Key = rowKey(t.item.session, numberText(step))
		} else {
			row.Key = rowKey(t.item.session, numberText(float64(next)))
			next++
		}
		if written, ok := l.At.String(); ok {
			if ms, ok := js.ParseDate(written); ok {
				row.At = ms
			}
		}
		var names agy.Names
		names.Model, _ = l.Model.String()
		names.Response, _ = l.Response.String()
		names.Display, _ = l.Display.String()
		row.Model = logs.NormalizeModel(agy.Resolve(names))
		rows = append(rows, row)
	}, tokensNeedle)
	return rows, next, offset, err
}

// count is a token count without its fraction, or 0 for anything else. One too large to store is -1.
func count(v js.Value) int64 {
	n, _ := v.Number()
	switch {
	case !(n > 0) || math.IsInf(n, 1):
		return 0
	case n >= 1<<63:
		return -1
	}
	return int64(n)
}

// numberText writes a whole number as JavaScript does, for a key.
func numberText(n float64) string {
	if n == 0 {
		return "0" // Not -0.
	}
	return js.Stringify(n)
}
