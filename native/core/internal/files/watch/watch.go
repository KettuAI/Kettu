// Package watch tells which files below a folder change, by the means of each system. On macOS and
// Windows one watch covers everything below the folder; on Linux each folder has one of its own.
package watch

import "errors"

// ErrLimit says that no more folders can be watched, so changes in the others stay unnoticed.
var ErrLimit = errors.New("too many folders to watch")

// Events is told what happens. Its functions are called from the watcher's own threads, never
// after Close has returned, and must not call the watcher.
type Events struct {
	// Changed names one file or folder that changed. Came tells that it is not the one it was: it
	// is new, was deleted or has another name now.
	Changed func(path string, came bool)
	// Lost says that changes were missed, so everything may be different.
	Lost func()
	// Gone says that the folder itself was deleted or moved away; nothing more will come.
	Gone func()
}
