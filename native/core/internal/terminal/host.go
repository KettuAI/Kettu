// Package terminal runs the shells of Kettu's terminals: it starts them at pseudo-terminals, passes
// their output to every client and the clients' keys to them, follows what runs in them, and lets
// agents use them by the user's rules.
package terminal

import (
	"cmp"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/kettuai/kettu/native/core/internal/terminal/pty"
)

const (
	// signInOrphanMs is how long a sign-in no client shows goes on: it has no tab to come back to,
	// but a device whose connection dropped may return to it.
	signInOrphanMs = 2 * 60 * 1000
	// closeWait is how long the end waits for Windows to end the programs in the terminals. The app
	// ends this program after six seconds.
	closeWait = 4500 * time.Millisecond
)

// Shell is a shell running at a pseudo-terminal.
type Shell interface {
	PID() int
	// Follow starts passing its output on, whole characters only, and then how it ended.
	Follow(output func([]byte), ended func(code int))
	// Write passes keys on without waiting for the shell to read them.
	Write(keys []byte)
	Resize(cols, rows int)
	Pause()
	Resume()
	// Close ends it with what runs in it, and returns once that is done or asked for.
	Close()
	// Foreground is the process of the program in the foreground, and NameOf that program's name;
	// false when they cannot be read.
	Foreground() (pid int, ok bool)
	NameOf(pid int) (name string, ok bool)
	// Modes are the terminal's echo and canonical input; false where there are none to read.
	Modes() (echo, canonical, ok bool)
}

// System is what the host asks of the operating system.
type System struct {
	Windows bool
	Start   func(pty.Options) (Shell, error)
	// Processes is the table of all processes, nil when it cannot be read.
	Processes func() []process
	// Arguments is a program's command line, false when only AskArguments can tell, which takes a
	// moment.
	Arguments    func(pid int) ([]string, bool)
	AskArguments func(pid int) []string
	RealPath     func(string) (string, error)
}

// Link is the way to the app and its clients. What it is given is only valid during the call.
type Link interface {
	// Control tells the app itself something.
	Control(message any)
	// Send gives some ports one message.
	Send(ports []int, message any)
	// Output gives some ports new output of a terminal.
	Output(ports []int, id string, text []byte)
	// Replay has a port start a terminal's screen over.
	Replay(port int, id string, text []byte)
	Close(port int)
}

// shell is how a shell is started, which the app finds out.
type shell struct {
	File string            `json:"file"`
	Args []string          `json:"args"`
	Name string            `json:"name"`
	Env  map[string]string `json:"env"`
}

type finding struct {
	done  chan struct{}
	shell *shell
	err   error
}

// failure is why a request failed, in the user's language.
type failure struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (f *failure) Error() string { return f.Message }

// Host owns every terminal. All of it happens under one lock, which only `wait` gives up, so a
// request runs to its end, or to where it waits, before the next begins.
type Host struct {
	mu sync.Mutex
	clock
	system   System
	windows  bool
	link     Link
	texts    map[string]string
	plain    map[string]string // The environment of a shell, and of one an agent signs in with.
	forLogin map[string]string
	projects *projectSet
	moves    map[string]bool
	signIns  map[string]bool // The agents' own sign-in commands.

	shellPath string // The one the user set, "" for the system's.
	shells    *finding
	findings  map[int]*finding
	asked     int

	terminals []*terminal // The oldest first.
	ports     []*port
	runs      queue

	commandCheck *timer
	checking     bool
	lastCheck    int64
	signInCheck  *timer
	signInsRead  bool

	closing sync.WaitGroup
	ended   bool
}

// New makes a host that has not been told what it needs to start terminals yet.
func New(link Link, system System) *Host {
	h := &Host{
		clock: clock{time.Now()}, system: system, windows: system.Windows, link: link,
		moves: map[string]bool{}, findings: map[int]*finding{}, projects: &projectSet{},
	}
	h.commandCheck = h.timer(h.checkCommands)
	h.signInCheck = h.timer(h.checkSignIns)
	return h
}

func wall() int64 { return time.Now().UnixMilli() }

// wait does what may take a while, with the others let in meanwhile.
func (h *Host) wait(f func()) {
	h.mu.Unlock()
	defer h.mu.Lock()
	f()
}

func (h *Host) pause(ms int64) { h.wait(func() { time.Sleep(time.Duration(ms) * time.Millisecond) }) }

// waitUntil says whether `done` was closed before the deadline.
func (h *Host) waitUntil(done chan struct{}, deadline int64) (ok bool) {
	h.wait(func() {
		select {
		case <-done:
			ok = true
		case <-time.After(time.Duration(deadline-h.now()) * time.Millisecond):
		}
	})
	return ok
}

