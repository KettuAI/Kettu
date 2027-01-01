package store

// What an agent used beyond the messages in its logs. Claude Code writes no message for some of its
// requests, such as auto mode's permission checks, but two sources count them: the running total
// its log gets when a process ends, and Kettu's own record of a turn. Each covers a span of the
// session, and what its messages leave of it is stored as rows of their own, so the page adds up
// to everything the session used. Kettu's record also stands in for a session whose log is gone.

import (
	"cmp"
	"math"
	"regexp"
	"slices"
	"strconv"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/guess"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

const (
	// gapPrefix starts the key of every row that fills a gap in Claude Code's logs.
	gapPrefix = "claude-gap:"
	// hiddenPrefix starts the key of a row that shows one of Kettu's own requests among the logs.
	hiddenPrefix = "hidden-gap:"
)

// hiddenKey is Kettu's own requests: a suggestion, a side question, or a small task such as a
// commit message.
var hiddenKey = regexp.MustCompile(`^ob:.*:(?:suggest|side|task)-`)

func isHidden(key string) bool { return hiddenKey.MatchString(key) }

// leavesNoLog tells whether an agent's hidden sessions are never written to its logs.
func leavesNoLog(agentID string) bool {
	harness := logs.HarnessOf(agentID)
	return harness == "claude-code" || harness == "codex"
}

const (
	input = iota
	output
	cacheRead
	cacheWrite
	cacheWrite1h
	kinds
)

// parts is a number of tokens of each kind.
type parts [kinds]int64

type modelParts struct {
	model string
	parts parts
}

func partsOf(t *logs.ModelTotal) parts {
	return parts{t.Input, t.Output, t.CacheRead, t.CacheWrite, t.CacheWrite1h}
}

func rowParts(row *logs.Row) modelParts {
	return modelParts{row.Model, parts{row.Input, row.Output, row.CacheRead, row.CacheWrite, row.CacheWrite1h}}
}

func modelsOf(rows []logs.Row) []modelParts {
	list := make([]modelParts, len(rows))
	for i := range rows {
		list[i] = rowParts(&rows[i])
	}
	return list
}

// sums adds up by model, in the order the models first come.
func sums(list []modelParts) []modelParts {
	var all []modelParts
	at := map[string]int{}
	for _, item := range list {
		i, ok := at[item.model]
		if !ok {
			at[item.model] = len(all)
			all = append(all, item)
			continue
		}
		for kind := range kinds {
			all[i].parts[kind] += item.parts[kind]
		}
	}
	return all
}

func find(list []modelParts, model string) *modelParts {
	for i := range list {
		if list[i].model == model {
			return &list[i]
		}
	}
	return nil
}

// beyond is what `total` holds beyond `known`, by model. A gateway may answer under another name
// than the one asked for, so the names need not agree: each kind of token is limited to what the
// two leave over all models, and is shared out among the models that have more in the total.
func beyond(total, known []modelParts) []modelParts {
	wanted, have := sums(total), sums(known)
	var result []modelParts
	for kind := range kinds {
		var left float64
		for _, item := range wanted {
			left += float64(item.parts[kind])
		}
		for _, item := range have {
			left -= float64(item.parts[kind])
		}
		if left <= 0 {
			continue
		}
		type more struct {
			model string
			over  float64
		}
		var list []more
		var over float64
		for _, item := range wanted {
			extra := item.parts[kind]
			if other := find(have, item.model); other != nil {
				extra -= other.parts[kind]
			}
			if extra > 0 {
				list = append(list, more{item.model, float64(extra)})
				over += float64(extra)
			}
		}
		for _, item := range list {
			share := js.Round(left * item.over / over)
			left -= share
			over -= item.over
			if share == 0 {
				continue
			}
			into := find(result, item.model)
			if into == nil {
				result = append(result, modelParts{model: item.model})
				into = &result[len(result)-1]
			}
			into.parts[kind] = int64(share)
		}
	}
	// The hour's writes are part of all cache writes.
	for i := range result {
		result[i].parts[cacheWrite1h] = min(result[i].parts[cacheWrite1h], result[i].parts[cacheWrite])
	}
	return result
}

// since is `now` without what `before` already held; ok is false when it holds less, so the two do
// not follow.
func since(now, before []modelParts) (used []modelParts, ok bool) {
	left := map[string]parts{}
	for _, item := range sums(before) {
		left[item.model] = item.parts
	}
	for _, item := range sums(now) {
		old := left[item.model]
		delete(left, item.model)
		for kind := range kinds {
			if item.parts[kind] -= old[kind]; item.parts[kind] < 0 {
				return nil, false
			}
		}
		used = append(used, item)
	}
	return used, len(left) == 0
}

// session is what a session is known to have used, from every source.
type session struct {
	id string
	// messages are the rows of its messages.
	messages []logs.Row
	// turns are Kettu's record of its turns.
	turns   []logs.Row
	agentID string
	project *string
	totals  []logs.RunningTotal
	// shared tells that its messages are partly stored under another session, so what its first
	// total holds is unsure.
	shared bool
}

// gaps are the rows that fill what a session's messages leave open; the same every time they are
// worked out.
func (s *session) gaps() []logs.Row {
	usages := make([]guess.Request, len(s.messages))
	for i := range s.messages {
		usages[i] = guess.Of(&s.messages[i])
	}
	var gaps []logs.Row
	add := func(missing []modelParts, known []logs.Row, row logs.Row) {
		unknown := slices.ContainsFunc(known, func(r logs.Row) bool { return r.Unknown })
		for _, item := range missing {
			gap := row
			gap.Key += ":" + item.model
			gap.Source, gap.Model = "log", item.model
			gap.Input, gap.Output = item.parts[input], item.parts[output]
			gap.CacheRead, gap.CacheWrite = item.parts[cacheRead], item.parts[cacheWrite]
			gap.CacheWrite1h = item.parts[cacheWrite1h]
			gap.Unknown = isUnknownGap(item.parts, unknown, guess.Baseline(usages, item.model))
			gaps = append(gaps, gap)
		}
	}
	sessionID := &s.id

	type turn struct {
		at   int64
		rows []logs.Row
	}
	var turns []turn
	at := map[int64]int{}
	for _, row := range s.turns {
		i, ok := at[row.At]
		if !ok {
			i = len(turns)
			at[row.At] = i
			turns = append(turns, turn{at: row.At})
		}
		turns[i].rows = append(turns[i].rows, row)
	}
	slices.SortStableFunc(turns, func(a, b turn) int { return cmp.Compare(a.at, b.at) })
	// What Claude Code reports with a turn is all it used since it last reported.
	from, first := int64(math.MinInt64), true
	for _, turn := range turns {
		var known []logs.Row
		for _, row := range s.messages {
			if (first || row.At > from) && row.At <= turn.at {
				known = append(known, row)
			}
		}
		// The messages count for one account, and so does what is missing beside them.
		agentID := turn.rows[0].AgentID
		if len(s.messages) > 0 {
			agentID = s.messages[0].AgentID
		}
		add(beyond(modelsOf(turn.rows), modelsOf(known)), known, logs.Row{
			Key:       gapPrefix + "turn:" + s.id + ":" + strconv.FormatInt(turn.at, 10),
			AgentID:   agentID,
			SessionID: sessionID,
			Project:   turn.rows[0].Project,
			At:        turn.at,
		})
		from, first = turn.at, false
	}

	totals := slices.Clone(s.totals)
	slices.SortStableFunc(totals, func(a, b logs.RunningTotal) int { return cmp.Compare(a.Seq, b.Seq) })
	var previous *logs.RunningTotal
	var previousModels []modelParts
	for i := range totals {
		total := &totals[i]
		models := make([]modelParts, len(total.Models))
		for j := range total.Models {
			models[j] = modelParts{total.Models[j].Model, partsOf(&total.Models[j])}
		}
		before := previous
		used, follows := models, true
		if before != nil {
			used, follows = since(models, previousModels)
			// Claude Code also writes the last total again, as when it takes a session up; what came
			// between the two is in neither, so the span goes on.
			if follows && !slices.ContainsFunc(used, func(m modelParts) bool { return m.parts != parts{} }) {
				continue
			}
		}
		previous, previousModels = total, models
		if !follows || total.Base || (before == nil && s.shared) {
			continue
		}
		start, end := math.Inf(-1), math.Inf(1)
		if before != nil {
			start = math.Inf(1)
			if before.Until != nil {
				start = float64(*before.Until)
			}
		} else if total.Start != nil {
			start = *total.Start
		}
		if total.Until != nil {
			end = float64(*total.Until)
		}
		var known []logs.Row
		for _, list := range [][]logs.Row{s.messages, gaps} {
			for _, row := range list {
				if float64(row.At) >= start && float64(row.At) < end {
					known = append(known, row)
				}
			}
		}
		add(beyond(used, modelsOf(known)), known, logs.Row{
			Key:       gapPrefix + "total:" + s.id + ":" + strconv.FormatInt(total.Seq, 10),
			AgentID:   s.agentID,
			SessionID: sessionID,
			Project:   s.project,
			At:        total.At,
		})
	}
	return gaps
}

// isUnknownGap tells whether a gap holds a gateway's guess rather than requests no message is
// written for, such as permission checks. baseline is 0 when the session gives none.
func isUnknownGap(tokens parts, unknownInSpan bool, baseline int64) bool {
	if tokens[output] == 0 {
		if tokens[input] >= guess.NoOutputInput {
			return true
		}
		if unknownInSpan && (tokens[input] > 0 || tokens[cacheRead] > 0) {
			return true
		}
	}
	return unknownInSpan && baseline > 0 && tokens[input] >= guess.SpikeInput &&
		tokens[input] > baseline*2 && tokens[cacheRead] == 0 && tokens[cacheWrite] == 0
}
