package grok

import (
	"slices"
	"strconv"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

var updateNeedle = []byte(`"turn_completed"`)

// readUpdates reads the prompts an updates.jsonl gained since its cursor.
func (r *reader) readUpdates(scan *logs.Scan, s *session, cursor *logs.Cursor) ([]logs.Row, *logs.Cursor, error) {
	log, err := logs.Open(s.file)
	if err != nil {
		return nil, nil, err
	}
	start, err := log.Resume(cursor)
	if err != nil {
		return nil, nil, err
	}
	found := newTable()
	offset, _, err := log.Lines(scan, start, func(text []byte, end int64) {
		for _, row := range r.prompt(js.ParseObject(text), s, end, log.MtimeNs/1e6) {
			if known := found.find(row.Key); known != nil {
				*known = row
			} else {
				found.add(row)
			}
		}
	}, updateNeedle)
	if err != nil {
		return nil, nil, err
	}
	tail, err := log.Tail(offset)
	if err != nil {
		return nil, nil, err
	}
	return found.rows, &logs.Cursor{
		ID: s.file, AgentID: r.agentID, Size: log.Size, MtimeNs: log.MtimeNs, Offset: offset, Tail: tail,
	}, nil
}

// prompt is what one prompt used, by model. `end` is the offset just past its line, which names a
// prompt without an id.
func (r *reader) prompt(line js.Object, s *session, end, written int64) []logs.Row {
	if method, _ := line["method"].String(); method != "_x.ai/session/update" {
		return nil
	}
	params := line.Object("params")
	update := params.Object("update")
	// Another kind may hold usage too, which is counted with the turn's.
	if kind, _ := update["sessionUpdate"].String(); kind != "turn_completed" && update.Has("sessionUpdate") {
		return nil
	}
	usage := update.Object("usage")
	if usage == nil {
		return nil
	}
	session, prompt := params["sessionId"].Trimmed(), update["prompt_id"].Trimmed()
	if session == nil {
		session = &s.id
	}
	if prompt == nil {
		prompt = new("off" + strconv.FormatInt(end, 10))
	}
	at := timeOf(line["timestamp"])
	if at == nil {
		at = &written
	}

	var rows []logs.Row
	add := func(model string, counters js.Object) {
		used, ok := tokensOf(counters)
		if !ok {
			return
		}
		row := r.row(*session, *prompt, s.project, model, *at, used)
		// Grok's own cost, in 1e-10 USD, counts unless it says that a part is missing.
		if ticks := count(counters["costUsdTicks"]); ticks > 0 &&
			!usage["costIsPartial"].IsTrue() && !counters["costIsPartial"].IsTrue() {
			row.Cost = new(ticks / 1e10)
		}
		i := slices.IndexFunc(rows, func(known logs.Row) bool { return known.Key == row.Key })
		if i < 0 {
			rows = append(rows, row)
			return
		}
		known := &rows[i]
		merge(known, used)
		if known.Cost != nil && row.Cost != nil {
			known.Cost = new(*known.Cost + *row.Cost)
		} else {
			known.Cost = nil
		}
	}
	split := false
	for _, member := range usage["modelUsage"].Members() {
		if counters := member.Value.Object(); counters != nil {
			split = true
			add(logs.NormalizeModel(member.Name), counters)
		}
	}
	if !split {
		add("", usage)
	}
	return rows
}
