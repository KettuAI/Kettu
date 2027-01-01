package search

import (
	"cmp"
	"errors"
	"fmt"
	"maps"
	"runtime"
	"runtime/debug"
	"slices"
	"sync"
	"time"

	"github.com/kettuai/kettu/native/core/internal/fold"
	"github.com/kettuai/kettu/native/core/internal/pipe"
	"github.com/kettuai/kettu/native/core/internal/priority"
	"github.com/kettuai/kettu/native/core/internal/threads"
)

const (
	// retryAfter is how long the next one waits after a failure.
	retryAfter = 30 * time.Second
	// slice is how long the reading of threads holds up a question, and rest how long it pauses.
	slice = 10 * time.Millisecond
	rest  = 2 * time.Millisecond
	// marksAtOnce threads are looked at in one slice.
	marksAtOnce = 100
	// window is how many positions are asked for at once, whatever the entries there are.
	window = 100
	// announceFrom is how many threads have to be read in before the app says so.
	announceFrom = 5
	// shrinkAfter is how long after the last use the caches are given back.
	shrinkAfter = 30 * time.Second
	foldEvery   = time.Minute
	// mostReclaims bounds the steps in which free pages are given back after the threads were read.
	mostReclaims = 50
)

type reply struct {
	Service string `json:"service"`
	Type    string `json:"type"`
	ID      int64  `json:"id,omitzero"`
	Value   any    `json:"value,omitzero"`
	Level   string `json:"level,omitzero"`
	Message string `json:"message,omitzero"`
}

// Progress is how far the reading of the threads is.
type Progress struct {
	Done  int `json:"done"`
	Total int `json:"total"`
}

// Options is what the service is opened with.
type Options struct {
	// File is the index, and Threads the thread database.
	File    string `json:"file"`
	Threads string `json:"threads"`
	// Dotless is set where the app lower-cases a capital I to an ı.
	Dotless bool `json:"dotless"`
	// Excluded are the sessions that are left out. Without them the service waits for the request
	// that says which they are before it reads a thread.
	Excluded *[]string `json:"excluded"`
	// Delay is how many milliseconds the first look at all threads waits, so that the window comes up
	// first.
	Delay int64 `json:"delay"`
}

// Service answers searches and keeps the index in step with the thread database. The app tells it
// what it wrote; what it missed is found by comparing when each thread last changed.
type Service struct {
	out     *pipe.Writer
	options Options
	fold    fold.Folder

	requests *queue

	mu       sync.Mutex // Guards all below; held for one answer or one slice of work at a time.
	threads  *threads.DB
	index    *Index // nil while it is made again.
	excluded map[string]bool
	told     map[string]*Change
	// behind are threads to read in again, which needs no look at all of them.
	behind map[string]bool
	// reading is the session that is being read in. What is told of it waits until that is done.
	reading  string
	progress *Progress
	started  bool
	closed   bool
	lastSaid string

	apply, check, shrink *time.Timer
	rebuilds             chan *pipe.Request
	stop                 chan struct{}
	answered, done       sync.WaitGroup
}

// Open starts the service. The thread database must be there.
func Open(out *pipe.Writer, options Options) *Service {
	s := &Service{
		out: out, options: options, fold: fold.Folder{Dotless: options.Dotless}, requests: newQueue(),
		excluded: map[string]bool{}, told: map[string]*Change{}, behind: map[string]bool{},
		apply: time.NewTimer(time.Hour), check: time.NewTimer(time.Hour), shrink: time.NewTimer(shrinkAfter),
		rebuilds: make(chan *pipe.Request, 16), stop: make(chan struct{}),
	}
	s.apply.Stop()
	s.check.Stop()
	s.mu.Lock()
	if err := s.open(); err != nil {
		s.failed(err)
	}
	if options.Excluded != nil {
		s.exclude(*options.Excluded)
	}
	s.mu.Unlock()
	s.answered.Go(func() {
		for request := s.requests.next(); request != nil; request = s.requests.next() {
			s.answer(request)
		}
	})
	s.done.Go(s.work)
	return s
}

