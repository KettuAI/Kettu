package terminal

import (
	"encoding/json/v2"
	"fmt"
	"math"
	"slices"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
)

// What clients ask over their ports. They are not trusted: everything is checked before it is used.

const (
	mostID      = 128
	mostPath    = 4096
	mostCommand = 16 << 10
	mostCells   = 1000
	mostAck     = 1_000_000_000
	mostRename  = 256
	// mostInput is the longest input in one message, in bytes.
	mostInput = 64 << 10
)

// params is what a request names, read and checked.
type params struct {
	id, session, data, name, text string

	path       *string
	folder     *string
	command    *command
	cols, rows int
	chars      int
}

// fields reads the members of a request's params, and keeps the first thing that is wrong.
type fields struct {
	all js.Object
	err error
}

func (f *fields) wrong(text string, values ...any) {
	if f.err == nil {
		f.err = &failure{"invalid_params", fmt.Sprintf(text, values...)}
	}
}

func readFields(raw js.Value, allowed ...string) *fields {
	f := &fields{all: raw.Object()}
	if f.all == nil {
		f.wrong("params must be an object")
	}
	for _, member := range raw.Members() {
		if !slices.Contains(allowed, member.Name) {
			f.wrong(`Unknown parameter "%s"`, member.Name)
		}
	}
	return f
}

func (f *fields) text(key string, most int) string {
	text, ok := f.all[key].String()
	if !ok || text == "" || units(text) > most {
		f.wrong(`"%s" must be a non-empty string of at most %d characters`, key, most)
	}
	return text
}

func (f *fields) number(key string, least, most int) int {
	n, ok := f.all[key].Number()
	if !ok || n != math.Trunc(n) || n < float64(least) || n > float64(most) {
		f.wrong(`"%s" must be an integer from %d to %d`, key, least, most)
		return 0
	}
	return int(n)
}

func (f *fields) path(key string) *string {
	path := f.text(key, mostPath)
	if strings.Contains(path, "\x00") {
		f.wrong(`"%s" must not contain NUL`, key)
	}
	return &path
}

func (f *fields) id() string { return f.text("id", mostID) }

// commandText takes tabs and line feeds, which are part of a command; any other control character
// could act as a key.
func (f *fields) commandText(key, name string) string {
	text := f.text(key, mostCommand)
	if strings.ContainsFunc(text, func(r rune) bool { return r < 0x20 && r != '\t' && r != '\n' || r == 0x7f }) {
		f.wrong(`"%s" must not contain control characters`, name)
	}
	return text
}

