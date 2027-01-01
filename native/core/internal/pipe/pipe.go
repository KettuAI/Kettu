// Package pipe carries the messages between the app and this program: one JSON object per line on
// the standard streams, each naming the service it belongs to. No port is opened.
package pipe

import (
	"bufio"
	"encoding/json/v2"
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

// Writer sends messages to the app, one at a time.
type Writer struct {
	mu  sync.Mutex
	out *bufio.Writer
}

// NewWriter writes messages to `out`.
func NewWriter(out io.Writer) *Writer { return &Writer{out: bufio.NewWriterSize(out, 64<<10)} }

// Send writes one message. The app is gone when that fails, and its stream then ends the program.
func (w *Writer) Send(message any) {
	line, err := json.Marshal(message, js.Lenient)
	if err != nil {
		fmt.Fprintln(os.Stderr, "a message has no JSON form:", err)
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.out.Write(line)
	w.out.WriteByte('\n')
	w.out.Flush()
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
