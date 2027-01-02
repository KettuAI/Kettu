package terminal

import "time"

// clock counts ms since the epoch from when the program began, so a clock set anew moves nothing.
type clock struct{ start time.Time }

func (c clock) now() int64 { return c.start.UnixMilli() + time.Since(c.start).Milliseconds() }

// timer runs a task of the host once it is due. Each piece of output sets one or two of them again:
// that only moves when they are due, and the system's own timer is set anew when it goes off early.
type timer struct {
	host  *Host
	run   func()
	on    bool
	due   int64
	armed int64 // When the system's goes off, 0 for never.
	own   *time.Timer
}

func (h *Host) timer(run func()) *timer { return &timer{host: h, run: run} }

func (t *timer) start(ms int64) {
	t.on, t.due = true, t.host.now()+max(0, ms)
	t.arm()
}

func (t *timer) stop() { t.on = false }

func (t *timer) arm() {
	if t.armed != 0 && t.armed <= t.due {
		return
	}
	t.armed = t.due
	left := time.Duration(t.due-t.host.now()) * time.Millisecond
	if t.own == nil {
		t.own = time.AfterFunc(left, t.fire)
	} else {
		t.own.Reset(left)
	}
}

func (t *timer) fire() {
	t.host.mu.Lock()
	defer t.host.mu.Unlock()
	t.armed = 0
	switch {
	case !t.on:
	case t.due > t.host.now():
		t.arm()
	default:
		t.on = false
		t.run()
	}
}
