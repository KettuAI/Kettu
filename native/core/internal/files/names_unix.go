//go:build unix

package files

import (
	"os"
	"syscall"
)

func samePath(a, b string) bool { return a == b }

func stampOf(file string) stamp {
	info, err := os.Lstat(file)
	if err == nil && info.Mode()&os.ModeSymlink != 0 {
		info, err = os.Stat(file)
	}
	if err != nil {
		return stamp{}
	}
	if info.IsDir() { // Only whether it is still the same one.
		s := stamp{there: true}
		if system, ok := info.Sys().(*syscall.Stat_t); ok {
			s.id = system.Ino
		}
		return s
	}
	s := stamp{there: true, size: info.Size(), changed: info.ModTime().UnixNano()}
	if system, ok := info.Sys().(*syscall.Stat_t); ok {
		s.id = system.Ino
		s.state = changedAt(system)
	}
	return s
}

func isJunction(os.DirEntry) bool { return false }

func (d *disk) enter(string) bool { return false }
