package terminal

import (
	"math"
	"regexp"
	"strings"
)

// Follows one command typed into a Windows shell until the shell is back at its prompt. Windows has
// no foreground process group, so two signs are weighed: the shell's child processes, and the prompt
// it printed before the command showing again. Output decides when the process table is worth a look,
// never a fixed fast poll.

const (
	// firstCheckMs is how soon a started command is first looked at.
	firstCheckMs = 1_000
	// Output has settled: at once behind a prompt, later after any other line.
	promptSettledMs = 300
	outputSettledMs = 1_000
	// minCheckGapMs is the least time between two looks.
	minCheckGapMs = 1_000
	// A build that pauses now and then is looked at no more often than this, sooner while an agent
	// waits on it.
	pausedGapMs = 10_000
	waitedGapMs = 3_000
	// slowGapMs: without a pause, or without any output since the last look, little can have changed.
	slowGapMs = 60_000
	retryMs   = 3_000
	never     = math.MaxInt64
)

type verdict int

const (
	// unknown: it cannot be told, which is never taken for idle.
	unknown verdict = iota
	commandRuns
	commandEnded
)

// A bracketed paste, whose line ends do not submit what is typed.
var pasted = regexp.MustCompile(`(?s)\x1b\[200~.*?\x1b\[201~`)

// submits says whether keys press Enter.
func submits(data string) bool {
	if strings.Contains(data, pasteStart) {
		data = pasted.ReplaceAllString(data, "")
	}
	return strings.IndexByte(data, '\r') >= 0
}

var windowsPrompt = regexp.MustCompile(`^(?:PS )?[A-Za-z]:\\[^<>|"]*>+$`)

func isWindowsShell(shell string) bool {
	switch strings.ToLower(shell) {
	case "pwsh", "powershell", "cmd":
		return true
	}
	return false
}

// hasNativeChildren says whether a shell's commands are its child processes. Those of WSL are not in
// Windows' process table, and a program an MSYS shell runs may name a parent that is gone.
func hasNativeChildren(shell string) bool {
	switch strings.ToLower(shell) {
	case "bash", "sh", "zsh", "fish", "wsl", "ssh":
		return false
	}
	return true
}

type windowsCommand struct {
	shell  string
	typed  int64
	prompt string
	// background is what the last look left running behind the prompt.
	background  map[int]bool
	checked     int64 // -1 before the first look.
	interrupted int64 // -1 without a Ctrl+C.
	without     int   // Looks in a row that found no process.
	failures    int
	startedLine bool
}

func newWindowsCommand(shell string, now int64, prompt string, background map[int]bool) *windowsCommand {
	return &windowsCommand{shell: shell, typed: now, prompt: prompt, background: background, checked: -1, interrupted: -1}
}

// atPrompt says whether the cursor, in `line`, is back behind a prompt after the command's own line.
func (c *windowsCommand) atPrompt(line string) bool {
	return c.startedLine && line != "" && (line == c.prompt || isWindowsShell(c.shell) && windowsPrompt.MatchString(line))
}

// due is when to look next.
func (c *windowsCommand) due(line string, lastOutput int64, waited bool) int64 {
	if c.checked < 0 {
		due := c.typed + firstCheckMs
		if c.atPrompt(line) {
			due = min(due, lastOutput+promptSettledMs)
		}
		if c.interrupted >= 0 {
			due = min(due, c.interrupted+promptSettledMs)
		}
		return due
	}
	since := c.checked
	switch {
	case c.failures > 0:
		return since + min(slowGapMs, int64(retryMs)<<min(c.failures-1, 5))
	case c.without > 0:
		return since + minCheckGapMs
	case c.interrupted > since:
		return max(c.interrupted+promptSettledMs, since+minCheckGapMs)
	case lastOutput <= since:
		return since + slowGapMs
	case c.atPrompt(line):
		return max(lastOutput+promptSettledMs, since+minCheckGapMs)
	}
	gap := int64(pausedGapMs)
	if waited {
		gap = waitedGapMs
	}
	return min(max(lastOutput+outputSettledMs, since+gap), since+slowGapMs)
}

// check is what a process table read at `at` says; nil when it could not be read.
func (c *windowsCommand) check(at int64, line string, shell int, processes []process) verdict {
	c.checked = at
	prompt := c.atPrompt(line)
	if !hasNativeChildren(c.shell) {
		if prompt {
			return commandEnded
		}
		return unknown
	}
	alive := make(map[int]bool, len(processes))
	for _, p := range processes {
		alive[p.PID] = true
	}
	if !alive[shell] {
		c.failures++
		return unknown
	}
	c.failures = 0
	background := map[int]bool{} // Windows gives the number of a process that ended to another one.
	for pid := range c.background {
		if alive[pid] {
			background[pid] = true
		}
	}
	c.background = background
	running := commandsOf(shell, processes, background)
	if len(running) == 0 {
		c.without++
		// A prompt that changes each time is not recognized, and a command may not have started its
		// process yet: without the prompt, one empty reading is not enough.
		if prompt || c.without > 1 {
			return commandEnded
		}
		return unknown
	}
	c.without = 0
	if !prompt {
		return commandRuns
	}
	for _, p := range running { // The prompt on screen may be the one of where they are connected to.
		if runsElsewhere(p.Name) {
			return commandRuns
		}
	}
	for _, p := range running {
		background[p.PID] = true
	}
	return commandEnded
}
