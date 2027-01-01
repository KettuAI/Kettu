// Package fold reads text the way search does, without case or accents. It gives what
// src/shared/search-fold.ts gives, which folds the words of a query and marks them in the window.
package fold

import (
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"

	"github.com/kettuai/kettu/native/core/internal/js"
)

const (
	medialSigma = 'σ'
	finalSigma  = 'ς'
)

// Folder folds by the rules of one language.
type Folder struct {
	// Dotless is set where a capital I becomes an ı, as in Turkish.
	Dotless bool
}

// Text folds a whole text.
func (f Folder) Text(text string) string {
	from := f.unchanged(text, 0)
	if from == len(text) {
		return text
	}
	out := make([]byte, 0, len(text)+8)
	out = append(out, text[:from]...)
	for at := from; at < len(text); {
		c := text[at]
		if c < utf8.RuneSelf {
			out = f.ascii(out, c)
			at++
			continue
		}
		r, size := utf8.DecodeRuneInString(text[at:])
		switch {
		case r >= 0x4e00 && r <= 0x9fff:
			end := f.unchanged(text, at)
			out = append(out, text[at:end]...)
			at = end
		case isSyllable(r) || isLetter(r):
			out, at = syllables(out, text, at)
		default:
			out = f.other(out, text[at:at+size], r)
			at += size
		}
	}
	return string(out)
}

// unchanged is where the next character may be that folds to another.
func (f Folder) unchanged(text string, at int) int {
	for at < len(text) {
		c := text[at]
		switch {
		case c < utf8.RuneSelf:
			if c >= 'A' && c <= 'Z' {
				return at
			}
			at++
		case c >= 0xe4 && c <= 0xe9 && at+2 < len(text):
			// Three bytes that hold U+4000 to U+9FFF.
			if c == 0xe4 && text[at+1] < 0xb8 {
				return at
			}
			if r, _ := utf8.DecodeRuneInString(text[at:]); r == utf8.RuneError {
				return at
			}
			at += 3
		default:
			return at
		}
	}
	return at
}

func (f Folder) ascii(out []byte, c byte) []byte {
	if c < 'A' || c > 'Z' {
		return append(out, c)
	}
	if c == 'I' && f.Dotless {
		return append(out, "ı"...)
	}
	return append(out, c+('a'-'A'))
}

// other folds a character that is neither ASCII nor Hangul.
func (f Folder) other(out []byte, text string, r rune) []byte {
	if parts := norm.NFD.PropertiesString(text).Decomposition(); parts != nil {
		for len(parts) > 0 {
			part, size := utf8.DecodeRune(parts)
			out = f.lower(out, part)
			parts = parts[size:]
		}
		return out
	}
	return f.lower(out, r)
}

func (f Folder) lower(out []byte, r rune) []byte {
	switch {
	case r < utf8.RuneSelf:
		return f.ascii(out, byte(r))
	case isMark(r):
		return out
	}
	if r = unicode.ToLower(r); r == finalSigma {
		r = medialSigma
	}
	return utf8.AppendRune(out, r)
}

func isMark(r rune) bool { return r >= 0x300 && unicode.Is(unicode.M, r) }

// Hangul syllables stay whole: taken apart into letters, one would match the start of another.
// Text that is written in letters is put together instead.
func isSyllable(r rune) bool { return r >= 0xac00 && r <= 0xd7a3 }
func isLetter(r rune) bool   { return r >= 0x1100 && r <= 0x11ff }

// syllables folds a run of Hangul, in which marks are left out.
func syllables(out []byte, text string, at int) ([]byte, int) {
	start, letters, marks := at, false, false
	for at < len(text) {
		r, size := utf8.DecodeRuneInString(text[at:])
		switch {
		case isSyllable(r):
		case isLetter(r):
			letters = true
		case isMark(r):
			marks = true
		default:
			return appendSyllables(out, text[start:at], letters, marks), at
		}
		at += size
	}
	return appendSyllables(out, text[start:at], letters, marks), at
}

