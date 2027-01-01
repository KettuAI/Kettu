package agy

import (
	"bytes"
	"math"
	"unicode/utf8"

	"golang.org/x/text/encoding/unicode"

	"github.com/kettuai/kettu/native/core/internal/js"
)

// Usage is what one request to a model used.
type Usage struct {
	// Model is empty when unknown.
	Model                    string
	Input, Output, CacheRead uint64
	// Request is the provider's id of the request, or empty.
	Request string
}

// Counts tells whether the request used anything.
func (u *Usage) Counts() bool { return u.Input > 0 || u.Output > 0 || u.CacheRead > 0 }

// Step is what a conversation's database keeps of one step, beside its content.
type Step struct {
	Index int64
	// Usage is nil until the model is done, and for a step that calls none.
	Usage *Usage
	// Model is the one that was asked, or empty.
	Model string
	// Generation is the index of the step's Generation. Protobuf leaves out a 0, so that one without
	// is 0 too, with HasGeneration false.
	Generation    int64
	HasGeneration bool
	// Origin is the conversation the step was made in, in lower case, or empty.
	Origin string

	created, generated, completed moment
}

// moment is a time in ms, once it is known.
type moment struct {
	ms    int64
	known bool
}

// EndedAt is when the step ended, or began while its end is not known, or else `otherwise`. A time
// too far off for ms is math.MaxInt64.
func (s *Step) EndedAt(otherwise int64) int64 {
	for _, at := range [...]moment{s.generated, s.completed, s.created} {
		if at.known {
			return at.ms
		}
	}
	return otherwise
}

// Generation is what the database keeps of one request to a model, apart from its step. Its names
// are empty when it has none.
type Generation struct {
	Model, Response, Display string
	// ModelEnum is the model's placeholder, where it is noted beside the others.
	ModelEnum string
	Usage     *Usage
}

// IsOf tells whether this is the step's own request: both have the same id, or the same counts when
// one has no id. A CHECKPOINT step may point to the request of the next step.
func (g *Generation) IsOf(step *Step) bool {
	if g == nil || g.Usage == nil || step.Usage == nil {
		return false
	}
	a, b := g.Usage, step.Usage
	if a.Request != "" && b.Request != "" {
		return a.Request == b.Request
	}
	return b.Counts() && a.Input == b.Input && a.Output == b.Output && a.CacheRead == b.CacheRead
}

// The ways a field's value is written. A field's tag is its number times 8 and one of these.
const (
	varintKind = 0
	eightKind  = 1
	lengthKind = 2
	groupKind  = 3
	endKind    = 4
	fourKind   = 5
)

// fields reads a protobuf message field by field. Nothing in it is an error: a value that is cut
// short ends with the message.
type fields struct{ rest []byte }

// next is the tag of the next field; ok is false after the last one.
func (f *fields) next() (tag uint32, ok bool) {
	if len(f.rest) == 0 {
		return 0, false
	}
	return uint32(f.varint()), true
}

func (f *fields) varint() (value uint64) {
	for i, c := range f.rest {
		if i < 10 {
			value |= uint64(c&0x7f) << (7 * i)
		}
		if c < 0x80 {
			f.rest = f.rest[i+1:]
			return value
		}
	}
	f.rest = nil
	return value
}

// part is the content of a field that has a length: a message or a text.
func (f *fields) part() []byte {
	length := uint32(f.varint())
	return f.take(uint64(length))
}

func (f *fields) take(length uint64) []byte {
	n := min(length, uint64(len(f.rest)))
	taken := f.rest[:n]
	f.rest = f.rest[n:]
	return taken
}

func (f *fields) skip(tag uint32) {
	switch tag & 7 {
	case varintKind:
		f.varint()
	case eightKind:
		f.take(8)
	case lengthKind:
		f.part()
	case groupKind:
		for {
			inner, ok := f.next()
			if !ok || inner&7 == endKind {
				return
			}
			f.skip(inner)
		}
	case endKind:
	case fourKind:
		f.take(4)
	default:
		f.rest = nil
	}
}

var byteOrderMark = []byte("\ufeff")

// text decodes a text as the app's TextDecoder does: without a byte order mark, and with a
// replacement for what is not UTF-8.
func text(raw []byte) string {
	if utf8.Valid(raw) {
		return string(bytes.TrimPrefix(raw, byteOrderMark))
	}
	decoded, _ := unicode.UTF8BOM.NewDecoder().Bytes(raw) // It replaces and never fails.
	return string(decoded)
}

func trimmed(raw []byte) string { return js.Trim(text(raw)) }

