package files

import (
	"bufio"
	"bytes"
	"cmp"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/text/unicode/norm"
)

// stamp tells whether a file is still the one that was read.
type stamp struct {
	size, changed int64
	state         int64 // When its owner, name or such changed, where the system tells.
	id            uint64
	there         bool
}

// fresh tells whether the file may have changed again without a trace, because the disk keeps only
// the second of a change.
func (s stamp) fresh() bool {
	return s.changed%int64(time.Second) == 0 && time.Since(time.Unix(0, s.changed)) < 3*time.Second
}

// repository is what is known of a Git repository in a project, or of the one the project is in.
type repository struct {
	id     int64 // Another one each time it is opened.
	git    *git
	disk   *disk
	limits *Limits
	at     string // Its path from the project's root.
	dir    string
	// prefix is where the project is in the repository, "" at its top.
	prefix string

	gitDir string
	// rules are the files outside the listed folders that decide what Git ignores, and its settings.
	rules map[string]stamp

	index    stamp
	tracked  []string // In the order of bytes, as Git keeps them.
	modules  map[int]bool
	sparse   bool         // Git leaves files out on purpose, for as long as they are not there.
	absent   map[int]bool // Those it leaves out.
	folded   map[string]int
	composes bool // Names are compared with their accents composed.
	folds    bool // Names are compared without regard to case.

	asker *asker
	// odd says that something may change without a word from the watcher: a file of the index whose
	// name differs on the disk or that is behind a link, or a folder inside that may be or become a
	// repository.
	odd bool
}

var opened atomic.Int64

// openRepository finds the repository of a folder; errNoAnswer says that Git has none for it.
func openRepository(g *git, d *disk, limits *Limits, at string) (*repository, error) {
	r := &repository{id: opened.Add(1), git: g, disk: d, limits: limits, at: at, dir: d.full(at)}
	if g.file == "" || !mayBeIn(r.dir) {
		return nil, errNoAnswer
	}
	// Git is asked three things at once. What the index was before the reading tells whether it
	// changed since; where the repository is elsewhere, the next listing reads it again instead.
	guess := gitDirOf(r.dir)
	index := stampOf(filepath.Join(guess, "index"))
	where, settings := make(chan error, 1), make(chan error, 1)
	var values map[string]string
	var files []string
	go func() { where <- r.locate() }()
	go func() {
		var err error
		values, files, err = readSettings(g, r.dir)
		settings <- err
	}()
	err := errors.Join(r.load(), <-where, <-settings)
	if failed := (*gitError)(nil); errors.As(err, &failed) {
		return nil, failed
	}
	if err != nil {
		return nil, errNoAnswer
	}
	r.index = index
	if guess != r.gitDir {
		r.index = stamp{size: -1}
	}
	r.composes = runtime.GOOS == "darwin" && isTrue(values["core.precomposeunicode"])
	r.folds = isTrue(values["core.ignorecase"])
	r.sparse = isTrue(values["core.sparsecheckout"])
	r.watchRules(values["core.excludesfile"], files)
	return r, nil
}

// mayBeIn tells whether a folder or one above it has a `.git`, without which Git need not be asked.
func mayBeIn(folder string) bool {
	for {
		if _, err := os.Lstat(filepath.Join(folder, ".git")); err == nil {
			return true
		}
		up := filepath.Dir(folder)
		if up == folder {
			return false
		}
		folder = up
	}
}

// gitDirOf is where a folder with a `.git` keeps its repository, "" without one.
func gitDirOf(folder string) string {
	at := filepath.Join(folder, ".git")
	if info, err := os.Stat(at); err != nil {
		return ""
	} else if info.IsDir() {
		return at
	}
	text, _ := os.ReadFile(at)
	to, ok := strings.CutPrefix(strings.TrimRight(string(text), "\r\n"), "gitdir: ")
	if !ok || to == "" {
		return ""
	}
	if to = filepath.FromSlash(to); !filepath.IsAbs(to) {
		to = filepath.Join(folder, to)
	}
	return to
}

// locate finds the folders Git keeps the repository in.
func (r *repository) locate() error {
	// Git parts its answers with line ends, which a path can hold as well, so that an answer known
	// beforehand is between them.
	const inside = "--is-inside-work-tree"
	text, err := r.git.output(r.dir, "rev-parse",
		inside, "--git-dir", inside, "--git-common-dir", inside, "--show-prefix")
	if err != nil {
		return err
	}
	answers := strings.Split("\n"+strings.TrimSuffix(text, "\n"), "\ntrue\n")
	if len(answers) != 4 {
		return errNoAnswer
	}
	r.gitDir = r.absolute(answers[1])
	r.rules = map[string]stamp{
		filepath.Join(r.absolute(answers[2]), "info", "exclude"): {},
		filepath.Join(r.absolute(answers[2]), "config"):          {},
		filepath.Join(r.gitDir, "config.worktree"):               {},
	}
	r.prefix = strings.TrimSuffix(answers[3], "/")
	return nil
}