// queue lets one in at a time, in the order they came.
type queue struct{ last chan struct{} }

func (h *Host) inTurn(q *queue, f func()) {
	before, mine := q.last, make(chan struct{})
	q.last = mine
	defer close(mine)
	if before != nil {
		h.wait(func() { <-before })
	}
	f()
}

// text is one of the app's texts in the user's language, with its blanks filled in.
func (h *Host) text(key string, blanks ...string) string {
	text := cmp.Or(h.texts[key], key)
	for i := 0; i < len(blanks); i += 2 {
		text = strings.ReplaceAll(text, "{{"+blanks[i]+"}}", blanks[i+1])
	}
	return text
}

func (h *Host) fail(code, key string, blanks ...string) *failure {
	return &failure{code, h.text(key, blanks...)}
}

func (h *Host) gone(id string) *failure { return h.fail("not_found", "terminalGone", "id", id) }

func (h *Host) find(id string) *terminal {
	for _, t := range h.terminals {
		if t.id == id {
			return t
		}
	}
	return nil
}

func (h *Host) get(id string) (*terminal, error) {
	if t := h.find(id); t != nil {
		return t, nil
	}
	return nil, h.gone(id)
}

func newID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	text := hex.EncodeToString(b[:])
	return text[:8] + "-" + text[8:12] + "-" + text[12:16] + "-" + text[16:20] + "-" + text[20:]
}

// findShell is the shell to start, which the app is asked for once until its setting changes. It
// may wait.
func (h *Host) findShell() (*shell, error) {
	f := h.shells
	if f == nil {
		f = &finding{done: make(chan struct{})}
		h.asked++
		h.shells, h.findings[h.asked] = f, f
		h.link.Control(findShell{"terminal-host:resolve-shell", h.asked})
	}
	h.wait(func() { <-f.done })
	return f.shell, f.err
}

type findShell struct {
	Type      string `json:"type"`
	RequestID int    `json:"requestId"`
}

func (h *Host) foundShell(request int, found *shell, reason string) {
	f := h.findings[request]
	if f == nil {
		return
	}
	delete(h.findings, request)
	if found == nil {
		f.err = h.fail("internal", "startFailed", "shell", cmp.Or(h.shellPath, "shell"), "reason", reason)
		if h.shells == f { // Asked for again the next time.
			h.shells = nil
		}
	}
	f.shell = found
	close(f.done)
}

// opening is what a new terminal is made of.
type opening struct {
	path       string
	folder     *string // Inside the project, its own folder without one.
	session    string
	cols, rows int
	command    *command
	port       *port
	owner      *owner
	name       string
	namedBy    string
	title      string
	runs       bool
	home       *project
}

// open starts a terminal, for a client's port or for an agent. It may wait.
func (h *Host) open(o opening) (*terminal, error) {
	where, known := project{}, true
	if o.home != nil {
		where = *o.home
	} else if where, known = h.match(o.path); !known {
		return nil, h.fail("restricted", "unknownProject")
	}
	cwd := where.cwd
	if o.folder != nil {
		if cwd = h.folderIn(where, *o.folder); cwd == "" {
			return nil, h.fail("restricted", "outsideProject")
		}
	}
	found, err := h.findShell()
	if err != nil {
		return nil, err
	}
	now := h.now()
	t := &terminal{
		id: newID(), project: where.path, session: o.session, shell: found,
		title: cmp.Or(o.title, found.Name), name: o.name, created: wall(), owner: o.owner, signIn: o.home != nil,
		cwd: cwd, cols: o.cols, rows: o.rows, source: byUser, cursor: newCursor(),
		lastOutput: now, lastUsed: now,
		command: o.command, runs: o.runs && o.command != nil, shellStarted: now,
	}
	if o.name != "" {
		t.namedBy = cmp.Or(o.namedBy, byAgent)
	}
	if o.owner != nil && !o.owner.FromReply {
		t.source = byAgent
	}
	h.setTimers(t)
	signsIn := false
	if c := o.command; c != nil {
		signsIn = o.owner == nil && c.Run && h.signIns[c.Text]
		if t.runs && strings.Contains(c.Text, "\n") {
			if t.command, err = h.prepareBlock(t, *c); err != nil {
				return nil, err
			}
		}
	}
	shell, err := h.startShell(t, found, signsIn)
	if err == nil && h.ended {
		h.close(shell)
		err = h.gone(t.id)
	}
	if err != nil {
		h.dropBlock(t)
		return nil, err
	}
	if o.port != nil && o.port.open {
		t.ports = []*port{o.port}
	}
	h.terminals = append(h.terminals, t)
	h.attachShell(t, shell)
	h.counted()
	h.watchOrphan(t)
	h.tell(t)
	return t, nil
}

