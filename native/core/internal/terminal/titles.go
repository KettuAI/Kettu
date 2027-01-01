package terminal

import "strings"

// mostName is the longest name or title a terminal's tab takes, in the app's characters.
const mostName = 40

func shortened(title string) string {
	if units(title) <= mostName {
		return title
	}
	return firstUnits(title, mostName-1) + "…"
}

func lastPart(arg string) string {
	at := strings.LastIndexAny(arg, `\/`)
	if at < 0 || strings.HasSuffix(arg, "/") {
		return arg
	}
	return arg[at+1:]
}

// runsScripts says whether a program runs a script named by its first argument, which then names
// the command.
func runsScripts(program string) bool {
	switch program {
	case "node", "nodejs", "bun", "deno", "ruby", "perl", "php", "sh", "bash", "zsh", "dash":
		return true
	}
	version, ok := strings.CutPrefix(program, "python")
	return ok && strings.Trim(version, "0123456789.") == ""
}

// commandTitle is a command line as a tab shows it: `node /usr/local/bin/pnpm dev` as `pnpm dev`,
// paths as their last part. It is empty for no arguments.
func commandTitle(argv []string) string {
	args := make([]string, 0, len(argv))
	for _, arg := range argv {
		if arg != "" {
			args = append(args, arg)
		}
	}
	if len(args) == 0 {
		return ""
	}
	program := strings.TrimPrefix(lastPart(args[0]), "-")
	args = args[1:]
	// An interpreter that runs a script by its path, as a package manager's shim does, is the script.
	if runsScripts(program) && len(args) > 0 && args[0][0] != '-' && strings.ContainsAny(args[0], `\/`) {
		program = lastPart(args[0])
		for _, ending := range []string{".cjs", ".mjs", ".js", ".ts", ".py", ".rb", ".pl", ".sh"} {
			if short, ok := strings.CutSuffix(program, ending); ok {
				program = short
				break
			}
		}
		args = args[1:]
	}
	for i := range args {
		args[i] = lastPart(args[i])
	}
	return shortened(strings.Join(append([]string{program}, args...), " "))
}

// typedTitle is the first line of a command an agent or a reply ran, as the tab's first title.
func typedTitle(command string) string {
	line, _, more := strings.Cut(trim(command), "\n")
	if more {
		line = strings.TrimSuffix(line, "\r")
	}
	return shortened(line)
}

// programName is a foreground program's name as a title. Linux gives its first argument, which may
// be a path or `-bash`; macOS its short name.
func programName(raw string) string {
	return strings.TrimPrefix(raw[strings.LastIndexAny(raw, `\/`)+1:], "-")
}
