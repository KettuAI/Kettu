// Package pipe carries the messages between the app and this program: one JSON object per line on
// the standard streams, each naming the service it belongs to. No port is opened.
package pipe

import (
	"bufio"
	"bytes"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"

	"github.com/kettuai/kettu/native/core/internal/js"
)

// Request is a message from the app. Its body is read by the service, which knows its fields.
type Request struct {
	Service string `json:"service"`
	ID      int64  `json:"id"`
	Op      string `json:"op"`
	Body    []byte `json:"-"`
}

// Read reads the fields of a request into `body`.
func (r *Request) Read(body any) error { return json.Unmarshal(r.Body, body, js.Lenient) }

// asItIs is how long a value is at least that goes out without being checked once more.
const asItIs = 256

// Writer sends messages to the app, one at a time.
type Writer struct {
	mu      sync.Mutex
	out     *bufio.Writer
	options json.Options
	// left holds the long values of the message that is written, each with where it belongs: behind a
	// null that stands for it.
	left []place
}

type place struct {
	after int64
	value js.Value
}

const stand = "null"

// NewWriter writes messages to `out`.
func NewWriter(out io.Writer) *Writer {
	w := &Writer{out: bufio.NewWriterSize(out, 64<<10)}
	long := json.MarshalToFunc(func(e *jsontext.Encoder, value js.Value) error {
		if len(value) < asItIs || bytes.IndexByte(value, '\n') >= 0 {
			return errors.ErrUnsupported // As the value writes itself, without line breaks.
		}
		if err := e.WriteToken(jsontext.Null); err != nil {
			return err
		}
		w.left = append(w.left, place{e.OutputOffset(), value})
		return nil
	})
	w.options = json.JoinOptions(js.Lenient, json.WithMarshalers(long))
	return w
}

// Send writes one message, and fails for one that has no JSON form.
func (w *Writer) Send(message any) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	line, err := json.Marshal(message, w.options)
	if err != nil {
		fmt.Fprintln(os.Stderr, "a message has no JSON form:", err)
	} else {
		from := int64(0)
		for _, long := range w.left {
			w.out.Write(line[from : long.after-int64(len(stand))])
			w.out.Write(long.value)
			from = long.after
		}
		w.out.Write(line[from:])
		w.out.WriteByte('\n')
		w.out.Flush()
	}
	clear(w.left)
	w.left = w.left[:0]
	return err
}

// Serve calls `handle` with each request in turn until the stream ends, which it does when the app
// quits, however it does.
func Serve(in io.Reader, handle func(*Request)) error {
	lines := bufio.NewReaderSize(in, 64<<10)
	for {
		line, err := lines.ReadBytes('\n')
		if err == io.EOF {
			return nil // A line without its end is a message cut off.
		}
		if err != nil {
			return err
		}
		request := &Request{Body: line}
		if err := json.Unmarshal(line, request, js.Lenient); err != nil {
			return fmt.Errorf("a request cannot be read: %w", err)
		}
		handle(request)
	}
}
