// Package guess tells the usage a gateway only guessed, or left out, from what a request really used.
package guess

import (
	"cmp"
	"slices"

	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

const (
	// NoOutputInput is the input from which a request without output, or a gap, is a guess.
	NoOutputInput = 10_000
	// SpikeInput is the uncached input from which a request may be a gateway's guess.
	SpikeInput = 20_000
	// spikeCacheRead is the cached start that shows a session was not compacted in between.
	spikeCacheRead = 10_000
	// trailingInput is the uncached input from which the last request may go on with such a run.
	trailingInput = 50_000
)

// Request is what tells a guess from a request's own count.
type Request struct {
	Key                                  string
	Model                                string
	At                                   int64
	Input, Output, CacheRead, CacheWrite int64
	Unknown                              bool
}

// Of takes from a row what tells a guess.
func Of(row *logs.Row) Request {
	return Request{row.Key, row.Model, row.At, row.Input, row.Output, row.CacheRead, row.CacheWrite, row.Unknown}
}

func (u *Request) context() int64 { return u.Input + u.CacheRead + u.CacheWrite }

// Find finds the requests of one session whose usage a gateway only guessed: those whose
// uncached input is far above all of the next request's context while the same cached start lives
// on. `stored` also takes in rows stored without what their message held.
func Find(rows []Request, stored bool) map[string]bool {
	unknown := map[string]bool{}
	byModel := map[string][]*Request{}
	var models []string
	for i := range rows {
		row := &rows[i]
		if row.Unknown {
			unknown[row.Key] = true
		}
		model := logs.CanonicalModel(row.Model)
		if _, ok := byModel[model]; !ok {
			models = append(models, model)
		}
		byModel[model] = append(byModel[model], row)
	}
	for _, model := range models {
		ordered := byModel[model]
		slices.SortStableFunc(ordered, func(a, b *Request) int { return cmp.Compare(a.At, b.At) })
		if stored {
			for _, row := range ordered {
				if row.Output == 0 && row.Input >= NoOutputInput {
					unknown[row.Key] = true
				}
			}
		}

		// The cache read of the latest request before each that is not a guess.
		before := make([]int64, len(ordered))
		var seen int64
		for i, row := range ordered {
			before[i] = seen
			if !unknown[row.Key] {
				seen = row.CacheRead
			}
		}

		// Backwards, which finds runs of any length that end with a normal request.
		var next *Request
		for i, row := range slices.Backward(ordered) {
			if unknown[row.Key] {
				continue
			}
			if next != nil {
				kept := func(cached int64) bool {
					return cached >= spikeCacheRead && float64(next.CacheRead) >= float64(cached)*0.8
				}
				if (kept(row.CacheRead) || kept(before[i])) && row.Input >= SpikeInput &&
					float64(row.Input) > float64(next.context())*1.5 && row.Input > next.Input*4 {
					unknown[row.Key] = true
					continue
				}
			}
			next = row
		}

		// Forwards, which finds one at a session's end that goes on with such a run.
		var normal *Request
		wasUnknown := false
		for _, row := range ordered {
			if unknown[row.Key] {
				wasUnknown = true
				continue
			}
			if wasUnknown && normal != nil && row.Input >= trailingInput &&
				row.Input > normal.context()*2 && row.CacheRead >= spikeCacheRead &&
				float64(row.CacheRead) >= float64(normal.CacheRead)*0.8 &&
				float64(row.CacheRead) <= float64(max(normal.context(), 1))*1.25 {
				unknown[row.Key] = true
				continue
			}
			normal, wasUnknown = row, false
		}
	}
	return unknown
}

// Baseline is the most context a session's known requests had, of this model if it has any.
func Baseline(messages []Request, model string) int64 {
	model = logs.CanonicalModel(model)
	var same, all int64
	for i := range messages {
		message := &messages[i]
		if message.Unknown {
			continue
		}
		context := message.context()
		all = max(all, context)
		if logs.CanonicalModel(message.Model) == model {
			same = max(same, context)
		}
	}
	if same > 0 {
		return same
	}
	return all
}
