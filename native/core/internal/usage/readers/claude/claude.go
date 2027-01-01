// Package claude reads Claude Code's usage from its transcripts: each request once, by its message
// id, however many lines and files hold it. The running totals its logs get when a process ends are
// read beside them, since they also count the requests no message is written for.
//
// Ported from cc-switch, https://github.com/farion1231/cc-switch/blob/7da2553/src-tauri/src/services/session_usage.rs
// Copyright (c) 2025 Jason Young. MIT License.
package claude

import (
	"bytes"
	"math"
	"os"
	"path/filepath"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/guess"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const agent = "claude-code"

// startSlackMs is how long before its first message a session's process may have started. One that
// started earlier went through another session first and may still hold what that one used.
const startSlackMs = 10 * 60_000

var (
	totalPrefix = []byte(`{"type":"cost-state"`)
	usageNeedle = []byte(`"usage"`)
)

type reader struct {
	agentID string
	failed  logs.FailedReads
}

// New is the reader of Claude Code's own logs, or of an added instance's.
func New(agentID string) logs.Reader { return &reader{agentID: agentID} }

func (r *reader) AgentID() string                { return r.agentID }
func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

func (r *reader) folders(scan *logs.Scan) []string {
	primary := logs.ConfigFolder(agent, scan.Env, scan.Home)
	folders := []string{filepath.Join(primary, "projects")}
	if r.agentID == agent {
		for _, home := range shared.MoreClaudeHomes(scan, primary) {
			folders = logs.AddPath(folders, filepath.Join(home, "projects"))
		}
	}
	for _, extra := range scan.ExtraPaths {
		if extra = js.Trim(extra); extra == "" {
			continue
		}
		folder := logs.Resolve(scan.Home, extra)
		if nested := filepath.Join(folder, "projects"); filepath.Base(folder) != "projects" && logs.Exists(nested) {
			folder = nested
		}
		folders = logs.AddPath(folders, folder)
	}
	return folders
}

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	var files []string
	seen := map[string]bool{}
	for _, folder := range r.folders(scan) {
		listed, there, err := list(scan, folder)
		if err != nil {
			return false, err
		}
		found = found || there
		for _, file := range listed {
			if !seen[file.key] {
				seen[file.key] = true
				files = append(files, file.path)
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
	return true, scan.ReadTogether(changed, &r.failed, func(item logs.Pending) (
		[]logs.Row, *logs.Cursor, *logs.SessionTotals, error,
	) {
		return r.read(scan, item.File, item.Cursor)
	})
}

type listed struct{ path, key string }

// list finds a project's sessions, their subagents and workflow subagents, at the depths Claude
// Code keeps them. Links are kept as candidates; reading them sorts them out.
func list(scan *logs.Scan, root string) (files []listed, there bool, err error) {
	projects, err := os.ReadDir(root)
	if err != nil {
		if logs.IsMissing(err) {
			return nil, false, nil
		}
		return nil, false, err
	}
	// A file's key is its folder's real path and its own name, unless it is a link itself.
	in := func(folder string, entry func(entry os.DirEntry, path string)) {
		real := ""
		for _, child := range scan.List(folder) {
			path := filepath.Join(folder, child.Name())
			if strings.HasSuffix(child.Name(), ".jsonl") && !child.IsDir() {
				key := ""
				if child.Type().IsRegular() {
					if real == "" {
						real = logs.FileKey(folder)
					}
					key = filepath.Join(real, logs.NameKey(child.Name()))
				} else {
					key = logs.FileKey(path)
				}
				files = append(files, listed{path, key})
			} else if entry != nil && logs.MayBeFolder(child) {
				entry(child, path)
			}
		}
	}
	for _, project := range projects {
		if !logs.MayBeFolder(project) {
			continue
		}
		in(filepath.Join(root, project.Name()), func(_ os.DirEntry, session string) {
			in(filepath.Join(session, "subagents"), func(child os.DirEntry, path string) {
				if child.Name() != "workflows" {
					return
				}
				for _, flow := range scan.List(path) {
					if logs.MayBeFolder(flow) {
						in(filepath.Join(path, flow.Name()), nil)
					}
				}
			})
		})
	}
	return files, true, nil
}

// message is a request's best line so far in one read.
type message struct {
	row             logs.Row
	stopped         bool
	stopReason      string
	hasOutput       bool
	explicitUnknown bool
}

// replaces is cc-switch's choice among a request's lines: one with a stop_reason, then the most
// output.
func (m *message) replaces(known *message) bool {
	if m.stopped != known.stopped {
		return m.stopped
	}
	if m.row.Output != known.row.Output {
		return m.row.Output > known.row.Output
	}
	return m.row.CacheWrite1h > known.row.CacheWrite1h
}

// isUnknown tells whether a request that reports no output did give some, so that its counts are a
// gateway's guess.
func (m *message) isUnknown() bool {
	if m.explicitUnknown || m.row.Output > 0 {
		return m.explicitUnknown
	}
	return m.hasOutput || (m.stopped &&
		(m.stopReason == "tool_use" || m.stopReason == "max_tokens" || m.stopReason == "stop_sequence"))
}

func (r *reader) read(scan *logs.Scan, file string, cursor *logs.Cursor) (
	rows []logs.Row, next *logs.Cursor, found *logs.SessionTotals, err error,
) {
	log, err := logs.Open(file)
	if err != nil {
		return nil, nil, nil, err
	}
	start, err := log.Resume(cursor)
	if err != nil {
		return nil, nil, nil, err
	}
	var totals *totalsReader
	// A subagent's log has no session of its own.
	if !strings.Contains(filepath.ToSlash(file), "/subagents/") {
		totals = newTotals(strings.TrimSuffix(filepath.Base(file), ".jsonl"), start == 0, cursor)
	}
	byID := map[string]int{}
	var messages []*message
	offset, _, err := log.Lines(scan, start, func(text []byte, end int64) {
		if bytes.HasPrefix(text, totalPrefix) {
			if totals != nil {
				totals.total(text, end)
			}
			return
		}
		m := r.parse(text, log.Changed(), totals)
		if m == nil {
			return
		}
		at, ok := byID[m.row.Key]
		if !ok {
			byID[m.row.Key] = len(messages)
			messages = append(messages, m)
			return
		}
		known := messages[at]
		m.hasOutput = m.hasOutput || known.hasOutput
		m.explicitUnknown = m.explicitUnknown || known.explicitUnknown
		if m.replaces(known) {
			messages[at] = m
		} else {
			known.hasOutput, known.explicitUnknown = m.hasOutput, m.explicitUnknown
		}
	}, usageNeedle, totalPrefix)
	if err != nil {
		return nil, nil, nil, err
	}
	usages := []guess.Request{}
	for _, m := range messages {
		m.row.Unknown = m.isUnknown()
		// Requests that end without a stop_reason still count when they used anything.
		if m.row.Unknown || m.row.Total() > 0 {
			rows = append(rows, m.row)
			usages = append(usages, guess.Of(&m.row))
		}
	}
	unknown := guess.Find(usages, false)
	for i := range rows {
		rows[i].Unknown = rows[i].Unknown || unknown[rows[i].Key]
	}
	tail, err := log.Tail(offset)
	if err != nil {
		return nil, nil, nil, err
	}
	next = &logs.Cursor{ID: file, AgentID: r.agentID, Size: log.Size, MtimeNs: log.MtimeNs, Offset: offset, Tail: tail}
	if totals != nil {
		found = totals.result(r.agentID)
		if totals.state != nil {
			next.State = new(js.Stringify(totals.state))
		}
	}
	return rows, next, found, nil
}

// parse reads the usage of one line; nil for a line that has none.
func (r *reader) parse(text []byte, fallback int64, totals *totalsReader) *message {
	line := js.ParseObject(text)
	if kind, _ := line["type"].String(); kind != "assistant" {
		return nil
	}
	body := line.Object("message")
	id, ok := body["id"].String()
	if !ok || body["usage"].IsNull() {
		return nil
	}
	used := body.Object("usage")
	model := body["model"].Text()
	if line["isApiErrorMessage"].IsTrue() || (model != nil && *model == "<synthetic>") {
		return nil
	}
	at := fallback
	if written, ok := line["timestamp"].String(); ok {
		if ms, ok := js.ParseDate(written); ok {
			at = ms
		}
	}
	origin, project := line.Object("forkedFrom")["sessionId"].Text(), line["cwd"].Text()
	if totals != nil {
		totals.message(at, project, origin != nil)
	}
	session := origin
	if session == nil {
		session = line["sessionId"].Text()
	}
	stopReason, stopped := body["stop_reason"].String()
	return &message{
		stopped: stopped, stopReason: stopReason, hasOutput: hasOutput(body["content"]),
		explicitUnknown: used["usage_unknown"].IsTrue() || used["unknown"].IsTrue() ||
			used["estimated"].IsTrue() || body["usage_unknown"].IsTrue(),
		row: logs.Row{
			Key: "claude:" + id, Source: "log", AgentID: r.agentID, SessionID: session, Project: project,
			Model: logs.ModelOf(model), At: at,
			Input:        used["input_tokens"].Count(),
			Output:       used["output_tokens"].Count(),
			CacheRead:    used["cache_read_input_tokens"].Count(),
			CacheWrite:   used["cache_creation_input_tokens"].Count(),
			CacheWrite1h: used.Object("cache_creation")["ephemeral_1h_input_tokens"].Count(),
			Copied:       origin != nil,
		},
	}
}

// hasOutput tells whether a message's content holds anything the model wrote.
func hasOutput(content js.Value) bool {
	if text, ok := content.String(); ok {
		return js.Trim(text) != ""
	}
	for _, item := range content.Array() {
		block := item.Object()
		kind, _ := block["type"].String()
		switch kind {
		case "tool_use", "server_tool_use", "mcp_tool_use":
			return true
		case "text", "thinking":
			if block[kind].Trimmed() != nil {
				return true
			}
		case "redacted_thinking":
			if block["data"].Trimmed() != nil {
				return true
			}
		}
	}
	return false
}

// logState is what reading a session's log carries from one scan to the next.
type logState struct {
	First   float64 `json:"first"`
	Last    float64 `json:"last"`
	Project *string `json:"project"`
	Copied  bool    `json:"copied"`
	Counted bool    `json:"counted"`
}

// totalsReader collects the running totals of one read, between the messages around them.
type totalsReader struct {
	session string
	whole   bool
	totals  []logs.RunningTotal
	next    *int64
	state   *logState
}

func newTotals(session string, whole bool, cursor *logs.Cursor) *totalsReader {
	t := &totalsReader{session: session, whole: whole, totals: []logs.RunningTotal{}}
	if whole || cursor == nil || cursor.State == nil {
		return t
	}
	state := js.ParseObject([]byte(*cursor.State))
	first, hasFirst := state["first"].Number()
	last, hasLast := state["last"].Number()
	if hasFirst && hasLast {
		t.state = &logState{First: first, Last: last, Copied: state["copied"].IsTrue(), Counted: state["counted"].IsTrue()}
		if project, ok := state["project"].String(); ok {
			t.state.Project = &project
		}
	}
	return t
}

func (t *totalsReader) message(at int64, project *string, copied bool) {
	if t.next == nil {
		t.next = &at
	}
	for i := range t.totals {
		if t.totals[i].Until == nil {
			t.totals[i].Until = &at
		}
	}
	if t.state == nil {
		t.state = &logState{First: float64(at)}
	}
	t.state.Last = float64(at)
	if project != nil {
		t.state.Project = project
	}
	t.state.Copied = t.state.Copied || copied
}

func (t *totalsReader) total(text []byte, seq int64) {
	line := js.ParseObject(text)
	usage := line["modelUsage"]
	// A total before any message says nothing about this session's requests.
	if t.state == nil || !(usage.IsObject() || usage.IsArray()) {
		return
	}
	models := []logs.ModelTotal{}
	for _, member := range usage.Members() {
		used := member.Value.Object()
		models = append(models, logs.ModelTotal{
			Model:        logs.NormalizeModel(member.Name),
			Input:        used["inputTokens"].Count(),
			Output:       used["outputTokens"].Count(),
			CacheRead:    used["cacheReadInputTokens"].Count(),
			CacheWrite:   used["cacheCreationInputTokens"].Count(),
			CacheWrite1h: used["cacheCreationEphemeral1hInputTokens"].Count(),
		})
	}
	id, _ := line["sessionId"].String()
	own := id == t.session
	started := math.Inf(-1)
	total := logs.RunningTotal{Seq: seq, At: int64(t.state.Last), Models: models}
	if start, ok := line["startTime"].Number(); ok {
		started, total.Start = start, &start
	}
	carried := !t.state.Counted && (t.state.Copied || t.state.First-started > startSlackMs)
	total.Base = !own || carried
	t.totals = append(t.totals, total)
	if own {
		t.state.Counted = true
	}
}

// result is what this read found; nil when it changes nothing about the session's totals.
func (t *totalsReader) result(agentID string) *logs.SessionTotals {
	if !t.whole && len(t.totals) == 0 && t.next == nil {
		return nil
	}
	found := &logs.SessionTotals{SessionID: t.session, AgentID: agentID, Whole: t.whole, Next: t.next, Totals: t.totals}
	if t.state != nil {
		found.Project = t.state.Project
	}
	return found
}
