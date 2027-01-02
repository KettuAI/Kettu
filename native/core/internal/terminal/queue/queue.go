// Package queue writes in the background, in order, so that nobody waits for a slow reader.
package queue

import (
	"io"
	"sync"
)

// mostKept is the largest buffer that is used again.
const mostKept = 64 << 10

// Writer passes on what it is given. No goroutine is left while there is nothing to write.
type Writer struct {
	to    io.Writer
	ended func()

	mu      sync.Mutex
	waiting []byte
	spare   []byte
	writing bool
	closed  bool
}

// New writes to `to`. It calls `ended` once it was closed and wrote the rest, or nobody reads any
// more.
func New(to io.Writer, ended func()) *Writer { return &Writer{to: to, ended: ended} }

// Write takes the parts of one message, all of them or, once closed, none.
func (w *Writer) Write(parts ...[]byte) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return
	}
	for _, part := range parts {
		w.waiting = append(w.waiting, part...)
	}
	w.start()
}

// Close takes nothing more. What waits is still written.
func (w *Writer) Close() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.closed {
		w.closed = true
		w.start()
	}
}

func (w *Writer) start() {
	if !w.writing {
		w.writing = true
		go w.run()
	}
}

func (w *Writer) run() {
	for {
		w.mu.Lock()
		now := w.waiting
		if len(now) == 0 {
			w.writing = false
			closed := w.closed
			w.mu.Unlock()
			if closed {
				w.ended()
			}
			return
		}
		w.waiting, w.spare = w.spare[:0], nil
		w.mu.Unlock()
		_, err := w.to.Write(now)
		w.mu.Lock()
		if err != nil { // Nobody reads any more.
			w.waiting, w.closed = nil, true
		} else if cap(now) <= mostKept {
			w.spare = now
		}
		w.mu.Unlock()
	}
}