func (s *Service) send(message reply) {
	message.Service = "search"
	s.out.Send(message)
}

// say logs a failure, once until things work again.
func (s *Service) say(level, message string) {
	if s.lastSaid != message {
		s.lastSaid = message
		s.send(reply{Type: "log", Level: level, Message: message})
	}
}

// open opens what is not open.
func (s *Service) open() (err error) {
	if s.threads == nil {
		if s.threads, err = threads.Open(s.options.Threads); err != nil {
			return err
		}
	}
	if s.index == nil {
		if s.index, err = OpenIndex(s.options.File, s.fold); err != nil {
			return err
		}
	}
	return nil
}

// failed leaves the rest to a later look at all threads, for which a damaged index is made again.
func (s *Service) failed(err error) {
	switch {
	case s.closed:
	case s.index != nil && isUnusable(err):
		s.say("warn", "Search index is damaged, built again: "+err.Error())
		s.dropIndex()
		s.check.Reset(0)
	case err == errAgain:
		s.check.Reset(0)
	default:
		s.say("warn", "Search index could not be updated, will be checked again: "+err.Error())
		s.check.Reset(retryAfter)
	}
}

func (s *Service) dropIndex() {
	if s.index != nil {
		_ = s.index.db.Close() // A damaged file may refuse to close cleanly.
		s.index = nil
	}
	if err := RemoveIndex(s.options.File); err != nil {
		s.say("warn", "The damaged search index could not be removed: "+err.Error())
	}
}

// Handle takes a request. They are answered in order.
func (s *Service) Handle(request *pipe.Request) { s.requests.add(request) }

func (s *Service) answer(request *pipe.Request) {
	if request.Op == "rebuild" {
		s.rebuilds <- request
		return
	}
	s.mu.Lock()
	value, err := s.handle(request)
	s.shrink.Reset(shrinkAfter)
	s.mu.Unlock()
	switch {
	case err != nil:
		s.send(reply{Type: "error", ID: request.ID, Message: err.Error()})
	case request.ID != 0:
		s.send(reply{Type: "result", ID: request.ID, Value: value})
	}
}

type (
	searched struct {
		Candidates []Candidate `json:"candidates"`
		Progress   *Progress   `json:"indexing"`
	}
	foundIn struct {
		Matches  []Match   `json:"matches"`
		Capped   bool      `json:"capped"`
		Progress *Progress `json:"indexing"`
	}
	snippet struct {
		Session string `json:"sessionId"`
		Pos     int64  `json:"pos"`
		ID      string `json:"entryId"`
		Role    string `json:"role"`
		Text    string `json:"snippet"`
	}
)

