package js

import (
	"encoding/binary"
	"encoding/json/jsontext"
	"math/bits"
	"unicode/utf8"
)

// The values here are long texts that are read again for each level they are looked into, so they are
// gone through eight bytes at a time, which the standard library does one by one.

// deepest is how far values may lie in each other, as in the standard library.
const deepest = 10_000

// eachByte holds one bit of every byte of a word.
const eachByte = 0x0101010101010101

// endOfString is where the string ends whose first quote is at `at`, or -1 when it has no end or is
// not written as JSON wants.
func endOfString(text []byte, at int) int {
	i := at + 1
	for {
		for i+8 <= len(text) {
			word := binary.LittleEndian.Uint64(text[i:])
			quote, slash := word^eachByte*'"', word^eachByte*'\\'
			// The high bit of the first byte that is a quote, a backslash or below a space.
			found := ((word-eachByte*0x20)&^word | (quote-eachByte)&^quote | (slash-eachByte)&^slash) & (eachByte << 7)
			if found != 0 {
				i += bits.TrailingZeros64(found) >> 3
				break
			}
			i += 8
		}
		if i >= len(text) {
			return -1
		}
		switch c := text[i]; {
		case c == '"':
			return i + 1
		case c == '\\':
			if i++; i >= len(text) {
				return -1
			}
			switch text[i] {
			case '"', '\\', '/', 'b', 'f', 'n', 'r', 't':
			case 'u':
				if i+4 >= len(text) {
					return -1
				}
				for range 4 {
					i++
					if c := text[i]; (c < '0' || c > '9') && (c|0x20 < 'a' || c|0x20 > 'f') {
						return -1
					}
				}
			default:
				return -1
			}
		case c < ' ':
			return -1
		}
		i++
	}
}

func endOfNumber(text []byte, at int) int {
	digits := func() bool {
		from := at
		for at < len(text) && text[at] >= '0' && text[at] <= '9' {
			at++
		}
		return at > from
	}
	if text[at] == '-' {
		at++
	}
	if at < len(text) && text[at] == '0' {
		at++
	} else if !digits() {
		return -1
	}
	if at < len(text) && text[at] == '.' {
		if at++; !digits() {
			return -1
		}
	}
	if at < len(text) && text[at]|0x20 == 'e' {
		if at++; at < len(text) && (text[at] == '+' || text[at] == '-') {
			at++
		}
		if !digits() {
			return -1
		}
	}
	return at
}

// afterSpace is where the next thing begins that is no space.
func afterSpace(text []byte, at int) int {
	for at < len(text) && (text[at] == ' ' || text[at] == '\n' || text[at] == '\r' || text[at] == '\t') {
		at++
	}
	return at
}

// reader goes through a text and notes whether a member of one of these names is anywhere in it.
type reader struct {
	text  []byte
	names []string
	met   bool
}

// endOf is where the value ends that begins at `at`, or -1 when there is no valid one.
func (r *reader) endOf(at, depth int) int {
	if at >= len(r.text) {
		return -1
	}
	switch c := r.text[at]; c {
	case '"':
		return endOfString(r.text, at)
	case '{', '[':
		return r.eachPart(at, depth, nil)
	case 't':
		return r.endOfWord(at, "true")
	case 'f':
		return r.endOfWord(at, "false")
	case 'n':
		return r.endOfWord(at, "null")
	default:
		if c == '-' || c >= '0' && c <= '9' {
			return endOfNumber(r.text, at)
		}
		return -1
	}
}

func (r *reader) endOfWord(at int, word string) int {
	if len(r.text)-at < len(word) || string(r.text[at:at+len(word)]) != word {
		return -1
	}
	return at + len(word)
}

// eachPart calls `part`, if there is one, with every item of the array or every value of the object
// that begins at `at`, and its name as it is written. It returns as endOf does.
func (r *reader) eachPart(at, depth int, part func(name, value []byte)) int {
	if depth >= deepest {
		return -1
	}
	text := r.text
	object := text[at] == '{'
	last := text[at] + 2 // ] and } lie two after the bracket they close.
	at = afterSpace(text, at+1)
	if at < len(text) && text[at] == last {
		return at + 1
	}
	for {
		var name []byte
		if object {
			if at >= len(text) || text[at] != '"' {
				return -1
			}
			end := endOfString(text, at)
			if end < 0 {
				return -1
			}
			name = text[at:end]
			for _, noted := range r.names {
				r.met = r.met || string(name[1:len(name)-1]) == noted
			}
			if at = afterSpace(text, end); at >= len(text) || text[at] != ':' {
				return -1
			}
			at = afterSpace(text, at+1)
		}
		end := r.endOf(at, depth+1)
		if end < 0 {
			return -1
		}
		if part != nil {
			part(name, text[at:end:end])
		}
		if at = afterSpace(text, end); at >= len(text) {
			return -1
		}
		switch text[at] {
		case last:
			return at + 1
		case ',':
			at = afterSpace(text, at+1)
		default:
			return -1
		}
	}
}

// parts calls `part` with what the whole value holds; false when it is none that begins with `open`.
func (r *reader) parts(open byte, part func(name, value []byte)) bool {
	at := afterSpace(r.text, 0)
	if at >= len(r.text) || r.text[at] != open {
		return false
	}
	end := r.eachPart(at, 0, part)
	return end >= 0 && afterSpace(r.text, end) == len(r.text)
}

// unquoted is the text of a string that is written as JSON wants.
func unquoted(raw []byte) string {
	inner := raw[1 : len(raw)-1]
	plain := true
	for _, c := range inner {
		if c == '\\' {
			plain = false
			break
		}
	}
	if plain && utf8.Valid(inner) {
		return string(inner)
	}
	text, _ := jsontext.AppendUnquote(nil, raw) // It fails for half a character, which it replaces.
	return string(text)
}
