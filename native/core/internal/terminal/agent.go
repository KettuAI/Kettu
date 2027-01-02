package terminal

import (
	"cmp"
	"errors"
	"fmt"
	"slices"
	"strings"
)

// An agent's calls. They reach the terminals its own session started, and those of its session the
// user allowed it to use, and come only from the app itself, never from a client's port.

const (
	waitMs = 20_000
	// quietMs is how long output must stop before a wait takes the terminal for quiet.
	quietMs = 3_000
	// idleMs: a wait that saw no command start in this long finds the terminal idle at its prompt.
	idleMs = 1_500
	pollMs = 200

	// At the limit terminals that are idle end for a new one; when all are busy there is none.
	mostOfSession = 6
	mostOfAll     = 16

	agentCols, agentRows = 100, 24

	mostBlock  = 16 << 10
	mostScript = 4 << 10
)

// Call is an agent's tool call, or what the user does for one.
type Call struct {
	Kind       string `json:"kind"`
	SessionID  string `json:"sessionId"`
	AgentID    string `json:"agentId"`
	Folder     string `json:"folder"`
	Command    string `json:"command"`
	Name       string `json:"name"`
	TerminalID string `json:"terminalId"`
	// ReadOnly: the session plans, so a terminal of the user's is only read.
	ReadOnly bool `json:"readOnly"`
	// Passwords: the user lets agents type passwords.
	Passwords bool   `json:"passwords"`
	Allowed   bool   `json:"allowed"`
	Asked     bool   `json:"asked"`
	Asking    bool   `json:"asking"`
	Lines     int    `json:"lines"`
	Text      string `json:"text"`
	Enter     bool   `json:"enter"`
	Close     bool   `json:"close"`
}

type result struct {
	Kind     string         `json:"kind"`
	Terminal *agentTerminal `json:"terminal,omitzero"`
	Reused   bool           `json:"reused,omitzero"`
	Output   *string        `json:"output,omitzero"`
	Reason   string         `json:"reason,omitzero"`
	Waiting  string         `json:"waiting,omitzero"`
	// Terminals is a list of agentTerminal, or of runningTerminal.
	Terminals any `json:"terminals,omitzero"`
}

type runningTerminal struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	ProjectPath string `json:"projectPath"`
	SessionID   orNull `json:"sessionId"`
}

type answer struct {
	Result *result  `json:"result,omitzero"`
	Error  *failure `json:"error,omitzero"`
}

// askFirst: the terminal is the user's, and they have to be asked whether the agent may use it.
type askFirst struct{ t *terminal }

func (askFirst) Error() string { return "the user has not allowed this terminal yet" }

func failed(text string, values ...any) error {
	return &failure{"failed", fmt.Sprintf(text, values...)}
}

var errTurnEnded = &failure{"stopped", "The turn ended before the user handed the terminal back"}

func showing(t *terminal) *result { return &result{Kind: "terminal", Terminal: t.agentView()} }

// call answers an agent's call. It may wait.
func (h *Host) call(c *Call) answer {
	r, err := h.answer(c)
	if err == nil {
		return answer{Result: r}
	}
	var ask askFirst
	if errors.As(err, &ask) {
		return answer{Result: &result{Kind: "ask", Terminal: ask.t.agentView()}}
	}
	var f *failure
	if !errors.As(err, &f) {
		return answer{Error: &failure{"failed", err.Error()}}
	}
	switch f.Code {
	case "restricted", "not_found", "not_allowed", "stopped":
		return answer{Error: f}
	}
	return answer{Error: &failure{"failed", f.Message}}
}

