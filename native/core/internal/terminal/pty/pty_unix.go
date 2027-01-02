//go:build !windows

package pty

import (
	"cmp"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kettuai/kettu/native/core/internal/terminal/queue"
)

// drainLimit is how long the output may still take once the shell ended. A program it left in the
// background can keep the terminal open for good.
const drainLimit = 200 * time.Millisecond

type system struct {
	program *exec.Cmd
	control syscall.RawConn
}

// Start runs a program at a new terminal.
func Start(o Options) (*Shell, error) {
	keepOwnFiles()
	terminal, tty, err := open()
	if err != nil {
		return nil, err
	}
	defer tty.Close()
	program := &exec.Cmd{
		Path: find(o.File, o.Env), Args: append([]string{o.File}, o.Args...),
		Dir: o.Dir, Env: append(slices.Clip(o.Env), "PWD="+o.Dir), // The last of a name counts.
		Stdin: tty, Stdout: tty, Stderr: tty,
		SysProcAttr: &syscall.SysProcAttr{Setsid: true, Setctty: true},
	}
	control, err := terminal.SyscallConn()
	if err == nil {
		err = cmp.Or(setModes(tty), resize(control, o.Cols, o.Rows))
	}
	if err == nil {
		err = program.Start()
	}
	if err != nil {
		terminal.Close()
		return nil, err
	}
	keys := queue.New(terminal, func() {}) // It is read to the end before it is closed.
	return newShell(program.Process.Pid, keys, terminal, system{program, control}), nil
}

// keepOwnFiles makes sure a shell gets none of the files this program was started with.
var keepOwnFiles = sync.OnceFunc(func() {
	files, _ := os.ReadDir("/dev/fd")
	for _, file := range files {
		if number, err := strconv.Atoi(file.Name()); err == nil && number > 2 {
			unix.CloseOnExec(number)
		}
	}
})

// find is where a program is that was given by its name alone, by the PATH it will have.
func find(file string, env []string) string {
	if strings.Contains(file, "/") {
		return file
	}
	for _, variable := range env {
		folders, ok := strings.CutPrefix(variable, "PATH=")
		for _, folder := range filepath.SplitList(folders) {
			if path, err := exec.LookPath(filepath.Join(folder, file)); ok && err == nil {
				return path
			}
		}
	}
	return file
}

// open makes a terminal: our end, which never blocks a thread, and the program's.
func open() (terminal, tty *os.File, err error) {
	fd, err := unix.Open("/dev/ptmx", unix.O_RDWR|unix.O_NOCTTY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, nil, &os.PathError{Op: "open", Path: "/dev/ptmx", Err: err}
	}
	name, err := unlock(fd)
	if err == nil {
		tty, err = os.OpenFile(name, unix.O_RDWR|unix.O_NOCTTY, 0)
	}
	if err == nil {
		err = unix.SetNonblock(fd, true)
	}
	if err != nil {
		unix.Close(fd)
		if tty != nil {
			tty.Close()
		}
		return nil, nil, err
	}
	return os.NewFile(uintptr(fd), name), tty, nil
}

// setModes gives a new terminal the modes and keys every terminal program expects.
func setModes(tty *os.File) error {
	t := unix.Termios{
		Iflag: unix.ICRNL | unix.IXON | unix.IXANY | unix.IMAXBEL | unix.BRKINT | unix.IUTF8,
		Oflag: unix.OPOST | unix.ONLCR,
		Cflag: unix.CREAD | unix.CS8 | unix.HUPCL,
		Lflag: unix.ICANON | unix.ISIG | unix.IEXTEN | unix.ECHO | unix.ECHOE | unix.ECHOK | unix.ECHOKE | unix.ECHOCTL,
	}
	t.Cc[unix.VEOF], t.Cc[unix.VEOL], t.Cc[unix.VEOL2] = 4, 0xff, 0xff
	t.Cc[unix.VERASE], t.Cc[unix.VWERASE], t.Cc[unix.VKILL], t.Cc[unix.VREPRINT] = 0x7f, 23, 21, 18
	t.Cc[unix.VINTR], t.Cc[unix.VQUIT], t.Cc[unix.VSUSP] = 3, 0x1c, 26
	t.Cc[unix.VSTART], t.Cc[unix.VSTOP], t.Cc[unix.VLNEXT], t.Cc[unix.VDISCARD] = 17, 19, 22, 15
	t.Cc[unix.VMIN], t.Cc[unix.VTIME] = 1, 0
	return os.NewSyscallError("tcsetattr", setTermios(int(tty.Fd()), &t))
}

func resize(control syscall.RawConn, cols, rows int) error {
	var err error
	closed := control.Control(func(fd uintptr) {
		err = unix.IoctlSetWinsize(int(fd), unix.TIOCSWINSZ, &unix.Winsize{Col: uint16(cols), Row: uint16(rows)})
	})
	return cmp.Or(closed, err)
}

// Resize tells the program the terminal's new size.
func (s *Shell) Resize(cols, rows int) { resize(s.control, cols, rows) }

func (s *Shell) wait(drain func(time.Duration)) int {
	s.program.Wait()
	drain(drainLimit)
	s.out.Close()
	status := s.program.ProcessState.Sys().(syscall.WaitStatus)
	if status.Signaled() {
		return 128 + int(status.Signal())
	}
	return status.ExitStatus()
}

// end has the shell hang up, which ends its jobs too. What ignores that goes on.
func (s *system) end(int, <-chan struct{}) { s.program.Process.Signal(unix.SIGHUP) }

// Foreground is the process that leads the program in the foreground; false when that cannot be told.
func (s *Shell) Foreground() (pid int, ok bool) {
	var err error
	closed := s.control.Control(func(fd uintptr) { pid, err = unix.IoctlGetInt(int(fd), unix.TIOCGPGRP) })
	return pid, closed == nil && err == nil
}

// NameOf is the name of a program in the foreground, which takes the system much longer to tell.
func (s *Shell) NameOf(pid int) (name string, ok bool) { return nameOf(pid, s.program.Args[0]) }

// Modes says whether the terminal shows what is typed, and whether its program reads whole lines.
func (s *Shell) Modes() (echo, canonical, ok bool) {
	var modes *unix.Termios
	var err error
	closed := s.control.Control(func(fd uintptr) { modes, err = termios(int(fd)) })
	if closed != nil || err != nil {
		return false, false, false
	}
	return modes.Lflag&unix.ECHO != 0, modes.Lflag&unix.ICANON != 0, true
}
