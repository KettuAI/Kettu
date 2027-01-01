package files

import (
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

// hide keeps a console window from opening for a command.
func hide(command *exec.Cmd) {
	command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
}

// letGo ends a Git that waits for questions at once, since a program that runs in a folder keeps it
// from being renamed or deleted.
const letGo = true
