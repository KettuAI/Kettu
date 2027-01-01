package terminal

import (
	"slices"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
)

const (
	// Output is joined so a screen gets few messages: the first after a pause goes out at once, as
	// the echo of a key, what follows in steps of batchMs, and once it has gone on for sustainedMs in
	// the longer steps of a screen's own pictures.
	batchMs     = 5
	longBatchMs = 16
	sustainedMs = 50
	// keptBatch is the largest buffer for that which is kept for the next.
	keptBatch = 256 << 10

	titleCheckMs = 100
	readyQuietMs = 150
	// passwordCheckMs is how long output must stop before the program may wait for a password.
	passwordCheckMs = 300
	// resizeRedrawMs is how long after a new size Windows repaints the screen, often with blank lines
	// behind, which must not hide the prompt of a password.
	resizeRedrawMs = 1_000

	ctrlC = "\x03"
)

type event struct {
	Type  string `json:"type"`
	Event any    `json:"event"`
}

type infoEvent struct {
	Type string `json:"type"`
	Info Info   `json:"info"`
}

type removedEvent struct {
	Type string `json:"type"`
	ID   string `json:"id"`
}

func (h *Host) broadcast(message any) {
	if len(h.ports) == 0 {
		return
	}
	all := make([]int, len(h.ports))
	for i, p := range h.ports {
		all[i] = p.number
	}
	h.link.Send(all, message)
}

// tell gives every client what there is to know of a terminal now.
func (h *Host) tell(t *terminal) {
	if !t.closed && len(h.ports) > 0 {
		h.broadcast(event{"event", infoEvent{"terminal.info", h.info(t)}})
	}
}

// receive takes the shell's output as it comes.
func (h *Host) receive(t *terminal, data []byte) {
	if !t.started {
		t.started = true
		if !h.windows {
			// The first output comes from the shell, before anything typed can start a command, so
			// the name in the foreground then is the shell's own.
			_, name, _ := t.foreground()
			t.shellProcess, t.front = programName(name), 0
		}
	}
	now := h.now()
	if now-t.arrived >= longBatchMs {
		t.busySince = now
	}
	t.arrived = now
	if !t.batch.on {
		step := int64(batchMs)
		if now-t.busySince > sustainedMs {
			step = longBatchMs
		}
		left := t.flushed + step - now
		if left <= 0 {
			h.output(t, data, nil)
			return
		}
		t.batch.start(left)
	}
	t.pending = append(t.pending, data...)
}

// flush passes on the output that waits. Port `but` gets it another way.
func (h *Host) flush(t *terminal, but *port) {
	t.batch.stop()
	data := t.pending
	if len(data) == 0 {
		return
	}
	if t.pending = data[:0]; cap(data) > keptBatch {
		t.pending = nil
	}
	h.output(t, data, but)
}

func (h *Host) output(t *terminal, data []byte, but *port) {
	now := h.now()
	t.flushed = now
	h.keepForAgent(t, data, now)
	t.replay.add(data)
	h.follow(t, data)
	h.outputArrived(t, data, now)
	h.pass(t, data, but)
	if !t.titleCheck.on {
		t.titleCheck.start(titleCheckMs)
	}
	if t.command != nil {
		t.ready.start(readyQuietMs)
	}
}

// keepForAgent adds output to what the agent may read, which is the user's replay itself until
// something has to be left out.
func (h *Host) keepForAgent(t *terminal, data []byte, now int64) {
	safe := t.guard.filter(data, now)
	if t.agentReplay == nil {
		if len(safe) == len(data) && &safe[0] == &data[0] {
			return
		}
		t.agentReplay = t.replay.clone()
	}
	t.agentReplay.add(safe)
}

