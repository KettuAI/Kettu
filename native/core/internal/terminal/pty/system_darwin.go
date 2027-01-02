package pty

import (
	"bytes"
	"context"
	"encoding/binary"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	askLimit = time.Second
	zombie   = 5 // SZOMB
)

// unlock lets the program's end of a new terminal be opened, and is that end's path.
func unlock(fd int) (string, error) {
	for _, request := range []uint{unix.TIOCPTYGRANT, unix.TIOCPTYUNLK} {
		if err := unix.IoctlSetInt(fd, request, 0); err != nil {
			return "", os.NewSyscallError("ioctl", err)
		}
	}
	var name [128]byte
	if _, _, err := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), unix.TIOCPTYGNAME, uintptr(unsafe.Pointer(&name[0]))); err != 0 {
		return "", os.NewSyscallError("ptsname", err)
	}
	return unix.ByteSliceToString(name[:]), nil
}

func setTermios(fd int, t *unix.Termios) error {
	t.Cc[unix.VDSUSP], t.Cc[unix.VSTATUS] = 25, 20
	t.Ispeed, t.Ospeed = unix.B38400, unix.B38400
	return unix.IoctlSetTermios(fd, unix.TIOCSETA, t)
}

func termios(fd int) (*unix.Termios, error) { return unix.IoctlGetTermios(fd, unix.TIOCGETA) }

// nameOf is a process's name; `own` when the terminal has no program in the foreground.
func nameOf(pid int, own string) (string, bool) {
	if pid <= 0 {
		return own, true
	}
	info, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || info.Proc.P_comm[0] == 0 {
		return "", false
	}
	return unix.ByteSliceToString(info.Proc.P_comm[:]), true
}

// Arguments is a program's command line, in words; false when this program may not read it, as that
// of `sudo`.
func Arguments(pid int) ([]string, bool) {
	raw, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil || len(raw) < 4 {
		return nil, false
	}
	count := int(binary.NativeEndian.Uint32(raw))
	_, raw, _ = bytes.Cut(raw[4:], []byte{0}) // The program's path.
	raw = bytes.TrimLeft(raw, "\x00")
	var args []string
	for range count {
		arg, rest, _ := bytes.Cut(raw, []byte{0})
		args, raw = append(args, string(arg)), rest
	}
	return strings.Fields(strings.Join(args, " ")), true
}

// AskArguments has the system's own tool read a command line, which may read every one and takes a
// moment.
func AskArguments(pid int) []string {
	ctx, cancel := context.WithTimeout(context.Background(), askLimit)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/bin/ps", "-ww", "-o", "args=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return nil
	}
	return strings.Fields(string(out))
}

// Processes is every process there is, nil when that cannot be read.
func Processes() []Process {
	rows, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil
	}
	all := make([]Process, 0, len(rows))
	for i := range rows {
		row := &rows[i]
		if row.Proc.P_pid > 0 && row.Proc.P_stat != zombie {
			all = append(all, Process{
				PID: int(row.Proc.P_pid), Parent: int(row.Eproc.Ppid), Name: unix.ByteSliceToString(row.Proc.P_comm[:]),
				Group: int(row.Eproc.Pgid), Foreground: max(0, int(row.Eproc.Tpgid)),
			})
		}
	}
	return all
}
