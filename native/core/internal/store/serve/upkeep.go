package serve

import (
	"time"

	"github.com/kettuai/kettu/native/core/internal/store"
)

const (
	tidyAfter  = 10 * time.Second // So that the start stays fast.
	tidyRest   = 50 * time.Millisecond
	tidyRetry  = 30 * time.Second
	sweepAfter = time.Minute
	foldEvery  = time.Minute
)

// upkeep is the work the service does by itself between the requests, a step at a time.
type upkeep struct {
	service *Service
	timer   *time.Timer // When the next step is due.
	jobs    []*job
	tidy    *job
	tidying *store.Tidying
	// failing holds the databases whose log could not be folded the last time.
	failing map[string]bool
}

type job struct {
	due time.Time // Zero when nothing is left to do.
	// step does a part of the work and tells when the next is due, or never with 0.
	step func() time.Duration
}

func (s *Service) startUpkeep() *upkeep {
	u := &upkeep{service: s, timer: time.NewTimer(foldEvery), failing: map[string]bool{}}
	u.add(foldEvery, u.fold)
	if s.store != nil && s.store.IsOpen() {
		u.tidying = s.store.Tidy()
		u.tidy = u.add(tidyAfter, u.tidyUp)
		u.add(sweepAfter, u.sweep)
	}
	u.arm()
	return u
}

func (u *upkeep) add(after time.Duration, step func() time.Duration) *job {
	added := &job{time.Now().Add(after), step}
	u.jobs = append(u.jobs, added)
	return added
}

// next is the job that is due first. There is always one, since the logs are folded again and again.
func (u *upkeep) next() *job {
	first := u.jobs[0]
	for _, job := range u.jobs {
		if !job.due.IsZero() && job.due.Before(first.due) {
			first = job
		}
	}
	return first
}

func (u *upkeep) arm() { u.timer.Reset(time.Until(u.next().due)) }

// step does what is due and sets the timer again.
func (u *upkeep) step() {
	job := u.next()
	if again := job.step(); again > 0 {
		job.due = time.Now().Add(again)
	} else {
		job.due = time.Time{}
	}
	u.arm()
}

// recovered starts over with an empty database.
func (u *upkeep) recovered() {
	u.tidying = u.service.store.Tidy()
	u.tidy.due = time.Now()
	u.arm()
}

func (u *upkeep) stop() { u.timer.Stop() }

func (u *upkeep) tidyUp() time.Duration {
	s := u.service
	if !s.store.IsOpen() {
		return 0
	}
	done, err := u.tidying.Step()
	switch {
	case err != nil:
		s.log("warn", "Background diff compaction failed, will retry: %v", err)
		u.tidying = s.store.Tidy()
		return tidyRetry
	case done:
		return 0
	}
	return tidyRest
}

func (u *upkeep) sweep() time.Duration {
	s := u.service
	if !s.store.IsOpen() {
		return 0
	}
	removed, err := s.store.SweepMedia()
	if err != nil {
		s.log("warn", "Could not sweep the media files: %v", err)
	} else if removed > 0 {
		s.log("info", "Removed %d media files no session names", removed)
	}
	return 0
}

func (u *upkeep) fold() time.Duration {
	if u.service.store != nil {
		u.folded("thread database", u.service.store.Fold())
	}
	u.folded("Bots database", u.service.bots.Fold())
	return foldEvery
}

// folded says once that a log could not be folded, until it works again.
func (u *upkeep) folded(name string, err error) {
	if err != nil && !u.failing[name] {
		u.service.log("warn", "Could not fold the %s WAL, will try again: %v", name, err)
	}
	u.failing[name] = err != nil
}
