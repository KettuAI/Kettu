package shared

import (
	"context"
	"math"
	"os"
	"path/filepath"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

// PiFormat is a harness that writes its logs in Pi's format: one row for each reply of the
// assistant, or each record of usage alone, that says what it used.
type PiFormat struct {
	// Harness starts the keys of its rows.
	Harness string
	// Titled tells that its logs open with a title, by which those in a folder that the other
	// harness reads too are told apart.
	Titled bool
	// Folders are the ones it reads, and Peer is the other harness's own.
	Folders func(scan *logs.Scan) []string
	Peer    func(scan *logs.Scan) string
}

// PiFolder is where Pi keeps its sessions.
func PiFolder(scan *logs.Scan) string {
	if folder := scan.Env.Get("PI_CODING_AGENT_SESSION_DIR"); folder != "" {
		return logs.Resolve(scan.Home, folder)
	}
	home := logs.ConfigFolder("pi", scan.Env, scan.Home)
	// Settings that are missing or damaged leave the default.
	settings, _ := os.ReadFile(filepath.Join(home, "settings.json"))
	if folder, _ := js.ParseObject(settings)["sessionDir"].String(); js.Trim(folder) != "" {
		return logs.Resolve(home, folder)
	}
	return filepath.Join(home, "sessions")
}

// OmpFolder is where Oh My Pi keeps its sessions.
func OmpFolder(scan *logs.Scan) string {
	if folder := scan.Env.Get("PI_CODING_AGENT_SESSION_DIR"); folder != "" {
		return logs.Resolve(scan.Home, folder)
	}
	if home := scan.Env.Get("OMP_CODING_AGENT_DIR"); home != "" {
		return filepath.Join(logs.Resolve(scan.Home, home), "sessions")
	}
	return filepath.Join(scan.Home, ".omp", "agent", "sessions")
}

type piReader struct {
	*PiFormat
	agentID string
	failed  logs.FailedReads
}

// Reader is the reader of the harness's own logs, or of an added instance's.
func (f *PiFormat) Reader(agentID string) logs.Reader {
	return &piReader{PiFormat: f, agentID: agentID}
}

func (r *piReader) AgentID() string                { return r.agentID }
func (r *piReader) For(agentID string) logs.Reader { return r.Reader(agentID) }

func (r *piReader) RowKeys(ctx context.Context, file string) ([]string, error) {
	rows, _, err := r.read(ctx, file, nil)
	keys := make([]string, len(rows))
	for i := range rows {
		keys[i] = rows[i].Key
	}
	return keys, err
}

func (r *piReader) Scan(scan *logs.Scan) (found bool, err error) {
	peer := PeerFolders(scan, r.Peer(scan))
	var files []string
	seen := map[string]bool{}
	for _, folder := range r.Folders(scan) {
		listed, there, err := listPi(scan, folder)
		if err != nil {
			return false, err
		}
		found = found || there
		for _, log := range listed {
			shared := ListedIn(peer, log.key) || (log.listed != log.key && ListedIn(peer, log.listed))
			if seen[log.key] || (shared && IsOhMyPi(log.path) != r.Titled) {
				continue
			}
			seen[log.key] = true
			files = append(files, log.path)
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
		rows, cursor, err := r.read(scan, item.File, item.Cursor)
		return rows, cursor, nil, err
	})
}

type piLog struct {
	path string
	// key is the file's own, and listed the one of its place below the folder's real path, which
	// is another where a link leads there.
	key, listed string
}

// listPi finds the logs in a folder and down to PiDepth below it, through links too, and each
// folder once.
func listPi(scan *logs.Scan, root string) (found []piLog, there bool, err error) {
	entries, err := os.ReadDir(root)
	if err != nil {
		if logs.IsMissing(err) {
			return nil, false, nil
		}
		return nil, false, err
	}
	type folder struct {
		path, real, listed string
		depth              int
		entries            []os.DirEntry
	}
	real := logs.RealPath(root)
	seen := map[string]bool{real: true}
	for queue := []folder{{root, real, real, 0, entries}}; len(queue) > 0; queue = queue[1:] {
		in := queue[0]
		for _, entry := range in.entries {
			name := entry.Name()
			path, listed := filepath.Join(in.path, name), filepath.Join(in.listed, name)
			// What is no link has its folder's real path and its own name.
			real := filepath.Join(in.real, name)
			if logs.IsLink(entry) {
				real = logs.RealPath(path)
			}
			if strings.HasSuffix(name, ".jsonl") && !entry.IsDir() {
				found = append(found, piLog{path, logs.PathKey(real), logs.PathKey(listed)})
				continue
			}
			if in.depth >= PiDepth || !logs.MayBeFolder(entry) || seen[real] {
				continue
			}
			if !entry.IsDir() {
				if info, err := os.Stat(path); err != nil || !info.IsDir() {
					if err != nil && !logs.IsMissing(err) {
						scan.Log(logs.Warn, "Could not check "+path+": "+err.Error())
					}
					continue
				}
			}
			seen[real] = true
			queue = append(queue, folder{path, real, listed, in.depth + 1, scan.List(path)})
		}
	}
	return found, true, nil
}

// piState is what the lines before a cursor say of those after it.
type piState struct {
	Version   int     `json:"v"`
	SessionID *string `json:"sessionId"`
	Project   *string `json:"project"`
	Model     *string `json:"model"`
}

const piVersion = 1

// restorePi is the state of a cursor, or nil when it has none this version can go on from.
func restorePi(cursor *logs.Cursor) *piState {
	if cursor == nil || cursor.State == nil {
		return nil
	}
	state := js.ParseObject([]byte(*cursor.State))
	if version, _ := state["v"].Number(); version != piVersion {
		return nil
	}
	text := func(name string) *string {
		if value, ok := state[name].String(); ok {
			return &value
		}
		return nil
	}
	return &piState{piVersion, text("sessionId"), text("project"), text("model")}
}

// Lines without one of these are tool output, messages and the like, and are never decoded.
var piNeedles = [][]byte{[]byte(`"usage"`), []byte(`"model_change"`), []byte(`"session"`)}

func (r *piReader) read(ctx context.Context, file string, cursor *logs.Cursor) (
	rows []logs.Row, next *logs.Cursor, err error,
) {
	state := restorePi(cursor)
	if state == nil {
		cursor = nil
	}
	log, start, err := Resume(file, cursor)
	if err != nil {
		return nil, nil, err
	}
	if start == 0 {
		state = &piState{Version: piVersion, SessionID: piSession(file)}
	}
	offset, _, err := log.Lines(ctx, start, func(text []byte, end int64) {
		if row := r.parse(text, state, log, end); row != nil {
			rows = append(rows, *row)
		}
	}, piNeedles...)
	if err != nil {
		return nil, nil, err
	}
	next, err = CursorAt(log, r.agentID, offset, new(js.Stringify(state)))
	return rows, next, err
}

// piSession is the id in a log's name, `<time>_<id>.jsonl`.
func piSession(file string) *string {
	stem, ok := strings.CutSuffix(filepath.Base(file), ".jsonl")
	if !ok {
		return nil
	}
	if _, id, ok := strings.Cut(stem, "_"); ok {
		stem = id
	}
	if stem = js.Trim(stem); stem == "" {
		return nil
	}
	return &stem
}

// parse reads one line into the state, and gives the row of one that says what a request used.
func (r *piReader) parse(text []byte, state *piState, log *logs.Log, end int64) *logs.Row {
	line := js.ParseObject(text)
	kind, _ := line["type"].String()
	switch kind {
	case "session":
		if id := line["id"].Trimmed(); id != nil {
			state.SessionID = id
		}
		state.Project = line["cwd"].Trimmed()
	case "model_change":
		if model := piModel(line["modelId"], line["model"]); model != nil {
			state.Model = model
		}
	case "message":
		message := line.Object("message")
		if role, _ := message["role"].String(); role != "assistant" {
			return nil
		}
		return r.row("", line, message.Object("usage"), piModel(message["model"]),
			message["timestamp"], message["durationMs"], state, log, end)
	case "usage":
		// The record holds the counts itself, or in an object of their own.
		used := line
		if !line["usage"].IsNull() {
			used = line.Object("usage")
		}
		return r.row("u:", line, used, piModel(line["model"], line["modelId"]),
			nil, line["durationMs"], state, log, end)
	}
	return nil
}

// row is what a request used; nil when it does not say. `prefix` keeps the ids of records of usage
// apart from those of messages.
func (r *piReader) row(prefix string, line, used js.Object, model *string,
	start, duration js.Value, state *piState, log *logs.Log, end int64,
) *logs.Row {
	row := logs.Row{
		Source: "log", AgentID: r.agentID, SessionID: state.SessionID, Project: state.Project,
		Input: used["input"].Count(), Output: used["output"].Count(), // The reasoning is in the output.
		CacheRead: used["cacheRead"].Count(), CacheWrite: used["cacheWrite"].Count(),
		Cost: piCost(used.Object("cost")),
	}
	if row.Total() == 0 {
		return nil
	}
	if model == nil {
		model = state.Model
	}
	row.Model = logs.ModelOf(model)
	at, ok := piTime(line["timestamp"], start, duration)
	if !ok {
		at = log.Changed()
	}
	row.At = at
	// The time tells apart entries of the same id; one that a fork copied has both the same.
	if id := line["id"].Trimmed(); id != nil {
		row.Key = r.Harness + ":" + prefix + *id + ":" + js.FormatInt(at)
		return &row
	}
	session := log.Path
	if state.SessionID != nil {
		session = *state.SessionID
	}
	row.Key = r.Harness + ":" + prefix + "line:" + session + ":" + js.FormatInt(end)
	return &row
}

// piModel is the first of these that names a model.
func piModel(names ...js.Value) *string {
	for _, name := range names {
		if model := name.Trimmed(); model != nil {
			if lower := js.Lower(*model); lower != "unknown" && lower != "unknown/unknown" {
				return model
			}
		}
	}
	return nil
}

// piCost is what the provider charged. Without a price for the model the total is 0, which counts
// only where the log says that it is the provider's.
func piCost(cost js.Object) *float64 {
	total, ok := cost["total"].Number()
	if total == 0 && !cost["totalFromProvider"].IsTrue() {
		return nil
	}
	return logs.Cost(total, ok)
}

// piTime is when a request ended. Pi writes that time into the line, and its start, in ms, into
// the message.
func piTime(ended, started, lasted js.Value) (ms int64, ok bool) {
	endMs, hasEnd := ended.Date()
	end := float64(endMs)
	start, hasStart := started.Number()
	hasStart = hasStart && start > 0 && !math.IsInf(start, 0)
	start = math.Trunc(start)
	duration, hasDuration := lasted.Number()
	hasDuration = hasDuration && duration >= 0 && !math.IsInf(duration, 0)

	if !hasStart && hasEnd && hasDuration {
		start, hasStart = max(0, js.Round(end-duration)), true
	}
	// Without an end, or with one before the start as when the clock was set back, the start and
	// the duration tell it.
	if hasStart && (!hasEnd || end < start) {
		end, hasEnd = start, true
		if hasDuration {
			end = js.Round(start + duration)
		}
	}
	return js.Int64(end), hasEnd
}