func (h *Host) setTimers(t *terminal) {
	t.batch = h.timer(func() { h.flush(t, nil) })
	t.titleCheck = h.timer(func() { h.refresh(t) })
	t.quiet = h.timer(func() { h.checkPassword(t) })
	t.ready = h.timer(func() { h.typeWhenReady(t) })
	t.limit = h.timer(func() { h.typeWhenReady(t) })
	t.orphan = h.timer(func() { h.kill(t) })
}

// prepareBlock is what to type for several lines that run as one. The lines themselves are pasted,
// but for PowerShell, which reads them from a file.
func (h *Host) prepareBlock(t *terminal, c command) (*command, error) {
	switch name := t.shell.Name; {
	case runsOnlyLines(name):
		return nil, h.fail("internal", "noMultiline", "shell", name)
	case isPowerShell(name):
		var err error
		if t.block, c.Text, err = writeBlock(os.TempDir(), c.Text); err != nil {
			return nil, &failure{"internal", err.Error()}
		}
	}
	return &c, nil
}

// dropBlock deletes the file of a block its shell never read; it deletes those it read itself.
func (h *Host) dropBlock(t *terminal) {
	if t.block != "" {
		os.Remove(t.block)
		t.block = ""
	}
}

// startShell starts a shell for a terminal. It waits while the system does.
func (h *Host) startShell(t *terminal, s *shell, signsIn bool) (Shell, error) {
	env := h.plain
	if signsIn {
		env = h.forLogin
	}
	env = maps.Clone(env)
	has := func(name string) bool {
		if _, ok := env[name]; ok || !h.windows {
			return ok
		}
		for other := range env {
			if strings.EqualFold(other, name) {
				return true
			}
		}
		return false
	}
	for name, value := range s.Env {
		if !has(name) {
			env[name] = value
		}
	}
	if _, set := env["DISABLE_AUTO_UPDATE"]; t.command != nil && !set {
		env["DISABLE_AUTO_UPDATE"] = "true" // Or oh-my-zsh asks about updates where the command goes.
	}
	list := make([]string, 0, len(env))
	for name, value := range env {
		list = append(list, name+"="+value)
	}
	slices.Sort(list)
	options := pty.Options{File: s.File, Args: s.Args, Dir: t.cwd, Env: list, Cols: t.cols, Rows: t.rows}
	var started Shell
	var err error
	h.wait(func() { started, err = h.system.Start(options) })
	if err != nil {
		return nil, h.fail("internal", "startFailed", "shell", s.File, "reason", err.Error())
	}
	if t.cols != options.Cols || t.rows != options.Rows {
		started.Resize(t.cols, t.rows)
	}
	return started, nil
}

// attachShell makes a shell that was started the terminal's.
func (h *Host) attachShell(t *terminal, s Shell) {
	t.pty, t.front = s, 0
	if t.command != nil {
		t.shellStarted = h.now()
		t.limit.start(readyLimitMs)
	}
	s.Follow(func(data []byte) {
		h.mu.Lock()
		defer h.mu.Unlock()
		if t.pty == s {
			h.receive(t, data)
		}
	}, func(code int) {
		h.mu.Lock()
		defer h.mu.Unlock()
		if t.pty == s {
			h.exited(t, code)
		}
	})
}

// counted tells the app how many terminals are open.
func (h *Host) counted() {
	if !h.ended {
		h.link.Control(activity{"terminal-host:activity", len(h.terminals)})
	}
}

type activity struct {
	Type        string `json:"type"`
	ActiveCount int    `json:"activeCount"`
}

// signInAt runs one of the agents' own sign-in commands in the home folder, with no project.
func (h *Host) signInAt(p *port, text string, cols, rows int) (*terminal, error) {
	if !h.signIns[text] {
		return nil, h.fail("restricted", "notSignIn")
	}
	var real string
	h.wait(func() {
		if home, err := os.UserHomeDir(); err == nil {
			real = h.real(home)
		}
	})
	if real == "" {
		return nil, h.fail("internal", "noHome")
	}
	return h.open(opening{
		port: p, cols: cols, rows: rows, command: &command{Text: text, Run: true}, home: &project{real, real},
	})
}