// follow reads what the output says of itself: title, prompt, modes, address and questions.
func (h *Host) follow(t *terminal, data []byte) {
	url, prompts := t.scan.url, t.scan.prompts
	t.scan.scan(data)
	if t.scan.prompts != prompts && !t.scan.alternate {
		t.line.prompted()
	}
	if t.scan.url != url {
		h.tell(t)
	}
	answers := t.cursor.scan(data, t.rows, t.cols)
	if len(answers) > 0 && len(t.ports) == 0 && t.pty != nil {
		// No screen is there to answer where the cursor is, which the program would wait for forever.
		t.pty.Write(answers)
		t.answered = true
	}
}

// outputArrived: new output answers any prompt for a password, and once it stops another may wait.
func (h *Host) outputArrived(t *terminal, data []byte, now int64) {
	redraw := h.redraws(t)
	if !redraw || plainTail(string(data), 1) != "" {
		t.keep(data)
	}
	t.lastOutput = now
	if t.watch != nil {
		t.watch.startedLine = t.watch.startedLine || slices.Contains(data, '\n')
		h.scheduleCommands()
	}
	switch {
	case t.scan.alternate:
		h.clearPassword(t, true)
	case t.password && !redraw:
		t.password = false
		h.tell(t)
	}
	t.quiet.start(passwordCheckMs)
}

// pass sends output to the clients that show it.
func (h *Host) pass(t *terminal, data []byte, but *port) {
	if len(t.ports) == 0 {
		return
	}
	var windows, devices []int
	for _, p := range t.ports {
		switch {
		case p == but:
		case p.device != "":
			devices = append(devices, p.number)
		default:
			windows = append(windows, p.number)
		}
	}
	chars := units(data)
	if to := append(windows, t.devices.sent(devices, chars)...); len(to) > 0 {
		h.link.Output(to, t.id, data)
	}
	if t.flow.sent(windows, chars) && t.pty != nil {
		t.pty.Pause()
	}
}

// redraws says whether Windows may still repaint the screen after a new size.
func (h *Host) redraws(t *terminal) bool {
	return h.windows && t.lastResize != 0 && h.now()-t.lastResize < resizeRedrawMs
}

func (h *Host) clearPassword(t *terminal, settled bool) {
	if settled {
		t.lastResize = 0
	}
	if t.password {
		t.quiet.stop()
		t.password = false
		h.tell(t)
	}
}

// asksPassword says whether the line the cursor is on asks for one.
func (t *terminal) asksPassword() bool {
	line := t.cursorLine()
	return line != "" && asksPassword(line)
}

// checkPassword looks, once output stopped, whether the program waits for a password.
func (h *Host) checkPassword(t *terminal) {
	again := t.password
	if t.pty == nil || again && !h.windows {
		return
	}
	if t.scan.alternate { // A full screen never reads one this way.
		if again {
			h.clearPassword(t, true)
		}
		return
	}
	// A prompt leaves the cursor behind its words; a program that printed whole lines asks nothing.
	line := t.cursorLine()
	if line == "" && h.windows && (again || h.redraws(t)) { // Blank lines may follow it.
		line = plainTail(t.latest(), 1)
	}
	waits := line != "" && asksPassword(line)
	if line != "" && !h.windows {
		h.refresh(t)
		if !t.busy {
			return
		}
		key := t.program + "\x00" + line
		if t.lastChecked == key {
			return
		}
		t.lastChecked = key
		echo, canonical, ok := t.pty.Modes()
		if !ok {
			return
		}
		t.line.learned(!canonical)
		// What passes a terminal on, such as ssh, turns canonical input off too, so there the line
		// itself has to ask for one.
		waits = modes{echo, canonical}.readsPassword() || !echo && waits
	}
	if again {
		if !waits {
			h.clearPassword(t, true)
		}
		return
	}
	if !waits {
		return
	}
	t.password, t.waiter = true, byUser
	if (t.control == nil || !t.control.user) && (t.source == byAgent || t.waits > 0) {
		t.waiter = byAgent
	}
	h.tell(t)
}

