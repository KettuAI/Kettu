package terminal

import (
	"encoding/json/jsontext"
	"slices"
	"unicode/utf8"
)

// tailUnits is how much of the latest output is kept to read the line the cursor waits on, in the
// app's characters. It is enough to outlast the blank lines Windows pads a screen with.
const tailUnits = 8192

// command is what is typed into a new terminal once its shell waits for one.
type command struct {
	Text string `json:"text"`
	Run  bool   `json:"run"`
}

// owner is the agent that opened a terminal with its tools, or whose reply the user ran a block of.
type owner struct {
	AgentID   string `json:"agentId"`
	SessionID string `json:"sessionId"`
	FromReply bool   `json:"fromReply,omitzero"`
}

const (
	byUser  = "user"
	byAgent = "agent"
)

type terminal struct {
	id, project string
	// session is the one it belongs to, "" for its project's New session, which hands it on.
	session string
	shell   *shell
	// title is what it runs or ran last, name what the user or the agent called its tab.
	title, name, namedBy string
	created              int64
	owner                *owner
	allowed              bool // The session's agent may use it though the user opened it.
	asks                 bool // A card asks the user whether it may.
	signIn               bool // Runs an agent's sign-in in the home folder, in no project.
	cwd                  string
	cols, rows           int

	pty      Shell
	exit     *int
	closed   bool
	restarts queue
	control  *control

	busy bool // Another program than the shell is in the foreground.
	// program is that program while it runs, and shellProcess the name there at the shell's first
	// output: bash, when /bin/sh is bash.
	program, shellProcess string
	front                 int  // The process in the foreground when its name was last read.
	started               bool // The shell printed something.
	completed             bool // The last command surely ended.
	password              bool // Its program waits for the user to type one.
	waiter                string
	source                string // Whose command runs: byUser or byAgent.

	replay      replay
	agentReplay *replay // What its agent may read, nil while that is all of `replay`.
	guard       guard
	scan        scanner
	cursor      cursor
	line        lineInput
	tail        []byte
	lastOutput  int64
	lastUsed    int64
	lastTyped   int64 // When a command was typed last, 0 for never.
	lastResize  int64 // On Windows, 0 once it no longer counts.
	lastChecked string
	seen        bool // A client read its replay.
	answered    bool // It was told where the cursor is, as no client was there to.
	waits       int  // The agent's calls that wait on it.

	ports     []*port
	flow      flow
	devices   deviceFlow
	pending   []byte
	flushed   int64
	arrived   int64
	busySince int64

	batch, titleCheck, quiet, orphan *timer

	// command is typed once the shell waits for one.
	command       *command
	runs          bool // It runs by itself: an agent's, a reply's block or a project's script.
	held          bool // The user was told that the shell asks something first.
	wasHeld       bool
	heldLine      string // The last line then.
	shellStarted  int64
	ready, limit  *timer
	typing        *typing
	block         string // The file of a block the shell has not read yet.
	windowsPrompt *string
	watch         *windowsCommand
	background    map[int]bool
	followsSignIn bool
	signInStarted int64
}

// typing is a call that waits until the command is typed.
type typing struct {
	done chan struct{}
	how  typed
}

type typed int

const (
	notTyped typed = iota
	isTypedIn
	superseded
)

func (t *terminal) settle(how typed) {
	if t.typing != nil {
		t.typing.how = how
		close(t.typing.done)
		t.typing = nil
	}
}

// sessionOf is the session a terminal serves: the one it belongs to, else its agent's.
func (t *terminal) sessionOf() string {
	if t.session == "" && t.owner != nil {
		return t.owner.SessionID
	}
	return t.session
}

// keep adds output to the tail.
func (t *terminal) keep(data []byte) {
	const most = tailUnits * 3 // No character is longer in UTF-8 than three bytes for each of its units.
	if len(data) >= most {
		t.tail = append(t.tail[:0], data[len(data)-most:]...)
		return
	}
	if len(t.tail)+len(data) > 2*most {
		t.tail = t.tail[:copy(t.tail, t.tail[len(t.tail)-most:])]
	}
	t.tail = append(t.tail, data...)
}