func (h *Host) answer(c *Call) (*result, error) {
	switch c.Kind {
	case "run":
		return h.agentRun(c)
	case "reply":
		return h.runBlock(c)
	case "script":
		return h.runScript(c)
	case "wait":
		return h.agentWait(c)
	case "list":
		list := []*agentTerminal{}
		for _, t := range h.terminals {
			if t.sessionOf() == c.SessionID {
				list = append(list, t.agentView())
			}
		}
		return &result{Kind: "list", Terminals: list}, nil
	case "running":
		list := []runningTerminal{}
		for _, t := range h.terminals {
			if t.busy && !t.signIn {
				list = append(list, runningTerminal{t.id, cmp.Or(t.name, t.title), t.project, orNull(t.session)})
			}
		}
		return &result{Kind: "running", Terminals: list}, nil
	case "allow", "asking", "rename":
		t := h.find(c.TerminalID)
		if t == nil || t.sessionOf() != c.SessionID {
			return nil, h.noTerminal(c.TerminalID)
		}
		switch c.Kind {
		case "allow":
			h.allow(t, c.Allowed)
		case "asking":
			if t.owner == nil && t.asks != c.Asking {
				t.asks = c.Asking
				h.tell(t)
			}
		default:
			// A name the user gave, and a terminal of theirs, are theirs to change.
			if (t.namedBy == byUser || t.owner == nil && !t.allowed) && !c.Asked {
				return nil, askFirst{t}
			}
			if err := h.rename(t, c.Name, byAgent); err != nil {
				return nil, err
			}
		}
		return showing(t), nil
	case "read":
		t, err := h.owned(c)
		if err != nil {
			return nil, err
		}
		if t.control != nil && t.control.user {
			return t.heldByUser(), nil
		}
		t.lastUsed = h.now()
		output := h.agentOutput(t, c.Lines)
		return &result{Kind: "output", Terminal: t.agentView(), Output: &output}, nil
	case "input":
		return h.agentInput(c)
	case "stop":
		return h.act(c, func(t *terminal) (*result, error) {
			t.lastUsed = h.now()
			if c.Close {
				h.kill(t)
				return &result{Kind: "closed"}, nil
			}
			h.clearPassword(t, true)
			if t.watch != nil {
				t.watch.interrupted = h.now()
				h.scheduleCommands()
			}
			h.typed(t, ctrlC, false)
			if t.pty != nil {
				t.pty.Write([]byte(ctrlC))
			}
			return showing(t), nil
		})
	}
	return nil, failed("Unknown call %q", c.Kind)
}

func (h *Host) noTerminal(id string) error { return h.fail("not_found", "noSuchTerminal", "id", id) }

// owned is the terminal a call names, when its agent may use it.
func (h *Host) owned(c *Call) (*terminal, error) {
	t := h.find(c.TerminalID)
	if t == nil || t.sessionOf() != c.SessionID {
		return nil, h.noTerminal(c.TerminalID)
	}
	if t.owner == nil && !t.allowed {
		return nil, askFirst{t}
	}
	return t, nil
}

func (t *terminal) heldByUser() *result {
	held := &result{Kind: "held"}
	if t.password {
		held.Waiting = "password"
	}
	return held
}

// allow gives or takes back the agent the use of a terminal the user opened. One of its own needs
// none.
func (h *Host) allow(t *terminal, allowed bool) {
	if t.owner != nil || t.allowed == allowed && !t.asks {
		return
	}
	t.allowed, t.asks = allowed, false
	if !allowed { // The user has it again at once.
		t.source, t.waiter = byUser, byUser
		h.dropControl(t, errStopped)
	}
	h.tell(t)
}

// act does something to a terminal once the user does not hold it. While its program waits for a
// password the user types, it waits too, unless agents may type passwords.
func (h *Host) act(c *Call, do func(*terminal) (*result, error)) (*result, error) {
	t, err := h.owned(c)
	if c.ReadOnly && err == nil && t.owner == nil {
		return nil, &failure{"not_allowed",
			"The session plans, so it may only read the user's terminal, not type into or stop it"}
	}
	deadline := h.now() + controlWaitMs
	for !c.Passwords && err == nil && t.password {
		if h.now() >= deadline {
			return &result{Kind: "password"}, nil
		}
		h.pause(pollMs)
		t, err = h.owned(c)
	}
	if err != nil {
		return nil, err
	}
	end, err := h.begin(t, deadline)
	switch {
	case errors.Is(err, errHeld):
		return t.heldByUser(), nil
	case err != nil:
		return nil, errTurnEnded
	}
	defer end()
	if t, err = h.owned(c); err != nil {
		return nil, err
	}
	return do(t)
}

