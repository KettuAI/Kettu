package files

import (
	"syscall"

	"golang.org/x/sys/unix"
)

// compares says that folders are compared with what they were before each listing, since the system
// tells a change up to a tenth of a second after it was made.
const compares = true

func changedAt(info *syscall.Stat_t) int64 { return info.Ctimespec.Nano() }

// folderStamp changes with every name that comes to a folder or leaves it.
func folderStamp(path string) stamp {
	var info unix.Stat_t
	if unix.Lstat(path, &info) != nil {
		return stamp{}
	}
	return stamp{there: true, changed: info.Mtim.Nano(), state: info.Ctim.Nano(), id: info.Ino}
}