func cutTail(tail []byte) string {
	tail = tail[max(0, len(tail)-tailUnits*3):]
	for len(tail) > 0 && !utf8.RuneStart(tail[0]) {
		tail = tail[1:]
	}
	return lastUnits(string(tail), tailUnits)
}

func (t *terminal) latest() string { return cutTail(t.tail) }

// cursorLine is the line the cursor is on.
func (t *terminal) cursorLine() string {
	return cursorLine(cutTail(t.tail[slices.Index(t.tail, '\n')+1:]))
}

// orNull is a text that is null for the app when there is none.
type orNull string

// MarshalJSONTo writes the text or null.
func (s orNull) MarshalJSONTo(e *jsontext.Encoder) error {
	if s == "" {
		return e.WriteToken(jsontext.Null)
	}
	return e.WriteToken(jsontext.String(string(s)))
}

// Info is a terminal as the app and its devices see it.
type Info struct {
	ID               string       `json:"id"`
	ProjectPath      string       `json:"projectPath"`
	SessionID        orNull       `json:"sessionId"`
	Shell            string       `json:"shell"`
	Title            string       `json:"title"`
	Name             orNull       `json:"name"`
	NamedBy          orNull       `json:"namedBy"`
	Busy             bool         `json:"busy"`
	ExitCode         *int         `json:"exitCode"`
	CreatedAt        int64        `json:"createdAt"`
	Owner            *owner       `json:"owner"`
	AgentAllowed     bool         `json:"agentAllowed"`
	AgentAsks        bool         `json:"agentAsks,omitzero"`
	Control          controlState `json:"control"`
	Waiting          orNull       `json:"waiting"`
	WaitingSource    orNull       `json:"waitingSource"`
	CommandHeld      bool         `json:"commandHeld,omitzero"`
	CommandPending   bool         `json:"commandPending,omitzero"`
	CommandCompleted bool         `json:"commandCompleted,omitzero"`
	LocalURL         orNull       `json:"localUrl"`
	SignIn           bool         `json:"signIn,omitzero"`
}

func (h *Host) info(t *terminal) Info {
	info := Info{
		ID: t.id, ProjectPath: t.project, SessionID: orNull(t.session), Shell: t.shell.Name, Title: t.title,
		Name: orNull(t.name), NamedBy: orNull(t.namedBy), Busy: t.busy, ExitCode: t.exit, CreatedAt: t.created,
		Owner: t.owner, AgentAllowed: t.allowed, AgentAsks: t.asks, Control: t.control.state(),
		CommandHeld: t.held, CommandPending: h.isPending(t), CommandCompleted: t.completed && t.command == nil && !t.busy,
		LocalURL: orNull(t.scan.url), SignIn: t.signIn,
	}
	if t.password {
		info.Waiting, info.WaitingSource = "password", orNull(t.waiter)
	}
	return info
}

// agentTerminal is a terminal as its agent sees it.
type agentTerminal struct {
	ID       string `json:"id"`
	Shell    string `json:"shell"`
	Title    string `json:"title"`
	Name     orNull `json:"name"`
	NamedBy  orNull `json:"namedBy"`
	Busy     bool   `json:"busy"`
	Held     bool   `json:"held,omitzero"`
	ExitCode *int   `json:"exitCode"`
	Password bool   `json:"password"`
	Opener   string `json:"opener"`
	Usable   bool   `json:"usable"`
}

func (t *terminal) agentView() *agentTerminal {
	view := &agentTerminal{
		ID: t.id, Shell: t.shell.Name, Title: t.title, Name: orNull(t.name), NamedBy: orNull(t.namedBy),
		Busy: t.runsCommand(), Held: t.held, ExitCode: t.exit, Password: t.password,
		Opener: byUser, Usable: t.owner != nil || t.allowed,
	}
	if t.owner != nil {
		view.Opener = byAgent
		if t.owner.FromReply {
			view.Opener = "reply"
		}
	}
	return view
}

// runsCommand says whether a command runs, or may: one whose end is not certain counts.
func (t *terminal) runsCommand() bool { return t.busy || t.watch != nil || t.followsSignIn }

// port is one client's connection.
type port struct {
	number int
	device string // The paired device it serves, "" for a window.
	open   bool
}

func (t *terminal) has(p *port) bool { return slices.Contains(t.ports, p) }
