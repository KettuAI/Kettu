package files

import (
	"errors"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kettuai/kettu/native/core/internal/files/watch"
)

const (
	// mostRemembered is how many folders of a project are kept; a larger one is read anew each time.
	mostRemembered = 100_000
	// askerIdle is how long a Git waits for the next question.
	askerIdle = 10 * time.Second
)

// errMissing says that the project's folder is not there.
var errMissing = errors.New("the project's folder is not there")

// project is a folder whose files are listed. What was read of it is kept as long as all changes in
// it are told, and only what changed is looked at again.
type project struct {
	root     string
	limits   *Limits
	log      func(message string)
	reporter reporter

	// current is where the watcher notes changes.
	current atomic.Pointer[disk]
	gone    atomic.Bool // The watched folder was deleted or moved.

	turn   sync.Mutex // Held by the listing that runs; guards all below.
	closed bool
	disk   *disk
	// unsure says that changes may go by untold, so nothing that was read is kept.
	unsure    bool
	digest    string
	truncated bool
	idle      *time.Timer
	failing   bool // Watching failed, and that was logged.

	mu           sync.Mutex // Guards what listings of repositories beside one another share.
	repositories map[string]*repository
	links        bool // The list depends on what the watcher does not tell, such as where links lead.
}

func newProject(root string, limits *Limits, log func(string), tell func([]string)) *project {
	p := &project{
		root: root, limits: limits, log: log, reporter: reporter{tell: tell},
		repositories: map[string]*repository{},
	}
	p.idle = time.AfterFunc(askerIdle, func() {
		p.turn.Lock()
		defer p.turn.Unlock()
		p.closeAskers()
	})
	p.idle.Stop()
	return p
}

// start watches the folder and forgets what was read of another one.
func (p *project) start(root string) {
	p.stop()
	d := newDisk(root, nil)
	p.current.Store(d)
	p.gone.Store(false)
	watcher, err := watch.New(root, watch.Events{
		Changed: func(path string, came bool) {
			if relative, ok := d.relative(path); ok {
				d.note(relative, came)
				p.reporter.note(relative)
			}
		},
		Lost: func() {
			d.miss()
			p.reporter.noteAll()
		},
		Gone: func() {
			d.miss()
			if !p.gone.Swap(true) {
				p.reporter.noteAll()
				go p.await()
			}
		},
	})
	p.disk = d
	if err != nil {
		if !p.failing {
			p.log("Watching the files of " + p.root + " failed: " + err.Error())
		}
		p.failing, p.unsure = true, true
		return
	}
	d.watcher = watcher
	p.failing, p.unsure = false, !watch.Local(root)
}

func (p *project) stop() {
	p.forget()
	if p.disk != nil && p.disk.watcher != nil {
		p.disk.watcher.Close()
	}
	p.disk, p.digest = nil, ""
}

// forget drops everything that was read, so that the next listing starts anew.
func (p *project) forget() {
	for at, r := range p.repositories {
		r.closeAsker()
		delete(p.repositories, at)
	}
	if d := p.disk; d != nil {
		d.mu.Lock()
		clear(d.folders)
		clear(d.junctions)
		d.mu.Unlock()
	}
	p.digest = ""
}

// ready starts the watching where there is none and applies what changed. Changed tells whether the
// list may be another one than the last.
func (p *project) ready() (changed bool, err error) {
	for {
		root, err := watch.RealPath(p.root)
		if err != nil {
			p.stop()
			return false, errMissing
		}
		if info, err := os.Stat(root); err != nil || !info.IsDir() {
			p.stop()
			return false, errMissing
		}
		if p.disk == nil || p.gone.Load() || p.disk.root != root || p.disk.watcher == nil {
			p.start(root)
		}
		if p.disk.watcher != nil {
			p.disk.watcher.Flush()
		}
		if !p.gone.Load() {
			break
		}
	}
	d := p.disk
	if !p.unsure {
		d.verify()
	}
	d.mu.Lock()
	changed = d.changed
	again := p.unsure || d.lost || d.partly
	rules := d.rules
	d.changed, d.lost, d.rules = false, false, set{}
	d.mu.Unlock()
	d.round++
	if again {
		p.forget()
		return true, nil
	}
	for path := range rules {
		d.undecide(path)
		for _, r := range p.repositories {
			if within(path, keyOf(r.at)) {
				r.closeAsker()
			}
		}
	}
	for at, r := range p.repositories {
		if !r.sameRules() {
			r.closeAsker()
			delete(p.repositories, at)
			changed = true
		} else if stampOf(r.indexFile()) != r.index {
			changed = true
		}
	}
	return changed || p.links || len(d.junctions) > 0 || p.repositories[""] == nil && mayBeIn(d.root), nil
}

