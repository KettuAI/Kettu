package terminal

import (
	"path/filepath"
	"strings"
	"time"
)

// pathWait is how long a path may take to look up, as on a network disk that is gone.
const pathWait = 3 * time.Second

// project is a folder a terminal may open in.
type project struct {
	path string // As the app knows it.
	cwd  string // Where it really is, for the shell.
}

// projectSet is the projects the app named last, by where they really are. Each is looked up on its
// own, so a disk that hangs holds up no other.
type projectSet struct {
	known   map[string]knownProject
	pending int
	changed chan struct{}
}

type knownProject struct {
	project
	order int
}

// real is where a path leads, "" when it does not exist or its disk does not answer.
func (h *Host) real(path string) string {
	found := make(chan string, 1)
	go func() {
		real, err := h.system.RealPath(path)
		if err != nil {
			real = ""
		}
		found <- real
	}()
	select {
	case real := <-found:
		return real
	case <-time.After(pathWait):
		return ""
	}
}

// key is how two real paths compare: in any case on Windows, as its disks have them.
func (h *Host) key(real string) string {
	if h.windows {
		return strings.ToLower(real)
	}
	return real
}

func (h *Host) setProjects(paths []string) {
	set := &projectSet{known: map[string]knownProject{}, pending: len(paths), changed: make(chan struct{})}
	h.projects = set
	for i, path := range paths {
		go func() {
			cwd := h.real(filepath.Clean(path))
			h.mu.Lock()
			defer h.mu.Unlock()
			if cwd != "" {
				key := h.key(cwd)
				if before, ok := set.known[key]; !ok || i > before.order { // Of two, the last one.
					set.known[key] = knownProject{project{path, cwd}, i}
				}
			}
			set.pending--
			close(set.changed)
			set.changed = make(chan struct{})
		}()
	}
}

// match is the project a path names. Paths are compared by where they lead, never as they are
// written. It may wait.
func (h *Host) match(path string) (p project, ok bool) {
	if !filepath.IsAbs(path) {
		return p, false
	}
	var real string
	h.wait(func() { real = h.real(filepath.Clean(path)) })
	if real == "" {
		return p, false
	}
	for set, key := h.projects, h.key(real); ; {
		if known, ok := set.known[key]; ok {
			return known.project, true
		}
		if set.pending == 0 {
			return p, false
		}
		changed := set.changed
		h.wait(func() { <-changed })
	}
}

// folderIn is where a folder of the project really is, "" when that is outside the project or there
// is none. It may wait.
func (h *Host) folderIn(p project, folder string) string {
	var real string
	h.wait(func() { real = h.real(filepath.Join(p.cwd, folder)) })
	top, key := h.key(p.cwd), h.key(real)
	if real != "" && (key == top || strings.HasPrefix(key, strings.TrimSuffix(top, separator)+separator)) {
		return real
	}
	return ""
}

const separator = string(filepath.Separator)

// move is a project that got another folder.
type move struct {
	ID   string  `json:"id"`
	From string  `json:"from"`
	To   string  `json:"to"`
	At   float64 `json:"at"`
}

// moved is a path under the new folder, when it is the old one or inside it.
func (h *Host) moved(path string, m move) (string, bool) {
	from := strings.TrimRight(m.From, `/`+separator)
	if len(path) < len(from) || h.key(path[:len(from)]) != h.key(from) {
		return "", false
	}
	rest := path[len(from):]
	if rest == "" {
		return m.To, true
	}
	if rest[0] != '/' && rest[0] != filepath.Separator {
		return "", false
	}
	return strings.TrimRight(m.To, `/`+separator) + rest, true
}

// projectsMoved has the terminals of projects that got another folder stay their own, whatever
// folder they are in. Each move is made once, and only for terminals from before it, as the old
// folder may be another project's since.
func (h *Host) projectsMoved(moves []move) {
	for _, m := range moves {
		if h.moves[m.ID] {
			continue
		}
		h.moves[m.ID] = true
		for _, t := range h.terminals {
			if t.signIn || float64(t.created) > m.At {
				continue
			}
			if path, ok := h.moved(t.project, m); ok && path != t.project {
				t.project = path
				h.tell(t)
			}
		}
	}
}
