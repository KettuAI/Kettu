package kimi

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json/v2"
	"path/filepath"
	"unicode/utf8"

	"golang.org/x/text/encoding/unicode"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const stateVersion = 1

// needles are the records that count, by their types, and any that may tell the working folder.
var needles = [][]byte{
	[]byte(`"usage.record"`), []byte(`"step.end"`), []byte(`"step.begin"`), []byte(`agent.message.appended"`),
	[]byte(`"agent.turn.started"`), []byte(`"agent.switched"`), []byte(`"cwd"`),
}

// state is what a log said so far, for the lines a later scan reads.
type state struct {
	Version int `json:"v"`
	// LastModel is for a request that does not name its own.
	LastModel *string `json:"lastModel"`
	Project   *string `json:"project"`
}

func restore(cursor *logs.Cursor) *state {
	if cursor == nil || cursor.State == nil {
		return nil
	}
	known := js.ParseObject([]byte(*cursor.State))
	if version, _ := known["v"].Number(); version != stateVersion {
		return nil
	}
	return &state{stateVersion, known["lastModel"].Text(), known["project"].Text()}
}

func (r *reader) read(scan *logs.Scan, item logs.Pending, about wire) ([]logs.Row, *logs.Cursor, error) {
	log, err := logs.Open(item.File)
	if err != nil {
		return nil, nil, err
	}
	start, err := log.Resume(item.Cursor)
	if err != nil {
		return nil, nil, err
	}
	known := restore(item.Cursor)
	if start == 0 || known == nil {
		start, known = 0, &state{Version: stateVersion}
	}
	if known.Project == nil {
		known.Project = projectOf(about.folder)
	}
	l := &lines{
		agentID: r.agentID, agent: about.agent, session: filepath.Base(about.folder),
		written: log.MtimeNs / 1e6, state: known, models: map[tokens]*string{},
	}
	offset, _, err := log.Lines(scan, start, l.line, needles...)
	if err != nil {
		return nil, nil, err
	}
	tail, err := log.Tail(offset)
	if err != nil {
		return nil, nil, err
	}
	return l.rows, &logs.Cursor{
		ID: item.File, AgentID: r.agentID, Size: log.Size, MtimeNs: log.MtimeNs,
		Offset: offset, Tail: tail, State: new(js.Stringify(known)),
	}, nil
}

type tokens struct{ input, output, cacheRead, cacheWrite int64 }

func tokensOf(usage js.Object) tokens {
	return tokens{
		input:      usage.Or("inputOther", "input_other", "input").Count(),
		output:     usage["output"].Count(),
		cacheRead:  usage.Or("inputCacheRead", "input_cache_read").Count(),
		cacheWrite: usage.Or("inputCacheCreation", "input_cache_creation").Count(),
	}
}

// lines reads the usage of one stretch of a log.
type lines struct {
	agentID string
	agent   string
	session string
	written int64 // When the log was, for a request without a time.
	state   *state
	// models has the model of each usage record since the last step, by what it used. Of two that
	// used the same the first counts.
	models map[tokens]*string
	rows   []logs.Row
}

// record is one line; what else it holds, such as the text of a message, is skipped.
type record struct {
	Type      js.Value `json:"type"`
	AgentID   js.Value `json:"agentId"`
	Cwd       js.Value `json:"cwd"`
	Event     js.Value `json:"event"`
	Message   js.Value `json:"message"`
	Model     js.Value `json:"model"`
	Usage     js.Value `json:"usage"`
	Time      js.Value `json:"time"`
	Timestamp js.Value `json:"timestamp"`
}

type event struct {
	Type      js.Value `json:"type"`
	Usage     js.Value `json:"usage"`
	Model     js.Value `json:"model"`
	MessageID js.Value `json:"messageId"`
}

type message struct {
	Message js.Value `json:"message"`
	Meta    js.Value `json:"meta"`
}

