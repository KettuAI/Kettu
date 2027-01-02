package shared

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

// Each calls `row` with every row of a query until the scan is cancelled. A whole number past what
// a JavaScript number holds exactly fails the read, as it does where the app reads the database.
func Each(scan *logs.Scan, db *sqlite.DB, query string, row func(v []any), values ...any) error {
	return db.Each(query, func(v []any) error {
		for _, value := range v {
			if n, ok := value.(int64); ok && (n > js.MaxSafe || n < -js.MaxSafe) {
				return fmt.Errorf("%d is too large to be a count or a time", n)
			}
		}
		row(v)
		return scan.Err()
	}, values...)
}

// Columns are the names of a table's columns. It is empty for a table that is not there.
type Columns map[string]bool

// ColumnsOf lists a table's columns, which differ between an agent's versions.
func ColumnsOf(db *sqlite.DB, table string) (Columns, error) {
	columns := Columns{}
	err := db.Each("PRAGMA table_info("+table+")", func(v []any) error {
		if name, ok := v[1].(string); ok {
			columns[name] = true
		}
		return nil
	})
	return columns, err
}

// Of selects a column of the table known as `alias`, or NULL when it has none of this name. The
// plus takes off the declared type, by which the driver would turn text into a time.
func (c Columns) Of(alias, name string) string {
	if !c[name] {
		return "NULL"
	}
	return "+" + alias + "." + name
}

// Text is a column's text without the space around it, or nil when nothing is left.
func Text(value any) *string {
	if text, ok := value.(string); ok {
		if text = js.Trim(text); text != "" {
			return &text
		}
	}
	return nil
}

// Number is a column's number; ok is false for text, NULL and infinity.
func Number(value any) (n float64, ok bool) {
	switch v := value.(type) {
	case int64:
		return float64(v), true
	case float64:
		return v, !math.IsInf(v, 0)
	}
	return 0, false
}

// NumberIn is a column's number, also one kept as text.
func NumberIn(value any) (n float64, ok bool) {
	if text, isText := value.(string); isText {
		if js.Trim(text) == "" {
			return 0, false
		}
		return js.ParseNumber(text)
	}
	return Number(value)
}

// Count is a token count: the whole part of a number above zero, or 0.
func Count(n float64, ok bool) int64 {
	if !ok || n <= 0 {
		return 0
	}
	return js.Whole(n)
}

var plainNumber = regexp.MustCompile(`^\d+(?:\.\d+)?$`)

// PlainNumber reads text that is only digits, with a fraction or without.
func PlainNumber(text string) (n float64, ok bool) {
	if !plainNumber.MatchString(text) {
		return 0, false
	}
	return js.ParseNumber(text)
}

// Written is a column as JavaScript puts it in a string: NULL is empty, and a blob is its bytes with
// commas between them.
func Written(value any) string {
	switch v := value.(type) {
	case string:
		return v
	case int64:
		return js.FormatNumber(float64(v))
	case float64:
		return js.FormatNumber(v)
	case []byte:
		bytes := make([]string, len(v))
		for i, b := range v {
			bytes[i] = strconv.Itoa(int(b))
		}
		return strings.Join(bytes, ",")
	}
	return ""
}
