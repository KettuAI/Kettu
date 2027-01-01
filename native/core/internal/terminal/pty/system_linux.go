package pty

import (
	"bytes"
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

// unlock lets the program's end of a new terminal be opened, and is that end's path.
func unlock(fd int) (string, error) {
	if err := unix.IoctlSetPointerInt(fd, unix.TIOCSPTLCK, 0); err != nil {
		return "", os.NewSyscallError("unlockpt", err)
	}
	number, err := unix.IoctlGetUint32(fd, unix.TIOCGPTN)
	if err != nil {
		return "", os.NewSyscallError("ptsname", err)
	}
	return "/dev/pts/" + strconv.FormatUint(uint64(number), 10), nil
}

func setTermios(fd int, t *unix.Termios) error {
	t.Cflag |= unix.B38400
	t.Ispeed, t.Ospeed = unix.B38400, unix.B38400
	return unix.IoctlSetTermios(fd, unix.TCSETS, t)
}

func termios(fd int) (*unix.Termios, error) { return unix.IoctlGetTermios(fd, unix.TCGETS) }

// nameOf is a process's name; `own` when the terminal has no program in the foreground.
func nameOf(pid int, own string) (string, bool) {
	line, _ := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
	if name, _, _ := bytes.Cut(line, []byte{0}); len(name) > 0 {
		return string(name), true
	}
	return own, true
}

// Arguments is a program's command line; false when it is gone.
func Arguments(pid int) ([]string, bool) {
	line, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
	if err != nil {
		return nil, false
	}
	return strings.FieldsFunc(string(line), func(r rune) bool { return r == 0 }), true
}

// AskArguments: here Arguments reads every command line there is.
func AskArguments(int) []string { return nil }

// Processes is every process there is, nil when that cannot be read.
func Processes() []Process {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	all := []Process{}
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		stat, err := os.ReadFile("/proc/" + entry.Name() + "/stat")
		if err != nil {
			continue // It has just ended.
		}
		if p, ok := readStat(string(stat)); ok {
			p.PID = pid
			all = append(all, p)
		}
	}
	return all
}

// readStat reads `pid (name) state parent group session tty foreground …`, whose name may hold
// spaces and parentheses itself. What has ended but was not collected yet is left out.
func readStat(stat string) (p Process, ok bool) {
	from, to := strings.IndexByte(stat, '('), strings.LastIndexByte(stat, ')')
	if from < 0 || to < from {
		return p, false
	}
	fields := strings.Fields(stat[to+1:])
	if len(fields) < 6 || strings.ContainsAny(fields[0], "ZXx") {
		return p, false
	}
	p.Name = stat[from+1 : to]
	var bad [3]error
	p.Parent, bad[0] = strconv.Atoi(fields[1])
	p.Group, bad[1] = strconv.Atoi(fields[2])
	p.Foreground, bad[2] = strconv.Atoi(fields[5])
	p.Foreground = max(0, p.Foreground)
	return p, bad == [3]error{}
}
