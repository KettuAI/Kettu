package terminal

import (
	"math"
	"strings"
)

// What runs in the terminals of Windows, which has no foreground process group to ask: see windows.go.

const (
	// A sign-in command is followed by its processes alone, since its end says that the user signed in.
	firstSignInMs = 400
	nextSignInMs  = 1_500
	// signInStartMs is how long it may take until a process of it shows.
	signInStartMs = 10_000
)

// isPending says whether a command was typed, or is about to be, and is not known to run or to have
// ended yet.
func (h *Host) isPending(t *terminal) bool {
	return h.windows && t.pty != nil && !t.busy && (t.watch != nil || t.runs && t.command != nil && !t.held)
}

// startsCommand looks at keys before they are typed: Enter at the prompt of a Windows shell starts a
// command.
func (h *Host) startsCommand(t *terminal, data string, tell bool) {
	if !h.windows {
		return
	}
	h.flush(t, nil)
	if t.pty == nil || t.followsSignIn || t.command != nil || withoutReports(data) == "" {
		return
	}
	line := t.cursorLine()
	if t.watch != nil {
		if strings.Contains(data, ctrlC) {
			t.watch.interrupted = h.now()
			h.scheduleCommands()
		}
		if !t.watch.atPrompt(line) { // Typed into the program that runs.
			return
		}
	}
	if t.windowsPrompt == nil {
		t.windowsPrompt = &line
	}
	if !submits(data) {
		return
	}
	changed := !h.isPending(t) || t.completed
	t.completed = false
	t.watch = newWindowsCommand(t.shell.Name, h.now(), *t.windowsPrompt, t.background)
	t.windowsPrompt = nil
	h.scheduleCommands()
	if tell && changed {
		h.tell(t)
	}
}

// commandDue is when to look at the processes of a terminal's command next.
func (h *Host) commandDue(t *terminal) int64 {
	if t.watch == nil || t.pty == nil {
		return never
	}
	line := ""
	if t.watch.startedLine {
		line = t.cursorLine()
	}
	return max(t.watch.due(line, t.lastOutput, t.waits > 0), h.lastCheck+minCheckGapMs)
}

// scheduleCommands sets the one timer for the next look.
func (h *Host) scheduleCommands() {
	if !h.windows || h.checking {
		return
	}
	due := int64(math.MaxInt64)
	for _, t := range h.terminals {
		due = min(due, h.commandDue(t))
	}
	if due == never {
		h.commandCheck.stop()
		return
	}
	h.commandCheck.start(due - h.now())
}

// checkCommands reads the process table once for every command that is due.
func (h *Host) checkCommands() {
	at := h.now()
	type check struct {
		t     *terminal
		watch *windowsCommand
	}
	var due []check
	native := false
	for _, t := range h.terminals {
		if h.commandDue(t) <= at {
			due = append(due, check{t, t.watch})
			native = native || hasNativeChildren(t.shell.Name)
		}
	}
	if len(due) > 0 {
		h.checking, h.lastCheck = true, at
		var processes []process
		if native {
			h.wait(func() { processes = h.system.Processes() })
		}
		for _, c := range due {
			if c.t.watch == c.watch && c.t.pty != nil {
				h.flush(c.t, nil)
				h.judge(c.t, at, processes)
			}
		}
		h.checking = false
	}
	h.scheduleCommands()
}

// judge settles what a look at the processes says of a terminal's command.
func (h *Host) judge(t *terminal, at int64, processes []process) {
	line := t.cursorLine()
	switch t.watch.check(at, line, t.pty.PID(), processes) {
	case commandEnded:
		h.commandEnded(t)
		return
	case commandRuns:
		t.line.started("")
	case unknown:
		// Without a reading to go by, a command that has not come back to a prompt still runs; one
		// reading without a process only waits for the next.
		if t.watch.atPrompt(line) || processes != nil && hasNativeChildren(t.shell.Name) {
			return
		}
	}
	if !t.busy {
		t.busy = true
		h.tell(t)
	}
}

func (h *Host) commandEnded(t *terminal) {
	changed := t.busy || h.isPending(t) || !t.completed
	t.background, t.watch, t.completed = t.watch.background, nil, true
	if t.busy {
		h.setBusy(t, false)
	}
	if !h.releaseIdle(t) && changed {
		h.tell(t)
	}
}

// unwatch forgets what was followed in a shell that is gone.
func (h *Host) unwatch(t *terminal) {
	t.watch, t.windowsPrompt, t.background, t.followsSignIn = nil, nil, nil, false
}

func (h *Host) scheduleSignIns(ms int64) {
	if h.signInCheck.on || h.signInsRead {
		return
	}
	for _, t := range h.terminals {
		if t.followsSignIn && t.pty != nil {
			h.signInCheck.start(ms)
			return
		}
	}
}

// checkSignIns looks which of the sign-in commands followed started or ended.
func (h *Host) checkSignIns() {
	var followed []*terminal
	for _, t := range h.terminals {
		if t.followsSignIn && t.pty != nil {
			followed = append(followed, t)
		}
	}
	if len(followed) == 0 {
		return
	}
	h.signInsRead = true
	var processes []process
	h.wait(func() { processes = h.system.Processes() })
	h.signInsRead = false
	for _, t := range followed {
		if !t.followsSignIn || t.pty == nil {
			continue
		}
		runs := processes != nil && len(commandsOf(t.pty.PID(), processes, nil)) > 0
		switch {
		case runs && !t.busy:
			h.setBusy(t, true)
			h.tell(t)
		case !runs && t.busy && processes != nil:
			t.followsSignIn = false
			h.setBusy(t, false)
			h.tell(t)
		case !t.busy && h.now()-t.signInStarted >= signInStartMs:
			t.followsSignIn = false
		}
	}
	h.scheduleSignIns(nextSignInMs)
}
