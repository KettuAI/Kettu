// Package service answers the app's requests about usage. They are answered in order; a scan runs
// beside them, so queries are answered while the logs are read.
package service

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"runtime/debug"
	"strings"
	"sync"
	"time"

	"github.com/kettuai/kettu/native/core/internal/pipe"
	"github.com/kettuai/kettu/native/core/internal/priority"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/store"
)

const (
	// progressEvery is how often progress goes out while a scan writes.
	progressEvery = 200 * time.Millisecond
	// changesEvery is how often changes do. Each has an open usage page read its figures again, so
	// more often would slow down the scan it reports on.
	changesEvery = time.Second
	// settleSessions are settled at a time, so that queries are answered in between.
	settleSessions = 40
	// mostSaid is how many messages of the readers are remembered.
	mostSaid = 2000
	// Free pages are given back a while after the start and with a rest between the steps.
	reclaimAfter = 5 * time.Second
	reclaimRest  = 50 * time.Millisecond
	foldEvery    = time.Minute
)

type reply struct {
	Service  string     `json:"service"`
	Type     string     `json:"type"`
	ID       int64      `json:"id,omitzero"`
	Status   any        `json:"status,omitzero"`
	Level    logs.Level `json:"level,omitzero"`
	Message  string     `json:"message,omitzero"`
	Progress any        `json:"progress,omitzero"`
	Value    any        `json:"value,omitzero"`
}

type null struct{}

func (null) MarshalJSON() ([]byte, error) { return []byte("null"), nil }

type progress struct {
	Files     int   `json:"files"`
	Bytes     int64 `json:"bytes"`
	DoneFiles int   `json:"doneFiles"`
	DoneBytes int64 `json:"doneBytes"`
}

// Service is the usage database and the readers that fill it.
type Service struct {
	name string
	out  *pipe.Writer

	mu        sync.Mutex // Guards all below; held for one query or one write at a time.
	db        *store.DB
	closed    bool
	cancel    context.CancelFunc // Ends the scan that is running; nil without one.
	reclaim   *time.Timer
	reclaimed bool

	// Only the scans' own goroutine uses these.
	base    []logs.Reader
	readers map[string]logs.Reader
	failed  logs.FailedReads

	saidMu sync.Mutex
	said   map[string]bool

	changed  *throttle
	progress *throttle
	now      struct {
		sync.Mutex
		progress *progress
	}

	// queue holds the scans, which run one after another.
	queue chan func()
	stop  chan struct{}
	done  sync.WaitGroup
}

// Start opens the database and says how that went.
func Start(name, file string, readers []logs.Reader, out *pipe.Writer) *Service {
	s := &Service{
		name: name, out: out, base: readers, readers: map[string]logs.Reader{},
		said: map[string]bool{}, queue: make(chan func(), 64), stop: make(chan struct{}),
	}
	for _, reader := range readers {
		s.readers[reader.AgentID()] = reader
	}
	s.changed = &throttle{every: changesEvery, run: func() { s.send(reply{Type: "changed"}) }}
	s.progress = &throttle{every: progressEvery, run: s.sendProgress}
	status := store.Unavailable
	db, err := store.Open(file, s.log, time.Now)
	if err != nil {
		s.log(logs.Error, "Could not open the usage database: "+err.Error())
	} else {
		status = db.Status
	}
	s.send(reply{Type: "ready", Status: status})
	if err == nil && db.IsOpen() {
		s.db = db
		s.reclaimLater(reclaimAfter)
		s.done.Add(1)
		go s.fold()
	}
	s.done.Add(1)
	go s.work()
	return s
}

func (s *Service) send(message reply) {
	message.Service = s.name
	s.out.Send(message)
}

func (s *Service) log(level logs.Level, message string) {
	s.send(reply{Type: "log", Level: level, Message: message})
}

// logOnce leaves out what reading the logs said before, which each scan would say again.
func (s *Service) logOnce(level logs.Level, message string) {
	s.saidMu.Lock()
	known := s.said[message]
	if !known {
		if len(s.said) >= mostSaid {
			clear(s.said)
		}
		s.said[message] = true
	}
	s.saidMu.Unlock()
	if !known {
		s.log(level, message)
	}
}