func (r *repository) absolute(path string) string {
	path = filepath.FromSlash(path)
	if filepath.IsAbs(path) {
		return path
	}
	return filepath.Join(r.dir, path)
}

func readSettings(g *git, folder string) (values map[string]string, files []string, err error) {
	values = map[string]string{}
	origin := true
	err = g.run(folder, func(out *bufio.Reader) error {
		return eachNUL(out, func(part []byte) {
			if origin {
				if file, ok := strings.CutPrefix(string(part), "file:"); ok && !slices.Contains(files, file) {
					files = append(files, file)
				}
			} else {
				name, value, given := strings.Cut(string(part), "\n")
				if !given {
					value = "true"
				}
				values[name] = value
			}
			origin = !origin
		})
	}, "config", "--list", "--show-origin", "--includes", "-z")
	return values, files, err
}

func isTrue(value string) bool {
	switch strings.ToLower(value) {
	case "", "false", "no", "off", "0":
		return false
	}
	return true
}

// watchRules lists every file whose change may change what Git ignores.
func (r *repository) watchRules(excludes string, files []string) {
	home := cmp.Or(r.git.variable("HOME"), r.git.variable("USERPROFILE"))
	config := cmp.Or(r.git.variable("XDG_CONFIG_HOME"), filepath.Join(home, ".config"))
	if rest, ok := strings.CutPrefix(excludes, "~/"); ok {
		excludes = filepath.Join(home, rest)
	}
	files = append(files,
		filepath.Join(home, ".gitconfig"), filepath.Join(config, "git", "config"),
		cmp.Or(excludes, filepath.Join(config, "git", "ignore")), filepath.Join(r.dir, ".git"),
	)
	for _, file := range files {
		r.rules[r.absolute(file)] = stamp{}
	}
	// The project's own rules are in folders that are read; those above it are not.
	up := r.dir
	for range strings.Split(r.prefix, "/") {
		if r.prefix != "" {
			up = filepath.Dir(up)
			r.rules[filepath.Join(up, ".gitignore")] = stamp{}
		}
	}
	for file := range r.rules {
		r.rules[file] = stampOf(file)
	}
}

// sameRules tells whether nothing outside the listed folders changed what Git ignores.
func (r *repository) sameRules() bool {
	for file, before := range r.rules {
		if stampOf(file) != before {
			return false
		}
	}
	return true
}

func (r *repository) indexFile() string { return filepath.Join(r.gitDir, "index") }

// load reads the names in the index.
func (r *repository) load() error {
	var names []byte
	var ends []int
	r.modules, r.absent, r.folded = map[int]bool{}, map[int]bool{}, nil
	itself := false
	err := r.git.run(r.dir, func(out *bufio.Reader) error {
		start := 0
		return eachNUL(out, func(part []byte) {
			// A letter for its state, the mode, the object, the stage and, after a tab, the name.
			tab := bytes.IndexByte(part, '\t')
			if tab < 2 || tab == len(part)-1 {
				return
			}
			name := part[tab+1:]
			if bytes.Equal(name, names[start:]) {
				return // In a conflict a name is there up to three times.
			}
			start = len(names)
			if part[0] == 'S' {
				r.absent[len(ends)] = true
			}
			if bytes.HasPrefix(part[2:], []byte("160000 ")) {
				r.modules[len(ends)] = true
				itself = itself || string(name) == "./"
			}
			names = append(names, name...)
			ends = append(ends, len(names))
		})
	}, "ls-files", "-z", "--stage", "-t")
	if err != nil {
		return err
	}
	if itself { // The folder is a submodule, whose own repository is not there.
		return errNoAnswer
	}
	all, from := string(names), 0
	r.tracked = make([]string, len(ends))
	for i, end := range ends {
		r.tracked[i] = all[from:end]
		from = end
	}
	return nil
}

// refresh reads the index again when it changed.
func (r *repository) refresh() error {
	now := stampOf(r.indexFile())
	if now == r.index && !r.sparse {
		return nil
	}
	absent := r.absent
	if err := r.load(); err != nil {
		return err
	}
	if same := now == r.index && maps.Equal(absent, r.absent); !same && len(absent)+len(r.absent) > 0 {
		// Git then goes by the index too in what it ignores.
		r.id = opened.Add(1)
		r.closeAsker()
	}
	r.index = now
	return nil
}

