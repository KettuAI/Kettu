// Package js reads JSON the way the agents that wrote it mean it: object members keep the last of
// two equal names, integers may be written as 1.0 or 1e3, and text is trimmed, lower-cased and
// compared by JavaScript's rules.
package js

import (
	"bytes"
	"cmp"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

// MaxSafe is the largest integer a JavaScript number holds exactly.
const MaxSafe = 1<<53 - 1

// Lenient accepts what JSON.parse does: names given twice and text that is not valid UTF-8. A Value is
// written as it was read, also half a character like `\ud83d`.
var Lenient = json.JoinOptions(jsontext.AllowDuplicateNames(true), jsontext.AllowInvalidUTF8(true), jsontext.PreserveRawStrings(true))

// Value is one JSON value, still in its written form. The zero Value stands for a missing one.
type Value []byte

// Object is a JSON object whose values are read only when asked for. A nil Object has no members.
type Object map[string]Value

// Member is one name and value of an object.
type Member struct {
	Name  string
	Value Value
}

// Parse checks that text is one whole JSON value.
func Parse(text []byte) (Value, error) {
	v := bytes.Trim(text, " \t\r\n") // JSON allows no other space.
	if len(v) == 0 {
		return nil, errors.New("unexpected end of JSON input")
	}
	if (&reader{text: v}).endOf(0, 0) != len(v) {
		return nil, errors.New("invalid JSON")
	}
	return v, nil
}

// ParseObject reads a whole JSON text that holds an object; nil when it is none. The text may be
// written over afterwards.
func ParseObject(text []byte) Object {
	if Value(text).first() != '{' {
		return nil
	}
	return Value(bytes.Clone(text)).Object()
}

func (v Value) first() byte {
	for _, c := range v {
		switch c {
		case ' ', '\t', '\n', '\r':
		default:
			return c
		}
	}
	return 0
}

// Exists tells a value that is there, even as null, from one that is missing.
func (v Value) Exists() bool { return len(v) > 0 }

// IsNull tells whether the value is missing or null.
func (v Value) IsNull() bool { c := v.first(); return c == 0 || c == 'n' }

func (v Value) IsObject() bool { return v.first() == '{' }
func (v Value) IsArray() bool  { return v.first() == '[' }
func (v Value) IsString() bool { return v.first() == '"' }
func (v Value) IsTrue() bool   { return v.first() == 't' }
func (v Value) IsBool() bool   { c := v.first(); return c == 't' || c == 'f' }

func (v Value) IsNumber() bool {
	c := v.first()
	return c == '-' || (c >= '0' && c <= '9')
}

// Object is the value's members, or nil when it is no object. They share the value's bytes.
func (v Value) Object() Object {
	o := Object{}
	if !(&reader{text: v}).parts('{', func(name, value []byte) { o[unquoted(name)] = value }) {
		return nil
	}
	return o
}

// UnmarshalJSONFrom keeps the value as it is written.
func (v *Value) UnmarshalJSONFrom(d *jsontext.Decoder) error {
	raw, err := d.ReadValue()
	*v = append((*v)[:0:0], raw...)
	return err
}

// MarshalJSONTo writes the value back; a missing one is null.
func (v Value) MarshalJSONTo(e *jsontext.Encoder) error {
	if len(v) == 0 {
		return e.WriteToken(jsontext.Null)
	}
	return e.WriteValue(jsontext.Value(v))
}

// Array is the value's items, or nil when it is no array. They share the value's bytes.
func (v Value) Array() []Value {
	items := []Value{}
	if !(&reader{text: v}).parts('[', func(_, value []byte) { items = append(items, value) }) {
		return nil
	}
	return items
}

// Members lists an object in JavaScript's order: names that are array indexes first and
// ascending, then the others as they were first written. They share the value's bytes.
func (v Value) Members() []Member {
	members, _, _ := v.Noting()
	return members
}

// Noting lists an object's members as Members does, and tells whether a member of one of these names
// is anywhere in it; ok is false for any other value.
func (v Value) Noting(names ...string) (members []Member, met, ok bool) {
	r := reader{text: v, names: names}
	if !r.parts('{', func(written, value []byte) {
		name := unquoted(written)
		for i := range members {
			if members[i].Name == name {
				members[i].Value = value
				return
			}
		}
		members = append(members, Member{name, value})
	}) {
		return nil, false, false
	}
	slices.SortStableFunc(members, func(a, b Member) int {
		x, isX := index(a.Name)
		y, isY := index(b.Name)
		switch {
		case isX && isY:
			return int(x) - int(y)
		case isX:
			return -1
		case isY:
			return 1
		}
		return 0
	})
	return members, r.met, true
}

func index(name string) (uint32, bool) {
	n, err := strconv.ParseUint(name, 10, 32)
	if err != nil || n == math.MaxUint32 || strconv.FormatUint(n, 10) != name {
		return 0, false
	}
	return uint32(n), true
}

// String is a string's text; ok is false for any other value.
func (v Value) String() (text string, ok bool) {
	if v.first() != '"' {
		return "", false
	}
	raw := bytes.TrimSpace(v)
	if bytes.IndexByte(raw, '\\') < 0 && utf8.Valid(raw) {
		return string(raw[1 : len(raw)-1]), true
	}
	if json.Unmarshal(raw, &text, Lenient) != nil {
		return "", false
	}
	return text, true
}

// Size is how many bytes and lines a string's text has, a line break at its end ending the last line;
// ok is false for any other value.
func (v Value) Size() (size, lines int, ok bool) {
	if v.first() != '"' {
		return 0, 0, false
	}
	raw := bytes.TrimSpace(v)
	raw = raw[1 : len(raw)-1]
	if !utf8.Valid(raw) || bytes.Contains(raw, []byte(`\u`)) {
		text, ok := v.String()
		return len(text), linesIn(strings.Count(text, "\n"), strings.HasSuffix(text, "\n"), text == ""), ok
	}
	size = len(raw)
	broken := false // Whether the text ends with a line break.
	for at := 0; ; at += 2 {
		next := bytes.IndexByte(raw[at:], '\\')
		if next < 0 {
			return size, linesIn(lines, broken && at == len(raw), size == 0), true
		}
		at += next
		size--
		if broken = raw[at+1] == 'n'; broken {
			lines++
		}
	}
}

func linesIn(breaks int, broken, empty bool) int {
	if broken || empty {
		return breaks
	}
	return breaks + 1
}

// Text is a string that is not empty, or nil.
func (v Value) Text() *string {
	if s, ok := v.String(); ok && s != "" {
		return &s
	}
	return nil
}

// Trimmed is a string without the space around it, or nil when nothing is left.
func (v Value) Trimmed() *string {
	if s, ok := v.String(); ok {
		if s = Trim(s); s != "" {
			return &s
		}
	}
	return nil
}

// Number is a number's value; ok is false for any other value. One too large is infinite.
func (v Value) Number() (n float64, ok bool) {
	if !v.IsNumber() {
		return 0, false
	}
	n, err := strconv.ParseFloat(string(bytes.TrimSpace(v)), 64)
	if err != nil && !math.IsInf(n, 0) {
		return 0, false
	}
	return n, true
}

// SafeInteger is a whole number a JavaScript number holds exactly, however it is written.
func (v Value) SafeInteger() (int64, bool) {
	n, ok := v.Number()
	if !ok || math.Abs(n) > MaxSafe || n != math.Trunc(n) {
		return 0, false
	}
	return int64(n), true
}

// Count is a token count: a safe integer above zero, or 0 for anything else.
func (v Value) Count() int64 {
	n, ok := v.SafeInteger()
	if !ok || n < 0 {
		return 0
	}
	return n
}

// CountOf is Count for agents that may write a fraction, which `whole` takes off. A number no int64
// holds is 0 too.
func (v Value) CountOf(whole func(float64) float64) int64 {
	n, ok := v.Number()
	if n = whole(n); !ok || n <= 0 || n >= 1<<63 {
		return 0
	}
	return int64(n)
}

// Object is the member's own members, or nil.
func (o Object) Object(name string) Object { return o[name].Object() }

// Has tells whether the object has a member of this name, even a null one.
func (o Object) Has(name string) bool { _, ok := o[name]; return ok }

// First is the first of these members that is there, even as null.
func (o Object) First(names ...string) Value {
	for _, name := range names {
		if v, ok := o[name]; ok {
			return v
		}
	}
	return nil
}

// Or is the first of these members that is there and not null, as `??` picks it.
func (o Object) Or(names ...string) Value {
	for _, name := range names {
		if v := o[name]; !v.IsNull() {
			return v
		}
	}
	return nil
}

// Stringify writes a value as JSON.stringify does, for a state kept between scans.
func Stringify(v any) string {
	b, err := json.Marshal(v, Lenient, json.Deterministic(true))
	if err != nil {
		panic(err) // Only a value that has no JSON form, which is a mistake in the caller.
	}
	return string(b)
}

// Trim takes off the space String.prototype.trim does.
func Trim(s string) string { return strings.TrimFunc(s, IsSpace) }

// IsSpace tells what Trim takes off.
func IsSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

// Compare orders two strings as `<` does, by their UTF-16 units: a character past U+FFFF, which
// takes two of them, comes before those from U+E000 on.
func Compare(a, b string) int {
	for i := range min(len(a), len(b)) {
		x, y := a[i], b[i]
		if x == y {
			continue
		}
		if min(x, y) >= 0xee && (x >= 0xf0) != (y >= 0xf0) {
			return cmp.Compare(y, x)
		}
		return cmp.Compare(x, y)
	}
	return cmp.Compare(len(a), len(b))
}

// Lower is String.prototype.toLowerCase, which follows the full Unicode rules.
func Lower(s string) string {
	for i := range len(s) {
		if s[i] >= 0x80 {
			return lowerUnicode(s)
		}
	}
	return strings.ToLower(s)
}

// Round is Math.round: halves go up.
func Round(n float64) float64 {
	floor := math.Floor(n)
	if n-floor >= 0.5 {
		return floor + 1
	}
	return floor
}
