package files

import (
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"

	"golang.org/x/text/unicode/norm"

	"github.com/kettuai/kettu/native/core/internal/files/watch"
)

type kind uint8

const (
	plainFile kind = iota
	plainFolder
	link     // A symbolic link, wherever it leads.
	junction // A folder on Windows that leads to another; Git goes into it, the app sees a link.
	special  // A pipe, a socket or a device.
)

// verdict is what Git's rules say about a name; it holds until they change.
type verdict uint8

const (
	unknown verdict = iota
	kept
	ignored
)

type entry struct {
	name string
	kind kind
	rule verdict // Only for names that are not in the index.
}

func (e *entry) enters() bool { return e.kind == plainFolder || e.kind == junction }

// folder is what is directly in a folder, as it was read last.
type folder struct {
	entries []entry // In the order of the lists.
	failure error   // Why it could not be read.
	gained  bool    // It has a .gitignore that was not there when it was read before.
	round   int     // The listing that read it.
	by      int64   // The repository whose rules its names were judged by.
	// What it and its .gitignore were like before the reading, where that is compared.
	stamp, rules stamp

	// Guarded by the disk's lock, as they are set when changes are told.
	stale    bool // Something in it changed.
	replaced bool // It is not the folder that was read.
}

// find is the entry of this name, or nil.
func (f *folder) find(name string) *entry {
	at, ok := slices.BinarySearchFunc(f.entries, name, func(e entry, name string) int { return byUTF16(e.name, name) })
	if !ok {
		return nil
	}
	return &f.entries[at]
}

// disk remembers the folders of a project that were read, by their paths from its root, and reads
// again only those in which something changed.
type disk struct {
	root    string
	watcher *watch.Watcher // Nil when changes are not told.
	round   int

	mu      sync.Mutex // Guards all below; never held while the watcher is called.
	folders map[string]*folder
	changed bool
	lost    bool
	rules   set // The folders with a .gitignore that changed.
	// junctions are all there are. Changes behind them are not told, so what is there is read
	// in every listing.
	junctions set
	partly    bool // Not all folders are watched.
}

func newDisk(root string, watcher *watch.Watcher) *disk {
	return &disk{
		root: root, watcher: watcher, folders: map[string]*folder{}, rules: set{}, junctions: set{}, changed: true,
	}
}

func (d *disk) full(path string) string { return filepath.Join(d.root, filepath.FromSlash(path)) }

// keyOf is the form of a path the folders go by, one for all that lead to the same folder: macOS
// takes an accent and its letter for the same whether they are one character or two, and Windows a
// capital and a small letter.
func keyOf(path string) string {
	switch {
	case runtime.GOOS == "windows":
		return strings.ToLower(path)
	case runtime.GOOS == "darwin" && !norm.NFC.IsNormalString(path):
		return norm.NFC.String(path)
	}
	return path
}

// relative is a path the watcher told as one from the root; ok is false for one outside.
func (d *disk) relative(path string) (relative string, ok bool) {
	if len(path) < len(d.root) || !samePath(path[:len(d.root)], d.root) {
		return "", false
	}
	rest := filepath.ToSlash(path[len(d.root):])
	if rest == "" || strings.HasSuffix(d.root, string(filepath.Separator)) {
		return rest, true
	}
	return rest[1:], rest[0] == '/'
}

// inGit tells whether a path is in a repository's own folder, or that folder itself.
func inGit(path string) (inside, itself bool) {
	at := strings.Index("/"+path+"/", "/.git/")
	return at >= 0, at >= 0 && at+len(".git") == len(path)
}

// note takes what the watcher told.
func (d *disk) note(path string, came bool) {
	path = keyOf(path)
	inside, itself := inGit(path)
	if inside && !(itself && came) {
		return
	}
	parent, name := split(path)
	d.mu.Lock()
	defer d.mu.Unlock()
	if known := d.folders[parent]; known != nil && path != "" {
		known.stale, d.changed = true, true
		if name == ".gitignore" {
			d.rules.add(parent)
		}
	}
	if known := d.folders[path]; known != nil && came {
		known.replaced, d.changed = true, true
	}
}

// miss says that changes went by untold.
func (d *disk) miss() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.lost, d.changed = true, true
}

// holds tells whether a folder was read and is still there.
func (d *disk) holds(path string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.folders[keyOf(path)] != nil
}

// behind tells whether a path leads through a junction. The caller holds the lock.
func (d *disk) behind(key string) bool {
	if len(d.junctions) > 0 {
		for ; key != ""; key = folderOf(key) {
			if d.junctions.has(key) {
				return true
			}
		}
	}
	return false
}

