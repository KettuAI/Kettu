package serve

import (
	"errors"
	"os"
)

// widen: a pipe has a fixed size here.
func widen(*os.File) {}

func stdin() *os.File { return os.Stdin }

// serveDaemon: the daemon runs its terminals itself on Windows.
func serveDaemon(int) error {
	return errors.New("there are no terminals for the daemon on Windows")
}
