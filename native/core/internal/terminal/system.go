package terminal

import (
	"runtime"

	"github.com/kettuai/kettu/native/core/internal/terminal/pty"
)

// ThisSystem is the computer's own shells, processes and paths.
func ThisSystem() System {
	return System{
		Windows: runtime.GOOS == "windows",
		Start: func(options pty.Options) (Shell, error) {
			started, err := pty.Start(options)
			if err != nil {
				return nil, err // Not a nil of another type.
			}
			return started, nil
		},
		Processes: pty.Processes, Arguments: pty.Arguments, AskArguments: pty.AskArguments, RealPath: realPath,
	}
}
