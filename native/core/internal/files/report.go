package files

import (
	"strings"
	"sync"
	"time"
)

const (
	// quiet is how long nothing may change before a change is told.
	quiet = 150 * time.Millisecond
	// toldEvery is how often changes are told at most, however steadily they come.
	toldEvery = time.Second
	// mostNames is how many names a change is told with; one of more, such as another branch that is
	// checked out, names none.
	mostNames = 1_000
	// mostReads is how many folders that were read on their own are followed.
	mostReads = 2_000
)

// reporter tells when something that the app lists or shows of a project changed.
type reporter struct {
	// tell gets the paths that changed, or nil when not all are known.
	tell func(names []string)

	mu      sync.Mutex
	wanted  bool
	ignored set // The folders the last list leaves closed; nil before the first.
	// reads are the folders read on their own, as an ignored one opened in the tree is: what is
	// directly in them counts wherever they are. The value is when they were read last.
	reads map[string]int64
	clock int64

	names   set
	unnamed bool
	timer   *time.Timer
	burst   time.Time
	last    time.Time
}

// want starts or ends the telling.
func (r *reporter) want(wanted bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.wanted = wanted
	if !wanted {
		r.reset()
	}
}

// reset forgets what was not told yet. The caller holds the lock.
func (r *reporter) reset() {
	if r.timer != nil {
		r.timer.Stop()
		r.timer = nil
	}
	r.names, r.unnamed = nil, false
}

func (r *reporter) isWanted() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.wanted
}

func (r *reporter) listed(ignoredFolders []string) {
	ignored := make(set, len(ignoredFolders))
	for _, folder := range ignoredFolders {
		ignored.add(folder)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.ignored = ignored
}

// read follows a folder; the one it returns is followed no longer, "" for none.
func (r *reporter) read(folder string) (left string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.reads == nil {
		r.reads = map[string]int64{}
	}
	r.clock++
	r.reads[folder] = r.clock
	if len(r.reads) > mostReads {
		oldest := r.clock
		for folder, at := range r.reads {
			if at < oldest {
				left, oldest = folder, at
			}
		}
		delete(r.reads, left)
	}
	return left
}

func (r *reporter) readFolders() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	folders := make([]string, 0, len(r.reads))
	for folder := range r.reads {
		folders = append(folders, folder)
	}
	return folders
}

// shows tells whether the tree shows what is directly in a folder. The caller holds the lock.
func (r *reporter) shows(folder string) bool {
	if inside, _ := inGit(folder); inside {
		return false
	}
	if _, ok := r.reads[folder]; ok {
		return true
	}
	if strings.Contains("/"+folder+"/", "/node_modules/") {
		return false
	}
	for ; folder != "" && len(r.ignored) > 0; folder = folderOf(folder) {
		if r.ignored.has(folder) {
			return false
		}
	}
	return true
}

// note takes a path that changed.
func (r *reporter) note(path string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.wanted && r.shows(folderOf(path)) {
		r.trigger(path)
	}
}

// noteAll says that anything may have changed.
func (r *reporter) noteAll() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.wanted {
		r.trigger("")
	}
}

func (r *reporter) trigger(path string) {
	if r.names == nil {
		r.names = set{}
	}
	if path == "" {
		r.unnamed = true
	} else if !r.unnamed {
		r.names.add(path)
		r.unnamed = len(r.names) > mostNames
	}
	now := time.Now()
	if r.timer == nil {
		r.burst = now
	} else {
		r.timer.Stop()
	}
	due := now.Add(quiet)
	if latest := r.burst.Add(toldEvery); due.After(latest) {
		due = latest
	}
	if earliest := r.last.Add(toldEvery); due.Before(earliest) {
		due = earliest
	}
	r.timer = time.AfterFunc(due.Sub(now), r.fire)
}

func (r *reporter) fire() {
	r.mu.Lock()
	if r.timer == nil { // Told by another one, or not wanted any longer.
		r.mu.Unlock()
		return
	}
	var names []string
	if !r.unnamed {
		names = r.names.sorted()
	}
	r.reset()
	r.last = time.Now()
	r.mu.Unlock()
	r.tell(names)
}