func (s *Service) handle(request *pipe.Request) (any, error) {
	var body struct {
		Session  string   `json:"session"`
		Sessions []string `json:"sessions"`
		Words    []string `json:"words"`
		Limit    int      `json:"limit"`
		Written  bool     `json:"written"`
		Picks    []struct {
			Session string `json:"sessionId"`
			Pos     int64  `json:"pos"`
		} `json:"picks"`
		Changes []struct {
			Session string  `json:"session"`
			Cut     *int64  `json:"cut"`
			At      []int64 `json:"at"`
			From    *int64  `json:"from"`
			To      int64   `json:"to"`
			Open    bool    `json:"open"`
		} `json:"changes"`
	}
	if err := request.Read(&body); err != nil {
		return nil, err
	}
	switch request.Op {
	case "written":
		for _, c := range body.Changes {
			if s.excluded[c.Session] {
				continue
			}
			change := &Change{Cut: -1, At: c.At, From: c.From, To: c.To, Open: c.Open}
			if c.Cut != nil {
				change.Cut = *c.Cut
			}
			s.tell(c.Session, change)
		}
		// Nobody waits for it, and a question that comes first applies them itself.
		s.apply.Reset(0)
	case "removed":
		for _, id := range body.Sessions {
			delete(s.excluded, id)
		}
		s.forget(body.Sessions)
	case "recovered":
		// The database is another file now, and what the index holds may be gone.
		if s.threads != nil {
			_ = s.threads.Close()
			s.threads = nil
		}
		clear(s.told)
		clear(s.behind)
		if s.started {
			s.check.Reset(0)
		}
	case "excluded":
		s.exclude(body.Sessions)
	case "exclude":
		for _, id := range body.Sessions {
			s.excluded[id] = true
		}
		s.forget(body.Sessions)
	case "include":
		for _, id := range body.Sessions {
			if s.excluded[id] {
				delete(s.excluded, id)
				s.readAgain(id)
			}
		}
	case "search":
		if there, err := s.ready(); !there {
			return searched{[]Candidate{}, s.unbuilt()}, err
		}
		list, err := s.index.Search(body.Words)
		if err != nil {
			s.failed(err)
			return searched{[]Candidate{}, s.unbuilt()}, nil
		}
		return searched{list, s.progress}, nil
	case "find":
		return s.find(body.Session, body.Words, body.Limit, body.Written)
	case "snippets":
		list := []snippet{}
		if len(body.Words) == 0 {
			return list, nil
		}
		if _, err := s.ready(); err != nil {
			return nil, err
		}
		for _, pick := range body.Picks {
			m, ok, err := s.threads.At(pick.Session, pick.Pos)
			if err != nil {
				return nil, err
			}
			if !ok {
				continue
			}
			if !m.Everywhere {
				m.Text = s.fold.Text(m.Text)
			}
			list = append(list, snippet{pick.Session, pick.Pos, m.ID, role(m.User), s.fold.Snippet(m.Text, fold.Word(body.Words[0]))})
		}
		return list, nil
	case "shrink":
		s.shrinkNow()
	default:
		return nil, fmt.Errorf("unknown request %q", request.Op)
	}
	return nil, nil
}

// ready applies what was told, so that an answer holds it. It is false while there is no index, and
// an error without the thread database.
func (s *Service) ready() (bool, error) {
	if s.threads == nil {
		var err error
		if s.threads, err = threads.Open(s.options.Threads); err != nil {
			return false, err
		}
	}
	s.applyTold()
	return s.index != nil, nil
}

// unbuilt is the progress while there is no index: everything is still to do.
func (s *Service) unbuilt() *Progress {
	if s.threads == nil {
		return nil
	}
	if n, err := s.threads.Count(); err == nil && n > 0 {
		return &Progress{0, n}
	}
	return nil
}

func (s *Service) find(id string, words []string, limit int, written bool) (any, error) {
	nothing := foundIn{[]Match{}, false, s.progress}
	if len(words) == 0 || limit <= 0 {
		return nothing, nil
	}
	known := false
	var list []Match
	var capped bool
	there, err := s.ready()
	if err != nil {
		return nil, err
	}
	if there {
		if list, capped, known, err = s.index.Find(id, words, limit, written); err != nil {
			s.failed(err)
			nothing.Progress = s.unbuilt()
			return nothing, nil
		}
	}
	if !known {
		if list, capped, err = FindIn(s.threads, s.fold, id, words, limit, written); err != nil {
			return nil, err
		}
	}
	if list == nil {
		list = []Match{}
	}
	return foundIn{list, capped, s.progress}, nil
}

// tell keeps a change until it is applied, joined with what was told of the thread before.
func (s *Service) tell(id string, next *Change) {
	known := s.told[id]
	if known == nil {
		s.told[id] = next
		return
	}
	if next.Cut >= 0 {
		known.At = slices.DeleteFunc(known.At, func(pos int64) bool { return pos >= next.Cut })
		if known.Cut < 0 || next.Cut < known.Cut {
			known.Cut = next.Cut
		}
	}
	known.At = append(known.At, next.At...)
	if known.From != nil && (next.From == nil || *next.From < *known.From) {
		known.From = next.From
	}
	known.To, known.Open = next.To, next.Open
}

