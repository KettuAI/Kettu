package grok

import (
	"cmp"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

// maxJSON is how large a usage.json or meta.json may be; a larger one is left unread.
const maxJSON = 32 << 20

func readJSON(file string) (js.Value, error) {
	info, err := os.Stat(file)
	if err != nil {
		return nil, err
	}
	if info.Size() > maxJSON {
		return nil, fmt.Errorf("it is larger than %d bytes", maxJSON)
	}
	text, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	return js.Parse(text)
}

// readUsage reads a usage.json, whole each time, as it is written.
func (r *reader) readUsage(scan *logs.Scan, s *session) ([]logs.Row, *logs.Cursor, error) {
	usage, err := readJSON(s.file)
	if err != nil {
		return nil, nil, err
	}
	if usage.IsNull() {
		return nil, nil, errors.New("it holds nothing")
	}
	about := meta{}
	if s.metaMtimeNs > 0 {
		file := filepath.Join(filepath.Dir(s.file), metaName)
		value, err := readJSON(file)
		if err != nil {
			scan.Log(logs.Warn, "Could not read "+file+": "+err.Error())
		}
		about = metaOf(value.Object())
	}
	stamp := logs.StampOf(s.info)
	u := &usageFile{reader: r, found: newTable(), project: about.project, session: s.id, at: stamp.MtimeNs / 1e6}
	if u.project == nil {
		u.project = s.project
	}
	if about.session != nil {
		u.session = *about.session
	}
	if about.at != nil {
		u.at = *about.at
	}
	u.read(usage)
	return u.found.rows, &logs.Cursor{
		ID: s.file, AgentID: r.agentID, Size: stamp.Size, MtimeNs: stamp.MtimeNs, Offset: stamp.Size,
		State: new(js.Stringify(state{stateVersion, s.metaMtimeNs})),
	}, nil
}

// usageFile reads what a usage.json holds.
type usageFile struct {
	reader  *reader
	found   *table
	session string
	project *string
	// What counts for a turn that does not tell its own.
	at    int64
	model *string
}

// read takes the usage of each turn, or else the running total. That is stored as turn 0, so that
// each later one replaces it.
func (u *usageFile) read(value js.Value) {
	root := value.Object()
	if root == nil {
		return
	}
	if session := root.Or("sessionId", "session_id").Trimmed(); session != nil {
		u.session = *session
	}
	u.model = root.Or("primaryModelId", "primary_model_id", "modelId", "model_id", "model").Trimmed()
	if at := timeOf(root.Or("updatedAt", "updated_at", "lastUpdatedAt", "last_updated_at",
		"timestamp", "createdAt", "created_at")); at != nil {
		u.at = *at
	}

	turns := root.Or("turns", "turnUsage", "turn_usage", "usageByTurn", "usage_by_turn",
		"requests", "entries", "history", "steps")
	list := turns.Array()
	for i, turn := range list {
		if members := turn.Object(); members != nil {
			u.turn(turnID(members, i+1), turn, members)
		}
	}
	if len(list) > 0 {
		return
	}
	for _, turn := range turns.Members() {
		if members := turn.Value.Object(); members != nil {
			u.turn(turn.Name, turn.Value, members)
		}
	}
	if len(u.found.rows) == 0 {
		u.addAll("0", u.at, byModel(root, value), u.model)
	}
}

func turnID(turn js.Object, position int) string {
	id := turn.Or("turn", "turnNumber", "turn_number", "turnIndex", "turn_index", "index", "id")
	if n, ok := id.Number(); ok && !math.IsInf(n, 0) {
		return js.FormatNumber(math.Trunc(n))
	}
	if text := id.Trimmed(); text != nil {
		return *text
	}
	return strconv.Itoa(position)
}

func (u *usageFile) turn(id string, turn js.Value, members js.Object) {
	at := timeOf(members.Or("completedAt", "completed_at", "finishedAt", "finished_at", "updatedAt",
		"updated_at", "timestamp", "at", "createdAt", "created_at"))
	if at == nil {
		at = &u.at
	}
	model := members.Or("modelId", "model_id", "model", "primaryModelId", "primary_model_id").Trimmed()
	u.addAll(id, *at, byModel(members, turn), cmp.Or(model, u.model))
}

// byModel is the part of a turn, or of the whole file, that has its usage: itself when no member
// is for that.
func byModel(members js.Object, whole js.Value) js.Value {
	if usage := members.Or("modelUsage", "model_usage", "models", "usageByModel", "usage_by_model", "usage"); usage != nil {
		return usage
	}
	return whole
}

// addAll adds what a turn used: a list of models, the counts of one, or an object with the counts
// of each under its name.
func (u *usageFile) addAll(turn string, at int64, usage js.Value, model *string) {
	if usage.IsArray() {
		for _, item := range usage.Array() {
			members := item.Object()
			named := members.Or("modelId", "model_id", "model", "modelName", "name").Trimmed()
			u.addUsed(turn, at, inner(members), cmp.Or(named, model))
		}
		return
	}
	members := usage.Object()
	if hasTokens(members) {
		named := members.Or("modelId", "model_id", "model", "modelName").Trimmed()
		u.addUsed(turn, at, members, cmp.Or(named, model))
		return
	}
	for _, member := range usage.Members() {
		members := member.Value.Object()
		if !hasTokens(inner(members)) {
			continue
		}
		named := members.Or("modelId", "model_id", "model")
		name := named.Trimmed()
		if key := js.Trim(member.Name); named == nil && key != "" {
			name = &key
		}
		u.addUsed(turn, at, inner(members), cmp.Or(name, model))
	}
}

func inner(members js.Object) js.Object {
	if usage := members.Object("usage"); usage != nil {
		return usage
	}
	return members
}

func (u *usageFile) addUsed(turn string, at int64, counters js.Object, model *string) {
	used, ok := tokensOf(counters)
	if !ok {
		return
	}
	row := u.reader.row(u.session, turn, u.project, logs.ModelOf(model), at, used)
	if known := u.found.find(row.Key); known != nil {
		merge(known, used)
		known.At = max(known.At, at)
		return
	}
	u.found.add(row)
}

// table keeps rows in the order their keys came in.
type table struct {
	rows []logs.Row
	at   map[string]int
}

func newTable() *table { return &table{at: map[string]int{}} }

func (t *table) find(key string) *logs.Row {
	if i, ok := t.at[key]; ok {
		return &t.rows[i]
	}
	return nil
}

func (t *table) add(row logs.Row) {
	t.at[row.Key] = len(t.rows)
	t.rows = append(t.rows, row)
}

type tokens struct{ input, output, cacheRead, cacheWrite int64 }

func (r *reader) row(session, turn string, project *string, model string, at int64, used tokens) logs.Row {
	return logs.Row{
		Key:    "grok:" + session + ":" + turn + ":" + cmp.Or(model, "unknown"),
		Source: "log", AgentID: r.agentID, SessionID: &session, Project: project, Model: model, At: at,
		Input: used.input, Output: used.output, CacheRead: used.cacheRead, CacheWrite: used.cacheWrite,
	}
}

func merge(known *logs.Row, used tokens) {
	known.Input += used.input
	known.Output += used.output
	known.CacheRead += used.cacheRead
	known.CacheWrite += used.cacheWrite
}

// The names Grok's builds and gateways gave the counts.
var (
	inputNames     = []string{"inputTokens", "input_tokens", "promptTokens", "prompt_tokens"}
	outputNames    = []string{"outputTokens", "output_tokens", "completionTokens", "completion_tokens"}
	cacheReadNames = []string{
		"cachedReadTokens", "cached_read_tokens", "cacheReadTokens", "cache_read_tokens",
		"cacheReadInputTokens", "cache_read_input_tokens", "cachedInputTokens", "cached_input_tokens",
	}
	cacheWriteNames = []string{
		"cacheCreationTokens", "cache_creation_tokens", "cacheWriteTokens", "cache_write_tokens",
		"cacheCreationInputTokens", "cache_creation_input_tokens",
	}
)

func hasTokens(counters js.Object) bool {
	for _, names := range [][]string{inputNames, outputNames, cacheReadNames, cacheWriteNames} {
		if slices.ContainsFunc(names, counters.Has) {
			return true
		}
	}
	return false
}

// tokensOf reads a model's counts; false when it used nothing. The reasoning is in the output.
func tokensOf(counters js.Object) (used tokens, ok bool) {
	read := func(names []string) int64 {
		// What no database can hold is no count.
		if n := count(counters.Or(names...)); n < 1<<63 {
			return int64(n)
		}
		return 0
	}
	used = tokens{read(inputNames), read(outputNames), read(cacheReadNames), read(cacheWriteNames)}
	used.input = max(0, used.input-used.cacheRead)
	return used, used != tokens{}
}

// count reads a count above zero, which may be written as text; a fraction is cut off.
func count(value js.Value) float64 {
	n, ok := value.Number()
	if text, isText := value.String(); isText {
		n, ok = js.ParseNumber(text)
	}
	if !ok || n <= 0 || math.IsInf(n, 0) {
		return 0
	}
	return math.Trunc(n)
}

var decimal = regexp.MustCompile(`^\d+(?:\.\d+)?$`)

// timeOf reads a time given as a number, also as text, or as a date; nil for anything else.
func timeOf(value js.Value) *int64 {
	number, ok := value.Number()
	text := value.Trimmed()
	if text != nil && decimal.MatchString(*text) {
		number, ok = js.ParseNumber(*text)
	}
	if ms, ok := shared.Time(number, ok); ok {
		return &ms
	}
	if text != nil {
		if ms, ok := js.ParseDate(*text); ok {
			return &ms
		}
	}
	return nil
}