func (s *Service) sendProgress() {
	s.now.Lock()
	defer s.now.Unlock()
	if s.now.progress == nil {
		s.send(reply{Type: "progress", Progress: null{}})
		return
	}
	s.send(reply{Type: "progress", Progress: *s.now.progress})
}

func (s *Service) work() {
	defer s.done.Done()
	runtime.LockOSThread() // For good: the thread ends with the goroutine.
	priority.Lower()
	for {
		select {
		case <-s.stop:
			return
		case run := <-s.queue:
			run()
		}
	}
}

func (s *Service) enqueue(run func()) {
	select {
	case s.queue <- run:
	default:
		go func() {
			select {
			case s.queue <- run:
			case <-s.stop:
			}
		}()
	}
}

func (s *Service) fold() {
	defer s.done.Done()
	ticker := time.NewTicker(foldEvery)
	defer ticker.Stop()
	failing := false
	for {
		select {
		case <-s.stop:
			return
		case <-ticker.C:
		}
		s.mu.Lock()
		var err error
		if s.db != nil {
			err = s.db.FoldWAL()
		}
		s.mu.Unlock()
		if err != nil && !failing {
			s.log(logs.Warn, "Could not fold the usage database WAL, will try again: "+err.Error())
		}
		failing = err != nil
	}
}

// reclaimLater gives free pages back after a while. The caller holds the lock, or is Start.
func (s *Service) reclaimLater(wait time.Duration) {
	if s.closed || s.db == nil {
		return
	}
	if s.reclaim != nil {
		s.reclaim.Stop()
	}
	s.reclaim = time.AfterFunc(wait, s.reclaimStep)
}

func (s *Service) reclaimStep() {
	s.mu.Lock()
	defer s.mu.Unlock()
	// A scan that writes puts it off; its end starts it again.
	if s.closed || s.db == nil || s.cancel != nil {
		return
	}
	result, err := s.db.Reclaim(store.ReclaimPages)
	if err == nil {
		if result.After < result.Before {
			s.reclaimed = true
			if result.After > 0 {
				s.reclaimLater(reclaimRest)
				return
			}
		}
		if s.reclaimed {
			s.reclaimed = false
			err = s.db.CheckpointPassive()
		}
	}
	if err != nil {
		s.reclaimed = false
		s.log(logs.Warn, "Could not reclaim usage database pages: "+err.Error())
	}
}

// Handle answers a request, or starts what will.
func (s *Service) Handle(request *pipe.Request) {
	if request.Op == "cancel" {
		s.mu.Lock()
		if s.cancel != nil {
			s.cancel()
		}
		s.mu.Unlock()
		s.answer(request, nil, nil)
		return
	}
	s.mu.Lock()
	open := s.db != nil && s.db.IsOpen()
	s.mu.Unlock()
	if !open {
		var err error
		if request.Op != "close" && request.Op != "shrinkMemory" {
			err = errors.New("The usage database is not open")
		}
		s.answer(request, nil, err)
		return
	}
	switch request.Op {
	case "scan":
		var body scanRequest
		if err := request.Read(&body); err != nil {
			s.answer(request, nil, err)
			return
		}
		s.enqueue(func() {
			result, err := s.scan(&body)
			s.answer(request, result, err)
		})
	case "removeLogs":
		var body struct {
			AgentID   string `json:"agentId"`
			WithAdded *bool  `json:"includeAdded"`
		}
		if err := request.Read(&body); err != nil {
			s.answer(request, nil, err)
			return
		}
		withAdded := !strings.Contains(body.AgentID, "~")
		if body.WithAdded != nil {
			withAdded = *body.WithAdded
		}
		s.enqueue(func() { s.answer(request, nil, s.removeLogs(body.AgentID, withAdded)) })
	case "close":
		s.answer(request, nil, s.Close())
	default:
		s.mu.Lock()
		value, err := s.query(request)
		s.mu.Unlock()
		s.answer(request, value, err)
	}
}