func (s *Service) applyTold() {
	for id, change := range s.told {
		if s.index == nil || s.threads == nil {
			return // The look at all threads finds what is missing.
		}
		if id == s.reading {
			continue
		}
		delete(s.told, id)
		slices.Sort(change.At)
		change.At = slices.Compact(change.At)
		behind, err := s.index.Apply(id, change, s.threads)
		if err != nil {
			s.failed(err)
		} else if behind {
			s.readAgain(id)
		}
	}
}

// readAgain has a thread read in. Before the first look at all of them, that will find it.
func (s *Service) readAgain(id string) {
	if s.started {
		s.behind[id] = true
		s.check.Reset(0)
	}
}

// forget drops sessions.
func (s *Service) forget(ids []string) {
	for _, id := range ids {
		delete(s.told, id)
		delete(s.behind, id)
		if s.reading == id {
			s.reading = ""
		}
	}
	if s.index != nil {
		if err := s.index.Remove(ids); err != nil {
			s.failed(err)
		}
	}
}

// exclude takes the sessions to leave out in place of those before, and starts the service.
func (s *Service) exclude(ids []string) {
	before := s.excluded
	s.excluded = make(map[string]bool, len(ids))
	for _, id := range ids {
		s.excluded[id] = true
	}
	if s.index != nil {
		known, err := s.index.Marks()
		if err != nil {
			s.failed(err)
			return
		}
		var drop []string
		for _, id := range ids {
			if _, ok := known[id]; ok {
				drop = append(drop, id)
			}
		}
		s.forget(drop)
	}
	if !s.started {
		s.started = true
		s.check.Reset(time.Duration(s.options.Delay) * time.Millisecond)
		s.announce()
		return
	}
	for id := range before {
		if !s.excluded[id] {
			s.readAgain(id)
		}
	}
}

// announce says that the index is still to be made, for a search before it is.
func (s *Service) announce() {
	if s.index == nil || s.threads == nil {
		return
	}
	known, err := s.index.Marks()
	if err != nil {
		return
	}
	missing := 0
	for last := (threads.Mark{}); ; {
		marks, err := s.threads.Marks(last, marksAtOnce)
		if err != nil || len(marks) == 0 {
			break
		}
		last = marks[len(marks)-1]
		for _, mark := range marks {
			if _, ok := known[mark.Session]; !ok && !s.excluded[mark.Session] {
				missing++
			}
		}
	}
	if missing >= announceFrom {
		s.progress = &Progress{0, missing}
	}
}

func (s *Service) shrinkNow() {
	if s.index != nil {
		s.index.db.ShrinkMemory()
	}
	if s.threads != nil {
		s.threads.Shrink()
	}
	debug.FreeOSMemory()
}

// work does what nobody waits for.
func (s *Service) work() {
	runtime.LockOSThread() // For good: the thread ends with the goroutine.
	priority.Lower()
	folding := time.NewTicker(foldEvery)
	defer folding.Stop()
	for {
		select {
		case <-s.stop:
			return
		case <-s.apply.C:
			s.locked(s.applyTold)
		case <-s.check.C:
			s.catchUp()
		case request := <-s.rebuilds:
			s.rebuild(request)
		case <-s.shrink.C:
			s.locked(s.shrinkNow)
		case <-folding.C:
			s.locked(func() {
				if s.index != nil {
					if err := s.index.db.FoldWAL(s.options.File); err != nil {
						s.say("warn", "Could not fold the search index WAL, will try again: "+err.Error())
					}
				}
			})
		}
	}
}

