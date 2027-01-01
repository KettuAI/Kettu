package files

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/kettuai/kettu/native/core/internal/files/watch"
)

// Limits bound what a list holds and what is read for it.
type Limits struct {
	List       int `json:"list"`
	Folders    int `json:"folders"`
	FolderScan int `json:"folderScan"`
	Depth      int `json:"depth"`
}

const (
	// nestedAtOnce repositories inside a project are listed beside one another.
	nestedAtOnce = 4
	// nestedLevels is how deep repositories are followed into one another.
	nestedLevels = 4
)

// List is what the app shows of a project.
type List struct {
	paths, folders          []string
	ignored, ignoredFolders []string
	partial, external       []string
	// rules tells that Git said what is ignored, if only that nothing is.
	rules     bool
	truncated bool
	// top tells that files directly in the project's own folder were left out.
	top bool
}

// folderError is a folder that cannot be read.
type folderError struct {
	path string
	err  error
}

func (e *folderError) Error() string { return e.err.Error() }

// listing makes one list of a project.
type listing struct {
	*project
	git *git
}

// repository gives what is known of the repository a folder is in, as it is now.
func (l *listing) repository(at string) (*repository, error) {
	l.mu.Lock()
	known := l.repositories[at]
	l.mu.Unlock()
	if known != nil {
		known.git = l.git
		if err := known.refresh(); err == nil {
			return known, nil
		}
		known.closeAsker()
	}
	opened, err := openRepository(l.git, l.disk, l.limits, at)
	l.mu.Lock()
	defer l.mu.Unlock()
	if err != nil {
		delete(l.repositories, at)
		l.links = true // A broken repository can become one.
		return nil, err
	}
	l.repositories[at] = opened
	return opened, nil
}

// inside is a list of a repository or folder inside the one being listed.
type inside struct {
	path string
	*List
}

// each lists the folders `at` a few at a time, and keeps their order. Those without a list stay out.
func each(paths []string, list func(path string) *List) []inside {
	lists := make([]inside, len(paths))
	var all sync.WaitGroup
	free := make(chan struct{}, nestedAtOnce)
	for i, path := range paths {
		free <- struct{}{}
		all.Go(func() {
			lists[i] = inside{path, list(path)}
			<-free
		})
	}
	all.Wait()
	return slices.DeleteFunc(lists, func(one inside) bool { return one.List == nil })
}

// gathered is what the repositories inside a project add to its list.
type gathered struct {
	groups                  [][]string
	folders                 []string
	ignored, ignoredFolders []string
	partial, external       []string
	truncated               bool
}

func (g *gathered) add(one inside) {
	within := func(to *[]string, paths []string) {
		for _, path := range paths {
			*to = append(*to, one.path+"/"+path)
		}
	}
	if len(one.paths) > 0 {
		var group []string
		within(&group, one.paths)
		g.groups = append(g.groups, group)
	}
	within(&g.folders, one.folders)
	within(&g.ignored, one.ignored)
	within(&g.ignoredFolders, one.ignoredFolders)
	within(&g.external, one.external)
	if one.top {
		g.partial = append(g.partial, one.path)
	} else {
		within(&g.partial, one.partial)
	}
	if !one.top && len(one.paths)+len(one.folders)+len(one.ignored)+len(one.ignoredFolders)+
		len(one.partial)+len(one.external) == 0 {
		g.folders = append(g.folders, one.path)
	}
	g.truncated = g.truncated || one.truncated
}

// ofRepository lists what Git knows of a folder, or gives errNoAnswer without Git or a repository.
func (l *listing) ofRepository(at string, limit, depth int) (*List, error) {
	r, err := l.repository(at)
	if err != nil {
		return nil, err
	}
	all, err := r.look()
	if err != nil {
		return nil, err
	}
	list := &List{folders: all.empty, rules: true}
	if all.whole {
		return l.ignoredWhole(at, list, all, limit)
	}

	var more gathered
	var own [][]string
	if len(all.own) > limit || len(all.nested) > 0 {
		own = byBranch(all.own)
	}
	if len(all.nested) > 0 && depth < nestedLevels {
		large := 0
		for _, group := range own {
			if len(group) > limit {
				large++
			}
		}
		most := min(limit, (limit+large)/(large+1)+1)
		for _, one := range each(all.nested, func(path string) *List { return l.ofNested(join(at, path), most, depth+1) }) {
			more.add(one)
		}
	} else if len(all.nested) > 0 && len(all.own) > limit {
		more.truncated = true
		more.partial = all.nested
	}

	selected := selection{paths: all.own}
	if len(all.own) > limit || len(more.groups) > 0 {
		selected = selectFair(slices.Concat(own, more.groups), limit)
	}
	list.paths = selected.paths
	list.truncated = selected.truncated || more.truncated
	if len(more.folders) > 0 {
		list.folders = l.most(slices.Concat(all.empty, more.folders))
	}
	if len(selected.dropped) > 0 || len(more.partial) > 0 {
		list.partial, list.top = partial(list.paths, list.folders, selected.dropped, more.partial, l.limits.Folders)
	}
	list.external = l.most(more.external)
	budget := max(0, limit-len(list.paths))
	list.takeIgnored(all.ignored, budget)
	if len(more.ignored)+len(more.ignoredFolders) > 0 {
		list.takeIgnored(slices.Concat(slashed(list.ignored, list.ignoredFolders), slashed(more.ignored, more.ignoredFolders)), budget)
	}
	return list, nil
}