// compareWith compares a name of the index with another one that is followed by `end`.
func compareWith(tracked, name string, end byte) int {
	n := min(len(tracked), len(name))
	if order := strings.Compare(tracked[:n], name[:n]); order != 0 {
		return order
	}
	if len(tracked) <= len(name) {
		return -1
	}
	return cmp.Compare(tracked[len(name)], end)
}

// visit is a folder whose names are looked at, with the part of the index that is below it.
type visit struct {
	path      string
	from, to  int
	untracked bool // Nothing below it is in the index.
}

func (v *visit) cut() int {
	if v.path == "" {
		return 0
	}
	return len(v.path) + 1
}

// file finds a name of the folder itself in the index.
func (r *repository) file(v *visit, name string) (at int, ok bool) {
	at, ok = slices.BinarySearchFunc(r.tracked[v.from:v.to], name, func(tracked, name string) int {
		return strings.Compare(tracked[v.cut():], name)
	})
	return v.from + at, ok
}

// below finds the part of the index that is in a folder of this one.
func (r *repository) below(v *visit, name string) (from, to int) {
	part := r.tracked[v.from:v.to]
	from, _ = slices.BinarySearchFunc(part, name, func(tracked, name string) int {
		return compareWith(tracked[v.cut():], name, '/')
	})
	length, _ := slices.BinarySearchFunc(part[from:], name, func(tracked, name string) int {
		return compareWith(tracked[v.cut():], name, '/'+1)
	})
	return v.from + from, v.from + from + length
}

// fold is a name as Git compares it where case does not count: only for the plain letters.
func fold(name string) string {
	for i := range len(name) {
		if c := name[i]; c >= 'A' && c <= 'Z' {
			lower := []byte(name)
			for ; i < len(lower); i++ {
				if c := lower[i]; c >= 'A' && c <= 'Z' {
					lower[i] = c + 'a' - 'A'
				}
			}
			return string(lower)
		}
	}
	return name
}

const onlyFolder = -1

// foldedAt finds a path whose case differs in the index: its place, or onlyFolder for a folder.
func (r *repository) foldedAt(path string) (at int, ok bool) {
	if !r.folds {
		return 0, false
	}
	if r.folded == nil {
		r.folded = make(map[string]int, len(r.tracked))
		for i, tracked := range r.tracked {
			tracked = fold(tracked)
			r.folded[tracked] = i
			for up := folderOf(tracked); up != ""; up = folderOf(up) {
				if _, known := r.folded[up]; known {
					break
				}
				r.folded[up] = onlyFolder
			}
		}
	}
	at, ok = r.folded[fold(path)]
	return at, ok
}

// found is what the lists are made of, before any limit.
type found struct {
	own     []string // The files, in the lists' order.
	nested  []string // The repositories inside this one.
	empty   []string
	ignored []string // Folders end with a slash.
	whole   bool     // The project itself is ignored.
}

type question struct {
	path string
	*entry
	parent *visit
	// shadows says that the index has a file of the folder's name. Git then lists the files in it,
	// but does not name the folder itself.
	shadows bool
	shut    bool // A junction that is not gone into.
}