func appendSyllables(out []byte, run string, letters, marks bool) []byte {
	if marks {
		run = strings.Map(func(r rune) rune {
			if isMark(r) {
				return -1
			}
			return r
		}, run)
	}
	if letters {
		return norm.NFC.AppendString(out, run)
	}
	return append(out, run...)
}

// Map folds a text one character at a time and tells for each byte of the result where its
// character starts in the original, with one more for the end.
func (f Folder) Map(text string) (folded string, from []int) {
	out := make([]byte, 0, len(text)+8)
	from = make([]int, 0, len(text)+8)
	// last is the last folded character, held back while a Hangul letter may still join it.
	var last, next []byte
	for at := 0; at < len(text); {
		r, size := utf8.DecodeRuneInString(text[at:])
		if joined, ok := join(last, r); ok {
			last = utf8.AppendRune(last[:0], joined)
			at += size
			continue
		}
		if next = next[:0]; isSyllable(r) {
			next = append(next, text[at:at+size]...)
		} else {
			next = f.other(next, text[at:at+size], r)
		}
		for range next {
			from = append(from, at)
		}
		if len(next) > 0 {
			out = append(out, last...)
			last, next = next, last
		}
		at += size
	}
	return string(append(out, last...)), append(from, len(text))
}

// join is the syllable a Hangul vowel or final consonant completes after what came before.
func join(before []byte, r rune) (rune, bool) {
	if r < 0x1161 || r > 0x11c2 || len(before) == 0 {
		return 0, false
	}
	joined := norm.NFC.Bytes(utf8.AppendRune(append([]byte(nil), before...), r))
	one, size := utf8.DecodeRune(joined)
	return one, size == len(joined) && one <= 0xffff
}

// Word prepares a folded word of a query, which may have been folded elsewhere.
func Word(word string) string { return strings.ReplaceAll(word, "ς", "σ") }

// most is how many times a text is said to hold the words; the window marks no more.
const most = 2000

// Count tells how often a folded text holds any of the words. Places where two overlap count once.
func Count(folded string, words []string) int {
	words = distinct(words)
	next := make([]int, len(words))
	for i, word := range words {
		next[i] = strings.Index(folded, word)
	}
	count, end := 0, -1
	for {
		best := -1
		for i, at := range next {
			if at >= 0 && (best < 0 || at < next[best]) {
				best = i
			}
		}
		if best < 0 {
			return count
		}
		at, stop := next[best], next[best]+len(words[best])
		switch {
		case at < end:
			end = max(end, stop)
		case count >= most:
			return count
		default:
			count++
			end = stop
		}
		next[best] = -1
		if more := strings.Index(folded[stop:], words[best]); more >= 0 {
			next[best] = stop + more
		}
	}
}

func distinct(words []string) []string {
	var list []string
	seen := map[string]bool{}
	for _, word := range words {
		if word != "" && !seen[word] {
			seen[word] = true
			list = append(list, word)
		}
	}
	return list
}

const (
	// lead is how much is shown before the first match, so that it is seen in a row of one line.
	lead = 24
	// span is how much is shown from the match on. Both count UTF-16 units.
	span = 160
)

// Snippet is the part of a text around the first place that holds the word, on one line and with an
// ellipsis where it is cut.
func (f Folder) Snippet(text, word string) string {
	at := 0
	if folded, from := f.Map(text); word != "" {
		if found := strings.Index(folded, word); found >= 0 {
			at = from[found]
		}
	}
	start, end := at, at
	for units := 0; start > 0; {
		r, size := utf8.DecodeLastRuneInString(text[:start])
		if units += width(r); units > lead {
			break
		}
		start -= size
	}
	for units := 0; end < len(text); {
		r, size := utf8.DecodeRuneInString(text[end:])
		if units += width(r); units > span {
			break
		}
		end += size
	}
	var line strings.Builder
	if start > 0 {
		line.WriteString("…")
	}
	line.WriteString(strings.Join(strings.FieldsFunc(text[start:end], js.IsSpace), " "))
	if end < len(text) {
		line.WriteString("…")
	}
	return line.String()
}

func width(r rune) int {
	if r > 0xffff {
		return 2
	}
	return 1
}