// folderInside is a folder of the project, relative to it, which must not climb out of it.
func (f *fields) folderInside() *string {
	folder := f.path("folder")
	parts := strings.FieldsFunc(*folder, func(r rune) bool { return r == '/' || r == '\\' })
	drive := len(*folder) > 1 && (*folder)[1] == ':' && ((*folder)[0]|0x20) >= 'a' && ((*folder)[0]|0x20) <= 'z'
	if drive || strings.HasPrefix(*folder, "/") || strings.HasPrefix(*folder, `\`) || slices.Contains(parts, "..") {
		f.wrong(`"folder" must be a path inside the project`)
	}
	return folder
}

// request is one of the things a client may ask.
type request struct {
	read func(js.Value) (params, error)
	// waits: it may take a while, and the requests behind it are looked at meanwhile.
	waits bool
	// quiet: there are too many to log, or it holds what the user types.
	quiet bool
	do    func(*Host, *port, params) (any, error)
}

func onlyID(raw js.Value) (params, error) {
	f := readFields(raw, "id")
	return params{id: f.id()}, f.err
}

// forTerminal is a request about one terminal, which has to be there.
func forTerminal(do func(*Host, *port, *terminal, params) (any, error)) func(*Host, *port, params) (any, error) {
	return func(h *Host, p *port, with params) (any, error) {
		t, err := h.get(with.id)
		if err != nil {
			return nil, err
		}
		return do(h, p, t, with)
	}
}

func (h *Host) infoOf(t *terminal, err error) (any, error) {
	if err != nil {
		return nil, err
	}
	return h.info(t), nil
}

var requests = map[string]request{
	"terminals.create": {
		waits: true,
		read: func(raw js.Value) (params, error) {
			f := readFields(raw, "projectPath", "folder", "sessionId", "cols", "rows", "command")
			p := params{path: f.path("projectPath")}
			if f.all.Has("folder") {
				p.folder = f.folderInside()
			}
			if f.all.Has("sessionId") {
				p.session = f.text("sessionId", mostID)
			}
			p.cols, p.rows = f.number("cols", 1, mostCells), f.number("rows", 1, mostCells)
			if f.all.Has("command") && f.err == nil {
				c := readFields(f.all["command"], "text", "run")
				p.command = &command{Text: c.commandText("text", "command.text"), Run: c.all["run"].IsTrue()}
				if !c.all["run"].IsBool() {
					c.wrong(`"command.run" must be a boolean`)
				}
				f.err = c.err
			}
			return p, f.err
		},
		do: func(h *Host, on *port, p params) (any, error) {
			return h.infoOf(h.open(opening{
				path: *p.path, folder: p.folder, session: p.session, cols: p.cols, rows: p.rows, command: p.command, port: on,
			}))
		},
	},
	"terminals.signIn": {
		waits: true,
		read: func(raw js.Value) (params, error) {
			f := readFields(raw, "command", "cols", "rows")
			p := params{text: f.commandText("command", "command")}
			p.cols, p.rows = f.number("cols", 1, mostCells), f.number("rows", 1, mostCells)
			return p, f.err
		},
		do: func(h *Host, on *port, p params) (any, error) {
			return h.infoOf(h.signInAt(on, p.text, p.cols, p.rows))
		},
	},
	"terminals.list": {
		waits: true,
		read: func(raw js.Value) (p params, err error) {
			if raw.IsNull() {
				return p, nil
			}
			f := readFields(raw, "projectPath")
			if f.all.Has("projectPath") {
				p.path = f.path("projectPath")
			}
			return p, f.err
		},
		do: func(h *Host, _ *port, p params) (any, error) { return h.list(p.path), nil },
	},
	"terminals.assign": {
		waits: true,
		read: func(raw js.Value) (params, error) {
			f := readFields(raw, "projectPath", "sessionId")
			return params{path: f.path("projectPath"), session: f.text("sessionId", mostID)}, f.err
		},
		do: func(h *Host, _ *port, p params) (any, error) {
			h.assign(*p.path, p.session)
			return nil, nil
		},
	},
	"terminals.attach": {read: onlyID, do: forTerminal(func(h *Host, on *port, t *terminal, _ params) (any, error) {
		return h.attach(on, t), nil
	})},
	"terminals.detach": {read: onlyID, do: func(h *Host, on *port, p params) (any, error) {
		if t := h.find(p.id); t != nil {
			h.detach(on, t)
		}
		return nil, nil
	}},
	"terminals.input": {
		quiet: true,
		read: func(raw js.Value) (params, error) {
			f := readFields(raw, "id", "data")
			id := f.id()
			data, ok := f.all["data"].String()
			if !ok || len(data) > mostInput {
				f.wrong(`"data" must be a string of at most %d bytes`, mostInput)
			}
			return params{id: id, data: data}, f.err
		},
		do: forTerminal(func(h *Host, _ *port, t *terminal, p params) (any, error) {
			h.input(t, p.data)
			return nil, nil
		}),
	},
	"terminals.resize": {
		read: func(raw js.Value) (params, error) {
			f := readFields(raw, "id", "cols", "rows")
			return params{id: f.id(), cols: f.number("cols", 1, mostCells), rows: f.number("rows", 1, mostCells)}, f.err
		},
		do: forTerminal(func(h *Host, _ *port, t *terminal, p params) (any, error) {
			h.resize(t, p.cols, p.rows)
			return nil, nil
		}),
	},
	"terminals.ack": {
		quiet: true,
		read: func(raw js.Value) (params, error) {
			f := readFields(raw, "id", "chars")
			return params{id: f.id(), chars: f.number("chars", 0, mostAck)}, f.err
		},
		do: forTerminal(func(h *Host, on *port, t *terminal, p params) (any, error) {
			h.ack(on, t, p.chars)
			return nil, nil
		}),
	},
	"terminals.kill": {read: onlyID, do: forTerminal(func(h *Host, _ *port, t *terminal, _ params) (any, error) {
		h.kill(t)
		return nil, nil
	})},
	"terminals.restart": {
		waits: true, read: onlyID,
		do: forTerminal(func(h *Host, _ *port, t *terminal, _ params) (any, error) { return h.infoOf(t, h.restart(t)) }),
	},
	"terminals.rename": {
		read: func(raw js.Value) (params, error) {
			f := readFields(raw, "id", "name")
			name, ok := f.all["name"].String()
			if !ok || units(name) > mostRename { // The tab's own limit is for the rename to hold.
				f.wrong(`"name" must be a string of at most %d characters`, mostRename)
			}
			return params{id: f.id(), name: name}, f.err
		},
		do: forTerminal(func(h *Host, _ *port, t *terminal, p params) (any, error) {
			return h.infoOf(t, h.rename(t, p.name, byUser))
		}),
	},
	"terminals.takeOver": {read: onlyID, do: forTerminal(func(h *Host, _ *port, t *terminal, _ params) (any, error) {
		return h.takeOver(t), nil
	})},
	"terminals.handBack": {read: onlyID, do: forTerminal(func(h *Host, _ *port, t *terminal, _ params) (any, error) {
		return h.handBack(t), nil
	})},
}

// Connect serves a client's port: a window's, or that of the paired device named. It says whether
// the host still takes one.
func (h *Host) Connect(number int, device string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.ended {
		return false
	}
	h.ports = append(h.ports, &port{number: number, device: device, open: true})
	return true
}

// Disconnect: the port is gone. Nothing waits for what it has not acknowledged any more.
func (h *Host) Disconnect(number int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	at := slices.IndexFunc(h.ports, func(p *port) bool { return p.number == number })
	if at < 0 {
		return
	}
	p := h.ports[at]
	p.open = false
	h.ports = slices.Delete(h.ports, at, at+1)
	for _, t := range h.terminals {
		h.detach(p, t)
	}
}

func (h *Host) port(number int) *port {
	for _, p := range h.ports {
		if p.number == number {
			return p
		}
	}
	return nil
}

type response struct {
	Type   string `json:"type"`
	ID     int64  `json:"id"`
	Result any    `json:"result"`
}

type refusal struct {
	Type  string   `json:"type"`
	ID    int64    `json:"id"`
	Error *failure `json:"error"`
}

type requestLog struct {
	Type   string   `json:"type"`
	Method string   `json:"method"`
	Params js.Value `json:"params"`
	Device orNull   `json:"device"`
}

// Receive takes a client's message. Requests are looked at in the order they come; what has to wait
// lets the next one in meanwhile.
func (h *Host) Receive(number int, message js.Value) {
	var m struct {
		Type   js.Value `json:"type"`
		ID     js.Value `json:"id"`
		Method js.Value `json:"method"`
		Params js.Value `json:"params"`
	}
	err := json.Unmarshal(message, &m, js.Lenient)
	kind, _ := m.Type.String()
	id, whole := m.ID.SafeInteger()
	if err != nil || kind != "notify" && (kind != "request" || !whole) {
		h.mu.Lock()
		defer h.mu.Unlock()
		h.warn("Ignored a malformed message")
		return
	}
	answer := func(result any, err error) {
		if kind == "notify" || h.port(number) == nil { // Nobody waits for what became of it.
			return
		}
		to := []int{number}
		if err == nil {
			h.link.Send(to, response{"response", id, result})
			return
		}
		f, ok := err.(*failure)
		if !ok {
			f = &failure{"internal", err.Error()}
		}
		h.link.Send(to, refusal{"error", id, f})
	}
	method, named := m.Method.String()
	if !named {
		method = string(m.Method)
	}
	asked, known := requests[method]
	var with params
	if known = known && named; known {
		with, err = asked.read(m.Params)
	}
	h.mu.Lock()
	p := h.port(number)
	switch {
	case p == nil:
	case !known:
		answer(nil, &failure{"unknown_method", fmt.Sprintf(`Unknown method "%s"`, method)})
	case err != nil:
		answer(nil, err)
	default:
		if !asked.quiet {
			h.link.Control(requestLog{"terminal-host:request", method, m.Params, orNull(p.device)})
		}
		if asked.waits {
			go func() { // It has the lock from here, so it begins before the next request.
				defer h.mu.Unlock()
				answer(asked.do(h, p, with))
			}()
			return
		}
		answer(asked.do(h, p, with))
	}
	h.mu.Unlock()
}