func isAgentControl(r rune) bool { return r < 0x20 && r != '\t' || r == 0x7f }

func (h *Host) agentInput(c *Call) (*result, error) {
	// What an agent types goes in as it is, and a control character could act as a key.
	if strings.ContainsFunc(c.Text, isAgentControl) {
		return nil, failed("The text must not contain control characters")
	}
	return h.act(c, func(t *terminal) (*result, error) {
		h.refreshForAgent(t)
		if t.pty == nil {
			return nil, h.fail("internal", "shellExited")
		}
		if t.password && !c.Passwords {
			return &result{Kind: "password"}, nil
		}
		now := h.now()
		t.lastUsed, t.source, t.lastChecked = now, byAgent, ""
		data := c.Text
		if c.Enter {
			data += "\r"
			t.lastTyped, t.completed = now, false
			h.clearPassword(t, true)
		}
		h.startsCommand(t, data, true)
		h.typed(t, data, false)
		t.pty.Write([]byte(data))
		return showing(t), nil
	})
}

// refreshForAgent looks what is in the foreground where the system tells.
func (h *Host) refreshForAgent(t *terminal) {
	if !h.windows {
		h.refresh(t)
	}
}

func (h *Host) agentRun(c *Call) (*result, error) {
	if c.Command == "" || strings.ContainsFunc(c.Command, isAgentControl) {
		return nil, failed("The command must be one line without control characters")
	}
	name, problem := tabName(c.Name)
	if problem != "" {
		return nil, failed("%s", problem)
	}
	if c.TerminalID != "" {
		return h.runInNamed(c, name)
	}
	// One after the other, or several at once would pass the limits together.
	var r *result
	var err error
	h.inTurn(&h.runs, func() { r, err = h.runAnywhere(c, name) })
	return r, err
}

// runInNamed runs a command in the terminal the agent chose.
func (h *Host) runInNamed(c *Call, name string) (*result, error) {
	t, err := h.owned(c)
	if err != nil {
		return nil, err
	}
	if err := h.runProblem(t, c.ReadOnly, h.processesFor(t)); err != nil {
		return nil, err
	}
	return h.act(c, func(t *terminal) (*result, error) {
		if err := h.stillFree(t, c.ReadOnly, nil); err != nil {
			if errors.Is(err, errHeld) {
				return t.heldByUser(), nil
			}
			return nil, err
		}
		return h.runIn(t, c.Command, name, false)
	})
}

// processesFor is the process table where a terminal's commands are only known by it. It may wait.
func (h *Host) processesFor(t *terminal) (processes []process) {
	if h.windows && t.pty != nil && t.command == nil {
		h.wait(func() { processes = h.system.Processes() })
	}
	return processes
}

// stillFree looks again whether a terminal takes a command, with nothing in between the answer and
// the typing. `read` gets the process table it looked at.
func (h *Host) stillFree(t *terminal, readOnly bool, read *[]process) error {
	shell := t.pty
	processes := h.processesFor(t)
	if read != nil {
		*read = processes
	}
	switch {
	case t.closed:
		return h.noTerminal(t.id)
	case shell != nil && t.pty != shell && t.pty != nil:
		return h.fail("internal", "restarted")
	case shell != nil && t.pty != shell:
		return h.fail("internal", "shellExited")
	case t.control == nil:
		return errTurnEnded
	case t.control.user:
		return errHeld
	}
	return h.runProblem(t, readOnly, processes)
}

