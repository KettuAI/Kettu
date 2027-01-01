package pty

import (
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/kettuai/kettu/native/core/internal/terminal/queue"
)

// drainLimit is how long a console may take to write out what is still on its way.
const drainLimit = 5 * time.Second

var consoleHandler = windows.NewLazySystemDLL("kernel32.dll").NewProc("SetConsoleCtrlHandler")

type system struct{ *console }

// console is a pseudo-console and the program it was made for. Either handle is 0 once closed.
type console struct {
	mu      sync.Mutex
	handle  windows.Handle
	process windows.Handle
}

// Start runs a program at a new console.
func Start(o Options) (*Shell, error) {
	line, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(append([]string{o.File}, o.Args...)))
	if err != nil {
		return nil, err
	}
	dir, err := windows.UTF16PtrFromString(o.Dir)
	if err != nil {
		return nil, err
	}
	console, in, out, err := open(o.Cols, o.Rows)
	if err != nil {
		return nil, fmt.Errorf("the console cannot be made: %w", err)
	}
	pid, err := console.start(line, dir, environment(o.Env))
	if err != nil {
		in.Close()
		go console.close()
		go func() { // Closing may wait for the output to be read.
			rest := make([]byte, 4<<10)
			for err := error(nil); err == nil; {
				_, err = out.Read(rest)
			}
			out.Close()
		}()
		return nil, err
	}
	return newShell(pid, queue.New(in, func() { in.Close() }), out, system{console}), nil
}

func open(cols, rows int) (_ *console, in, out *os.File, err error) {
	var read, write, shown, screen windows.Handle
	if err := windows.CreatePipe(&read, &write, nil, 0); err != nil {
		return nil, nil, nil, err
	}
	defer windows.CloseHandle(read) // The console has its own copies.
	if err := windows.CreatePipe(&shown, &screen, nil, 128<<10); err != nil {
		windows.CloseHandle(write)
		return nil, nil, nil, err
	}
	defer windows.CloseHandle(screen)
	c := &console{}
	if err := windows.CreatePseudoConsole(sizeOf(cols, rows), read, screen, 0, &c.handle); err != nil {
		windows.CloseHandle(write)
		windows.CloseHandle(shown)
		return nil, nil, nil, err
	}
	return c, os.NewFile(uintptr(write), "keys"), os.NewFile(uintptr(shown), "screen"), nil
}

func (c *console) start(line, dir, env *uint16) (pid int, err error) {
	attributes, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		return 0, err
	}
	defer attributes.Delete()
	// The attribute is the handle itself, not where it is kept.
	value := *(*unsafe.Pointer)(unsafe.Pointer(&c.handle))
	if err := attributes.Update(windows.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, value, unsafe.Sizeof(c.handle)); err != nil {
		return 0, err
	}
	info := windows.StartupInfoEx{ProcThreadAttributeList: attributes.List()}
	info.Cb = uint32(unsafe.Sizeof(info))
	info.Flags = windows.STARTF_USESTDHANDLES // Or it would get this program's own streams.
	// Whoever started this program may have switched Ctrl+C off, which every program started hands
	// on: nothing in the terminal could be interrupted.
	consoleHandler.Call(0, 0)
	var started windows.ProcessInformation
	err = windows.CreateProcess(nil, line, nil, nil, false,
		windows.EXTENDED_STARTUPINFO_PRESENT|windows.CREATE_UNICODE_ENVIRONMENT, env, dir, &info.StartupInfo, &started)
	if err != nil {
		return 0, err
	}
	windows.CloseHandle(started.Thread)
	c.process = started.Process
	return int(started.ProcessId), nil
}

// environment is the block a process is started with, which has to be in this order.
func environment(list []string) *uint16 {
	list = slices.SortedFunc(slices.Values(list), func(a, b string) int {
		return strings.Compare(strings.ToUpper(a), strings.ToUpper(b))
	})
	var block []uint16
	for _, variable := range list {
		if text, err := windows.UTF16FromString(variable); err == nil {
			block = append(block, text...)
		}
	}
	block = append(block, 0, 0)
	return &block[0]
}

func sizeOf(cols, rows int) windows.Coord { return windows.Coord{X: int16(cols), Y: int16(rows)} }

// Resize tells the program the terminal's new size.
func (s *Shell) Resize(cols, rows int) {
	c := s.console
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.handle != 0 {
		windows.ResizePseudoConsole(c.handle, sizeOf(cols, rows))
	}
}

// close ends the console and with it what still uses it. Older systems wait here until all the
// output was read.
func (c *console) close() {
	c.mu.Lock()
	handle := c.handle
	c.handle = 0
	c.mu.Unlock()
	windows.ClosePseudoConsole(handle)
}

func (s *Shell) wait(drain func(time.Duration)) int {
	c := s.console
	windows.WaitForSingleObject(c.process, windows.INFINITE)
	var code uint32
	windows.GetExitCodeProcess(c.process, &code)
	go c.close()
	drain(drainLimit)
	s.keys.Close()
	s.out.Close()
	c.mu.Lock()
	defer c.mu.Unlock()
	windows.CloseHandle(c.process)
	c.process = 0
	return int(int32(code))
}

// end ends the program with everything it started.
func (c *console) end(pid int, done <-chan struct{}) {
	c.mu.Lock()
	if c.process != 0 { // Until it is closed the number is no other process's.
		children := map[int][]int{}
		for _, p := range Processes() {
			children[p.Parent] = append(children[p.Parent], p.PID)
		}
		windows.TerminateProcess(c.process, 1)
		endBelow(pid, startOf(c.process), children)
	}
	c.mu.Unlock()
	<-done
}

// endBelow ends everything under a process. Numbers are given again, so one counts only when it is
// no older than what it is under.
func endBelow(pid int, since int64, children map[int][]int) {
	below := children[pid]
	delete(children, pid)
	for _, child := range below {
		process, err := windows.OpenProcess(windows.PROCESS_TERMINATE|windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(child))
		if err != nil {
			continue
		}
		if born := startOf(process); born >= since {
			windows.TerminateProcess(process, 1)
			endBelow(child, born, children)
		}
		windows.CloseHandle(process)
	}
}

// startOf is when a process started, 0 when that cannot be read.
func startOf(process windows.Handle) int64 {
	var created, ended, kernel, user windows.Filetime
	if windows.GetProcessTimes(process, &created, &ended, &kernel, &user) != nil {
		return 0
	}
	return created.Nanoseconds()
}

// Foreground: a console does not tell what runs in it.
func (s *Shell) Foreground() (pid int, ok bool) { return 0, false }

// NameOf is never asked for, as there is no such program.
func (s *Shell) NameOf(int) (name string, ok bool) { return "", false }

// Modes: nor how its program reads.
func (s *Shell) Modes() (echo, canonical, ok bool) { return false, false, false }

// Arguments are not read here.
func Arguments(int) ([]string, bool) { return nil, false }

// AskArguments neither.
func AskArguments(int) []string { return nil }

// Processes is every process there is, nil when that cannot be read.
func Processes() []Process {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(snapshot)
	all := []Process{}
	entry := windows.ProcessEntry32{}
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		all = append(all, Process{
			PID: int(entry.ProcessID), Parent: int(entry.ParentProcessID), Name: windows.UTF16ToString(entry.ExeFile[:]),
		})
	}
	return all
}
