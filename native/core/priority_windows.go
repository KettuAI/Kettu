package main

import "golang.org/x/sys/windows"

// lowerPriority lets everything the user waits for go first. Without it the work is done as well.
func lowerPriority() {
	_ = windows.SetPriorityClass(windows.CurrentProcess(), windows.BELOW_NORMAL_PRIORITY_CLASS)
}
