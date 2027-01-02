// Package serve answers the app's requests to the thread database.
package serve

import (
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"sync"
	"time"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/pipe"
	"github.com/kettuai/kettu/native/core/internal/store"
	"github.com/kettuai/kettu/native/core/internal/store/bots"
)

// shrinkAfter is how long after the last request the caches are given back.
const shrinkAfter = 30 * time.Second

// Options is what the service is opened with.
type Options struct {
	store.Options
	// Name is the service's own.
	Name string `json:"-"`
	// Bots is the schema of the Bots' database, which lies beside this one, as Schema is of this.
	Bots []string `json:"botsSchema"`
	// Reader opens the database beside the service that writes, only to read it.
	Reader bool `json:"reader"`
}

type reply struct {
	Service string      `json:"service"`
	Type    string      `json:"type"`
	ID      int64       `json:"id,omitzero"`
	Value   any         `json:"value,omitzero"`
	Status  string      `json:"status,omitzero"`
	Level   string      `json:"level,omitzero"`
	Message string      `json:"message,omitzero"`
	Code    string      `json:"code,omitzero"`
	Data    any         `json:"data,omitzero"`
	Text    *store.Text `json:"text,omitzero"`
}

// Service is one connection to the database and what is asked of it, in turn.
type Service struct {
	out     *pipe.Writer
	options Options
	store   *store.Store  // nil when the database could not be opened.
	bots    *bots.Records // nil beside the service that writes.
	upkeep  *upkeep       // nil beside the service that writes.
	seen    int           // How many recoveries the app was told of.

	requests chan *pipe.Request
	done     sync.WaitGroup
}

// Open starts the service, which first says how the database opened.
func Open(out *pipe.Writer, options Options) *Service {
	s := &Service{out: out, options: options, requests: make(chan *pipe.Request, 1024)}
	s.done.Go(s.run)
	return s
}

// Handle takes a request.
func (s *Service) Handle(request *pipe.Request) { s.requests <- request }

// Close answers what was asked and closes the databases.
func (s *Service) Close() error {
	close(s.requests)
	s.done.Wait()
	if s.upkeep != nil {
		s.upkeep.stop()
	}
	if s.bots != nil {
		s.bots.Close()
	}
	if s.store == nil {
		return nil
	}
	return s.store.Close()
}

func (s *Service) send(message reply) error {
	message.Service = s.options.Name
	return s.out.Send(message)
}

func (s *Service) log(level, format string, values ...any) {
	s.send(reply{Type: "log", Level: level, Message: fmt.Sprintf(format, values...)})
}

func (s *Service) open() {
	opened := store.OpenReader
	if !s.options.Reader {
		opened = store.Open
		s.bots = bots.In(filepath.Dir(s.options.File), s.options.Bots, s.log)
		defer func() { s.upkeep = s.startUpkeep() }()
	}
	var err error
	if s.store, err = opened(s.options.Options, s.log); err != nil {
		s.log("error", "Could not open the thread database: %v", err)
		s.send(reply{Type: "ready", Status: store.StatusUnavailable})
		return
	}
	s.seen = s.store.Recoveries
	s.send(reply{Type: "ready", Status: s.store.Status})
}

func (s *Service) run() {
	s.open()
	idle := time.NewTimer(shrinkAfter)
	var due <-chan time.Time
	if s.upkeep != nil {
		due = s.upkeep.timer.C
	}
	for {
		select {
		case request, more := <-s.requests:
			if !more {
				return
			}
			s.answer(request)
			idle.Reset(shrinkAfter)
		case <-due:
			if len(s.requests) == 0 {
				s.upkeep.step()
			} else {
				s.upkeep.timer.Reset(time.Millisecond) // What was asked comes first.
			}
			s.tellRecovery()
		case <-idle.C:
			s.shrink()
		}
	}
}

func (s *Service) shrink() {
	if s.store != nil {
		s.store.Shrink()
	}
	if s.bots != nil {
		s.bots.Shrink()
	}
}

func (s *Service) answer(request *pipe.Request) {
	value, err := s.ask(request)
	if err == nil {
		if long, ok := value.(store.Listing); ok && !reflect.ValueOf(long).IsNil() {
			store.InParts(long, s.parts(request.ID))
		}
		err = s.send(reply{Type: "result", ID: request.ID, Value: value})
	}
	if err != nil {
		answer := reply{Type: "error", ID: request.ID, Message: err.Error()}
		var known *store.Failure
		if errors.As(err, &known) {
			answer.Code, answer.Data, answer.Text = known.Code, known.State, known.Text
		}
		s.send(answer)
	}
	s.tellRecovery()
	if s.store != nil && request.Op != "write" {
		s.store.MakeRoom()
	}
}

func (s *Service) tellRecovery() {
	if s.store != nil && s.store.Recoveries != s.seen {
		s.seen = s.store.Recoveries
		s.upkeep.recovered()
		s.send(reply{Type: "recovered"})
	}
}

func (s *Service) ask(request *pipe.Request) (any, error) {
	var call struct {
		Name   string   `json:"name"`
		Params js.Value `json:"params"`
	}
	called := func(answer func(name string, params js.Value) (any, error)) (any, error) {
		body := struct {
			Call any `json:"call"`
		}{&call}
		if err := request.Read(&body); err != nil {
			return nil, err
		}
		return answer(call.Name, call.Params)
	}
	switch {
	case request.Op == "shrinkMemory":
		s.shrink()
		return nil, nil
	case request.Op == "bots" && s.bots != nil: // Theirs opens by itself.
		return called(s.bots.Call)
	case s.store == nil:
		return nil, store.NotOpen
	}
	switch request.Op {
	case "artifact":
		return called(s.store.Artifact)
	case "runtime":
		return called(s.store.Runtime)
	case "routine":
		return called(s.store.Routine)
	case "task":
		return called(s.store.Task)
	case "autofix":
		return called(s.store.Autofix)
	}
	return s.thread(request)
}
