// Package codebuddy reads CodeBuddy's usage from the transcripts of its sessions,
// `projects/<project>/<session>.jsonl`, and of their subagents, `<session>/subagents/*.jsonl`. Each
// reply and each call of a tool carries what its request used in `providerData`.
package codebuddy

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const agent = "codebuddy"

// A line without it holds no usage, and is never decoded.
var needle = []byte(`"providerData"`)

type reader struct {
	agentID string
	failed  logs.FailedReads
}

// New is the reader of CodeBuddy's own logs, or of an added instance's.
func New(agentID string) logs.Reader { return &reader{agentID: agentID} }

func (r *reader) AgentID() string                { return r.agentID }
func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	own := filepath.Join(logs.ConfigFolder(agent, scan.Env, scan.Home), "projects")
	var files shared.Files
	parents := map[string]string{} // The session of each subagent's log.
	for _, folder := range shared.WithExtras(scan, []string{own}, shared.Inside("projects")) {
		projects, err := os.ReadDir(folder)
		if err != nil {
			if logs.IsMissing(err) {
				continue
			}
			return false, err
		}
		found = true
		for _, project := range projects {
			if !logs.MayBeFolder(project) {
				continue
			}
			sessions := filepath.Join(folder, project.Name())
			for _, entry := range scan.List(sessions) {
				if !isLog(entry) {
					continue
				}
				files.Add(sessions, entry)
				session := strings.TrimSuffix(entry.Name(), ".jsonl")
				subagents := filepath.Join(sessions, session, "subagents")
				for _, entry := range scan.List(subagents) {
					if isLog(entry) && files.Add(subagents, entry) {
						parents[filepath.Join(subagents, entry.Name())] = session
					}
				}
			}
		}
	}
	if !found {
		return false, nil
	}
	changed, err := scan.Changed(r.agentID, files.Paths, &r.failed)
	if err != nil {
		return true, err
	}
	return true, scan.ReadEach(changed, &r.failed, func(item logs.Pending) (
		[]logs.Row, *logs.Cursor, *logs.SessionTotals, error,
	) {
		var parent *string
		if session, ok := parents[item.File]; ok {
			parent = &session
		}
		rows, cursor, err := r.read(scan, item, parent)
		return rows, cursor, nil, err
	})
}

func isLog(entry os.DirEntry) bool {
	return strings.HasSuffix(entry.Name(), ".jsonl") && !entry.IsDir()
}

func (r *reader) read(scan *logs.Scan, item logs.Pending, parent *string) (
	rows []logs.Row, next *logs.Cursor, err error,
) {
	log, start, err := shared.Resume(item.File, item.Cursor)
	if err != nil {
		return nil, nil, err
	}
	// The lines of one step repeat its usage.
	seen := map[string]bool{}
	offset, _, err := log.Lines(scan, start, func(text []byte, end int64) {
		row := r.parse(text, log, parent, end)
		if row != nil && !seen[row.Key] {
			seen[row.Key] = true
			rows = append(rows, *row)
		}
	}, needle)
	if err != nil {
		return nil, nil, err
	}
	next, err = shared.CursorAt(log, r.agentID, offset, nil)
	return rows, next, err
}

// parse reads the usage of one line; nil for a line that has none.
func (r *reader) parse(text []byte, log *logs.Log, parent *string, end int64) *logs.Row {
	line := js.ParseObject(text)
	kind, _ := line["type"].String()
	role, _ := line["role"].String()
	if kind != "function_call" && (kind != "message" || role != "assistant") {
		return nil
	}
	data := line.Object("providerData")
	row := usageOf(data)
	if row.Total() == 0 {
		return nil
	}
	session := line["sessionId"].Trimmed()
	if session == nil {
		session = new(shared.Stem(log.Path))
	}
	row.Key = "codebuddy:" + *session + ":line:" + js.FormatInt(end)
	if step, ok := data["stepSeq"].SafeInteger(); ok {
		row.Key = "codebuddy:" + *session + ":step:" + js.FormatInt(step)
	} else if id := line["id"].Trimmed(); id != nil {
		row.Key = "codebuddy:" + *id
	}
	row.Source, row.AgentID, row.SessionID = "log", r.agentID, session
	if parent != nil {
		row.SessionID = parent
	}
	row.Project = line["cwd"].Trimmed()
	model := data["requestModelId"].Trimmed()
	if model == nil {
		model = data["model"].Trimmed()
	}
	if model != nil {
		row.Model = logs.NormalizeModel(withoutCustom(*model))
	}
	at, ok := shared.TimeOf(line["timestamp"])
	if !ok {
		at = log.Changed()
	}
	row.At = at
	return &row
}

// usageOf takes the cache out of the input, which includes it. The thinking is in the output.
func usageOf(data js.Object) (row logs.Row) {
	var input int64
	if raw := data.Object("rawUsage"); raw != nil {
		// Each provider has a name of its own for the cache.
		input, row.Output = raw["prompt_tokens"].Count(), raw["completion_tokens"].Count()
		row.CacheRead = max(raw["prompt_cache_hit_tokens"].Count(), raw["cache_read_input_tokens"].Count(),
			raw["cached_tokens"].Count(), raw.Object("prompt_tokens_details")["cached_tokens"].Count())
		row.CacheWrite = max(raw["prompt_cache_write_tokens"].Count(), raw["cache_creation_input_tokens"].Count())
	} else {
		usage := data.Object("usage")
		input, row.Output = usage["inputTokens"].Count(), usage["outputTokens"].Count()
		for _, detail := range usage["inputTokensDetails"].Array() {
			row.CacheRead += detail.Object()["cached_tokens"].Count()
		}
	}
	row.Input = max(0, input-row.CacheRead-row.CacheWrite)
	return row
}

// withoutCustom takes off the name of a provider the user added, `custom-<name>:`.
func withoutCustom(model string) string {
	if provider, name, ok := strings.Cut(model, ":"); ok && strings.HasPrefix(provider, "custom-") {
		if name = js.Trim(name); name != "" {
			return name
		}
	}
	return model
}
