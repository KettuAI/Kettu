package files

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/kettuai/kettu/native/core/internal/files/watch"
)

// compares is not needed: a change is told within a millisecond, which the watcher waits for.
const compares = false

func folderStamp(string) stamp { return stamp{} }

func samePath(a, b string) bool { return strings.EqualFold(a, b) }

func stampOf(file string) stamp {
	info, err := os.Stat(file)
	if err != nil {
		return stamp{}
	}
	if info.IsDir() { // Only whether there is one.
		return stamp{there: true}
	}
	return stamp{there: true, size: info.Size(), changed: info.ModTime().UnixNano()}
}

func isJunction(item os.DirEntry) bool {
	info, err := item.Info()
	if err != nil {
		return false
	}
	data, ok := info.Sys().(*syscall.Win32FileAttributeData)
	return ok && data.FileAttributes&syscall.FILE_ATTRIBUTE_DIRECTORY != 0
}

// enter notes a junction and tells whether to go into it, which is not when there is nothing where it
// leads or when it leads back to a folder it is in.
func (d *disk) enter(path string) bool {
	d.mu.Lock()
	d.junctions.add(keyOf(path))
	d.mu.Unlock()
	full := d.full(path)
	to, err := watch.RealPath(full)
	if err != nil {
		return false
	}
	for up := filepath.Dir(full); len(up) >= len(d.root); up = filepath.Dir(up) {
		if at, err := watch.RealPath(up); err == nil && samePath(at, to) {
			return false
		}
	}
	return true
}
