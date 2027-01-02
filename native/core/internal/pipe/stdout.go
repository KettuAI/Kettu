package pipe

import (
	"errors"
	"fmt"
	"io"
	"os"
	"sync"
	"time"
)

// endAfter is how long the app's own stream has to end the program in order once it takes nothing any
// more.
const endAfter = 5 * time.Second

// Stdout is what the app reads. When writing to it fails, the app is gone and its stream ends the
// program. An app that is still there would wait for an answer that never comes, so the program then
// ends by itself, and the app does the work.
var Stdout io.Writer = &stdout{}

type stdout struct{ failed sync.Once }

func (s *stdout) Write(data []byte) (int, error) {
	done, err := writeAll(os.Stdout, data)
	if err != nil {
		s.failed.Do(func() {
			fmt.Fprintln(os.Stderr, "the app cannot be told anything any more:", err)
			time.AfterFunc(endAfter, func() { os.Exit(1) })
		})
	}
	return done, err
}

// writeAll writes until everything is taken. A pipe of Windows at times takes nothing and reports no
// failure, which Go makes an unexpected end of: when it has just been emptied, and the app gives up
// waiting for more in the moment that more comes. It takes the same a moment later.
func writeAll(to io.Writer, data []byte) (done int, err error) {
	for {
		n, err := to.Write(data[done:])
		done += n
		if done == len(data) || !errors.Is(err, io.ErrUnexpectedEOF) {
			return done, err
		}
		time.Sleep(time.Millisecond)
	}
}
