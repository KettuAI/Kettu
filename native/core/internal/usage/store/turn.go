package store

import (
	"cmp"
	"slices"

	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

// TurnModel is one model's part of a turn.
type TurnModel struct {
	Model      string   `json:"model"`
	Input      int64    `json:"input"`
	Output     int64    `json:"output"`
	Reasoning  int64    `json:"reasoning,omitzero"`
	CacheRead  int64    `json:"cacheRead"`
	CacheWrite int64    `json:"cacheWrite"`
	Cost       *float64 `json:"costUsd"`
	unpriced   bool
	listed     bool
}

func (m *TurnModel) total() int64 {
	return m.Input + m.Output + m.Reasoning + m.CacheRead + m.CacheWrite
}

// TurnUsage is what a turn used and cost.
type TurnUsage struct {
	Models []TurnModel `json:"models"`
	Cost   *float64    `json:"costUsd"`
	// Partial tells that a model without a price is missing from the cost.
	Partial bool `json:"partialCost,omitzero"`
	// PricesAsOf is the date of the price list, where it was used.
	PricesAsOf string `json:"pricesAsOf,omitzero"`
}

// turnUsage puts a turn's rows together, with one entry per model and its cost; nil when nothing
// was used.
func turnUsage(rows []logs.Row) *TurnUsage {
	var models []TurnModel
	for i := range rows {
		row := &rows[i]
		if row.Total() <= 0 {
			continue
		}
		cost, listed := logs.Estimate(row)
		next := TurnModel{
			logs.CanonicalModel(row.Model), row.Input, row.Output, row.ReasoningOr0(), row.CacheRead,
			row.CacheWrite, cost, cost == nil, listed,
		}
		at := slices.IndexFunc(models, func(m TurnModel) bool { return m.Model == next.Model })
		if at < 0 {
			models = append(models, next)
			continue
		}
		known := &models[at]
		known.Input += next.Input
		known.Output += next.Output
		known.Reasoning += next.Reasoning
		known.CacheRead += next.CacheRead
		known.CacheWrite += next.CacheWrite
		known.Cost = addCost(known.Cost, cost)
		known.unpriced = known.unpriced || next.unpriced
		known.listed = known.listed || listed
	}
	if len(models) == 0 {
		return nil
	}
	usage := &TurnUsage{Models: models}
	unpriced := false
	for i := range models {
		usage.Cost = addCost(usage.Cost, models[i].Cost)
		unpriced = unpriced || models[i].unpriced
		if models[i].Cost != nil && models[i].listed {
			usage.PricesAsOf = logs.Prices().AsOf
		}
	}
	usage.Partial = usage.Cost != nil && unpriced
	costOf := func(m *TurnModel) float64 {
		if m.Cost == nil {
			return -1
		}
		return *m.Cost
	}
	// The dearest first, then the one with the most tokens.
	slices.SortStableFunc(models, func(a, b TurnModel) int {
		return cmp.Or(cmp.Compare(costOf(&b), costOf(&a)), cmp.Compare(b.total(), a.total()),
			cmp.Compare(a.Model, b.Model))
	})
	return usage
}

func addCost(sum, more *float64) *float64 {
	if more == nil {
		return sum
	}
	if sum == nil {
		return new(*more)
	}
	return new(*sum + *more)
}
