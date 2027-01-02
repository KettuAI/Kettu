// Package priority lets work that nobody waits for give way to everything else.
package priority

import "golang.org/x/sys/unix"

// Lower does so for the calling thread, which its goroutine must be locked to. Where it fails, the
// work is done as well.
func Lower() { _ = unix.Setpriority(unix.PRIO_PROCESS, unix.Gettid(), 5) }
