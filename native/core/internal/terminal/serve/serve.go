// Package serve connects the terminals with the app that started this program: the desktop app over
// the standard streams, which passes its windows' messages on, and the daemon over Node's own
// channel, with a local socket for the clients.
package serve

import (
	"bufio"
	"encoding/json/v2"
	"fmt"
	"io"
	"os"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/pipe"
	"github.com/kettuai/kettu/native/core/internal/terminal"
)

// mostName is the longest name a paired device may have.
const mostName = 64

var deviceID = regexp.MustCompile(`^[0-9a-f]{32}$`)

type told struct {
	Type string `json:"type"`
}

// app is the way to what started this program, with the ports of its clients.
type app interface {
	terminal.Link
	// take handles a message that is none for the terminals themselves.
	take(host *terminal.Host, kind string, message js.Value) (taken bool, err error)
}

// Run serves terminals until the app is gone or asks for the end, and ends them then.
func Run() error {
	if channel := os.Getenv("NODE_CHANNEL_FD"); channel != "" {
		number, err := strconv.Atoi(channel)
		if err != nil {
			return fmt.Errorf("the daemon's channel cannot be used: %w", err)
		}
		return serveDaemon(number)
	}
	widen(os.Stdout)
	return run(pipe.Stdin(), &desktop{out: pipe.Stdout})
}

func run(in io.Reader, to app) error {
	host := terminal.New(to, terminal.ThisSystem())
	defer func() {
		host.Close()
		to.Control(told{"terminal-host:stopped"})
	}()
	lines := bufio.NewReaderSize(in, 64<<10)
	for {
		line, err := lines.ReadBytes('\n')
		if err != nil {
			return nil // It is gone, however it ended. A line without its end is a message cut off.
		}
		var m told
		if err := json.Unmarshal(line, &m, js.Lenient); err != nil {
			return fmt.Errorf("a message cannot be read: %w", err)
		}
		if m.Type == "terminal-host:shutdown" {
			return nil
		}
		taken, err := to.take(host, m.Type, line)
		if err != nil {
			return err
		}
		if !taken {
			host.Handle(line)
		}
		// Keys are written in the background. On Windows the next read holds the only core this program
		// uses until the runtime takes it away, which they would wait for.
		runtime.Gosched()
	}
}

// deviceOf reads who a paired device is. One that is not named validly is never served, least of
// all as a window.
func deviceOf(value js.Value) (id string, ok bool) {
	device := value.Object()
	id, ok = device["id"].String()
	name, named := device["name"].String()
	return id, ok && named && deviceID.MatchString(id) && isName(name)
}

func isName(name string) bool {
	return name != "" && js.Trim(name) == name && utf8.RuneCountInString(name) <= mostName &&
		!strings.ContainsFunc(name, func(r rune) bool { return r < ' ' })
}