// runProblem is why a terminal takes no command now, or nil.
func (h *Host) runProblem(t *terminal, readOnly bool, processes []process) error {
	if t.pty != nil && t.command == nil {
		h.refreshForAgent(t)
	}
	busy := t.busy
	if h.windows && t.pty != nil && t.command == nil && processes != nil {
		if busy = len(commandsOf(t.pty.PID(), processes, t.background)) > 0; !busy && t.busy {
			t.line.ended()
		}
	}
	switch {
	case readOnly && t.owner == nil:
		return &failure{"not_allowed",
			"The session plans, so it may only read the user's terminal, not run commands in it"}
	case t.pty == nil:
		return failed("Terminal %s has exited. Close it with terminal_stop (close: true) or omit terminalId to open a new terminal.", t.id)
	case t.command != nil:
		return failed("Terminal %s is still starting its previous command. Wait for it or omit terminalId to open another terminal.", t.id)
	case busy || t.password:
		return failed(`Terminal %s is still running "%s". Stop it first, pass another terminalId, or omit terminalId to open a new terminal.`, t.id, t.title)
	case t.line.hasText():
		return failed("Terminal %s has unsubmitted input on its command line. Leave the user's input intact and omit terminalId to open a new terminal, or wait until the user submits or clears it.", t.id)
	}
	return nil
}

// runIn types a command into a terminal that is free.
func (h *Host) runIn(t *terminal, text, name string, unname bool) (*result, error) {
	now := h.now()
	t.lastUsed, t.lastTyped, t.source, t.completed, t.lastChecked = now, now, byAgent, false, ""
	t.title = typedTitle(text)
	if t.namedBy != byUser {
		if name != "" {
			t.name, t.namedBy = name, byAgent
		} else if unname {
			t.name, t.namedBy = "", ""
		}
	}
	h.startsCommand(t, text+"\r", false)
	t.pty.Write([]byte(text + "\r"))
	h.tell(t)
	r := showing(t)
	r.Reused = true
	return r, nil
}

// ofAgents is the terminals agents opened with their tools, of one session or of all for "".
func (h *Host) ofAgents(session string) (list []*terminal) {
	for _, t := range h.terminals {
		if t.byAgent() && (session == "" || t.sessionOf() == session) {
			list = append(list, t)
		}
	}
	return list
}

func (t *terminal) byAgent() bool { return t.owner != nil && !t.owner.FromReply }

// runAnywhere runs a command in a terminal of the session's agent that is idle in the same folder,
// else in a new one.
func (h *Host) runAnywhere(c *Call, name string) (*result, error) {
	where, known := h.match(c.Folder)
	if !known {
		return nil, h.fail("restricted", "unknownProject")
	}
	own := h.ofAgents(c.SessionID)
	var processes []process
	if h.windows && (len(own) > 0 || len(h.ofAgents("")) >= mostOfAll) {
		h.wait(func() { processes = h.system.Processes() })
	}
	for _, t := range own { // Those whose command ended no longer show as the agent's.
		if h.isIdle(t, processes, false) {
			h.releaseIdle(t)
		}
	}
	var best *terminal // One of the same name first, then the one used last.
	for _, t := range own {
		if t.cwd != where.cwd || t.namedBy == byUser || !h.isIdle(t, processes, true) {
			continue
		}
		if best == nil || t.name == name && best.name != name ||
			(t.name == name) == (best.name == name) && t.lastUsed > best.lastUsed {
			best = t
		}
	}
	if best != nil {
		if r, err := h.reuse(best, c.Command, name, &processes); r != nil || err != nil {
			return r, err
		}
	}
	if !h.makeRoom(h.ofAgents(c.SessionID), mostOfSession, processes, c.SessionID) {
		return nil, failed("This session already has %d active agent terminals. Reuse an existing terminal with terminalId or close an unneeded one with terminal_stop (close: true) first.", mostOfSession)
	}
	if !h.makeRoom(h.ofAgents(""), mostOfAll, processes, c.SessionID) {
		return nil, failed("Kettu already has %d active agent terminals across sessions. Close an unneeded terminal with terminal_stop (close: true) before opening another.", mostOfAll)
	}
	t, err := h.open(opening{
		path: c.Folder, session: c.SessionID, cols: agentCols, rows: agentRows, runs: true,
		command: &command{Text: c.Command, Run: true}, owner: &owner{AgentID: c.AgentID, SessionID: c.SessionID},
		name: name, title: typedTitle(c.Command),
	})
	if err != nil {
		return nil, err
	}
	// It is the turn's from the start, so the user's first keys are held back too.
	end, err := h.begin(t, h.now()+controlWaitMs)
	if err != nil {
		return nil, err
	}
	end()
	return showing(t), nil
}