// look goes through the folders level by level, so that one question after another is not needed:
// what Git has not said of the names of a level is asked at once.
func (r *repository) look() (*found, error) {
	whole, err := r.ignoredWhole()
	if err != nil {
		return nil, err
	}
	r.odd = false
	all := &found{whole: whole}
	seen := make([]bool, len(r.tracked))
	var untracked, loose []string
	level := []*visit{{to: len(r.tracked)}}
	if r.loose() { // Git then names the project itself among the untracked folders.
		level[0].untracked = true
		loose = append(loose, "")
	}
	var next []*visit
	var open []question

	settle := func(q question) {
		switch {
		case q.kind == special:
		case !q.enters():
			if q.rule == ignored {
				all.ignored = append(all.ignored, q.path)
			} else {
				untracked = append(untracked, q.path)
			}
		case q.rule == ignored:
			if !q.shadows {
				all.ignored = append(all.ignored, q.path+"/")
			}
		case q.shut:
		default:
			if !q.parent.untracked && !q.shadows {
				loose = append(loose, q.path)
			}
			switch is, broken := isRepository(r.disk.full(join(r.at, q.path))); {
			case is && q.shadows:
				r.odd = true // Nobody reads it, so its end is not told.
				return
			case is:
				all.nested = append(all.nested, q.path)
				return
			case broken:
				r.odd = true
			}
			next = append(next, &visit{path: q.path, untracked: true})
		}
	}
	for len(level) > 0 {
		open = open[:0]
		for _, v := range level {
			folder := r.disk.open(join(r.at, v.path))
			folder.judgedBy(r.id)
			if folder.gained {
				// Git keeps the rules of the folder it was asked about last, which were other ones.
				folder.gained = false
				if r.asker != nil && within(r.asker.last, v.path) {
					r.closeAsker()
				}
			}
			for i := range folder.entries {
				e := &folder.entries[i]
				if e.name == ".git" {
					continue
				}
				shut := e.kind == junction && !r.disk.enter(join(r.at, join(v.path, e.name)))
				name := e.name
				if r.composes && !norm.NFC.IsNormalString(name) {
					name = norm.NFC.String(name)
				}
				at, shadows := r.file(v, name)
				if shadows {
					seen[at] = true
					if !e.enters() || r.modules[at] || shut {
						continue
					}
				}
				path := join(v.path, name)
				if e.enters() {
					if from, to := r.below(v, name); from < to {
						if !shut {
							next = append(next, &visit{path: path, from: from, to: to})
						}
						continue
					}
				}
				if at, ok := r.foldedAt(path); ok && !shadows && (at != onlyFolder || e.enters()) {
					// The list names it as the index does.
					r.odd = true
					if at != onlyFolder {
						seen[at] = true
						if !e.enters() || r.modules[at] || shut {
							continue
						}
					} else if shut {
						continue
					} else {
						next = append(next, &visit{path: path})
						continue
					}
				}
				if q := (question{path, e, v, shadows, shut}); e.rule == unknown && e.kind != special {
					open = append(open, q)
				} else {
					settle(q)
				}
			}
		}
		if err := r.decide(open); err != nil {
			return nil, err
		}
		for _, q := range open {
			settle(q)
		}
		level, next = next, level[:0]
	}

	var gone []string
	for at, path := range r.tracked {
		if !seen[at] && !r.absent[at] {
			if _, err := os.Lstat(r.disk.full(join(r.at, path))); err != nil {
				gone = append(gone, path)
				continue
			}
			r.odd = true // Behind a link, where changes are not told.
		}
		if r.modules[at] {
			all.nested = append(all.nested, path)
		} else {
			all.own = append(all.own, path)
		}
	}
	all.own = merged(sortedUnique(all.own), sortedUnique(untracked))
	all.nested = sortedUnique(all.nested)
	all.ignored = sortedUnique(all.ignored)
	all.empty, err = r.empties(loose, emptied(gone, all.own))
	return all, err
}

// decide asks Git about names it has not been asked about since its rules changed.
func (r *repository) decide(open []question) error {
	if len(open) == 0 {
		return nil
	}
	paths := make([]string, len(open))
	for i, q := range open {
		paths[i] = q.path
		if q.shadows && len(r.absent) > 0 {
			paths[i] += "/" // Without it Git means the file in the index, which is never ignored.
		}
	}
	answers, err := r.ask(paths)
	if err != nil {
		return err
	}
	for i, q := range open {
		q.rule = kept
		if answers[i] {
			q.rule = ignored
		}
	}
	return nil
}

func (r *repository) ask(paths []string) ([]bool, error) {
	again := r.asker != nil // One that waited for long may have been ended since.
	for {
		if r.asker == nil {
			asker, err := r.git.ask(r.dir, len(r.absent) > 0)
			if err != nil {
				return nil, &gitError{Label: "git check-ignore", Failure: "error", Message: err.Error()}
			}
			r.asker = asker
		}
		answers, err := r.asker.ignored(paths)
		if err == nil {
			return answers, nil
		}
		r.closeAsker()
		if !again {
			return nil, &gitError{Label: "git check-ignore", Failure: "error", Message: err.Error()}
		}
		again = false
	}
}

func (r *repository) closeAsker() {
	if r.asker != nil {
		r.asker.close()
		r.asker = nil
	}
}

// loose tells whether the project is a folder of a repository that holds nothing of its index.
func (r *repository) loose() bool { return r.prefix != "" && len(r.tracked) == 0 }

// ignoredWhole tells whether the repository around the project ignores all of it, for which Git
// names only the project itself. When a folder above it is the ignored one, Git gives no list.
func (r *repository) ignoredWhole() (bool, error) {
	if !r.loose() {
		return false, nil
	}
	text, err := r.git.output(r.dir, "ls-files", "-z", "--others", "--ignored", "--directory", "--exclude-standard")
	return slices.Contains(strings.Split(text, "\x00"), "./"), err
}

