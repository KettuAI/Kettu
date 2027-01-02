package pty

import "unicode/utf8"

// whole makes a piece of output valid UTF-8, as the app would read it, and gives back the bytes of
// a character that is still to come.
func whole(p []byte) (text, rest []byte) {
	cut := len(p)
	for back := 1; back <= 3 && back <= len(p); back++ {
		c := p[len(p)-back]
		if c < 0x80 {
			break
		}
		if c >= 0xc0 {
			if !utf8.FullRune(p[len(p)-back:]) {
				cut = len(p) - back
			}
			break
		}
	}
	text, rest = p[:cut], p[cut:]
	if utf8.Valid(text) {
		return text, rest
	}
	return repaired(text), rest
}

// repaired puts one replacement character in place of each broken sequence, however many bytes of
// it are there, as the app's own decoder does.
func repaired(p []byte) []byte {
	out := make([]byte, 0, len(p)+16)
	for len(p) > 0 {
		r, size := utf8.DecodeRune(p)
		if r != utf8.RuneError || size > 1 {
			out = append(out, p[:size]...)
			p = p[size:]
			continue
		}
		out = append(out, "\uFFFD"...)
		p = p[brokenLen(p):]
	}
	return out
}

func brokenLen(p []byte) int {
	low, high, need := byte(0x80), byte(0xbf), 0
	switch c := p[0]; {
	case c >= 0xc2 && c <= 0xdf:
		need = 1
	case c >= 0xe0 && c <= 0xef:
		need = 2
		if c == 0xe0 {
			low = 0xa0
		} else if c == 0xed {
			high = 0x9f
		}
	case c >= 0xf0 && c <= 0xf4:
		need = 3
		if c == 0xf0 {
			low = 0x90
		} else if c == 0xf4 {
			high = 0x8f
		}
	}
	n := 1
	for n <= need && n < len(p) && p[n] >= low && p[n] <= high {
		n++
		low, high = 0x80, 0xbf
	}
	return n
}