// programTitle is the name of the program Windows shells title the console with by its path, often
// behind words such as "Administrator: ", as the other systems' terminals show it.
func programTitle(title string) string {
	if len(title) < 4 || !strings.EqualFold(title[len(title)-4:], ".exe") {
		return title
	}
	name := title[:len(title)-4]
	at := strings.LastIndexAny(name, `\/:`)
	switch {
	case at < 0:
	case name[at] == ':':
		rest := strings.TrimLeftFunc(name[at+1:], js.IsSpace)
		if len(rest) == len(name)-at-1 { // A drive, and no words before the name.
			return title
		}
		name = rest
	default:
		name = name[at+1:]
	}
	if name == "" {
		return title
	}
	return name
}

// foreground is the program that gets the keys now.
func (t *terminal) foreground() (pid int, name string, ok bool) {
	if pid, ok = t.pty.Foreground(); !ok {
		return 0, "", false
	}
	if name, ok = t.pty.NameOf(pid); ok {
		t.front = pid
	}
	return pid, name, ok
}

// refresh looks what is in the foreground now, which names the tab while it runs and after it ends,
// until the next program.
func (h *Host) refresh(t *terminal) {
	if t.pty == nil {
		return
	}
	title, busy := t.title, t.busy
	if h.windows {
		title = t.shell.Name
		if t.scan.title != "" {
			title = programTitle(t.scan.title)
		}
	} else {
		pid, raw, ok := t.foreground()
		if !ok {
			return
		}
		name := programName(raw)
		busy = name != "" && name != t.shell.Name && name != t.shellProcess
		switch {
		case !busy:
			t.program = ""
		case t.program != name:
			t.program = name
			arguments, ok := h.system.Arguments(pid)
			if title = commandTitle(arguments); title == "" {
				title = name
			}
			if !ok {
				go h.askTitle(t, t.pty, pid)
			}
			t.line.started(name)
		}
	}
	if title == t.title && busy == t.busy {
		return
	}
	was := t.busy
	t.title = title
	h.setBusy(t, busy)
	if busy {
		t.completed = false
	} else if was {
		if t.command == nil {
			t.completed = true
		}
		if h.releaseIdle(t) {
			return
		}
	}
	h.tell(t)
}

// askTitle names the tab by the command line of a program in the foreground that only the system's
// own tool can read.
func (h *Host) askTitle(t *terminal, s Shell, pid int) {
	title := commandTitle(h.system.AskArguments(pid))
	h.mu.Lock()
	defer h.mu.Unlock()
	if title == "" || title == t.title || t.pty != s || !t.busy {
		return
	}
	if now, ok := s.Foreground(); ok && now == pid {
		t.title = title
		h.tell(t)
	}
}

func (h *Host) setBusy(t *terminal, busy bool) {
	if t.busy = busy; busy {
		t.line.started(t.program)
	} else {
		t.line.ended()
	}
}

// typed follows what is about to be written to the shell, and finds out who reads it where a program
// runs.
func (h *Host) typed(t *terminal, data string, password bool) {
	t.line.typed(data, t.scan.alternate, password, t.busy)
	if password || h.windows || !t.busy || t.pty == nil || t.program == "" || t.scan.alternate || !t.line.asks() {
		return
	}
	_, raw, ok := t.foreground()
	_, canonical, known := t.pty.Modes()
	t.line.learned(ok && programName(raw) == t.program && known && !canonical)
}

// input takes a client's keys. While an agent's turn uses the terminal only Ctrl+C goes in, and what
// its program or its shell waits for and only the user can answer.
func (h *Host) input(t *terminal, data string) {
	if t.control != nil && !t.control.user && data != ctrlC && !t.password && !t.held {
		return
	}
	now := h.now()
	t.lastUsed = now
	h.flush(t, nil)
	if !h.windows && t.pty != nil {
		if front, ok := t.pty.Foreground(); ok && front != t.front {
			h.refresh(t)
		}
	}
	takeover := t.control != nil && t.control.user
	password := t.password || t.asksPassword()
	t.guard.record(data, takeover, password, now)
	if !password && data != ctrlC && withoutReports(data) != "" {
		t.source = byUser
	}
	h.typed(t, data, password)
	t.lastChecked = "" // The next prompt may be the same one again.
	if endsPassword(data) {
		h.clearPassword(t, true)
	}
	h.startsCommand(t, data, true)
	if t.pty != nil {
		t.pty.Write([]byte(data))
	}
}