// answer is a list as the app gets it.
type answer struct {
	text      []byte // Empty when all who asked know the list.
	digest    string
	truncated bool
}

// list lists the project. Known tells whether all who asked have the list of a digest already.
func (p *project) list(g *git, known func(digest string) bool) (*answer, error) {
	found, err := p.listOnce(g, known)
	// Git stops at a name it cannot check, as when a folder became a link since it was read.
	if failed := (*gitError)(nil); errors.As(err, &failed) && failed.Failure == "error" {
		found, err = p.listOnce(g, known)
	}
	return found, err
}

func (p *project) listOnce(g *git, known func(digest string) bool) (*answer, error) {
	p.idle.Stop()
	changed, err := p.ready()
	if err != nil {
		return nil, err
	}
	if !changed && p.digest != "" && known(p.digest) {
		p.rest()
		return &answer{digest: p.digest, truncated: p.truncated}, nil
	}
	defer p.rest()
	p.digest, p.links = "", false
	l := &listing{project: p, git: g}
	list, err := l.ofRepository("", p.limits.List, 0)
	if errors.Is(err, errNoAnswer) {
		list, err = l.walk("", p.limits.List, 0, p.limits.Depth)
	}
	if err != nil {
		p.forget()
		return nil, err
	}
	text, digest := list.JSON()
	p.digest, p.truncated = digest, list.truncated
	p.unsure = p.disk.watcher == nil || len(p.disk.folders) > mostRemembered || !watch.Local(p.disk.root)
	for _, r := range p.repositories {
		p.links = p.links || r.odd
	}
	p.reporter.listed(list.ignoredFolders)
	p.follow(p.reporter.readFolders())
	return &answer{text, digest, list.truncated}, nil
}

// rest lets go of the Gits that wait for questions, a while after the last one.
func (p *project) rest() {
	if letGo {
		p.closeAskers()
		return
	}
	p.idle.Reset(askerIdle)
}

func (p *project) closeAskers() {
	for _, r := range p.repositories {
		r.closeAsker()
	}
}

// follow watches folders that are not in the list, where each has to be watched on its own.
func (p *project) follow(folders []string) {
	if watch.Recursive || p.disk == nil || p.disk.watcher == nil {
		return
	}
	for _, folder := range folders {
		if !p.disk.holds(folder) {
			_ = p.disk.watcher.Add(p.disk.full(folder)) // One that is gone is seen in the next list.
		}
	}
}

// read follows a folder the app read on its own.
func (p *project) read(folder string) {
	if inside, _ := inGit(folder); inside || folder == "" {
		return
	}
	left := p.reporter.read(folder)
	p.turn.Lock()
	defer p.turn.Unlock()
	p.follow([]string{folder})
	if left != "" && !watch.Recursive && p.disk != nil && p.disk.watcher != nil && !p.disk.holds(left) {
		p.disk.watcher.Remove(p.disk.full(left))
	}
}

// watchNow starts to tell changes.
func (p *project) watchNow() {
	p.reporter.want(true)
	p.turn.Lock()
	defer p.turn.Unlock()
	if p.closed || p.disk != nil && p.disk.watcher != nil && !p.gone.Load() {
		return
	}
	root, err := watch.RealPath(p.root)
	if err == nil {
		p.start(root)
	}
	if err != nil || p.disk.watcher == nil {
		p.reporter.noteAll() // What the folder holds is read once more, or why it cannot be.
	}
}

// The waits between two looks for a deleted folder, about an hour in all.
var returns = []time.Duration{
	time.Second, 2 * time.Second, 5 * time.Second, 10 * time.Second, 30 * time.Second, time.Minute,
	5 * time.Minute, 10 * time.Minute, 15 * time.Minute, 30 * time.Minute,
}

// await watches a deleted folder again once it is back.
func (p *project) await() {
	for _, wait := range returns {
		time.Sleep(wait)
		if !p.reporter.isWanted() || !p.gone.Load() {
			return
		}
		if _, err := os.Stat(p.root); err == nil {
			p.watchNow()
			p.reporter.tell(nil)
			return
		}
	}
}

func (p *project) close() {
	p.reporter.want(false)
	p.turn.Lock()
	defer p.turn.Unlock()
	p.closed = true
	p.idle.Stop()
	p.stop()
}