// open gives a folder as it is now.
func (d *disk) open(path string) *folder {
	key := keyOf(path)
	d.mu.Lock()
	known := d.folders[key]
	if known != nil && !known.stale && !known.replaced && (known.round == d.round || !d.behind(key)) {
		d.mu.Unlock()
		return known
	}
	var gone []string
	if known == nil || known.replaced {
		gone = d.forget(key)
		known = &folder{}
		d.folders[key] = known // From now on changes in it are noted.
	}
	known.stale = false
	d.mu.Unlock()
	d.unwatch(gone)

	full := d.full(path)
	if d.watcher != nil && !watch.Recursive {
		// Before the reading, so that nothing falls between the two.
		if err := d.watcher.Add(full); err == watch.ErrLimit {
			d.mu.Lock()
			d.partly = true
			d.mu.Unlock()
		}
	}
	stamps := [2]stamp{}
	if compares {
		stamps = [2]stamp{folderStamp(full), stampOf(filepath.Join(full, ".gitignore"))}
	}
	found, err := os.ReadDir(full)
	entries := make([]entry, 0, len(found))
	for _, item := range found {
		entries = append(entries, entry{name: item.Name(), kind: kindOf(item)})
	}
	if order := func(a, b entry) int { return byUTF16(a.name, b.name) }; !slices.IsSortedFunc(entries, order) {
		slices.SortFunc(entries, order)
	}
	gone = gone[:0]
	d.mu.Lock()
	at := 0
	for _, old := range known.entries {
		for at < len(entries) && byUTF16(entries[at].name, old.name) < 0 {
			at++
		}
		same := at < len(entries) && entries[at].name == old.name && entries[at].enters() == old.enters()
		if same {
			entries[at].rule = old.rule
		} else if old.enters() {
			gone = append(gone, d.forget(keyOf(join(path, old.name)))...)
		}
	}
	had := known.find(".gitignore") != nil
	known.entries, known.failure, known.round = entries, err, d.round
	known.stamp, known.rules = stamps[0], stamps[1]
	known.gained = !had && known.find(".gitignore") != nil
	d.mu.Unlock()
	d.unwatch(gone)
	return known
}

// verify marks the folders that are not as they were read, where changes are told too late to rely on
// that alone.
func (d *disk) verify() {
	if !compares {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	for key, known := range d.folders {
		full := d.full(key)
		now := folderStamp(full)
		changed := now != known.stamp || now.fresh()
		if changed {
			known.stale, d.changed = true, true
			known.replaced = known.replaced || now.id != known.stamp.id
		}
		if (changed || known.rules.there) && stampOf(filepath.Join(full, ".gitignore")) != known.rules {
			d.rules.add(key)
			d.changed = true
		}
	}
}

func kindOf(item os.DirEntry) kind {
	switch mode := item.Type(); {
	case mode.IsDir():
		return plainFolder
	case mode.IsRegular():
		return plainFile
	case mode&os.ModeIrregular != 0 && isJunction(item):
		return junction
	case mode&(os.ModeSymlink|os.ModeIrregular) != 0:
		return link
	}
	return special
}

// forget drops a folder and all below it, and lists them. The caller holds the lock.
func (d *disk) forget(key string) (gone []string) {
	delete(d.junctions, key)
	known := d.folders[key]
	if known == nil {
		return nil
	}
	delete(d.folders, key)
	gone = append(gone, key)
	for i := range known.entries {
		if e := &known.entries[i]; e.enters() {
			gone = append(gone, d.forget(keyOf(join(key, e.name)))...)
		}
	}
	return gone
}

func (d *disk) unwatch(gone []string) {
	if d.watcher == nil || watch.Recursive {
		return
	}
	for _, key := range gone {
		d.watcher.Remove(d.full(key))
	}
}

// judgedBy starts anew with what Git said about the names when that was another repository.
func (f *folder) judgedBy(repository int64) {
	if f.by == repository {
		return
	}
	f.by = repository
	for i := range f.entries {
		f.entries[i].rule = unknown
	}
}

// undecide drops what Git's rules said about all names in a folder and below.
func (d *disk) undecide(path string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	var below func(key string)
	below = func(key string) {
		known := d.folders[key]
		if known == nil {
			return
		}
		for i := range known.entries {
			e := &known.entries[i]
			e.rule = unknown
			if e.enters() {
				below(keyOf(join(key, e.name)))
			}
		}
	}
	below(keyOf(path))
}
