// Package qoder reads the usage of Qoder and Qoder CN from their transcripts, those of subagents
// among them, in `<QODER_CONFIG_DIR>/projects` and `<QODERCN_CONFIG_DIR>/projects`: each request
// once, by its message id. The input they log holds the cached part, but for a custom provider that
// speaks Anthropic's protocol. The credits an account is charged are no cost in USD and are left out.
package qoder

import (
	"encoding/json/v2"
	"os"
	"path/filepath"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

// maxDepth is how many folders deep below `projects` a transcript may be.
const maxDepth = 4

var usageNeedle = []byte(`"usage"`)

type reader struct {
	agentID string
	// edition is the harness: qoder or qoder-cn.
	edition string
	failed  logs.FailedReads
}

// New is the reader of an edition's own logs, or of an added instance's.
func New(agentID string) logs.Reader {
	return &reader{agentID: agentID, edition: logs.HarnessOf(agentID)}
}

func (r *reader) AgentID() string                { return r.agentID }
func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	config := logs.ConfigFolder(r.edition, scan.Env, scan.Home)
	var files []string
	seen := map[string]bool{}
	for _, folder := range shared.WithExtras(scan, []string{filepath.Join(config, "projects")}, shared.Inside("projects")) {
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
	if err != nil || len(changed) == 0 {
		return true, err
	}
	anthropic := anthropicProviders(config)
	return true, scan.ReadEach(changed, &r.failed, func(item logs.Pending) (
		[]logs.Row, *logs.Cursor, *logs.SessionTotals, error,
	) {
		rows, next, err := r.read(scan, item, anthropic)
		return rows, next, nil, err
	})
}

// anthropicProviders are the custom providers whose settings say they speak Anthropic's protocol.
func anthropicProviders(config string) map[string]bool {
	text, err := os.ReadFile(filepath.Join(config, "settings.json"))
	if err != nil {
		return nil // Without settings there are no custom providers.
	}
	settings := js.ParseObject(text)
	providers := settings.Object("customProviders")
	if providers == nil {
		providers = settings.Object("providers")
	}
	found := map[string]bool{}
	for id, value := range providers {
		if protocol := value.Object()["protocol"].Trimmed(); protocol != nil && js.Lower(*protocol) == "anthropic" {
			found[id] = true
		}
	}
	return found
}

// list finds the transcripts in a folder. It goes through the folders level by level and into each
// once, so of several paths to one the shortest is taken.
func list(scan *logs.Scan, root string, add func(path, key string)) (there bool, err error) {
	entries, err := os.ReadDir(root)
	if err != nil {
		if logs.IsMissing(err) {
			err = nil
		}
		return false, err
	}
	type folder struct {
		path, key string
		entries   []os.DirEntry
	}
	rootKey := logs.FileKey(root)
	visited := map[string]bool{rootKey: true}
	level := []folder{{root, rootKey, entries}}
	for depth := 0; len(level) > 0; depth++ {
		var next []folder
		for _, in := range level {
			if err := scan.Err(); err != nil {
				return true, err
			}
			if depth > 0 {
				in.entries = scan.List(in.path)
			}
			for _, entry := range in.entries {
				path := filepath.Join(in.path, entry.Name())
				if strings.HasSuffix(entry.Name(), ".jsonl") && !entry.IsDir() {
					add(path, shared.EntryKey(in.key, path, entry))
					continue
				}
				if depth == maxDepth || !logs.MayBeFolder(entry) || (!entry.IsDir() && !logs.IsFolder(path)) {
					continue
				}
				if key := shared.EntryKey(in.key, path, entry); !visited[key] {
					visited[key] = true
					next = append(next, folder{path: path, key: key})
				}
			}
		}
		level = next
	}
	return true, nil
}

func (r *reader) read(scan *logs.Scan, item logs.Pending, anthropic map[string]bool) ([]logs.Row, *logs.Cursor, error) {
	log, err := logs.Open(item.File)
	if err != nil {
		return nil, nil, err
	}
	start, err := log.Resume(item.Cursor)
	if err != nil {
		return nil, nil, err
	}
	t := &transcript{
		reader: r, anthropic: anthropic, at: map[string]int{}, written: log.MtimeNs / 1e6,
		session: strings.TrimSuffix(filepath.Base(item.File), ".jsonl"),
	}
	offset, _, err := log.Lines(scan, start, t.line, usageNeedle)
	if err != nil {
		return nil, nil, err
	}
	tail, err := log.Tail(offset)
	if err != nil {
		return nil, nil, err
	}
	return t.rows, &logs.Cursor{
		ID: item.File, AgentID: r.agentID, Size: log.Size, MtimeNs: log.MtimeNs, Offset: offset, Tail: tail,
	}, nil
}

// transcript is what one read of a log found: the best line of each request.
type transcript struct {
	*reader
	anthropic map[string]bool
	session   string // For a line that names none.
	written   int64  // When the log was, for a line without a time.
	rows      []logs.Row
	stopped   []bool         // Whether the row's line has a stop reason.
	at        map[string]int // Where a request's row is.
}

// record is one line; what else it holds, such as the text of a message, is skipped.
type record struct {
	Type              js.Value `json:"type"`
	IsAPIErrorMessage js.Value `json:"isApiErrorMessage"`
	Message           js.Value `json:"message"`
	RequestID         js.Value `json:"requestId"`
	UUID              js.Value `json:"uuid"`
	CustomProviderID  js.Value `json:"customProviderId"`
	Timestamp         js.Value `json:"timestamp"`
	SessionID         js.Value `json:"sessionId"`
	Cwd               js.Value `json:"cwd"`
}

type message struct {
	ID         js.Value `json:"id"`
	Model      js.Value `json:"model"`
	StopReason js.Value `json:"stop_reason"`
	Usage      js.Value `json:"usage"`
}

func (t *transcript) line(text []byte, _ int64) {
	var line record
	if json.Unmarshal(text, &line, js.Lenient) != nil {
		return
	}
	var body message
	if kind, _ := line.Type.String(); kind != "assistant" || line.IsAPIErrorMessage.IsTrue() ||
		json.Unmarshal(line.Message, &body, js.Lenient) != nil {
		return
	}
	id := firstText(body.ID, line.RequestID, line.UUID)
	used := body.Usage.Object()
	if id == nil || used == nil {
		return
	}
	row := logs.Row{
		Key: t.edition + ":" + *id, Source: "log", AgentID: t.agentID,
		SessionID: line.SessionID.Trimmed(), Project: line.Cwd.Trimmed(), At: t.written,
		Input:        used["input_tokens"].Count(),
		Output:       used["output_tokens"].Count(),
		CacheRead:    used["cache_read_input_tokens"].Count(),
		CacheWrite:   used["cache_creation_input_tokens"].Count(),
		CacheWrite1h: used.Object("cache_creation")["ephemeral_1h_input_tokens"].Count(),
	}
	if row.Total() == 0 {
		return
	}
	_, stopped := body.StopReason.String()
	i, known := t.at[*id]
	if known && !replaces(&row, stopped, &t.rows[i], t.stopped[i]) {
		return
	}

	model, provider := body.Model.Trimmed(), line.CustomProviderID.Trimmed()
	if model != nil && provider != nil {
		model = new(strings.TrimPrefix(*model, *provider+"/"))
	}
	row.Model = logs.ModelOf(model)
	if provider == nil || !t.anthropic[*provider] {
		row.Input = max(0, row.Input-row.CacheRead-row.CacheWrite)
	}
	if row.SessionID == nil {
		row.SessionID = &t.session
	}
	if written, ok := line.Timestamp.String(); ok {
		if ms, ok := js.ParseDate(written); ok {
			row.At = ms
		}
	}
	if known {
		t.rows[i], t.stopped[i] = row, stopped
		return
	}
	t.at[*id] = len(t.rows)
	t.rows, t.stopped = append(t.rows, row), append(t.stopped, stopped)
}

func firstText(values ...js.Value) *string {
	for _, value := range values {
		if text := value.Trimmed(); text != nil {
			return text
		}
	}
	return nil
}

// replaces chooses among a request's lines: one with a stop reason, then the most output.
func replaces(row *logs.Row, stopped bool, known *logs.Row, knownStopped bool) bool {
	if stopped != knownStopped {
		return stopped
	}
	if row.Output != known.Output {
		return row.Output > known.Output
	}
	return row.CacheWrite1h > known.CacheWrite1h
}
