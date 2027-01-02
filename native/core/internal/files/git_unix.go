//go:build unix

package files

import "os/exec"

func hide(*exec.Cmd) {}

// An idle Git is in nobody's way here.
const letGo = false
