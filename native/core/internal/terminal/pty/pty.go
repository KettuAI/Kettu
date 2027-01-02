// Package pty runs programs at pseudo-terminals, and reads the system's process table to tell what
// runs in them.
package pty

import (
	"os"
	"sync"
	"time"

	"github.com/kettuai/kettu/native/core/internal/terminal/queue"
)

const readSize = 16 << 10

// Options is what to start, and where.
type Options struct {
	File string
	Args []string
	Dir  string
	// Env is the whole environment, as NAME=value.
	Env        []string
	Cols, Rows int
}

// Shell is a program running at a pseudo-terminal of its own.
type Shell struct {
	system
	pid  int
	out  *os.File
	keys *queue.Writer

	mu       sync.Mutex
	resumed  *sync.Cond
	paused   bool
	ending   bool
	followed bool
	done     chan struct{} // Closed once the program ended and its terminal with it.
}

func newShell(pid int, keys *queue.Writer, out *os.File, system system) *Shell {
	s := &Shell{system: system, pid: pid, out: out, keys: keys, done: make(chan struct{})}
	s.resumed = sync.NewCond(&s.mu)
	return s
}

// PID is the program's process.
func (s *Shell) PID() int { return s.pid }

// Follow starts passing the output on, whole characters only, and then says how the program ended:
// its exit code, or 128 and the number of the signal that ended it.
func (s *Shell) Follow(output func([]byte), ended func(code int)) {
	s.mu.Lock()
	s.followed = true
	s.mu.Unlock()
	read := make(chan struct{})
	go func() {
		defer close(read)
		s.read(output)
	}()
	go func() {
		code := s.wait(func(limit time.Duration) {
			s.release()
			select { // What the program left running may keep the terminal open.
			case <-read:
			case <-time.After(limit):
			}
		})
		close(s.done)
		ended(code)
	}()
}

func (s *Shell) read(output func([]byte)) {
	buffer := make([]byte, readSize)
	kept := 0
	for {
		s.mu.Lock()
		for s.paused {
			s.resumed.Wait()
		}
		s.mu.Unlock()
		n, err := s.out.Read(buffer[kept:])
		text, rest := whole(buffer[:kept+n])
		if len(text) > 0 {
			output(text)
		}
		kept = copy(buffer, rest)
		if err != nil {
			if kept > 0 {
				output([]byte("\uFFFD"))
			}
			return
		}
	}
}

// Pause stops reading, so that the program waits once the terminal is full.
func (s *Shell) Pause() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.paused = !s.ending
}

// Resume goes on reading.
func (s *Shell) Resume() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.paused = false
	s.resumed.Broadcast()
}

// release reads to the end, whoever would have it wait.
func (s *Shell) release() {
	s.mu.Lock()
	s.ending = true
	s.mu.Unlock()
	s.Resume()
}

// Write passes keys on, and does not wait for the program to read them.
func (s *Shell) Write(keys []byte) { s.keys.Write(keys) }

// Close ends the program with what runs in its terminal, and returns once that is done, or, where
// the system does the rest, asked for.
func (s *Shell) Close() {
	s.mu.Lock()
	followed := s.followed
	s.mu.Unlock()
	if !followed {
		s.Follow(func([]byte) {}, func(int) {})
	}
	s.release()
	s.end(s.pid, s.done)
}

// Process is a row of the system's process table. Windows knows neither groups nor foregrounds.
type Process struct {
	PID, Parent int
	Name        string
	// Group is its process group, and Foreground the one in the foreground of its terminal, 0 for none.
	Group, Foreground int
}