// emptied lists the outermost folders above the deleted paths that hold none of the files, where
// what was deleted may have left empty folders.
func emptied(gone, own []string) []string {
	folders := set{}
next:
	for _, path := range gone {
		for i := range len(path) {
			if i == 0 || path[i] != '/' {
				continue
			}
			folder := path[:i+1]
			if at, _ := slices.BinarySearchFunc(own, folder, byUTF16); at < len(own) && strings.HasPrefix(own[at], folder) {
				continue
			}
			folders.add(path[:i])
			continue next
		}
	}
	return folders.sorted()
}

// empties finds the empty folders among those that hold no files of the index, which Git does not
// name. What the rules ignore stays out.
func (r *repository) empties(loose, emptied []string) ([]string, error) {
	budget := r.limits.FolderScan
	var all, unsure []string
	full := func() bool { return budget <= 0 || len(all) >= r.limits.Folders }
	var scan func(path string, depth int, sure bool)
	scan = func(path string, depth int, sure bool) {
		folder := r.disk.open(join(r.at, path))
		if folder.failure != nil {
			return
		}
		budget -= len(folder.entries)
		if len(folder.entries) == 0 && path != "" {
			all = append(all, path)
			if !sure {
				unsure = append(unsure, path)
			}
			return
		}
		if depth >= r.limits.Depth || folder.find(".git") != nil {
			return
		}
		for i := range folder.entries {
			if full() {
				return
			}
			if e := &folder.entries[i]; e.kind == plainFolder && e.rule != ignored && e.name != "node_modules" {
				scan(join(path, e.name), depth+1, sure)
			}
		}
	}
	sure := set{}
	for _, path := range loose {
		sure.add(path)
	}
	for _, path := range sortedUnique(slices.Concat(loose, emptied)) {
		if full() {
			break
		}
		there := sure.has(path) || r.disk.holds(join(r.at, path))
		if !there && r.folds { // The disk may have it with other capitals than the index.
			info, err := os.Lstat(r.disk.full(join(r.at, path)))
			there = err == nil && info.IsDir()
			r.odd = r.odd || there
		}
		if there {
			depth := 0
			if path != "" {
				depth = depthOf(path) + 1
			}
			scan(path, depth, sure.has(path))
		}
	}
	// Git never takes a folder for ignored that holds names of the index, if only deleted ones.
	unsure = slices.DeleteFunc(unsure, func(path string) bool {
		at, _ := slices.BinarySearch(r.tracked, path+"/")
		return at < len(r.tracked) && strings.HasPrefix(r.tracked[at], path+"/")
	})
	if len(unsure) > 0 {
		answers, err := r.ask(unsure)
		if err != nil {
			return nil, err
		}
		for i, path := range unsure {
			if answers[i] {
				all = slices.DeleteFunc(all, func(one string) bool { return one == path })
			}
		}
	}
	return sortedUnique(all), nil
}

// isRepository tells whether Git takes a folder inside another repository for one of its own. A
// broken one has a `.git` that is none, or not yet.
func isRepository(folder string) (is, broken bool) {
	at := filepath.Join(folder, ".git")
	if _, err := os.Lstat(at); err != nil {
		return false, false
	}
	info, err := os.Stat(at)
	switch {
	case err != nil:
	case info.IsDir():
		is = isGitDir(at)
	case info.Mode().IsRegular() && info.Size() <= 1<<20:
		if _, err := os.ReadFile(at); err != nil {
			return true, false
		}
		to := gitDirOf(folder)
		is = to != "" && isGitDir(to)
	}
	return is, !is
}

func isGitDir(folder string) bool {
	if !isHead(filepath.Join(folder, "HEAD")) {
		return false
	}
	common := folder
	if text, err := os.ReadFile(filepath.Join(folder, "commondir")); err == nil {
		common = filepath.FromSlash(strings.TrimRight(string(text), "\r\n"))
		if !filepath.IsAbs(common) {
			common = filepath.Join(folder, common)
		}
	}
	for _, part := range []string{"objects", "refs"} {
		if _, err := os.Stat(filepath.Join(common, part)); err != nil {
			return false
		}
	}
	return true
}

// isHead tells whether a file names a branch or a commit, as HEAD does.
func isHead(file string) bool {
	if to, err := os.Readlink(file); err == nil {
		return strings.HasPrefix(to, "refs/")
	}
	text, err := os.ReadFile(file)
	if err != nil {
		return false
	}
	if branch, ok := strings.CutPrefix(string(text), "ref:"); ok {
		return strings.HasPrefix(strings.TrimLeft(branch, " \t\r\n"), "refs/")
	}
	hex := 0
	for hex < len(text) && strings.IndexByte("0123456789abcdefABCDEF", text[hex]) >= 0 {
		hex++
	}
	return hex >= 40
}
