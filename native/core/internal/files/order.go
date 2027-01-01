package files

import (
	"cmp"
	"slices"
	"strings"
	"unicode/utf16"
)

// The lists are in JavaScript's order of strings, by UTF-16 code unit, since the app and its clients
// compare and search them so.
func byUTF16(a, b string) int {
	n := min(len(a), len(b))
	for i := range n {
		if a[i] == b[i] {
			continue
		}
		// Only characters beyond U+FFFF sort before some that are below it.
		if a[i] < 0xee || b[i] < 0xee {
			return cmp.Compare(a[i], b[i])
		}
		return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
	}
	return cmp.Compare(len(a), len(b))
}

// sortedUnique sorts the paths in place, which most often are in order already.
func sortedUnique(paths []string) []string {
	if !slices.IsSortedFunc(paths, byUTF16) {
		slices.SortFunc(paths, byUTF16)
	}
	return slices.Compact(paths)
}

// merged joins two lists that are sorted and have no path twice.
func merged(a, b []string) []string {
	if len(b) == 0 {
		return a
	}
	if len(a) == 0 {
		return b
	}
	both := make([]string, 0, len(a)+len(b))
	for len(a) > 0 && len(b) > 0 {
		switch order := byUTF16(a[0], b[0]); {
		case order < 0:
			both, a = append(both, a[0]), a[1:]
		case order > 0:
			both, b = append(both, b[0]), b[1:]
		default:
			both, a, b = append(both, a[0]), a[1:], b[1:]
		}
	}
	return append(append(both, a...), b...)
}

func depthOf(path string) int { return strings.Count(path, "/") }

func byDepth(a, b string) int {
	return cmp.Or(cmp.Compare(depthOf(a), depthOf(b)), byUTF16(a, b))
}

// split parts a path into its folder, "" for the project's own, and its name.
func split(path string) (folder, name string) {
	slash := strings.LastIndexByte(path, '/')
	return path[:max(slash, 0)], path[slash+1:]
}

// join puts two paths together; an empty one is the folder itself.
func join(folder, name string) string {
	switch "" {
	case folder:
		return name
	case name:
		return folder
	}
	return folder + "/" + name
}

func folderOf(path string) string {
	folder, _ := split(path)
	return folder
}

// within tells whether a path is a folder or in it.
func within(path, folder string) bool {
	return folder == "" || path == folder || strings.HasPrefix(path, folder+"/")
}

// branchOf is the first folder of a path, "" for a file of the top one.
func branchOf(path string) string {
	slash := strings.IndexByte(path, '/')
	return path[:max(slash, 0)]
}

// byBranch parts sorted paths into the files of the top folder and those of each folder in it.
func byBranch(paths []string) [][]string {
	branches := map[string][]string{}
	for _, path := range paths {
		branch := branchOf(path)
		branches[branch] = append(branches[branch], path)
	}
	names := make([]string, 0, len(branches))
	for name := range branches {
		names = append(names, name)
	}
	slices.SortFunc(names, byUTF16)
	groups := make([][]string, 0, len(names))
	for _, name := range names {
		groups = append(groups, branches[name])
	}
	return groups
}

type selection struct {
	paths     []string
	dropped   []string
	truncated bool
}

