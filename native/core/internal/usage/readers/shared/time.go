package shared

import (
	"math"

	"github.com/kettuai/kettu/native/core/internal/js"
)

// Time is a time an agent logs as a number, of seconds or of milliseconds, in ms since the epoch;
// isTime is false without a number, as `ok` tells, and for one that is not above zero.
func Time(value float64, ok bool) (ms int64, isTime bool) {
	if !ok || value <= 0 || math.IsInf(value, 0) {
		return 0, false
	}
	if value < 1e12 {
		value *= 1000
	}
	return js.Int64(value), true
}

// TimeOf is a time that a log gives as such a number, or as text.
func TimeOf(value js.Value) (ms int64, ok bool) {
	if number, isNumber := value.Number(); isNumber {
		return Time(number, true)
	}
	return value.Date()
}