// ofNested lists a repository inside another one, or the folder of one that is not there.
func (l *listing) ofNested(at string, limit, depth int) *List {
	full := l.disk.full(at)
	if info, err := os.Lstat(full); err != nil || !info.IsDir() {
		return nil
	}
	var list *List
	err := errNoAnswer
	if _, missing := os.Lstat(filepath.Join(full, ".git")); missing == nil {
		list, err = l.ofRepository(at, limit, depth)
	}
	if errors.Is(err, errNoAnswer) { // Also in a submodule that is broken or was moved without Git.
		list, err = l.walk(at, limit, depth, l.limits.Depth)
	}
	if err != nil {
		return nil
	}
	return list
}

// ignoredWhole lists a folder that is ignored as a whole by the repository around it: what is
// directly in it.
func (l *listing) ignoredWhole(at string, list *List, all *found, limit int) (*List, error) {
	own := all.own
	if len(own) > limit {
		list.truncated = true
		list.partial, list.top = partial(own[:limit], all.empty, own[limit:], nil, l.limits.Folders)
		own = own[:limit]
	}
	list.paths = own
	top := l.disk.open(at)
	if top.failure != nil {
		return nil, &folderError{at, top.failure}
	}
	real, err := watch.RealPath(l.disk.full(at))
	if err != nil {
		return nil, &folderError{at, err}
	}
	for i := range top.entries {
		e := &top.entries[i]
		if e.name == ".git" || e.kind == special {
			continue
		}
		to := &list.ignored
		switch e.kind {
		case plainFolder:
			to = &list.ignoredFolders
		case link, junction:
			switch l.leads(real, join(at, e.name)) {
			case toNothing:
				continue
			case toFolder:
				to = &list.ignoredFolders
			case outside:
				to = &list.external
			}
		}
		if len(list.ignored)+len(list.ignoredFolders)+len(list.external) >= limit {
			list.truncated, list.top = true, true
			break
		}
		*to = append(*to, e.name)
	}
	return list, nil
}

func (l *listing) most(folders []string) []string {
	folders = sortedUnique(folders)
	return folders[:min(len(folders), l.limits.Folders)]
}

// slashed joins files and folders to one list in which folders end with a slash.
func slashed(files, folders []string) []string {
	all := slices.Clone(files)
	for _, folder := range folders {
		all = append(all, folder+"/")
	}
	return all
}

// takeIgnored puts at most `limit` ignored files and folders, which end with a slash, in the list.
func (l *List) takeIgnored(all []string, limit int) {
	all = sortedUnique(all)
	if len(all) > limit {
		all, l.truncated = all[:limit], true
	}
	l.ignored, l.ignoredFolders = nil, nil
	for _, path := range all {
		if folder, ok := strings.CutSuffix(path, "/"); ok {
			l.ignoredFolders = append(l.ignoredFolders, folder)
		} else {
			l.ignored = append(l.ignored, path)
		}
	}
}

type leading uint8

const (
	toNothing leading = iota
	toFile
	toFolder
	outside // A folder that is not in the project.
)

// leads tells where a link leads. That can change without a word from the watcher, so it is looked
// at in every listing.
func (l *listing) leads(top, path string) leading {
	l.mu.Lock()
	l.links = true
	l.mu.Unlock()
	full := l.disk.full(path)
	info, err := os.Stat(full)
	switch {
	case err != nil:
		return toNothing
	case info.Mode().IsRegular():
		return toFile
	case !info.IsDir():
		return toNothing
	}
	real, err := watch.RealPath(full)
	if err != nil {
		return toNothing
	}
	if len(real) >= len(top) && samePath(real[:len(top)], top) &&
		(len(real) == len(top) || os.IsPathSeparator(top[len(top)-1]) || os.IsPathSeparator(real[len(top)])) {
		return toFolder
	}
	return outside
}

