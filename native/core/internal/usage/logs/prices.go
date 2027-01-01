package logs

import (
	_ "embed"
	"encoding/json/v2"
	"math"
	"strings"
	"sync"
)

// Price is one model's prices, in dollars per token.
type Price struct {
	Input      float64 `json:"input"`
	Output     float64 `json:"output"`
	CacheRead  float64 `json:"cacheRead"`
	CacheWrite float64 `json:"cacheWrite"`
	// CacheWrite1h is the hour's cache writes, where the list prices them apart.
	CacheWrite1h *float64 `json:"cacheWrite1h"`
}

// PriceList is LiteLLM's chat models, cut by `tools/usage/update-prices.mjs` and keyed by
// NormalizeModel.
type PriceList struct {
	// AsOf is the date the snapshot was taken.
	AsOf   string           `json:"asOf"`
	Models map[string]Price `json:"models"`
}

//go:embed prices.json
var pricesText []byte

// Prices is the price list the app ships.
var Prices = sync.OnceValue(func() *PriceList {
	var list PriceList
	if err := json.Unmarshal(pricesText, &list); err != nil {
		panic(err) // The list is part of the program.
	}
	return &list
})

// PriceFor finds the public API pricing for a model name: exact, then without provider and tag
// wrappers, with hyphens for dots in versions and the reverse, without trailing effort, thinking,
// routing or date suffixes, and last as a `-preview`. It is nil for a model the list does not have.
func PriceFor(model string) *Price {
	if model == "" {
		return nil
	}
	if price, ok := Prices().Models[model]; ok {
		return &price
	}
	base := NormalizeModel(model)
	if price := lookUp(base); price != nil {
		return price
	}
	for range 4 {
		next := withoutVariant(base)
		if next == base {
			break
		}
		base = next
		if price := lookUp(base); price != nil {
			return price
		}
	}
	return lookUp(base + "-preview")
}

func lookUp(model string) *Price {
	if model == "" {
		return nil
	}
	models := Prices().Models
	if price, ok := models[model]; ok {
		return &price
	}
	for _, change := range []struct{ from, to byte }{{'-', '.'}, {'.', '-'}} {
		if price, ok := models[betweenDigits(model, change.from, change.to)]; ok {
			return &price
		}
	}
	return nil
}

func betweenDigits(text string, from, to byte) string {
	isDigit := func(i int) bool { return text[i] >= '0' && text[i] <= '9' }
	changed := []byte(text)
	for i := 1; i < len(text)-1; i++ {
		if text[i] == from && isDigit(i-1) && isDigit(i+1) {
			changed[i] = to
		}
	}
	return string(changed)
}

// withoutVariant takes off the longest suffix that is an effort, a route, one letter or a date.
func withoutVariant(model string) string {
	if next := withoutLongDate(model); next != model {
		return next
	}
	longest := ""
	for _, suffix := range suffixes {
		if len(suffix) > len(longest) && len(model) > len(suffix) && strings.HasSuffix(model, suffix) {
			if c := model[len(model)-len(suffix)-1]; c == '-' || c == ':' {
				longest = suffix
			}
		}
	}
	if longest != "" {
		return model[:len(model)-len(longest)-1]
	}
	if next := withoutShortDate(model); next != model {
		return next
	}
	if n := len(model) - 2; n >= 0 && model[n] == '-' && model[n+1] >= 'a' && model[n+1] <= 'z' {
		return model[:n]
	}
	return model
}

// Estimate is a row's cost in USD: what its log reported, else by the list prices; nil when the
// model has no price. listed tells that the price list was used.
func Estimate(row *Row) (cost *float64, listed bool) {
	if row.Cost != nil && Cost(*row.Cost, true) != nil {
		return row.Cost, false
	}
	price := PriceFor(row.Model)
	if price == nil {
		return nil, false
	}
	hour := min(max(0, row.CacheWrite1h), max(0, row.CacheWrite))
	hourPrice := price.CacheWrite
	if price.CacheWrite1h != nil {
		hourPrice = *price.CacheWrite1h
	}
	// Each product is rounded by itself: a processor that multiplies and adds in one step would give
	// another last digit than the next one.
	product := func(tokens int64, price float64) float64 { return float64(float64(tokens) * price) }
	sum := product(row.Input, price.Input)
	sum += product(row.Output+row.ReasoningOr0(), price.Output)
	sum += product(row.CacheRead, price.CacheRead)
	sum += product(max(0, row.CacheWrite-hour), price.CacheWrite)
	sum += product(hour, hourPrice)
	if math.IsNaN(sum) || math.IsInf(sum, 0) || sum < 0 {
		return nil, false
	}
	return &sum, true
}
