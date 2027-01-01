package terminal

import "bytes"

// lineSearch is how far into a cut replay a line's start is looked for, so it does not open in the
// middle of a sequence.
const lineSearch = 4096

// replay is the last output of a terminal, to fill a screen after a reload.
type replay struct {
	kept []byte
	// next is where the oldest byte is once the buffer is full and written round.
	next   int
	full   bool
	before byte // The one dropped last.
}

func (r *replay) add(data []byte) {
	if !r.full && len(r.kept)+len(data) <= replayBytes {
		r.kept = append(r.kept, data...)
		return
	}
	if !r.full {
		round := make([]byte, replayBytes)
		have := copy(round, r.kept)
		data = data[copy(round[have:], data):]
		r.kept, r.next, r.full = round, 0, true
	}
	if len(data) >= replayBytes {
		if extra := len(data) - replayBytes; extra > 0 {
			r.before = data[extra-1]
		} else {
			r.before = r.kept[(r.next+replayBytes-1)%replayBytes]
		}
		copy(r.kept, data[len(data)-replayBytes:])
		r.next = 0
		return
	}
	if len(data) == 0 {
		return
	}
	r.before = r.kept[(r.next+len(data)-1)%replayBytes]
	n := copy(r.kept[r.next:], data)
	copy(r.kept, data[n:])
	r.next = (r.next + len(data)) % replayBytes
}

// clone is a second replay that goes its own way from now on.
func (r *replay) clone() *replay {
	other := *r
	other.kept = bytes.Clone(r.kept)
	return &other
}

// text is the output kept, from the start of a line where one is near.
func (r *replay) text() []byte {
	if !r.full {
		return bytes.Clone(r.kept)
	}
	out := make([]byte, 0, replayBytes)
	out = append(append(out, r.kept[r.next:]...), r.kept[:r.next]...)
	cut := 0
	for cut < len(out) && out[cut]&0xc0 == 0x80 {
		cut++
	}
	startsLine := cut == 0 && r.before == '\n'
	out = out[cut:]
	if startsLine {
		return out
	}
	// The search is in characters, as the app's is.
	chars := 0
	for i, c := range out {
		if c == '\n' {
			return out[i+1:]
		}
		if c&0xc0 != 0x80 {
			chars++
		}
		if c >= 0xf0 {
			chars++
		}
		if chars >= lineSearch {
			break
		}
	}
	return out
}
