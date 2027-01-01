// Package cline reads Cline's usage from the messages of its sessions, in two layouts. Those of the
// Cline SDK are in `sessions/<id>/<id>.messages.json`, beside a manifest `<id>.json`, with a
// subagent's in `<agent>.messages.json` there. Those of classic Cline are its tasks,
// `tasks/<id>/ui_messages.json`. Both are written anew each time, so a changed one is read whole.
package cline

import (
	"bytes"
	"cmp"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const (
	agent       = "cline"
	sdkSuffix   = ".messages.json"
	classicFile = "ui_messages.json"
	// maxBytes is the size past which a log is left unread, and maxAside the one of a file beside it.
	maxBytes = 64 << 20
	maxAside = 16 << 20
	// resumeMark is in the message the VS Code extension adds after a classic task's history when
	// it goes on with the task on the SDK. The history's use is in the classic log.
	resumeMark = "this is a legacy conversation, which means tool names may have changed"
)

var errNoMessages = errors.New("it holds no messages")

type reader struct {
	agentID string
	failed  logs.FailedReads
}

// New is the reader of Cline's own logs, or of an added instance's.
func New(agentID string) logs.Reader { return &reader{agentID: agentID} }

func (r *reader) AgentID() string                { return r.agentID }
func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

func folders(scan *logs.Scan) []string {
	moved := func(variable string, otherwise ...string) string {
		if folder := scan.Env.Get(variable); folder != "" {
			return logs.Resolve(scan.Home, folder)
		}
		return filepath.Join(otherwise...)
	}
	data := moved("CLINE_DATA_DIR", logs.ConfigFolder(agent, scan.Env, scan.Home), "data")
	found := []string{moved("CLINE_SESSION_DATA_DIR", data, "sessions")}
	found = logs.AddPath(found, filepath.Join(data, "tasks"))
	for _, extra := range scan.ExtraPaths {
		if extra = js.Trim(extra); extra == "" {
			continue
		}
		for _, folder := range inside(logs.Resolve(scan.Home, extra)) {
			found = logs.AddPath(found, folder)
		}
	}
	return found
}

// inside finds the folders of logs in one the user named: it is one itself, holds them, or holds
// the `data` that does. An editor keeps the classic `tasks` in its own storage folder.
func inside(folder string) (found []string) {
	if name := filepath.Base(folder); name == "sessions" || name == "tasks" {
		return []string{folder}
	}
	for _, parent := range []string{folder, filepath.Join(folder, "data")} {
		for _, name := range []string{"sessions", "tasks"} {
			if nested := filepath.Join(parent, name); logs.Exists(nested) {
				found = append(found, nested)
			}
		}
		if found != nil {
			return found
		}
	}
	return []string{folder}
}

// pass is one scan, with what it read beside the logs.
type pass struct {
	*logs.Scan
	agentID string
	files   shared.Files
	// roots holds the folder each log was found from.
	roots     map[string]string
	manifests map[string]*manifest
	histories map[string]map[string]task
}

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	p := &pass{
		Scan: shared.OwnCursors(scan, r.agentID), agentID: r.agentID,
		roots: map[string]string{}, manifests: map[string]*manifest{}, histories: map[string]map[string]task{},
	}
	for _, root := range folders(scan) {
		if err := scan.Err(); err != nil {
			return false, err
		}
		entries, err := os.ReadDir(root)
		if err != nil {
			if !logs.IsMissing(err) {
				scan.Log(logs.Warn, "Could not list "+root+": "+err.Error())
				found = true
			}
			continue
		}
		found = true
		// The folder may be one session or task itself.
		p.add(root, root, entries)
		for _, entry := range entries {
			if logs.MayBeFolder(entry) {
				folder := filepath.Join(root, entry.Name())
				p.add(root, folder, scan.List(folder))
			}
		}
	}
	if !found {
		return false, nil
	}
	whole := shared.Rewritten{AgentID: r.agentID, Name: "Cline log", Limit: maxBytes}
	return true, whole.ReadChanged(p.Scan, p.files.Paths, &r.failed, func(item logs.Pending) (
		rows []logs.Row, _ *string, err error,
	) {
		if filepath.Base(item.File) == classicFile {
			rows, err = p.readTask(item)
		} else {
			rows, err = p.readSession(item)
		}
		return rows, nil, err
	})
}

// add takes in the logs of a session's or a task's folder.
func (p *pass) add(root, folder string, entries []os.DirEntry) {
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || (name != classicFile && (!strings.HasSuffix(name, sdkSuffix) || name == sdkSuffix)) {
			continue
		}
		if p.files.Add(folder, entry) {
			p.roots[filepath.Join(folder, name)] = root
		}
	}
}