// list is all terminals, or those of one project. It may wait.
func (h *Host) list(path *string) []Info {
	list := []Info{}
	var in project
	if path != nil {
		var known bool
		if in, known = h.match(*path); !known {
			return list
		}
	}
	for _, t := range h.terminals {
		if path == nil || !t.signIn && t.project == in.path {
			list = append(list, h.info(t))
		}
	}
	return list
}

// assign hands the project's terminals that belong to no session yet to one. It may wait.
func (h *Host) assign(path, session string) {
	in, known := h.match(path)
	if !known {
		return
	}
	for _, t := range h.terminals {
		if !t.signIn && t.project == in.path && t.session == "" {
			t.session = session
			h.tell(t)
		}
	}
}

// endSessions ends the terminals of sessions that were archived or deleted.
func (h *Host) endSessions(sessions []string) {
	for _, t := range slices.Clone(h.terminals) {
		if t.session != "" && slices.Contains(sessions, t.session) {
			h.kill(t)
		}
	}
}

// attached is the output so far, for a port that gets what follows too.
type attached struct {
	Replay   string `json:"replay"`
	Cols     int    `json:"cols"`
	Rows     int    `json:"rows"`
	Replayed bool   `json:"replayed"`
}

func (h *Host) attach(p *port, t *terminal) attached {
	t.lastUsed = h.now()
	h.flush(t, p) // The port gets what is not sent yet with the replay.
	replayed := t.seen || t.answered
	if p.open {
		if !t.has(p) {
			t.ports = append(t.ports, p)
		}
		if p.device != "" {
			t.devices.reset(p.number)
		}
		h.watchOrphan(t)
	}
	t.seen = true
	return attached{string(t.replay.text()), t.cols, t.rows, replayed}
}

// detach ends what a port gets of one terminal.
func (h *Host) detach(p *port, t *terminal) {
	at := slices.Index(t.ports, p)
	if at < 0 {
		return
	}
	t.ports = slices.Delete(t.ports, at, at+1)
	h.watchOrphan(t)
	t.devices.remove(p.number)
	if t.flow.remove(p.number) && t.pty != nil {
		t.pty.Resume()
	}
}

// watchOrphan counts down to the end of a sign-in no client shows.
func (h *Host) watchOrphan(t *terminal) {
	if t.signIn && !t.closed && len(t.ports) == 0 {
		t.orphan.start(signInOrphanMs)
	} else {
		t.orphan.stop()
	}
}

func (h *Host) ack(p *port, t *terminal, chars int) {
	if p.device == "" {
		if t.flow.ack(p.number, chars) && t.pty != nil {
			t.pty.Resume()
		}
		return
	}
	// Output still to be joined is not in the replay yet; the port gets it as data.
	if t.devices.ack(p.number, chars) && t.has(p) {
		h.link.Replay(p.number, t.id, t.replay.text())
	}
}

func (h *Host) resize(t *terminal, cols, rows int) {
	if t.cols == cols && t.rows == rows {
		return
	}
	t.cols, t.rows = cols, rows
	if h.windows {
		t.lastResize = h.now()
	}
	if t.pty != nil {
		t.pty.Resize(cols, rows)
	}
}

// rename is the user's name for a tab; an empty one goes back to its title.
func (h *Host) rename(t *terminal, given, by string) error {
	name, problem := tabName(given)
	if problem != "" {
		return &failure{"invalid_params", problem}
	}
	if name == "" {
		by = ""
	}
	if t.name != name || t.namedBy != by {
		t.name, t.namedBy = name, by
		h.tell(t)
	}
	return nil
}

// tabName is a name as it was given, or why it cannot be one.
func tabName(given string) (name, problem string) {
	name = trim(given)
	if units(name) > mostName {
		return "", fmt.Sprintf("A terminal's name is at most %d characters", mostName)
	}
	if strings.ContainsFunc(name, func(r rune) bool { return r < 0x20 || r == 0x7f }) {
		return "", "A terminal's name is one line without control characters"
	}
	return name, ""
}

func (h *Host) kill(t *terminal) {
	at := slices.Index(h.terminals, t)
	if at < 0 {
		return
	}
	h.stopShell(t)
	t.closed, t.command, t.guard = true, nil, guard{}
	t.orphan.stop()
	h.terminals = slices.Delete(h.terminals, at, at+1)
	h.counted()
	h.dropControl(t, errGone)
	h.broadcast(event{"event", removedEvent{"terminal.removed", t.id}})
}

// restart gives a terminal a new shell, of the user's: no agent started it, and the user has allowed
// none to use it yet. It may wait.
func (h *Host) restart(t *terminal) (err error) {
	h.inTurn(&t.restarts, func() { err = h.restartNow(t) })
	return err
}

