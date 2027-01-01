package logs

import (
	"context"
	"os"
	"runtime"
	"sync"
)

// Pending is a log that changed since its cursor.
type Pending struct {
	File string
	// Cursor is nil for one to read from its start.
	Cursor *Cursor
	// Bytes are left to read, as Plan and Finish count them.
	Bytes int64
	Stamp Stamp
}

// Changed lists the logs an agent has to read: those that are not as their cursor saw them, but for
// the ones that failed and wait. It announces them with Plan.
func (s *Scan) Changed(agentID string, files []string, failed *FailedReads) ([]Pending, error) {
	var changed []Pending
	var total int64
	for _, file := range files {
		if err := s.Err(); err != nil {
			return nil, err
		}
		info, err := os.Stat(file)
		if err != nil {
			if !IsMissing(err) {
				s.Log(Warn, "Could not check "+file+": "+err.Error())
			}
			continue
		}
		if !info.Mode().IsRegular() {
			continue
		}
		next := Pending{File: file, Cursor: s.CursorOf(file, agentID), Bytes: info.Size(), Stamp: StampOf(info)}
		if next.Cursor.Unchanged(next.Stamp.Size, next.Stamp.MtimeNs) || failed.Waits(file, next.Stamp) {
			continue
		}
		if next.Cursor != nil && next.Cursor.Offset <= next.Bytes {
			next.Bytes -= next.Cursor.Offset
		}
		changed = append(changed, next)
		total += next.Bytes
	}
	s.Plan(len(changed), total)
	return changed, nil
}

// ReadFunc reads what one log gained.
type ReadFunc func(Pending) (rows []Row, cursor *Cursor, totals *SessionTotals, err error)

// aheadOf is how many logs per goroutine may be read before the one that is to be stored next.
const aheadOf = 8

type reading struct {
	rows   []Row
	cursor *Cursor
	totals *SessionTotals
	err    error
}

// ReadEach reads each of these logs in turn and stores what `read` finds. One that cannot be read is
// logged and tried again at a later scan, and the others go on.
func (s *Scan) ReadEach(changed []Pending, failed *FailedReads, read ReadFunc) error {
	for _, item := range changed {
		if err := s.Err(); err != nil {
			return err
		}
		var r reading
		r.rows, r.cursor, r.totals, r.err = read(item)
		if err := s.keep(item, r, failed); err != nil {
			return err
		}
	}
	return nil
}

func (s *Scan) keep(item Pending, r reading, failed *FailedReads) error {
	switch {
	case r.err == nil:
		if err := s.Commit(r.rows, *r.cursor, r.totals); err != nil {
			return err
		}
	case s.Err() != nil:
		return s.Err()
	default:
		failed.Add(item.File, r.err)
		s.Log(Warn, "Could not read "+item.File+": "+r.err.Error())
	}
	s.Finish(item.Bytes)
	return nil
}

// ReadTogether is ReadEach with a log per processor read at a time, for a `read` that several
// goroutines may call. What they find is stored in the order of the logs all the same.
func (s *Scan) ReadTogether(changed []Pending, failed *FailedReads, read ReadFunc) error {
	together := runtime.GOMAXPROCS(0)
	if together == 1 || len(changed) < 2 {
		return s.ReadEach(changed, failed, read)
	}
	ctx, stop := context.WithCancel(s)
	var running sync.WaitGroup
	defer running.Wait()
	defer stop()
	found := make([]chan reading, len(changed))
	for i := range found {
		found[i] = make(chan reading, 1)
	}
	// One long log must not hold the others up, and what is read must not pile up behind it either.
	next, room := make(chan int), make(chan struct{}, together*aheadOf)
	running.Go(func() {
		defer close(next)
		for i := range changed {
			select {
			case <-ctx.Done():
				return
			case room <- struct{}{}:
			}
			select {
			case <-ctx.Done():
				return
			case next <- i:
			}
		}
	})
	for range together {
		running.Go(func() {
			for i := range next {
				var r reading
				r.rows, r.cursor, r.totals, r.err = read(changed[i])
				found[i] <- r
			}
		})
	}
	for i, item := range changed {
		select {
		case <-s.Done():
			return s.Err()
		case r := <-found[i]:
			if err := s.keep(item, r, failed); err != nil {
				return err
			}
		}
		<-room
	}
	return nil
}