func (s *Service) locked(run func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.closed {
		run()
	}
}

var (
	errStopped = errors.New("the search service was closed")
	errAgain   = errors.New("the search index is made again")
)

// slice runs a part of a longer work and pauses after it, so that questions are answered between.
func (s *Service) slice(run func() error) error {
	s.mu.Lock()
	var err error
	if s.closed {
		err = errStopped
	} else {
		err = run()
	}
	s.mu.Unlock()
	time.Sleep(rest)
	return err
}

func (s *Service) rebuild(request *pipe.Request) {
	var body struct {
		Excluded *[]string `json:"excluded"`
	}
	err := request.Read(&body)
	if err == nil {
		s.locked(func() {
			s.dropIndex()
			clear(s.told)
			clear(s.behind)
			if body.Excluded != nil {
				s.exclude(*body.Excluded)
			}
			s.started = true
		})
		if err = s.catchUp(); err == nil {
			err = s.slice(func() error {
				if s.index == nil {
					return errors.New("the search index could not be made again")
				}
				return s.index.db.FoldToClose()
			})
		}
	}
	if err != nil {
		s.send(reply{Type: "error", ID: request.ID, Message: err.Error()})
		return
	}
	s.send(reply{Type: "result", ID: request.ID})
}

// catchUp makes the index match the thread database: it drops the sessions that are gone and reads
// in those that changed since.
func (s *Service) catchUp() error {
	err := s.look()
	for err == nil {
		var next []string
		s.locked(func() {
			// More may have been told of meanwhile.
			next = slices.Collect(maps.Keys(s.behind))
			clear(s.behind)
		})
		if len(next) == 0 {
			break
		}
		err = s.readAll(next)
	}
	if err == nil {
		err = s.reclaim()
	}
	s.locked(func() {
		if s.progress = nil; err == nil {
			s.lastSaid = ""
		} else {
			s.failed(err)
		}
	})
	return err
}

// look finds the threads that are not in the index as they are now, and reads them in.
func (s *Service) look() error {
	now := map[string]int64{}
	var order []threads.Mark
	for last := (threads.Mark{}); ; {
		var marks []threads.Mark
		if err := s.slice(func() (err error) {
			if err = s.open(); err == nil {
				marks, err = s.threads.Marks(last, marksAtOnce)
			}
			return err
		}); err != nil {
			return err
		}
		for _, mark := range marks {
			now[mark.Session] = mark.Updated
		}
		if order = append(order, marks...); len(marks) < marksAtOnce {
			break
		}
		last = marks[len(marks)-1]
	}
	var stale []string
	if err := s.slice(func() error {
		s.applyTold()
		if s.index == nil {
			return errAgain
		}
		known, err := s.index.Marks()
		if err != nil {
			return err
		}
		var gone []string
		for id := range known {
			if _, there := now[id]; there && !s.excluded[id] {
				continue
			}
			// One that was first written meanwhile is not among those read.
			if _, _, there, err := s.threads.State(id); err != nil {
				return err
			} else if !there || s.excluded[id] {
				gone = append(gone, id)
			}
		}
		if err := s.index.Remove(gone); err != nil {
			return err
		}
		slices.SortFunc(order, func(a, b threads.Mark) int { return cmp.Compare(b.Updated, a.Updated) })
		for _, mark := range order {
			held := known[mark.Session]
			if held > mark.Updated { // It may have changed again since.
				if _, mark.Updated, _, err = s.threads.State(mark.Session); err != nil {
					return err
				}
			}
			if held != mark.Updated && !s.excluded[mark.Session] {
				stale = append(stale, mark.Session)
			}
		}
		return nil
	}); err != nil {
		return err
	}
	return s.readAll(stale)
}

func (s *Service) readAll(ids []string) error {
	for i, id := range ids {
		s.locked(func() {
			if len(ids) >= announceFrom {
				s.progress = &Progress{i, len(ids)}
			}
		})
		if err := s.readIn(id); err != nil {
			return err
		}
	}
	return nil
}

