// Package priority lets work that nobody waits for give way to everything else.
package priority

import "golang.org/x/sys/windows"

const belowNormal = ^uintptr(0) // That is -1.

var setPriority = windows.NewLazySystemDLL("kernel32.dll").NewProc("SetThreadPriority")

// Lower does so for the calling thread, which its goroutine must be locked to. Where it fails, the
// work is done as well.
func Lower() { _, _, _ = setPriority.Call(uintptr(windows.CurrentThread()), belowNormal) }
