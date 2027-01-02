package js

import (
	"encoding/json/jsontext"
	"math"
	"strconv"
	"strings"
)

// ParseNumber is Number(text) where that is finite, so an empty text is 0 and a hexadecimal one
// is read; ok is false for any other.
func ParseNumber(text string) (n float64, ok bool) {
	text = Trim(text)
	if text == "" {
		return 0, true
	}
	if len(text) > 2 && text[0] == '0' {
		if base := map[byte]int{'x': 16, 'o': 8, 'b': 2}[text[1]|0x20]; base != 0 {
			whole, err := strconv.ParseUint(text[2:], base, 64)
			return float64(whole), err == nil
		}
	}
	// Go also reads names, underscores and hexadecimal fractions.
	if strings.Trim(text, "0123456789+-.eE") != "" {
		return 0, false
	}
	n, err := strconv.ParseFloat(text, 64)
	return n, err == nil
}

// FormatNumber is String(n).
func FormatNumber(n float64) string {
	return jsontext.Float(n + 0).String() // The sum turns -0 into 0.
}

// Int64 is a number without its fraction, or the nearest int64 to one out of range.
func Int64(n float64) int64 {
	switch {
	case n >= 1<<63:
		return math.MaxInt64
	case n <= -1<<63:
		return math.MinInt64
	}
	return int64(n)
}

// FormatInt writes a whole number as JavaScript does, which keeps no more digits than tell it from
// the next one: past MaxSafe the last ones are zeros.
func FormatInt(n int64) string {
	if n >= -MaxSafe && n <= MaxSafe {
		return strconv.FormatInt(n, 10)
	}
	return strconv.FormatFloat(float64(n), 'f', -1, 64)
}

// most is where a number is cut, so that several of them still add up in an int64.
const most = 1 << 60

// Whole is a number without its fraction, as Math.trunc gives it. One past 2^60 is cut there.
func Whole(n float64) int64 { return int64(max(-most, min(n, most))) }
