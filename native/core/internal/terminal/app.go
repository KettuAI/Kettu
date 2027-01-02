package terminal

import (
	"encoding/json/v2"

	"github.com/kettuai/kettu/native/core/internal/js"
)

// fromApp is what the app tells the host. The app finds out what differs between systems and is
// asked for nowhere else: the shell to start, its environment and the texts in the user's language.
type fromApp struct {
	Type string `json:"type"`

	Texts        map[string]string `json:"texts"`
	Environments *struct {
		Plain  map[string]string `json:"plain"`
		SignIn map[string]string `json:"signIn"`
	} `json:"environments"`
	Settings *struct {
		ShellPath string `json:"shellPath"`
	} `json:"settings"`
	Projects     []string `json:"projects"`
	AuthCommands []string `json:"authCommands"`

	Paths       []string `json:"paths"`
	Commands    []string `json:"commands"`
	Moves       []move   `json:"moves"`
	SessionIDs  []string `json:"sessionIds"`
	SessionID   *string  `json:"sessionId"`
	RequestID   int      `json:"requestId"`
	ExcludePIDs []int    `json:"excludePids"`
	CallID      int64    `json:"callId"`
	Call        *Call    `json:"call"`
	Shell       *shell   `json:"shell"`
	Reason      string   `json:"reason"` // Why no shell was found.
}

type simple struct {
	Type string `json:"type"`
}

type busyAnswer struct {
	Type      string         `json:"type"`
	RequestID int            `json:"requestId"`
	Terminals []busyTerminal `json:"terminals"`
}

type idleAnswer struct {
	Type      string `json:"type"`
	RequestID int    `json:"requestId"`
	Idle      bool   `json:"idle"`
}

type callAnswer struct {
	Type   string `json:"type"`
	CallID int64  `json:"callId"`
	Answer answer `json:"answer"`
}

// Handle takes a message of the app. What has to wait lets the next one in meanwhile.
func (h *Host) Handle(raw js.Value) {
	var m fromApp
	if err := json.Unmarshal(raw, &m, js.Lenient); err != nil {
		h.link.Control(logLine{"terminal-host:log", "warn", "Ignored a message of the app: " + err.Error()})
		return
	}
	h.mu.Lock()
	if h.ended {
		h.mu.Unlock()
		return
	}
	later := func(do func()) { // It has the lock from here, so it begins before the next message.
		go func() {
			defer h.mu.Unlock()
			do()
		}()
	}
	switch m.Type {
	case "terminal-host:busy-request":
		later(func() {
			h.reply(busyAnswer{"terminal-host:busy", m.RequestID, h.busyNow(m.ExcludePIDs)})
		})
		return
	case "terminal-host:call":
		if m.Call != nil {
			later(func() { h.reply(callAnswer{"terminal-host:answer", m.CallID, h.call(m.Call)}) })
			return
		}
	case "terminal-host:init":
		h.setProjects(m.Projects)
		h.setSignIns(m.AuthCommands)
		h.link.Control(simple{"terminal-host:ready"})
	case "terminal-host:projects":
		h.setProjects(m.Paths)
	case "terminal-host:project-moves":
		h.projectsMoved(m.Moves)
	case "terminal-host:sessions-ended":
		h.endSessions(m.SessionIDs)
	case "terminal-host:auth-commands":
		h.setSignIns(m.Commands)
	case "terminal-host:turn-ended":
		session := ""
		if m.SessionID != nil {
			session = *m.SessionID
		}
		h.turnEnded(session)
	case "terminal-host:shell":
		h.foundShell(m.RequestID, m.Shell, m.Reason)
	case "terminal-host:alive":
		h.link.Control(simple{"terminal-host:alive"})
	case "terminal-host:idle-check":
		h.link.Control(idleAnswer{"terminal-host:idle-status", m.RequestID, len(h.terminals) == 0})
	}
	if m.Settings != nil && m.Settings.ShellPath != h.shellPath {
		h.shellPath, h.shells = m.Settings.ShellPath, nil
	}
	if m.Texts != nil {
		h.texts = m.Texts
	}
	if m.Environments != nil {
		h.plain, h.forLogin = m.Environments.Plain, m.Environments.SignIn
	}
	h.mu.Unlock()
}

// reply answers the app, unless the host ended meanwhile.
func (h *Host) reply(message any) {
	if !h.ended {
		h.link.Control(message)
	}
}

func (h *Host) setSignIns(commands []string) {
	h.signIns = make(map[string]bool, len(commands))
	for _, text := range commands {
		h.signIns[text] = true
	}
}