// branch is a folder directly in the walked one, or that one's own files.
type branch struct {
	files []string
	// over tells that it holds more than its share, so that it is not read further.
	over bool
}

// walk lists a folder that is in no repository, level by level, so that the upper files are there
// when it holds more than the limit. Repositories in it are listed by Git. The limit is shared
// between its branches, so that a large folder does not push out the others.
func (l *listing) walk(at string, limit, depth, levels int) (*List, error) {
	top, err := watch.RealPath(l.disk.full(at))
	if err != nil {
		return nil, &folderError{at, err}
	}
	branches := map[string]*branch{}
	var more gathered
	var own, unread, external []string
	list := &List{}
	over := 0 // Branches with more than their share.
	held := 0 // Files in the others; once they alone pass the limit, lower ones cannot fit.
	share := func() int { return (limit+over)/(over+1) + 1 }
	of := func(folder string) *branch {
		name := branchOf(folder + "/")
		if branches[name] == nil {
			branches[name] = &branch{}
		}
		return branches[name]
	}
	passes := func(b *branch) {
		if !b.over {
			b.over = true
			list.truncated = true
			held -= len(b.files)
			over++
		}
	}

	level := []string{""}
	for down := 0; len(level) > 0 && down <= levels; down++ {
		slices.SortFunc(level, byUTF16)
		var next, repositories []string
		for _, path := range level {
			b := of(path)
			if path != "" {
				if !b.over && len(b.files) >= share() {
					passes(b)
				}
				if b.over {
					unread = append(unread, path)
					continue
				}
			}
			folder := l.disk.open(join(at, path))
			if folder.failure != nil {
				if path == "" {
					return nil, &folderError{at, folder.failure}
				}
				continue
			}
			if len(folder.entries) == 0 && path != "" && len(own) < l.limits.Folders {
				own = append(own, path)
				continue
			}
			if path != "" && depth < nestedLevels && folder.find(".git") != nil {
				repositories = append(repositories, path)
				continue
			}
			most := share()
		names:
			for i := range folder.entries {
				e := &folder.entries[i]
				name := join(path, e.name)
				switch e.kind {
				case plainFolder:
					if e.name != ".git" && e.name != "node_modules" && (path == "" || !b.over) {
						next = append(next, name)
					}
					continue
				case link, junction:
					if path != "" && b.over {
						unread = append(unread, path)
						break names
					}
					leads := l.leads(top, join(at, name))
					if leads == outside && len(external) < l.limits.Folders {
						external = append(external, name)
					}
					if leads != toFile || b.over {
						continue
					}
				default:
					if b.over {
						if path == "" {
							continue
						}
						unread = append(unread, path)
						break names
					}
					if e.kind == special {
						continue
					}
				}
				if len(b.files) >= most {
					passes(b)
					if path == "" {
						list.top = true
						continue
					}
					unread = append(unread, path)
					break names
				}
				b.files = append(b.files, name)
				held++
			}
		}
		if len(repositories) > 0 {
			most := min(limit, share())
			lists := each(repositories, func(path string) *List {
				list, err := l.ofRepository(join(at, path), most, depth+1)
				if errors.Is(err, errNoAnswer) {
					list, err = l.walk(join(at, path), most, depth+1, max(0, levels-depthOf(path)-1))
				}
				if err != nil {
					return nil
				}
				return list
			})
			for _, one := range lists {
				more.add(one)
				if len(one.paths) == 0 {
					continue
				}
				if one.truncated || len(one.paths) >= share() {
					over++
				} else {
					held += len(one.paths)
				}
			}
		}
		if down >= 1 && held > limit {
			if len(next) > 0 {
				list.truncated = true
				unread = append(unread, next...)
			}
			break
		}
		level = next
	}

	groups := make([][]string, 0, len(branches)+len(more.groups))
	for _, b := range branches {
		groups = append(groups, b.files)
	}
	selected := selectFair(append(groups, more.groups...), limit)
	list.paths = selected.paths
	list.truncated = list.truncated || selected.truncated || more.truncated
	list.folders = sortedUnique(own)
	if len(more.folders) > 0 {
		list.folders = l.most(append(own, more.folders...))
	}
	if len(selected.dropped)+len(unread)+len(more.partial) > 0 {
		partly, left := partial(list.paths, list.folders, selected.dropped, append(unread, more.partial...), l.limits.Folders)
		list.partial, list.top = partly, list.top || left
	}
	list.external = l.most(append(external, more.external...))
	if len(more.ignored)+len(more.ignoredFolders) > 0 {
		list.rules = true
		list.takeIgnored(slashed(more.ignored, more.ignoredFolders), max(0, limit-len(list.paths)))
	}
	return list, nil
}
