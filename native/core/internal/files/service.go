// Package files lists the files of the projects the app shows and tells when they change. What was
// read of a project is kept and only what changed is looked at again; Git alone decides what its
// rules ignore. The lists are those of src/agent-host/files.ts, in the same order.
package files

import (
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/kettuai/kettu/native/core/internal/pipe"
)

const (
	// listedAtOnce projects are listed beside one another.
	listedAtOnce = 3
	// keptFor is how long a project nobody looks at is remembered.
	keptFor = 5 * time.Minute
)

type reply struct {
	Service string         `json:"service"`
	Type    string         `json:"type"`
	ID      int64          `json:"id,omitzero"`
	List    jsontext.Value `json:"list,omitzero"`
	Error   *failure       `json:"error,omitzero"`
	Root    string         `json:"root,omitzero"`
	Names   *[]string      `json:"names,omitzero"`
	Level   string         `json:"level,omitzero"`
	Message string         `json:"message,omitzero"`
}

// failure is why there is no list. It says nothing when the project is not there or cannot be read,
// which the app finds out again in its own way.
type failure struct {
	Git     *gitError `json:"git,omitzero"`
	Message string    `json:"message,omitzero"`
}

func failureOf(err error) *failure {
	var git *gitError
	var folder *folderError
	switch {
	case errors.As(err, &git):
		return &failure{Git: git}
	case errors.Is(err, errMissing), errors.As(err, &folder):
		return &failure{}
	}
	return &failure{Message: err.Error()}
}

// Service lists the projects the app asks for.
type Service struct {
	out    *pipe.Writer
	limits Limits

	mu       sync.Mutex // Guards all below.
	git      *git
	projects map[string]*project
	scans    map[*project]*scan // Those that have not begun.
	drops    map[*project]*time.Timer

	gate gate
}

// Open starts the service.
func Open(out *pipe.Writer, limits Limits) *Service {
	s := &Service{
		out: out, limits: limits, git: &git{}, projects: map[string]*project{},
		scans: map[*project]*scan{}, drops: map[*project]*time.Timer{},
	}
	s.gate.changed.L = &s.gate.mu
	return s
}

func (s *Service) send(message reply) {
	message.Service = "files"
	s.out.Send(message)
}

// scan is a listing that has not begun. All who ask for the same project until then share it.
type scan struct {
	askers     []asking
	background bool // Nobody waits for it. Guarded by the gate.
}

type asking struct {
	id    int64
	known string
}

// Handle takes one request.
func (s *Service) Handle(request *pipe.Request) {
	var body struct {
		Root       string            `json:"root"`
		Folder     string            `json:"folder"`
		Known      string            `json:"known"`
		Background bool              `json:"background"`
		Git        string            `json:"git"`
		Env        map[string]string `json:"env"`
	}
	if err := request.Read(&body); err != nil {
		fmt.Fprintln(os.Stderr, "a request about files cannot be read:", err)
		return
	}
	switch request.Op {
	case "git":
		git := newGit(body.Git, body.Env)
		s.mu.Lock()
		s.git = git
		s.mu.Unlock()
	case "list":
		s.list(body.Root, asking{request.ID, body.Known}, body.Background)
	case "watch":
		go s.use(body.Root).watchNow()
	case "unwatch":
		if p := s.known(body.Root); p != nil {
			p.reporter.want(false)
		}
	case "read":
		if p := s.known(body.Root); p != nil {
			folder := strings.Trim(strings.ReplaceAll(body.Folder, "\\", "/"), "/")
			if os.PathSeparator == '/' {
				folder = strings.Trim(body.Folder, "/")
			}
			go p.read(folder)
		}
	default:
		fmt.Fprintf(os.Stderr, "no request about files is called %q\n", request.Op)
	}
}

func (s *Service) known(root string) *project {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.projects[root]
}

// use gives a project, and keeps it for a while from now on.
func (s *Service) use(root string) *project {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.projects[root]
	if p == nil {
		p = newProject(root, &s.limits,
			func(message string) { s.send(reply{Type: "log", Level: "warn", Message: message}) },
			func(names []string) {
				told := reply{Type: "changed", Root: root}
				if names != nil {
					told.Names = &names
				}
				s.send(told)
			})
		s.projects[root] = p
		s.drops[p] = time.AfterFunc(keptFor, func() { s.drop(p) })
	}
	s.drops[p].Reset(keptFor)
	return p
}

// drop forgets a project nobody looked at for a while.
func (s *Service) drop(p *project) {
	s.mu.Lock()
	if p.reporter.isWanted() || s.scans[p] != nil {
		s.drops[p].Reset(keptFor)
		s.mu.Unlock()
		return
	}
	delete(s.projects, p.root)
	delete(s.drops, p)
	s.mu.Unlock()
	p.close()
}

func (s *Service) list(root string, who asking, background bool) {
	p := s.use(root)
	s.mu.Lock()
	defer s.mu.Unlock()
	if waiting := s.scans[p]; waiting != nil {
		waiting.askers = append(waiting.askers, who)
		if !background {
			s.gate.raise(waiting)
		}
		return
	}
	one := &scan{askers: []asking{who}, background: background}
	s.scans[p] = one
	go s.run(p, one)
}

func (s *Service) run(p *project, one *scan) {
	p.turn.Lock()
	defer p.turn.Unlock()
	s.gate.enter(one)
	defer s.gate.leave()
	// From here on a change may come too late for it, so whoever asks now gets another one.
	s.mu.Lock()
	delete(s.scans, p)
	git := s.git
	s.mu.Unlock()
	found, err := p.list(git, func(digest string) bool {
		for _, who := range one.askers {
			if who.known != digest {
				return false
			}
		}
		return true
	})
	for _, who := range one.askers {
		switch {
		case err != nil:
			s.send(reply{Type: "error", ID: who.id, Error: failureOf(err)})
		case who.known == found.digest:
			text := fmt.Sprintf(`{"paths":[],"folders":[],"truncated":%t,"digest":%q,"unchanged":true}`, found.truncated, found.digest)
			s.send(reply{Type: "list", ID: who.id, List: jsontext.Value(text)})
		default:
			text := fmt.Appendf(found.text[:len(found.text)-1:len(found.text)-1], `,"digest":%q}`, found.digest)
			s.send(reply{Type: "list", ID: who.id, List: jsontext.Value(text)})
		}
	}
}

// Close ends everything the service started.
func (s *Service) Close() error {
	s.mu.Lock()
	projects := make([]*project, 0, len(s.projects))
	for _, p := range s.projects {
		projects = append(projects, p)
	}
	s.mu.Unlock()
	for _, p := range projects {
		p.close()
	}
	return nil
}

// gate lets a few listings run at once. One that nobody waits for lets the others go first.
type gate struct {
	mu      sync.Mutex
	changed sync.Cond
	running int
	urgent  int // Those waiting that somebody waits for.
}

func (g *gate) enter(one *scan) {
	g.mu.Lock()
	defer g.mu.Unlock()
	counted := false
	for {
		if !one.background && !counted {
			g.urgent++
			counted = true
		}
		if g.running < listedAtOnce && (!one.background || g.urgent == 0) {
			break
		}
		g.changed.Wait()
	}
	if counted {
		g.urgent--
	}
	g.running++
	g.changed.Broadcast()
}

func (g *gate) leave() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.running--
	g.changed.Broadcast()
}

func (g *gate) raise(one *scan) {
	g.mu.Lock()
	defer g.mu.Unlock()
	one.background = false
	g.changed.Broadcast()
}
