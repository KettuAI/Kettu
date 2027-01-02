package terminal

import (
	"cmp"
	"slices"
	"strconv"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/terminal/pty"
)

type process = pty.Process

// busyTerminal is a terminal, or a program left in the background of one, that a quit would end.
type busyTerminal struct {
	ID          string `json:"id"`
	ProjectPath string `json:"projectPath"`
	Title       string `json:"title"`
	PID         int    `json:"pid,omitzero"`
	Background  bool   `json:"background,omitzero"`
}

// liveTerminal is a terminal whose shell runs.
type liveTerminal struct {
	busyTerminal
	busy bool
	// shell is the shell's process.
	shell int
}

func childrenOf(processes []process) map[int][]process {
	children := make(map[int][]process, len(processes))
	for _, p := range processes {
		children[p.Parent] = append(children[p.Parent], p)
	}
	return children
}

// below calls `each` for every process under `root`, once, nearest first. Cycles, which come from
// numbers the system gave again, end.
func below(root int, children map[int][]process, each func(process)) {
	seen := map[int]bool{root: true}
	queue := []int{root}
	for len(queue) > 0 {
		for _, child := range children[queue[0]] {
			if !seen[child.PID] {
				seen[child.PID] = true
				queue = append(queue, child.PID)
				each(child)
			}
		}
		queue = queue[1:]
	}
}

// busyUnder is the terminals with a program in the foreground, and the programs their shells left in
// the background, such as `cmd &`, which the foreground says nothing of. The processes `but` and
// what belongs to them are the ones that ask, such as `kettu restart` typed into a terminal, and do
// not count. Without a process table only the foreground is known.
func busyUnder(terminals []liveTerminal, processes []process, but []int, arguments func(pid int) []string) []busyTerminal {
	busy := []busyTerminal{}
	if processes == nil {
		for _, t := range terminals {
			if t.busy {
				busy = append(busy, t.busyTerminal)
			}
		}
		return busy
	}
	byPID := make(map[int]process, len(processes))
	for _, p := range processes {
		byPID[p.PID] = p
	}
	children := childrenOf(processes)
	asking, groups := askers(but, byPID, children)
	for _, t := range terminals {
		foreground := 0
		if shell, ok := byPID[t.shell]; ok && shell.Foreground != shell.Group {
			foreground = shell.Foreground
		}
		var under []process
		inFront := false
		below(t.shell, children, func(p process) {
			if !asking[p.PID] {
				under = append(under, p)
				inFront = inFront || p.Group == foreground
			}
		})
		front := t.busy && (foreground == 0 || !groups[foreground] || inFront)
		if front {
			busy = append(busy, t.busyTerminal)
		}
		if front && foreground != 0 { // The entry above stands for these.
			under = slices.DeleteFunc(under, func(p process) bool { return p.Group == foreground })
		}
		// Only the topmost of each tree.
		left := make(map[int]bool, len(under))
		for _, p := range under {
			left[p.PID] = true
		}
		under = slices.DeleteFunc(under, func(p process) bool { return left[p.Parent] })
		slices.SortFunc(under, func(a, b process) int { return cmp.Compare(a.PID, b.PID) })
		for _, p := range under {
			busy = append(busy, busyTerminal{
				ID:          t.ID + ":bg:" + strconv.Itoa(p.PID),
				ProjectPath: t.ProjectPath,
				Title:       cmp.Or(commandTitle(arguments(p.PID)), p.Name, t.Title, "pid "+strconv.Itoa(p.PID)),
				PID:         p.PID,
				Background:  true,
			})
		}
	}
	return busy
}

// askers is the processes that ask, with what they started and the shells of their own group they
// run in, and the process groups they are in.
func askers(but []int, byPID map[int]process, children map[int][]process) (asking, groups map[int]bool) {
	asking, groups = map[int]bool{}, map[int]bool{}
	for _, pid := range but {
		if pid <= 0 {
			continue
		}
		asking[pid] = true
		below(pid, children, func(p process) { asking[p.PID] = true })
		self := byPID[pid]
		if self.Group <= 0 {
			continue
		}
		groups[self.Group] = true
		seen := map[int]bool{pid: true}
		for up, ok := byPID[self.Parent]; ok && !seen[up.PID] && up.Group == self.Group; up, ok = byPID[up.Parent] {
			seen[up.PID] = true
			asking[up.PID] = true
		}
	}
	return asking, groups
}

func plainName(name string) string {
	name = strings.ToLower(trim(name))
	name = name[strings.LastIndexAny(name, `\/`)+1:]
	for _, ending := range []string{".exe", ".com", ".cmd", ".bat"} {
		if short, ok := strings.CutSuffix(name, ending); ok {
			return short
		}
	}
	return name
}

// servesConsole: what Windows itself attaches to a terminal is no command of the user's.
func servesConsole(name string) bool {
	switch plainName(name) {
	case "conhost", "openconsole", "winpty-agent", "conpty_console_list_agent":
		return true
	}
	return false
}

// runsElsewhere: the commands of these run on another computer or system, out of this process table.
func runsElsewhere(name string) bool {
	switch plainName(name) {
	case "ssh", "plink", "wsl", "docker", "podman", "kubectl":
		return true
	}
	return false
}

// commandsOf is the programs under a Windows shell other than the console's own and those in `but`.
// What runs under either still counts.
func commandsOf(shell int, processes []process, but map[int]bool) []process {
	var found []process
	if shell <= 0 {
		return found
	}
	children := map[int][]process{}
	for _, p := range processes {
		if p.PID > 0 && p.Parent > 0 && p.PID != p.Parent {
			children[p.Parent] = append(children[p.Parent], p)
		}
	}
	below(shell, children, func(p process) {
		if !servesConsole(p.Name) && !but[p.PID] {
			found = append(found, p)
		}
	})
	return found
}