// row is a request's row, without the model and the project.
func (p *pass) row(item logs.Pending, id string, at int64, known bool, cost js.Value) logs.Row {
	if !known {
		at = shared.ChangedMs(item.Stamp)
	}
	session := filepath.Base(filepath.Dir(item.File))
	row := logs.Row{Key: "cline:" + id, Source: "log", AgentID: p.agentID, SessionID: &session, At: at}
	// A model without a price costs 0, which the price list may know better.
	if value, ok := cost.Number(); ok && value > 0 {
		row.Cost = logs.Cost(value, true)
	}
	return row
}

// name is a message's own time, or else its place among the messages.
func name(at int64, known bool, mark string, place int) string {
	if known {
		return mark + js.FormatInt(at)
	}
	return "n" + strconv.Itoa(place)
}

// message is what counts of an SDK session's message.
type message struct {
	ID        js.Value `json:"id"`
	Role      js.Value `json:"role"`
	Time      js.Value `json:"ts"`
	Metrics   js.Value `json:"metrics"`
	ModelInfo js.Value `json:"modelInfo"`
	ModelID   js.Value `json:"modelId"`
	Resumes   resumes  `json:"content"`
}

// resumes tells whether a message's content has the resumeMark.
type resumes bool

func (r *resumes) UnmarshalJSONFrom(d *jsontext.Decoder) error {
	raw, err := d.ReadValue()
	*r = false
	// Most content is long and without the mark, which only an escape can hide from this look.
	if err != nil || !(bytes.Contains(raw, []byte(resumeMark)) || bytes.Contains(raw, []byte(`\u00`))) {
		return err
	}
	content := js.Value(raw)
	text, _ := content.String()
	*r = resumes(strings.Contains(text, resumeMark))
	for _, block := range content.Array() {
		text, _ := block.Object()["text"].String()
		*r = *r || resumes(strings.Contains(text, resumeMark))
	}
	return nil
}

// transcript is an SDK session's messages, which are the whole file or a member of its object.
type transcript struct {
	SessionID js.Value           `json:"sessionId"`
	Messages  js.ListOf[message] `json:"messages"`
}

func (t *transcript) UnmarshalJSONFrom(d *jsontext.Decoder) error {
	*t = transcript{}
	if d.PeekKind() == '[' {
		return json.UnmarshalDecode(d, &t.Messages)
	}
	type members transcript
	var file js.ObjectOf[members]
	err := json.UnmarshalDecode(d, &file)
	if file.It != nil {
		*t = transcript(*file.It)
	}
	return err
}

func (p *pass) readSession(item logs.Pending) (rows []logs.Row, err error) {
	var log transcript
	if err := readJSON(item.File, &log); err != nil {
		return nil, err
	}
	if log.Messages == nil {
		return nil, errNoMessages
	}
	folder := filepath.Dir(item.File)
	about := p.manifest(folder)
	key := filepath.Base(folder)
	stem := strings.TrimSuffix(filepath.Base(item.File), sdkSuffix)
	isMain := stem == key
	if !isMain {
		key += "__" + stem
	}
	if id := log.SessionID.Trimmed(); id != nil {
		key = *id
	}
	first := 0
	if isMain {
		first = 1 + slices.IndexFunc(log.Messages, func(m *message) bool {
			return m != nil && bool(m.Resumes) && is(m.Role, "user")
		})
	}
	for i, message := range log.Messages[first:] {
		if message == nil || !is(message.Role, "assistant") {
			continue
		}
		metrics := message.Metrics.Object()
		count := func(name string) int64 { return metrics[name].CountOf(js.Round) }
		at, timed := shared.TimeOf(message.Time)
		// A fork starts with a copy of the messages it goes on from.
		if isMain && about.forked && (!timed || at < about.forkedAt) {
			continue
		}
		id := name(at, timed, "t", first+i)
		if own := message.ID.Trimmed(); own != nil {
			id = *own
		}
		row := p.row(item, key+":"+id, at, timed, metrics["cost"])
		row.Input, row.Output = count("inputTokens"), count("outputTokens")
		row.CacheRead, row.CacheWrite = count("cacheReadTokens"), count("cacheWriteTokens")
		if row.Total() == 0 {
			continue
		}
		// The input includes the cache, but for some providers the user added. These are compared as
		// the floats JavaScript has.
		if cached := row.CacheRead + row.CacheWrite; float64(row.Input) >= float64(cached) {
			row.Input = max(0, row.Input-cached)
		}
		row.Project = about.project
		row.Model = logs.ModelOf(cmp.Or(message.ModelInfo.Object()["id"].Trimmed(), message.ModelID.Trimmed(), about.model))
		rows = append(rows, row)
	}
	return rows, nil
}

func is(value js.Value, text string) bool {
	own, ok := value.String()
	return ok && own == text
}

