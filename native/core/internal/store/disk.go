package store

import (
	"errors"
	"os"
	"time"
)

// rename moves a file or a folder. On Windows a scanner or indexer can hold a new one for a moment.
func rename(from, to string) error {
	for attempt := 1; ; attempt++ {
		err := os.Rename(from, to)
		if err == nil || attempt > 4 || !isHeld(err) {
			return err
		}
		time.Sleep(time.Duration(attempt) * 50 * time.Millisecond)
	}
}

// isFull tells whether the disk had no room for a file.
func isFull(err error) bool {
	for _, full := range diskFull {
		if errors.Is(err, full) {
			return true
		}
	}
	return false
}
