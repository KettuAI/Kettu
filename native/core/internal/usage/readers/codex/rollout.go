package codex

import (
	"encoding/json/v2"
	"slices"
	"strconv"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

const stateVersion = 2

// state is what reading a rollout carries from one scan to the next, kept in its cursor.
type state struct {
	Version  int     `json:"v"`
	MetaSeen bool    `json:"metaSeen"`
	ThreadID *string `json:"threadId"`
	Project  *string `json:"project"`
	// Cutoff is the time of the first session_meta in ns, where a fork's replayed history ends.
	Cutoff        *string `json:"cutoff"`
	Parent        parent  `json:"parent"`
	HistoryBaseID *string `json:"historyBaseId"`
	Model         string  `json:"model"`
	// N counts the events so far, replayed ones included: it is the number in their keys.
	N    int64   `json:"n"`
	High *tokens `json:"highWater"`
	// BySource is the latest full snapshot per `rate_limits.limit_id`, empty for none.
	BySource map[string]string `json:"bySource"`
	Previous *string           `json:"previous"`
	Pending  *record           `json:"pending"`
	// Unmodeled are stored rows that wait for the rollout's first model name.
	Unmodeled []unmodeled `json:"unmodeled,omitempty"`
	// Replay is a fork's progress through its parent's events, while its own still match them.
	Replay *replay `json:"replay"`
	// LastAt is the latest time read in ms, for an event without its own.
	LastAt *int64 `json:"lastAt"`
	// Cut tells that the rollout goes on past the size limit, so only its start was counted.
	Cut bool `json:"cut,omitzero"`
}

type parent struct {
	Kind   string `json:"kind"` // none, parent, continuation or deferred.
	ID     string `json:"id,omitzero"`
	Reason string `json:"reason,omitzero"`
}

type record struct {
	Key   string `json:"key"`
	Usage tokens `json:"usage"`
	At    int64  `json:"at"`
	Model string `json:"model"`
}

type unmodeled struct {
	Key   string `json:"key"`
	Delta tokens `json:"delta"`
	At    int64  `json:"at"`
}

type replay struct {
	Open bool `json:"open"`
	Pos  int  `json:"pos"`
}

func restore(text *string) *state {
	if text == nil {
		return nil
	}
	var s state
	if json.Unmarshal([]byte(*text), &s, js.Lenient) != nil || s.Version != stateVersion || s.Parent.Kind == "" {
		return nil
	}
	if s.BySource == nil {
		s.BySource = map[string]string{}
	}
	return &s
}

// event is one token count; n is 0 for one that does not count as a request.
type event struct {
	mark     string
	delta    tokens
	n        int64
	model    string
	at       int64
	replayed bool
}

// extra is a request only a usage record tells of.
type extra struct {
	record
	// trigger is the token count that released it, which a fork may replay.
	trigger int
}

type reading struct {
	*scan
	file   *rollout
	state  *state
	events []event
	extras []extra
}

func (s *scan) read(file *rollout) ([]logs.Row, *logs.Cursor, error) {
	id := s.reader.cursorID(file.name)
	cursor := s.CursorOf(id, s.reader.agentID)
	log, err := logs.Open(file.path)
	if err != nil {
		return nil, nil, err
	}
	log.CutAtLimit = true
	start, err := log.Resume(cursor)
	if err != nil {
		return nil, nil, err
	}
	r := &reading{scan: s, file: file}
	if start > 0 {
		r.state = restore(cursor.State)
	}
	if r.state == nil {
		start = 0
		r.state = &state{Version: stateVersion, Parent: parent{Kind: "none"}, BySource: map[string]string{}}
	}
	var failure error
	offset, _, err := log.Lines(s, start, func(line []byte, end int64) {
		if failure == nil && wanted(line) {
			if value := js.ParseObject(line); value != nil {
				failure = r.add(value, end, log.Changed())
			}
		}
	})
	if err == nil {
		err = failure
	}
	if err != nil {
		return nil, nil, err
	}
	if r.state.Cut = log.Cut; log.Cut {
		s.Log(logs.Warn, "Codex rollout "+file.path+" is too large; only its start is counted")
	}
	rows, err := r.rows()
	if err != nil {
		return nil, nil, err
	}
	tail, err := log.Tail(offset)
	if err != nil {
		return nil, nil, err
	}
	return rows, &logs.Cursor{
		ID: id, AgentID: s.reader.agentID, Size: log.Size, MtimeNs: log.MtimeNs, Offset: offset,
		Tail: tail, State: new(js.Stringify(r.state)),
	}, nil
}

// setModel notes the model of what follows, and of what came before the first one was named.
func (r *reading) setModel(value js.Value) {
	name, _ := value.String()
	model := logs.NormalizeModel(name)
	if model == "" {
		return
	}
	first := r.state.Model == ""
	r.state.Model = model
	if !first {
		return
	}
	for i := range r.events {
		if r.events[i].model == "" {
			r.events[i].model = model
		}
	}
	for i := range r.extras {
		if r.extras[i].Model == "" {
			r.extras[i].Model = model
		}
	}
	if r.state.Pending != nil && r.state.Pending.Model == "" {
		r.state.Pending.Model = model
	}
}

func (r *reading) add(value js.Object, end, fallback int64) error {
	at := fallback
	if ns, ok := timeOf(value["timestamp"]); ok {
		at = ns / 1_000_000
		if ns%1_000_000 < 0 {
			at--
		}
		r.state.LastAt = &at
	} else if r.state.LastAt != nil {
		at = *r.state.LastAt
	}
	payload := value.Object("payload")
	kind, _ := value["type"].String()
	switch kind {
	case "session_meta":
		if !r.state.MetaSeen {
			r.state.readMeta(value, r.file)
		}
		model := payload["model"]
		if info := payload.Object("info"); info != nil && !payload.Has("model") {
			model = info["model"]
		}
		r.setModel(model)
	case "turn_context":
		if payload.Has("model") {
			r.setModel(payload["model"])
		} else {
			r.setModel(payload.Object("info")["model"])
		}
	case "token_usage_record":
		r.state.Pending = nil
		used := readTokens(payload.Object("usage"))
		if used == nil || *used == (tokens{}) {
			return nil
		}
		key := "codex:usage:" + r.file.id + ":" + strconv.FormatInt(end, 10)
		if response, _ := payload["response_id"].String(); response != "" {
			key = "codex:usage:" + response
		}
		r.state.Pending = &record{key, *used, at, r.state.Model}
	case "event_msg":
		switch event, _ := payload["type"].String(); event {
		case "thread_settings_applied":
			// Resumed threads may change models without another turn_context.
			r.setModel(payload.Object("thread_settings")["model"])
		case "token_count":
			return r.addCount(payload, at)
		}
	}
	return nil
}

func (r *reading) addCount(payload js.Object, at int64) error {
	info, s := payload.Object("info"), r.state
	mark := signature(info)
	if mark == "" {
		return nil
	}
	if model := info.First("model", "model_name"); model.Exists() {
		r.setModel(model)
	} else {
		r.setModel(payload["model"])
	}
	source, _ := payload.Object("rate_limits")["limit_id"].String()
	total, last := readTokens(info.Object("total_token_usage")), readTokens(info.Object("last_token_usage"))
	pending := s.Pending
	s.Pending = nil
	// Remote compaction writes its usage only in the record, then a token count of zero.
	if pending != nil && last != nil && *last == (tokens{}) {
		if pending.Usage = pending.Usage.clamped(); pending.Usage.counts() {
			r.extras = append(r.extras, extra{*pending, len(r.events)})
		}
	}
	if total == nil && last == nil {
		return nil
	}

	// A rate-limit refresh can repeat a snapshot under another limit_id: a repeat matches that
	// source's latest full snapshot or the event just before it, never older ones.
	known, isKnown := s.BySource[source]
	repeat := total != nil && ((isKnown && known == mark) || (s.Previous != nil && *s.Previous == mark))
	if total != nil {
		s.BySource[source] = mark
	}
	s.Previous = &mark

	var delta tokens
	switch {
	case repeat:
	case last != nil:
		delta = *last
	case total != nil:
		if s.Parent.Kind == "continuation" && s.High == nil {
			base, err := r.baseline(r.file, s)
			if err != nil {
				return err
			}
			// A page whose counter restarted below the baseline counts from zero.
			if base != nil && total.Input >= base.Input {
				s.High = new(*base)
			}
		}
		delta = total.since(s.High)
	}
	// The totals run across models and rate-limit lanes; exact `last` usage is preferred.
	if total != nil {
		s.High = total.highest(s.High)
	}
	next := event{mark: mark, delta: delta.clamped(), model: s.Model, at: at}
	if next.delta.counts() {
		s.N++
		next.n = s.N
	}
	r.events = append(r.events, next)
	return nil
}

func (s *state) readMeta(value js.Object, file *rollout) {
	s.MetaSeen = true
	s.Cutoff = nil
	if at, ok := timeOf(value["timestamp"]); ok {
		s.Cutoff = new(strconv.FormatInt(at, 10))
	}
	payload := value.Object("payload")
	s.Parent = explicitParent(payload)
	normal := func(id *string) *string {
		if id != nil {
			if known := uuid(*id); known != "" {
				return &known
			}
		}
		return id
	}
	thread := normal(payload.First("id", "thread_id", "threadId").Text())
	// A page `<thread>_<rollout>` keeps its thread's id in session_meta.
	if thread != nil && *thread != file.id && *thread != file.leading {
		s.Parent = parent{Kind: "deferred", Reason: "its name says " + file.id + " but its session_meta says " + *thread}
	}
	base := normal(payload.Object("history_base")["thread_id"].Text())
	// A page that continues a thread keeps the forked_from_id of its first page, but holds only new
	// events: it is not a fork and replays nothing.
	continues := base != nil && thread != nil && *base == *thread
	if file.leading != "" && thread != nil && file.leading == *thread {
		mode, _ := payload["history_mode"].String()
		continues = mode == "paginated" || base != nil || s.Parent.Kind == "parent"
	}
	if continues {
		s.Parent = parent{Kind: "continuation"}
	}
	if s.Parent.Kind == "parent" {
		switch id := uuid(s.Parent.ID); id {
		case "":
			s.Parent = parent{Kind: "deferred", Reason: "its parent id " + s.Parent.ID + " is no UUID"}
		case file.id:
			s.Parent = parent{Kind: "deferred", Reason: "it names itself as parent"}
		default:
			s.Parent.ID = id
		}
	}
	s.ThreadID, s.Project, s.HistoryBaseID = thread, payload["cwd"].Text(), base
	s.Replay = nil
	if s.Parent.Kind == "parent" {
		s.Replay = &replay{Open: true}
	}
}

func explicitParent(payload js.Object) parent {
	forked := payload["forked_from_id"].Text()
	spawned := payload.Object("source").Object("subagent").Object("thread_spawn")["parent_thread_id"].Text()
	switch {
	case forked != nil && spawned != nil && *forked != *spawned:
		return parent{Kind: "deferred", Reason: "forked_from_id " + *forked +
			" and thread_spawn.parent_thread_id " + *spawned + " disagree"}
	case forked != nil:
		return parent{Kind: "parent", ID: *forked}
	case spawned != nil:
		return parent{Kind: "parent", ID: *spawned}
	}
	return parent{Kind: "none"}
}

// rows turns what was read into rows, without what a fork replays from its parent.
func (r *reading) rows() ([]logs.Row, error) {
	s := r.state
	counted := len(r.extras) > 0 || slices.ContainsFunc(r.events, func(e event) bool { return e.n > 0 })
	if counted && !s.MetaSeen {
		return nil, &deferral{reason: "it has usage but no session_meta"}
	}
	if counted && s.Parent.Kind == "deferred" {
		return nil, &deferral{reason: s.Parent.Reason, waitsFor: []string{orEmpty(s.ThreadID), orEmpty(s.HistoryBaseID)}}
	}
	if s.Parent.Kind == "parent" && s.Replay != nil && s.Replay.Open && len(r.events) > 0 {
		if s.Cutoff == nil {
			return nil, &deferral{reason: "the fork has no session_meta time"}
		}
		cutoff, err := strconv.ParseInt(*s.Cutoff, 10, 64)
		if err != nil {
			return nil, err
		}
		marks, err := r.parentMarks(s.Parent.ID, cutoff)
		if err != nil {
			return nil, err
		}
		r.matchReplay(marks)
	}

	session := s.ThreadID
	if session == nil {
		session = &r.file.id
	}
	rows := []logs.Row{}
	add := func(key string, used tokens, model string, at int64) {
		rows = append(rows, logs.Row{
			Key: key, Source: "log", AgentID: r.reader.agentID, SessionID: session, Project: s.Project,
			Model: model, At: at, Input: used.Input - used.Cached - used.CacheWrite, Output: used.Output,
			CacheRead: used.Cached, CacheWrite: used.CacheWrite,
		})
		if model == "" {
			s.Unmodeled = append(s.Unmodeled, unmodeled{key, used, at})
		}
	}
	if s.Model != "" {
		waiting := s.Unmodeled
		s.Unmodeled = nil
		for _, row := range waiting {
			add(row.Key, row.Delta, s.Model, row.At)
		}
	}
	for _, event := range r.events {
		if event.n > 0 && !event.replayed {
			add("codex:"+r.file.id+":"+strconv.FormatInt(event.n, 10), event.delta, event.model, event.at)
		}
	}
	// A replayed record without a response id has a key of this file's own; the parent counts it.
	for _, extra := range r.extras {
		if extra.trigger >= len(r.events) || !r.events[extra.trigger].replayed {
			add(extra.Key, extra.Usage, extra.Model, extra.At)
		}
	}
	return rows, nil
}

// matchReplay marks the fork's events that replay its parent's, in order, up to the first that does
// not.
func (r *reading) matchReplay(marks []string) {
	for i := range r.events {
		progress := r.state.Replay
		at := -1
		if progress.Pos <= len(marks) {
			at = slices.Index(marks[progress.Pos:], r.events[i].mark)
		}
		if at < 0 {
			progress.Open = false
			return
		}
		progress.Pos += at + 1
		r.events[i].replayed = true
	}
}
