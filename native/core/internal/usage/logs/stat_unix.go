//go:build unix

package logs

import (
	"errors"
	"os"
	"syscall"
)

func inode(info os.FileInfo) uint64 {
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		return uint64(stat.Ino)
	}
	return 0
}

func isNotFolder(err error) bool { return errors.Is(err, syscall.ENOTDIR) }
