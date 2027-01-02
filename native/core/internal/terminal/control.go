package terminal

import "errors"

// controlWaitMs is how long one call waits for the user, less than the shortest time an agent's own
// tool call may take.
const controlWaitMs = 20_000

var (
	// errHeld: the user still has the terminal, and the agent calls again to go on waiting.
	errHeld = errors.New("the user has the terminal")
	// errStopped: the turn ended.
	errStopped = errors.New("the turn ended")
	// errGone: the terminal is gone.
	errGone = errors.New("the terminal is gone")
)

// control is who uses a terminal in an agent's running turn, which it is the agent's for from the
// turn's first call to its end, and not for each call alone. Until the user takes over, their keys
// are held back; then the agent's calls wait until they hand it back. Nothing fails because the
// user acted.
type control struct {
	user         bool
	since, taken int64 // When the user took over, by the computer's time and by our clock.
	acting       int   // The agent's calls acting on it now.
	changed      chan struct{}
	ended        error
}

type controlState struct {
	Kind   string `json:"kind"`
	Acting *bool  `json:"acting,omitzero"`
	Since  int64  `json:"since,omitzero"`
}

func (c *control) state() controlState {
	switch {
	case c == nil:
		return controlState{Kind: "idle"}
	case c.user:
		return controlState{Kind: "you", Since: c.since}
	}
	acting := c.acting > 0
	return controlState{Kind: "agent", Acting: &acting}
}

// release has the calls that wait look again.
func (c *control) release() {
	close(c.changed)
	c.changed = make(chan struct{})
}

// begin takes the terminal for one of the agent's calls, once the user does not hold it, and answers
// what ends the call. It may wait, until the deadline.
func (h *Host) begin(t *terminal, deadline int64) (end func(), err error) {
	c := t.control
	if c == nil {
		c = &control{changed: make(chan struct{})}
		t.control = c
	}
	for c.user {
		if !h.waitUntil(c.changed, deadline) {
			return nil, errHeld
		}
		if c.ended != nil {
			return nil, c.ended
		}
	}
	if c.acting++; c.acting == 1 {
		h.tell(t)
	}
	return func() {
		if t.control != c {
			return
		}
		if c.acting--; c.acting == 0 && !c.user {
			h.tell(t)
		}
	}, nil
}

// takeOver gives the user a terminal an agent's turn uses; false when none does.
func (h *Host) takeOver(t *terminal) bool {
	h.flush(t, nil)
	c := t.control
	if c == nil || c.user {
		return false
	}
	c.user, c.since, c.taken = true, wall(), h.now()
	t.guard.begin(h.now())
	h.tell(t)
	return true
}

// handBack has the agent go on, its waiting calls too.
func (h *Host) handBack(t *terminal) bool {
	h.flush(t, nil)
	c := t.control
	if c == nil || !c.user {
		return false
	}
	c.user = false
	t.guard.end(h.now())
	c.release()
	h.tell(t)
	if session := t.sessionOf(); session != "" && !h.ended {
		h.link.Control(handedBack{"terminal-host:handed-back", session, h.now() - c.taken})
	}
	return true
}

type handedBack struct {
	Type       string `json:"type"`
	SessionID  string `json:"sessionId"`
	DurationMs int64  `json:"durationMs"`
}

// dropControl makes the terminal nobody's: what waits for it fails with `why`. It says whether a
// turn used it.
func (h *Host) dropControl(t *terminal, why error) bool {
	c := t.control
	if c == nil {
		return false
	}
	t.control, c.ended = nil, why
	c.release()
	t.guard.end(h.now())
	return true
}

// endControl ends the turn's use of a terminal, and says whether there was one.
func (h *Host) endControl(t *terminal) bool {
	used := h.dropControl(t, errStopped)
	if used {
		h.tell(t)
	}
	return used
}

// turnEnded: the session's turn is over, or every turn for "".
func (h *Host) turnEnded(session string) {
	for _, t := range h.terminals {
		if session == "" || t.sessionOf() == session {
			h.endControl(t)
		}
	}
}
