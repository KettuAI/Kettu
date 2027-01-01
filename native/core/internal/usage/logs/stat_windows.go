package logs

import (
	"errors"
	"os"
	"syscall"

	"golang.org/x/sys/windows"
)

// A file's id takes a handle on Windows; its size and time tell enough.
func inode(os.FileInfo) uint64 { return 0 }

func isNotFolder(err error) bool {
	return errors.Is(err, syscall.ENOTDIR) || errors.Is(err, windows.ERROR_DIRECTORY)
}
