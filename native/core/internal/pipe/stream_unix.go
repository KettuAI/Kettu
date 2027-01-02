//go:build !windows

package pipe

import (
	"os"

	"golang.org/x/sys/unix"
)

// Readable opens a stream it reads from without holding a thread, which the runtime would keep an eye
// on all the time.
func Readable(number int, name string) *os.File {
	unix.SetNonblock(number, true)
	return os.NewFile(uintptr(number), name)
}

// Stdin is what the app sends.
func Stdin() *os.File { return Readable(0, "stdin") }