func (p *pass) readTask(item logs.Pending) (rows []logs.Row, err error) {
	var messages js.ListOf[struct {
		Type      js.Value `json:"type"`
		Say       js.Value `json:"say"`
		Text      js.Value `json:"text"`
		Time      js.Value `json:"ts"`
		ModelInfo js.Value `json:"modelInfo"`
	}]
	if err := readJSON(item.File, &messages); err != nil {
		return nil, err
	}
	if messages == nil {
		return nil, errNoMessages
	}
	folder := filepath.Dir(item.File)
	about := p.history(p.roots[item.File])[filepath.Base(folder)]
	var models []modelUse
	for i, message := range messages {
		if message == nil || !is(message.Type, "say") || !is(message.Say, "api_req_started") {
			continue
		}
		text, _ := message.Text.String()
		request := js.ParseObject([]byte(text))
		count := func(name string) int64 { return request[name].CountOf(js.Round) }
		at, timed := shared.TimeOf(message.Time)
		row := p.row(item, filepath.Base(folder)+":req:"+name(at, timed, "", i), at, timed, request["cost"])
		// Classic Cline counts the input and the cache apart, whatever the provider.
		row.Input, row.Output = count("tokensIn"), count("tokensOut")
		row.CacheRead, row.CacheWrite = count("cacheReads"), count("cacheWrites")
		if row.Total() == 0 {
			continue
		}
		model := message.ModelInfo.Object()["modelId"].Trimmed()
		if model == nil {
			if models == nil {
				models = modelsOf(folder)
			}
			model = cmp.Or(modelAt(models, row.At), about.model)
		}
		row.Project, row.Model = about.project, logs.ModelOf(model)
		rows = append(rows, row)
	}
	return rows, nil
}

func readJSON(file string, into any) error {
	opened, err := os.Open(file)
	if err != nil {
		return err
	}
	defer opened.Close()
	return json.UnmarshalRead(opened, into, js.Lenient)
}

// readAside reads a file that tells more of a log; false when it is missing, damaged or too large.
func readAside(file string, limit int64, into any) bool {
	info, err := os.Stat(file)
	return err == nil && info.Mode().IsRegular() && info.Size() <= limit && readJSON(file, into) == nil
}

// manifest is what an SDK session's own file says of it.
type manifest struct {
	project, model *string
	// forkedAt is when a fork left the session it goes on from.
	forkedAt int64
	forked   bool
}

func (p *pass) manifest(folder string) *manifest {
	if known := p.manifests[folder]; known != nil {
		return known
	}
	about := &manifest{}
	p.manifests[folder] = about
	var file js.ObjectOf[struct {
		CWD           js.Value `json:"cwd"`
		WorkspaceRoot js.Value `json:"workspace_root"`
		Model         js.Value `json:"model"`
		Metadata      js.Value `json:"metadata"`
	}]
	if !readAside(filepath.Join(folder, filepath.Base(folder)+".json"), maxAside, &file) || file.It == nil {
		return about
	}
	about.project = cmp.Or(file.It.CWD.Trimmed(), file.It.WorkspaceRoot.Trimmed())
	about.model = file.It.Model.Trimmed()
	about.forkedAt, about.forked = shared.TimeOf(file.It.Metadata.Object().Object("fork")["forkedAt"])
	return about
}

// task is what classic Cline's list of tasks says of one.
type task struct{ project, model *string }

// history is that list, `state/taskHistory.json` beside the folder of the tasks.
func (p *pass) history(root string) map[string]task {
	if known := p.histories[root]; known != nil {
		return known
	}
	tasks := map[string]task{}
	p.histories[root] = tasks
	var file js.ListOf[struct {
		ID    js.Value `json:"id"`
		CWD   js.Value `json:"cwdOnTaskInitialization"`
		Model js.Value `json:"modelId"`
	}]
	if !readAside(filepath.Join(filepath.Dir(root), "state", "taskHistory.json"), maxBytes, &file) {
		return tasks
	}
	for _, item := range file {
		if item == nil {
			continue
		}
		if id := item.ID.Trimmed(); id != nil {
			tasks[*id] = task{item.CWD.Trimmed(), item.Model.Trimmed()}
		}
	}
	return tasks
}

// modelUse is a model that a classic task went on with from a time.
type modelUse struct {
	from  int64
	model *string
}

// modelsOf lists the models of a classic task, the oldest first; empty but not nil without any.
func modelsOf(folder string) []modelUse {
	models := []modelUse{}
	var file js.ObjectOf[struct {
		Models js.ListOf[struct {
			ID   js.Value `json:"model_id"`
			Time js.Value `json:"ts"`
		}] `json:"model_usage"`
	}]
	if !readAside(filepath.Join(folder, "task_metadata.json"), maxAside, &file) || file.It == nil {
		return models
	}
	for _, use := range file.It.Models {
		if use == nil {
			continue
		}
		if model := use.ID.Trimmed(); model != nil {
			from, _ := shared.TimeOf(use.Time)
			models = append(models, modelUse{from, model})
		}
	}
	slices.SortStableFunc(models, func(a, b modelUse) int { return cmp.Compare(a.from, b.from) })
	return models
}

// modelAt is the model in use at a time, or the first one before any was; nil without any.
func modelAt(models []modelUse, at int64) (model *string) {
	for i, use := range models {
		if i > 0 && use.from > at {
			break
		}
		model = use.model
	}
	return model
}
