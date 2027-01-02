package store

import (
	"errors"
	"math"

	"golang.org/x/sys/windows"
)

var diskFull = []error{windows.ERROR_DISK_FULL, windows.ERROR_HANDLE_DISK_FULL}

func isHeld(err error) bool {
	return errors.Is(err, windows.ERROR_ACCESS_DENIED) || errors.Is(err, windows.ERROR_SHARING_VIOLATION)
}

// freeSpace is the room left where a folder is; one that cannot be asked counts as having room.
func freeSpace(folder string) uint64 {
	name, err := windows.UTF16PtrFromString(folder)
	var free uint64
	if err != nil || windows.GetDiskFreeSpaceEx(name, &free, nil, nil) != nil {
		return math.MaxUint64
	}
	return free
}