// readIn reads a thread in, a slice at a time.
func (s *Service) readIn(id string) error {
	var reading *Reading
	var end, mark int64
	var index *Index
	if err := s.slice(func() (err error) {
		if err = s.open(); err != nil {
			return err
		}
		index = s.index
		var there bool
		// The mark is read ahead of the text: what is written from now on is told of.
		if end, mark, there, err = s.threads.State(id); err != nil {
			return err
		}
		if !there || s.excluded[id] {
			return s.index.Remove([]string{id})
		}
		s.reading = id
		reading, err = s.index.Read(id)
		return err
	}); err != nil || reading == nil {
		return err
	}
	defer s.locked(func() { // After a failure, what is told of it is applied again.
		if s.reading == id {
			s.reading = ""
		}
	})
	// Given up when it was dropped or the index is another one now.
	going := func() bool { return s.reading == id && s.index == index && s.threads != nil }
	for from := int64(0); from < end; {
		if err := s.slice(func() error {
			if !going() {
				end = 0
				return nil
			}
			until := time.Now().Add(slice)
			return s.index.db.Transaction(func() error {
				for from < end && time.Now().Before(until) {
					next := min(from+window, end)
					if err := s.threads.Each(id, from, next, func(m threads.Message) error {
						if err := reading.Add(&m); err != nil {
							return err
						}
						if time.Now().After(until) {
							next = m.Pos + 1
							return errEnough
						}
						return nil
					}); err != nil && err != errEnough {
						return err
					}
					from = next
				}
				return nil
			})
		}); err != nil {
			return err
		}
	}
	return s.slice(func() error {
		if !going() {
			return nil
		}
		s.reading = ""
		if err := reading.End(mark); err != nil {
			return err
		}
		s.applyTold()
		return nil
	})
}

// reclaim gives back the pages that dropped sessions left, a few at a time.
func (s *Service) reclaim() error {
	again := true
	for i := 0; i < mostReclaims && again; i++ {
		if err := s.slice(func() error {
			if s.index == nil {
				again = false
				return nil
			}
			result, err := s.index.db.Reclaim(reclaimPages)
			if again = result.After > 0 && result.After < result.Before; !again && err == nil && result.Before > 0 {
				err = s.index.db.CheckpointPassive()
			}
			return err
		}); err != nil {
			return err
		}
	}
	return nil
}

// Close applies what was told and closes the files.
func (s *Service) Close() error {
	close(s.stop)
	s.requests.close()
	s.answered.Wait()
	s.mu.Lock()
	s.reading = ""
	s.applyTold()
	s.closed = true
	s.mu.Unlock()
	s.done.Wait()
	s.mu.Lock()
	defer s.mu.Unlock()
	var err error
	if s.index != nil {
		err = s.index.Close()
		s.index = nil
	}
	if s.threads != nil {
		err = errors.Join(err, s.threads.Close())
		s.threads = nil
	}
	return err
}

// queue keeps requests in order until they are answered, so that the program goes on to read those
// of its other services.
type queue struct {
	mu     sync.Mutex
	more   sync.Cond
	list   []*pipe.Request
	closed bool
}

func newQueue() *queue {
	q := &queue{}
	q.more.L = &q.mu
	return q
}

func (q *queue) add(request *pipe.Request) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.list = append(q.list, request)
	q.more.Signal()
}

// next waits for a request; nil once the queue is closed and all were answered.
func (q *queue) next() *pipe.Request {
	q.mu.Lock()
	defer q.mu.Unlock()
	for len(q.list) == 0 && !q.closed {
		q.more.Wait()
	}
	if len(q.list) == 0 {
		return nil
	}
	request := q.list[0]
	q.list = q.list[1:]
	return request
}

func (q *queue) close() {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.closed = true
	q.more.Signal()
}
