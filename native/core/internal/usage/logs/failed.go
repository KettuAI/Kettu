package logs

import (
	"errors"
	"os"
	"time"
)

const (
	firstPause   = 30 * time.Second
	longestPause = time.Hour
)

// Stamp tells whether a file is as it was; a database's may come from its WAL and has no inode.
type Stamp struct {
	Size    int64
	MtimeNs int64
	Ino     uint64
}

// StampOf is the stamp of a file.
func StampOf(info os.FileInfo) Stamp {
	return Stamp{info.Size(), info.ModTime().UnixNano(), inode(info)}
}

type failure struct {
	stamp   Stamp
	err     error
	tries   int
	until   time.Time
	forever bool
}

// remembered is a failure Recall gives again, which Add must not count a second time.
type remembered struct{ error }

func (r remembered) Unwrap() error { return r.error }

// FailedReads remembers which logs could not be read, so that a scan, which starts whenever any
// log changes, does not read the same bytes to the same end each time. It is kept in memory: a
// restart tries them all again.
type FailedReads struct {
	failures map[string]*failure
	// Now is the clock; time.Now when left out.
	Now func() time.Time
}

func (f *FailedReads) now() time.Time {
	if f.Now != nil {
		return f.Now()
	}
	return time.Now()
}

// Waits tells whether the file is the one that failed and is not to be read again yet.
func (f *FailedReads) Waits(file string, stamp Stamp) bool { return f.Recall(file, stamp) != nil }

// Recall is what reading the file failed with, while it is not to be read again yet.
func (f *FailedReads) Recall(file string, stamp Stamp) error {
	known := f.failures[file]
	if known == nil {
		return nil
	}
	if known.stamp != stamp {
		delete(f.failures, file)
		return nil
	}
	if known.forever || f.now().Before(known.until) {
		return remembered{known.err}
	}
	return nil
}

// Add notes that reading the file failed. One that is too large waits until it changes. Any other
// is tried at the next scan, since an agent often only just holds it, then with growing pauses.
// Without a stamp the file is looked at now.
func (f *FailedReads) Add(file string, err error, stamps ...Stamp) {
	if errors.As(err, new(remembered)) {
		return
	}
	known := f.failures[file]
	var stamp Stamp
	if len(stamps) > 0 {
		stamp = stamps[0]
	} else {
		info, statErr := os.Stat(file)
		if statErr != nil {
			return
		}
		stamp = StampOf(info)
	}
	next := &failure{stamp: stamp, err: err, tries: 1, until: f.now()}
	if known != nil && known.stamp == stamp {
		next.tries = known.tries + 1
		pause := longestPause
		if doubled := next.tries - 2; doubled < 8 {
			pause = min(firstPause<<doubled, longestPause)
		}
		next.until = f.now().Add(pause)
	}
	next.forever = errors.Is(err, ErrTooLarge)
	if f.failures == nil {
		f.failures = map[string]*failure{}
	}
	f.failures[file] = next
}