// selectFair takes at most `limit` paths from the groups, all of a small group and an equal share of
// each that is larger, those of the upper folders first.
func selectFair(groups [][]string, limit int) selection {
	var full [][]string
	total := 0
	for _, group := range groups {
		if len(group) > 0 {
			group = sortedUnique(slices.Clone(group))
			full = append(full, group)
			total += len(group)
		}
	}
	all := func(groups [][]string) []string { return sortedUnique(slices.Concat(groups...)) }
	switch {
	case total <= limit:
		return selection{paths: all(full)}
	case limit <= 0:
		return selection{dropped: all(full), truncated: true}
	}
	// A path that two groups hold counts for the first.
	seen := make(map[string]struct{}, total)
	kept := full[:0]
	total = 0
	for _, group := range full {
		group = slices.DeleteFunc(group, func(path string) bool {
			_, twice := seen[path]
			seen[path] = struct{}{}
			return twice
		})
		if len(group) > 0 {
			kept = append(kept, group)
			total += len(group)
		}
	}
	if total <= limit {
		return selection{paths: all(kept)}
	}
	slices.SortStableFunc(kept, func(a, b []string) int {
		return cmp.Or(cmp.Compare(len(a), len(b)), byUTF16(a[0], b[0]))
	})
	shares := make([]int, len(kept))
	left := limit
	for i, group := range kept {
		groups := len(kept) - i
		if len(group) <= left/groups {
			shares[i] = len(group)
			left -= len(group)
			continue
		}
		rest := make([]int, groups)
		for j := range rest {
			rest[j] = i + j
		}
		slices.SortStableFunc(rest, func(a, b int) int { return byUTF16(kept[a][0], kept[b][0]) })
		for j, at := range rest {
			shares[at] = left / groups
			if j < left%groups {
				shares[at]++
			}
		}
		break
	}
	picked := selection{truncated: true}
	for i, group := range kept {
		share := min(shares[i], len(group))
		if share > 0 && share < len(group) {
			slices.SortFunc(group, byDepth)
		}
		picked.paths = append(picked.paths, group[:share]...)
		picked.dropped = append(picked.dropped, group[share:]...)
	}
	picked.paths = sortedUnique(picked.paths)
	return picked
}

type set map[string]struct{}

func (s set) has(path string) bool {
	_, ok := s[path]
	return ok
}

func (s set) add(path string) { s[path] = struct{}{} }

func (s set) sorted() []string {
	paths := make([]string, 0, len(s))
	for path := range s {
		paths = append(paths, path)
	}
	slices.SortFunc(paths, byUTF16)
	return paths
}

// firstUnknown is the outermost folder of a path that is not among the known ones.
func firstUnknown(folder string, known set) string {
	for i := range len(folder) {
		if i > 0 && folder[i] == '/' && !known.has(folder[:i]) {
			return folder[:i]
		}
	}
	return folder
}

// outermost leaves out the folders that are in another one.
func outermost(folders set) set {
	order := folders.sorted()
	slices.SortStableFunc(order, byDepth)
	found := set{}
next:
	for _, folder := range order {
		for up := folderOf(folder); up != ""; up = folderOf(up) {
			if found.has(up) {
				continue next
			}
		}
		found.add(folder)
	}
	return found
}

// partial lists the outermost folders that are not shown whole, at most `limit` of them by naming a
// folder above the deepest ones instead, so that what was left out can still be opened in the tree.
// Top tells that files of the top folder itself were left out.
func partial(paths, folders, dropped, more []string, limit int) (partly []string, top bool) {
	known := set{}
	note := func(folder string) {
		for ; folder != "" && !known.has(folder); folder = folderOf(folder) {
			known.add(folder)
		}
	}
	for _, path := range paths {
		note(folderOf(path))
	}
	for _, folder := range folders {
		note(folder)
	}
	found := set{}
	leave := func(folder string) {
		if folder == "" {
			top = true
		} else {
			found.add(firstUnknown(folder, known))
		}
	}
	for _, path := range dropped {
		leave(folderOf(path))
	}
	for _, folder := range more {
		leave(folder)
	}
	if len(found) == 0 {
		return nil, top
	}
	if limit <= 0 {
		return nil, true
	}
	found = outermost(found)
	for len(found) > limit {
		deepest := 0
		for folder := range found {
			deepest = max(deepest, depthOf(folder))
		}
		if deepest == 0 {
			return found.sorted()[:limit], true
		}
		next := set{}
		for folder := range found {
			if depthOf(folder) == deepest {
				folder = folderOf(folder)
			}
			next.add(folder)
		}
		found = outermost(next)
	}
	return found.sorted(), top
}
