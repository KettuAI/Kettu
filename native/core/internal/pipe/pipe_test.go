package pipe

import (
	"bytes"
	"encoding/json/v2"
	"errors"
	"io"
	"io/fs"
	"strings"
	"testing"

	"github.com/kettuai/kettu/native/core/internal/js"
)

func TestLongValuesGoOutAsTheyAre(t *testing.T) {
	long := js.Value(`{"text":"` + strings.Repeat("字\\ud83d", 100) + `"}`)
	spaced := js.Value("{\n\"text\":\"" + strings.Repeat("x", 300) + "\"\n}")
	type message struct {
		Name   string     `json:"name"`
		Values []js.Value `json:"values"`
		Last   js.Value   `json:"last"`
	}
	sent := message{"null", []js.Value{long, js.Value(`null`), spaced, long}, long}
	var out bytes.Buffer
	w := NewWriter(&out)
	for range 2 { // What one message leaves is no part of the next.
		out.Reset()
		if err := w.Send(sent); err != nil {
			t.Fatal(err)
		}
		if lines := bytes.Count(out.Bytes(), []byte("\n")); lines != 1 || !bytes.HasSuffix(out.Bytes(), []byte("\n")) {
			t.Fatalf("%d lines", lines)
		}
		var read message
		if err := json.Unmarshal(out.Bytes(), &read, js.Lenient); err != nil {
			t.Fatal(err)
		}
		if read.Name != "null" || len(read.Values) != 4 || !bytes.Equal(read.Values[0], long) ||
			!read.Values[1].IsNull() || !bytes.Equal(read.Values[3], long) || !bytes.Equal(read.Last, long) {
			t.Fatalf("read %v", read)
		}
		if text, _ := read.Values[2].Object()["text"].String(); len(text) != 300 {
			t.Fatalf("the value with line breaks is %q", text)
		}
	}
}

func TestAMessageWithoutAFormIsRefused(t *testing.T) {
	var out bytes.Buffer
	w := NewWriter(&out)
	long := js.Value(`"` + strings.Repeat("x", 300) + `"`)
	if err := w.Send([]js.Value{long, js.Value(`{"cut`)}); err == nil || out.Len() > 0 {
		t.Fatalf("%v, %q", err, out.String())
	}
	if err := w.Send(1); err != nil || out.String() != "1\n" {
		t.Fatalf("%v, %q", err, out.String())
	}
}

// full takes a part of what is written and then, each other time, nothing.
type full struct {
	bytes.Buffer
	fails error
	times int
}

func (f *full) Write(data []byte) (int, error) {
	f.times++
	if f.times%2 == 0 {
		return 0, &fs.PathError{Op: "write", Path: "stdout", Err: f.fails}
	}
	n, _ := f.Buffer.Write(data[:min(len(data), 3)])
	if n < len(data) {
		return n, &fs.PathError{Op: "write", Path: "stdout", Err: f.fails}
	}
	return n, nil
}

func TestAPipeThatTakesNothingIsAskedAgain(t *testing.T) {
	out := &full{fails: io.ErrUnexpectedEOF}
	if n, err := writeAll(out, []byte("0123456789")); n != 10 || err != nil || out.String() != "0123456789" {
		t.Fatalf("%d, %v, %q", n, err, out.String())
	}
	gone := errors.New("gone")
	out = &full{fails: gone}
	if n, err := writeAll(out, []byte("0123456789")); n != 3 || !errors.Is(err, gone) {
		t.Fatalf("%d, %v", n, err)
	}
}