func (l *lines) line(text []byte, _ int64) {
	var line record
	if json.Unmarshal(text, &line, js.Lenient) != nil {
		return
	}
	if agent := line.AgentID.Trimmed(); agent != nil && *agent != l.agent {
		return
	}
	if l.state.Project == nil {
		l.state.Project = line.Cwd.Trimmed()
	}
	kind, _ := line.Type.String()
	switch kind {
	case "agent.switched", "agent.turn.started":
		clear(l.models)
	case "usage.record":
		model := usable(line.Model)
		if model != nil {
			l.state.LastModel = model
		}
		if usage := line.Usage.Object(); usage != nil {
			used := tokensOf(usage)
			if _, ok := l.models[used]; !ok {
				l.models[used] = model
			}
		}
	case "context.append_loop_event":
		l.step(text, &line)
	case "agent.message.appended", "human.agent.message.appended":
		if l.agent == mainAgent {
			l.message(text, &line)
		}
	}
}

func (l *lines) step(text []byte, line *record) {
	var step event
	if json.Unmarshal(line.Event, &step, js.Lenient) != nil {
		return
	}
	kind, _ := step.Type.String()
	if kind != "step.begin" && kind != "step.end" {
		return
	}
	defer clear(l.models)
	usage := step.Usage.Object()
	if kind == "step.begin" || usage == nil {
		return
	}
	used := tokensOf(usage)
	model := l.models[used]
	if model == nil {
		model = usable(step.Model)
	}
	provider := "subagent"
	if l.agent == mainAgent {
		provider = "agent-loop"
	}
	l.add(text, line, used, provider, step.MessageID, model)
}

func (l *lines) message(text []byte, line *record) {
	var sent message
	var body struct {
		Role js.Value `json:"role"`
	}
	if json.Unmarshal(line.Message, &sent, js.Lenient) != nil ||
		json.Unmarshal(sent.Message, &body, js.Lenient) != nil {
		return
	}
	meta := sent.Meta.Object()
	usage := meta.Object("usage")
	if role, _ := body.Role.String(); role != "assistant" || usage == nil {
		return
	}
	model := meta.Object("model")
	provider := "agent-loop"
	if named := model["provider"].Trimmed(); named != nil {
		provider = *named
	}
	l.add(text, line, tokensOf(usage), provider, meta["messageId"], usable(model["model"]))
}

func (l *lines) add(text []byte, line *record, used tokens, provider string, id js.Value, model *string) {
	if used == (tokens{}) {
		return
	}
	if model == nil {
		model = l.state.LastModel
	}
	identity := id.Trimmed()
	if identity == nil {
		identity = new(hashOf(text))
	}
	at := line.Time
	if at.IsNull() {
		at = line.Timestamp
	}
	l.rows = append(l.rows, logs.Row{
		Key: "kimi:" + provider + ":" + *identity, Source: "log", AgentID: l.agentID,
		SessionID: new(l.session), Project: l.state.Project, Model: logs.ModelOf(model),
		At: l.timeOf(at), Input: used.input, Output: used.output,
		CacheRead: used.cacheRead, CacheWrite: used.cacheWrite,
	})
}

// hashOf names a request without an id by its line, as text: what is not valid UTF-8 in it counts
// as the replacement character.
func hashOf(line []byte) string {
	if !utf8.Valid(line) {
		if text, err := unicode.UTF8.NewDecoder().Bytes(line); err == nil {
			line = text
		}
	}
	sum := sha256.Sum256(line)
	return hex.EncodeToString(sum[:12])
}

func (l *lines) timeOf(value js.Value) int64 {
	number, ok := value.Number()
	text, isText := value.String()
	if isText {
		number, ok = js.ParseNumber(text)
	}
	if ms, ok := shared.Time(number, ok); ok {
		return ms
	}
	if isText {
		if ms, ok := js.ParseDate(text); ok {
			return ms
		}
	}
	return l.written
}

// usable is a model's name, or nil for what Kimi writes when it knows none.
func usable(value js.Value) *string {
	name := value.Trimmed()
	if name != nil {
		if lower := js.Lower(*name); lower == "agent-loop" || lower == "unknown" {
			return nil
		}
	}
	return name
}