// endsPassword says whether keys submit or end a prompt for a password.
func endsPassword(data string) bool { return strings.ContainsAny(data, "\r\n\x03\x04") }

// typeWhenReady types the terminal's command once its shell waits for one. Until then it is held
// back: past the limit the user is told, and it goes in at the prompt behind their answer.
func (h *Host) typeWhenReady(t *terminal) {
	t.ready.stop()
	c := t.command
	if c == nil || t.pty == nil {
		return
	}
	state := shellState{shell: t.shell.Name, paste: t.scan.paste, held: t.heldLine, wasHeld: t.wasHeld}
	if !state.paste && !h.windows {
		h.refresh(t)
		if echo, canonical, ok := t.pty.Modes(); ok {
			state.modes = &modes{echo, canonical}
		}
	}
	since := t.shellStarted
	if t.wasHeld { // Only what follows the user's answer counts.
		since = t.lastOutput
	}
	state.busy, state.tail, state.elapsed = t.busy, t.latest(), h.now()-since
	ready := state.readiness()
	// A prompt that is only likely may still turn bracketed paste on, which several lines need.
	needsPaste := strings.Contains(c.Text, "\n") && !t.scan.paste
	if ready == atPrompt || ready == likelyReady && (!t.limit.on || !needsPaste) {
		if t.held && !needsPaste { // Lines that cannot go in after all stay marked as not started.
			t.held = false
			h.tell(t)
		}
		h.typeCommand(t, c)
		return
	}
	if t.limit.on {
		return
	}
	if state.modes == nil && state.elapsed < emptyLineLimitMs {
		t.ready.start(emptyLineLimitMs - state.elapsed)
	}
	if t.held {
		return
	}
	t.held, t.wasHeld, t.heldLine = true, true, lastLine(state.tail)
	h.tell(t)
	t.settle(isTypedIn)
}

func asPaste(text string) string {
	return pasteStart + strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\r"), "\n", "\r") + pasteEnd
}

func (h *Host) typeCommand(t *terminal, c *command) {
	tell := !h.isPending(t) || t.completed
	signsIn := !t.runs && c.Run && h.signIns[c.Text]
	t.limit.stop()
	t.command = nil
	lines := strings.Contains(c.Text, "\n")
	text := c.Text
	if lines {
		if !t.scan.paste { // Each line would run on its own.
			if !t.runs {
				h.warn("Not typing a multi-line command: the shell has no bracketed paste")
			}
			t.settle(notTyped)
			return
		}
		text = asPaste(text)
	}
	if !t.runs && (lines || !signsIn) { // The user presses Enter.
		h.startsCommand(t, text, true)
		t.line.dirty()
		t.pty.Write([]byte(text))
		return
	}
	t.lastTyped, t.completed = h.now(), false
	follows := h.windows && signsIn
	if !follows {
		h.startsCommand(t, text+"\r", tell)
	}
	t.pty.Write([]byte(text + "\r"))
	t.settle(isTypedIn)
	if follows {
		t.followsSignIn, t.signInStarted = true, h.now()
		h.scheduleSignIns(firstSignInMs)
	}
}

// warn puts a line in the app's log, in English.
func (h *Host) warn(message string) { h.log("warn", message) }

type logLine struct {
	Type    string `json:"type"`
	Level   string `json:"level"`
	Message string `json:"message"`
}

func (h *Host) log(level, message string) {
	h.link.Control(logLine{"terminal-host:log", level, message})
}