// DecodeStep reads `steps.metadata` of the step at an index, which the metadata may correct.
func DecodeStep(raw []byte, index int64) *Step {
	step := &Step{Index: index}
	f := fields{raw}
	for {
		tag, ok := f.next()
		if !ok || tag < 1<<3 {
			return step // There is no field 0, so what follows is not a message.
		}
		switch tag {
		case 1<<3 | lengthKind:
			step.created = timestamp(f.part())
		case 7<<3 | lengthKind:
			step.generated = timestamp(f.part())
		case 8<<3 | lengthKind:
			step.completed = timestamp(f.part())
		case 9<<3 | lengthKind:
			step.Usage = usage(f.part())
		case 11<<3 | varintKind:
			step.Model = EnumName(uint32(f.varint()))
		case 20<<3 | lengthKind:
			step.place(f.part())
		default:
			f.skip(tag)
		}
	}
}

// place reads where in which conversation a step is.
func (s *Step) place(raw []byte) {
	f := fields{raw}
	for {
		tag, ok := f.next()
		if !ok {
			return
		}
		switch tag {
		case 2<<3 | varintKind:
			s.Index = int64(uint32(f.varint()))
		case 3<<3 | varintKind:
			s.Generation, s.HasGeneration = int64(uint32(f.varint())), true
		case 4<<3 | lengthKind:
			if origin := js.Lower(trimmed(f.part())); origin != "" {
				s.Origin = origin
			}
		default:
			f.skip(tag)
		}
	}
}

func timestamp(raw []byte) moment {
	var seconds int64
	var nanos int32
	f := fields{raw}
	for {
		tag, ok := f.next()
		if !ok {
			break
		}
		switch tag {
		case 1<<3 | varintKind:
			seconds = int64(f.varint())
		case 2<<3 | varintKind:
			nanos = int32(f.varint())
		default:
			f.skip(tag)
		}
	}
	switch {
	case seconds <= 0:
		return moment{}
	case seconds > math.MaxInt64/1000-3: // The nanoseconds hold up to 3 seconds.
		return moment{math.MaxInt64, true}
	}
	ms := int64(nanos) / 1_000_000
	if nanos%1_000_000 < 0 {
		ms--
	}
	return moment{seconds*1000 + ms, true}
}

func usage(raw []byte) *Usage {
	used := &Usage{}
	f := fields{raw}
	for {
		tag, ok := f.next()
		if !ok {
			return used
		}
		switch tag {
		case 1<<3 | varintKind:
			used.Model = EnumName(uint32(f.varint()))
		case 1<<3 | lengthKind:
			if name := trimmed(f.part()); name != "" {
				used.Model = name
			}
		case 2<<3 | varintKind:
			used.Input = f.varint()
		case 3<<3 | varintKind:
			used.Output = f.varint()
		case 5<<3 | varintKind:
			used.CacheRead = f.varint()
		case 7<<3 | lengthKind, 11<<3 | lengthKind:
			if id := f.part(); used.Request == "" {
				used.Request = trimmed(id)
			}
		default:
			f.skip(tag)
		}
	}
}

// DecodeGeneration reads `gen_metadata.data`, passing over the prompt in it; nil when it holds no
// request.
func DecodeGeneration(raw []byte) *Generation {
	f := fields{raw}
	for {
		tag, ok := f.next()
		if !ok || tag < 1<<3 {
			return nil
		}
		if tag == 1<<3|lengthKind {
			return generation(f.part())
		}
		f.skip(tag)
	}
}

func generation(raw []byte) *Generation {
	g := &Generation{}
	f := fields{raw}
	for {
		tag, ok := f.next()
		if !ok || tag < 1<<3 {
			return g
		}
		switch tag {
		case 3<<3 | varintKind:
			g.Model = EnumName(uint32(f.varint()))
		case 4<<3 | lengthKind:
			g.Usage = usage(f.part())
		case 19<<3 | lengthKind:
			if name := trimmed(f.part()); name != "" {
				g.Response = name
			}
		case 20<<3 | lengthKind:
			if key, value := entry(f.part()); key == "model_enum" {
				g.ModelEnum = value
			}
		case 21<<3 | lengthKind:
			if name := trimmed(f.part()); name != "" {
				g.Display = name
			}
		default:
			f.skip(tag)
		}
	}
}

// entry reads one entry of a map of texts.
func entry(raw []byte) (key, value string) {
	f := fields{raw}
	for {
		tag, ok := f.next()
		if !ok {
			return key, value
		}
		switch tag {
		case 1<<3 | lengthKind:
			key = text(f.part())
		case 2<<3 | lengthKind:
			value = text(f.part())
		default:
			f.skip(tag)
		}
	}
}