// reuse runs a command in a terminal that was idle. It answers nothing when that is no longer so.
func (h *Host) reuse(t *terminal, text, name string, processes *[]process) (*result, error) {
	end, err := h.begin(t, h.now()+controlWaitMs)
	switch {
	case errors.Is(err, errStopped):
		return nil, errTurnEnded
	case err != nil:
		return nil, nil
	}
	defer end()
	switch err := h.stillFree(t, false, processes); {
	case err == errTurnEnded:
		return nil, err
	case err != nil:
		return nil, nil
	}
	return h.runIn(t, text, name, true)
}

// isIdle says whether an agent's terminal can take another command, or may end for a new terminal.
// One that runs something, waits or is the user's never is.
func (h *Host) isIdle(t *terminal, processes []process, toReuse bool) bool {
	if t.command != nil || t.password || t.waits > 0 || t.control != nil && (t.control.user || t.control.acting > 0) {
		return false
	}
	if t.pty == nil {
		return !toReuse
	}
	now := h.now()
	typedLongAgo := t.lastTyped != 0 && now-t.lastTyped >= idleMs
	quiet := typedLongAgo && now-t.lastOutput >= idleMs
	if !h.windows {
		h.refresh(t)
		return !t.busy && !t.line.hasText() && (t.completed || quiet)
	}
	if processes == nil { // Nothing is typed into it without knowing.
		return !t.line.hasText() && !toReuse && !t.busy && quiet
	}
	var but map[int]bool
	if toReuse { // To end it ends what it left in the background too.
		but = t.background
	}
	if len(commandsOf(t.pty.PID(), processes, but)) > 0 {
		return false
	}
	if t.busy {
		t.line.ended()
	}
	return !t.line.hasText() && (t.completed || typedLongAgo)
}

// makeRoom ends idle terminals until another one fits: first those of other sessions, then those
// that exited, those whose command surely ended, and those not used for longest.
func (h *Host) makeRoom(all []*terminal, most int, processes []process, session string) bool {
	need := len(all) - most + 1
	if need <= 0 {
		return true
	}
	idle := slices.DeleteFunc(all, func(t *terminal) bool { return !h.isIdle(t, processes, false) })
	if len(idle) < need {
		return false
	}
	slices.SortStableFunc(idle, func(a, b *terminal) int {
		return cmp.Or(
			b2i(a.sessionOf() == session)-b2i(b.sessionOf() == session),
			b2i(a.exit == nil)-b2i(b.exit == nil),
			b2i(!a.completed)-b2i(!b.completed),
			cmp.Compare(a.lastUsed, b.lastUsed),
		)
	})
	for _, t := range idle[:need] {
		h.kill(t)
	}
	return true
}

func b2i(b bool) int {
	if b {
		return 1
	}
	return 0
}

// releaseIdle ends the turn's use of an agent's terminal whose command ended.
func (h *Host) releaseIdle(t *terminal) bool {
	if !t.byAgent() || t.password || t.command != nil || t.control == nil || t.control.user || t.control.acting > 0 {
		return false
	}
	return h.endControl(t)
}

// runBlock is the user's Run on a block of the agent's reply. The terminal is the agent's, for its
// tools to follow, but no turn uses it, so the user's keys go in.
func (h *Host) runBlock(c *Call) (*result, error) {
	return h.runLines(c, mostBlock, opening{owner: &owner{AgentID: c.AgentID, SessionID: c.SessionID, FromReply: true}})
}

// runScript is the user's Run on a script of the project, in a terminal of their own.
func (h *Host) runScript(c *Call) (*result, error) {
	name, _ := tabName(firstUnits(trim(c.Name), mostName))
	return h.runLines(c, mostScript, opening{name: name, namedBy: byUser})
}