func (h *Host) restartNow(t *terminal) error {
	isGone := func() bool { return h.ended || t.closed }
	if isGone() {
		return h.gone(t.id)
	}
	t.command = nil
	h.stopTyping(t, superseded)
	found, err := h.findShell()
	if isGone() {
		return h.gone(t.id)
	}
	if err != nil {
		return err
	}
	ran := t.exit == nil
	h.stopShell(t)
	shell, err := h.startShell(t, found, false)
	if isGone() {
		if err == nil {
			h.close(shell)
		}
		return h.gone(t.id)
	}
	if err != nil {
		if ran {
			h.markExited(t, 1)
		}
		return err
	}
	// The name the user or the agent gave the tab stays; the new shell has run nothing yet.
	t.shell, t.title, t.exit, t.owner = found, found.Name, nil, nil
	t.allowed, t.asks, t.held = false, false, false
	t.busy, t.program, t.shellProcess, t.started = false, "", "", false
	t.completed, t.password, t.source, t.lastChecked = false, false, byUser, ""
	t.runs, t.answered = false, false
	t.lastUsed, t.lastTyped, t.lastResize, t.flushed = h.now(), 0, 0, 0
	t.scan, t.cursor, t.line, t.guard = scanner{}, newCursor(), lineInput{}, guard{}
	t.agentReplay = &replay{}
	t.flow, t.devices = flow{}, deviceFlow{}
	h.dropControl(t, errGone)
	h.attachShell(t, shell)
	h.tell(t)
	return nil
}

func (h *Host) exited(t *terminal, code int) {
	h.flush(t, nil)
	t.command, t.held, t.pty = nil, false, nil
	h.stopTimers(t)
	h.dropBlock(t)
	h.unwatch(t)
	h.markExited(t, code)
}

func (h *Host) markExited(t *terminal, code int) {
	t.exit, t.busy, t.password, t.source = &code, false, false, byUser
	t.title, t.lastResize, t.completed = t.shell.Name, 0, true
	h.dropControl(t, errStopped)
	h.tell(t)
}

// stopShell ends a terminal's shell, and nothing of it is heard any more.
func (h *Host) stopShell(t *terminal) {
	h.dropBlock(t)
	h.stopTimers(t)
	h.unwatch(t)
	t.pending = nil
	if s := t.pty; s != nil {
		t.pty = nil
		h.close(s)
	}
}

func (h *Host) close(s Shell) {
	if h.ended { // Nobody waits any more.
		go s.Close()
		return
	}
	h.closing.Go(s.Close)
}

func (h *Host) stopTimers(t *terminal) {
	t.batch.stop()
	t.titleCheck.stop()
	t.quiet.stop()
	h.stopTyping(t, notTyped)
}

func (h *Host) stopTyping(t *terminal, how typed) {
	t.ready.stop()
	t.limit.stop()
	t.settle(how)
}

// Close ends every terminal and waits a while until what runs in them is gone.
func (h *Host) Close() {
	h.mu.Lock()
	if h.ended {
		h.mu.Unlock()
		return
	}
	for _, p := range h.ports {
		p.open = false
		h.link.Close(p.number)
	}
	h.ports = nil
	for _, t := range h.terminals {
		h.stopShell(t)
		t.closed = true
	}
	h.terminals, h.ended = nil, true
	h.mu.Unlock()
	done := make(chan struct{})
	go func() {
		h.closing.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(closeWait):
	}
}

// busyNow is the terminals that run something, and what runs in the background of them, for the
// question before a quit. It may wait.
func (h *Host) busyNow(but []int) []busyTerminal {
	running := func() (live []liveTerminal) {
		for _, t := range h.terminals {
			if t.pty != nil {
				live = append(live, liveTerminal{busyTerminal{ID: t.id, ProjectPath: t.project, Title: t.title}, t.busy, t.pty.PID()})
			}
		}
		return live
	}
	if len(running()) == 0 {
		return []busyTerminal{}
	}
	if !h.windows {
		for _, t := range h.terminals {
			h.refresh(t)
		}
	}
	var processes []process
	h.wait(func() { processes = h.system.Processes() })
	live := running()
	busy := []busyTerminal{}
	if !h.windows {
		h.wait(func() {
			busy = busyUnder(live, processes, but, func(pid int) []string {
				if arguments, ok := h.system.Arguments(pid); ok {
					return arguments
				}
				return h.system.AskArguments(pid)
			})
		})
		return busy
	}
	for _, t := range live {
		if processes == nil && t.busy || processes != nil && len(commandsOf(t.shell, processes, nil)) > 0 {
			busy = append(busy, t.busyTerminal)
		}
	}
	return busy
}
