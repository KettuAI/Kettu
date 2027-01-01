//go:build unix

package main

import "golang.org/x/sys/unix"

// lowerPriority lets everything the user waits for go first. Without it the work is done as well.
func lowerPriority() { _ = unix.Setpriority(unix.PRIO_PROCESS, 0, 5) }