// runLines runs a command of one line or several. They go in as one, so a prompt on the way cannot
// take the lines behind it for its answer. It answers once they are typed or held back.
func (h *Host) runLines(c *Call, most int, o opening) (*result, error) {
	if problem := blockProblem(c.Command, most); problem != "" {
		return nil, &failure{"failed", h.text("blockCannotRun", "problem", h.text("blockProblem."+problem))}
	}
	text := strings.TrimSuffix(c.Command, "\n")
	o.path, o.session, o.cols, o.rows = c.Folder, c.SessionID, agentCols, agentRows
	o.command, o.runs, o.title = &command{Text: text, Run: true}, true, typedTitle(text)
	t, err := h.open(o)
	if err != nil {
		return nil, err
	}
	w := &typing{done: make(chan struct{})}
	t.typing = w
	h.wait(func() { <-w.done })
	switch {
	case w.how == superseded:
		return nil, h.fail("stopped", "restarted")
	case t.closed:
		return nil, h.gone(t.id)
	case w.how == isTypedIn:
		return showing(t), nil
	}
	h.kill(t)
	if t.exit != nil {
		return nil, h.fail("failed", "shellExited")
	}
	return nil, h.fail("failed", "noMultiline", "shell", t.shell.Name)
}

// blockProblem is why a block may not run: what runs must be what the user read.
func blockProblem(text string, most int) string {
	switch {
	case units(text) > most && most < mostBlock:
		return "too_long"
	case trim(text) == "":
		return "empty"
	case units(text) > most:
		return "too_long"
	case strings.ContainsFunc(text, func(r rune) bool {
		return r < 0x20 && r != '\t' && r != '\n' || r >= 0x7f && r <= 0x9f
	}):
		return "control"
	case strings.ContainsFunc(text, isInvisible):
		return "invisible"
	}
	return ""
}

// isInvisible: characters that show as nothing or change the order of what is shown.
func isInvisible(r rune) bool {
	switch {
	case r == 0xad, r == 0x61c, r == 0x180e, r >= 0x200b && r <= 0x200f, r >= 0x2028 && r <= 0x202e,
		r >= 0x2060 && r <= 0x206f, r == 0xfeff:
		return true
	}
	return false
}

// agentWait waits until the terminal's command ends, asks for a password or goes quiet, and answers
// its output then and why.
func (h *Host) agentWait(c *Call) (*result, error) {
	start := h.now()
	deadline := start + waitMs
	ran, wasHeld := false, false
	var on *terminal
	defer func() {
		if on != nil {
			on.waits--
		}
	}()
	for {
		t, err := h.owned(c)
		if err != nil {
			return nil, err
		}
		if on == nil {
			on = t
			t.waits++
			h.scheduleCommands()
		}
		now := h.now()
		t.lastUsed = now
		runs := t.runsCommand()
		ran = ran || runs
		if t.control != nil && t.control.user {
			wasHeld = true
			if now >= deadline {
				return t.heldByUser(), nil
			}
			h.pause(pollMs)
			continue
		}
		if wasHeld {
			wasHeld, start = false, now
		}
		still := min(now-start, now-t.lastOutput)
		reason := ""
		switch {
		case t.exit != nil:
			reason = "exited"
		case t.password:
			reason = "password"
			t.source = byAgent
			if t.waiter != byAgent {
				t.waiter = byAgent
				h.tell(t)
			}
		case ran && !runs:
			reason = "ended"
		case !ran && t.command == nil && still >= idleMs:
			reason = "idle"
		case still >= quietMs:
			reason = "quiet"
		case now >= deadline:
			reason = "timeout"
		default:
			h.pause(pollMs)
			continue
		}
		if reason == "ended" || reason == "idle" {
			t.completed = true
			h.releaseIdle(t)
		}
		output := h.agentOutput(t, c.Lines)
		return &result{Kind: "output", Terminal: t.agentView(), Output: &output, Reason: reason}, nil
	}
}

// agentOutput is the end of what a terminal printed as plain text, without what the user typed for
// themselves.
func (h *Host) agentOutput(t *terminal, lines int) string {
	h.flush(t, nil)
	kept, shown := t.guard.staging(h.now())
	if kept != "" {
		if t.agentReplay == nil {
			t.agentReplay = t.replay.clone()
		}
		t.agentReplay.add([]byte(kept))
	}
	from := t.agentReplay
	if from == nil {
		from = &t.replay
	}
	return t.guard.clean(plainTail(string(from.text())+shown, lines))
}