func (s *Service) answer(request *pipe.Request, value any, err error) {
	if err != nil {
		s.send(reply{Type: "error", ID: request.ID, Message: err.Error()})
		return
	}
	if value == nil {
		value = null{}
	}
	s.send(reply{Type: "result", ID: request.ID, Value: value})
}

func (s *Service) query(request *pipe.Request) (any, error) {
	switch request.Op {
	case "write":
		var body struct {
			Rows []logs.Row `json:"rows"`
		}
		if err := request.Read(&body); err != nil {
			return nil, err
		}
		changed, err := s.db.Write(body.Rows, nil, nil)
		if changed > 0 {
			s.changed.call()
		}
		return changed, err
	case "summary":
		var body struct {
			Starts  []int64       `json:"dayStarts"`
			From    int64         `json:"from"`
			To      int64         `json:"to"`
			Sources store.Sources `json:"sources"`
			Clock   *store.Clock  `json:"clock"`
			Filter  *store.Filter `json:"filter"`
		}
		if err := request.Read(&body); err != nil {
			return nil, err
		}
		return s.db.Summary(body.Starts, body.From, body.To, body.Sources, body.Clock, body.Filter)
	case "projects":
		return s.db.Projects()
	case "buckets":
		var body struct {
			Query store.BucketQuery `json:"query"`
		}
		if err := request.Read(&body); err != nil {
			return nil, err
		}
		return s.db.Buckets(body.Query)
	case "totals":
		var body struct {
			From    int64         `json:"from"`
			To      int64         `json:"to"`
			Sources store.Sources `json:"sources"`
		}
		if err := request.Read(&body); err != nil {
			return nil, err
		}
		return s.db.Totals(body.From, body.To, body.Sources)
	case "sessionTurnUsage":
		var body struct {
			SessionID string    `json:"sessionId"`
			TurnIDs   *[]string `json:"turnEntryIds"`
		}
		if err := request.Read(&body); err != nil {
			return nil, err
		}
		return s.db.SessionTurns(body.SessionID, body.TurnIDs)
	case "subagentTurnUsage":
		var body struct {
			AgentID   string `json:"agentId"`
			SessionID string `json:"acpSessionId"`
		}
		if err := request.Read(&body); err != nil {
			return nil, err
		}
		usage, err := s.db.SubagentTurn(body.AgentID, body.SessionID)
		if usage == nil {
			return nil, err
		}
		return usage, err
	case "stats":
		return s.db.Stats()
	case "clearRecord":
		if err := s.db.ClearRecord(); err != nil {
			return nil, err
		}
		// What was worked out from the record goes before the next query is answered.
		_, more, err := s.db.Settle(settleSessions)
		if err != nil {
			s.log(logs.Warn, settleFailed+err.Error())
		} else if more {
			s.enqueue(func() { s.settle(context.Background(), nil) })
		}
		s.changed.call()
		s.reclaimLater(reclaimRest)
		return nil, nil
	case "shrinkMemory":
		s.db.ShrinkMemory()
		debug.FreeOSMemory()
		return nil, nil
	}
	return nil, fmt.Errorf("unknown request %q", request.Op)
}

// Close ends the scan, folds the write-ahead log into the file and closes the database.
func (s *Service) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	if s.cancel != nil {
		s.cancel()
	}
	if s.reclaim != nil {
		s.reclaim.Stop()
	}
	var err error
	if s.db != nil {
		err = s.db.Close()
	}
	s.mu.Unlock()
	close(s.stop)
	return err
}

// throttle calls `run` at most once in each `every`, and the last call always comes through.
type throttle struct {
	every time.Duration
	run   func()
	mu    sync.Mutex
	timer *time.Timer
	last  time.Time
}

func (t *throttle) call() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.timer != nil {
		return
	}
	wait := time.Until(t.last.Add(t.every))
	if wait <= 0 {
		t.last = time.Now()
		t.run()
		return
	}
	t.timer = time.AfterFunc(wait, t.flush)
}

func (t *throttle) flush() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.timer == nil {
		return
	}
	t.timer.Stop()
	t.timer = nil
	t.last = time.Now()
	t.run()
}
