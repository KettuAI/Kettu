package logs

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
)

// Env is an agent's environment.
type Env map[string]string

// Lookup reads a variable; Windows does not tell upper and lower case apart in its name.
func (e Env) Lookup(name string) (string, bool) {
	value, ok := e[name]
	if ok || runtime.GOOS != "windows" {
		return value, ok
	}
	for key, value := range e {
		if strings.EqualFold(key, name) {
			return value, true
		}
	}
	return "", false
}

// Get is a variable without the space around it; empty when it is not set.
func (e Env) Get(name string) string {
	value, _ := e.Lookup(name)
	return js.Trim(value)
}

// Resolve is a path as an agent takes it: a relative one from `base`, where agents are spawned.
func Resolve(base, path string) string {
	if filepath.IsAbs(path) {
		return filepath.Clean(path)
	}
	if runtime.GOOS == "windows" && path != "" && (path[0] == '\\' || path[0] == '/') {
		return filepath.Join(filepath.VolumeName(base)+`\`, path)
	}
	return filepath.Join(base, path)
}

// folder is the variable's folder, taken from the home folder, or the one given.
func (e Env) folder(name, home, otherwise string) string {
	if value := e.Get(name); value != "" {
		return Resolve(home, value)
	}
	return otherwise
}

// ConfigFolder is where a harness keeps its configuration and data. It follows the same variables
// as the app's Settings, which `configLocations` in src/agent-host/agent-details.ts lists.
func ConfigFolder(harness string, env Env, home string) string {
	in := func(parts ...string) string { return filepath.Join(append([]string{home}, parts...)...) }
	config := func() string { return env.folder("XDG_CONFIG_HOME", home, in(".config")) }
	switch harness {
	case "claude-code":
		return env.folder("CLAUDE_CONFIG_DIR", home, in(".claude"))
	case "codex":
		return env.folder("CODEX_HOME", home, in(".codex"))
	case "deepseek":
		return env.folder("DSH_HOME", home, in(".dsh"))
	case "opencode":
		return filepath.Join(config(), "opencode")
	case "pi":
		return env.folder("PI_CODING_AGENT_DIR", home, in(".pi", "agent"))
	case "codebuddy":
		return env.folder("CODEBUDDY_CONFIG_DIR", home, in(".codebuddy"))
	case "zcode":
		return filepath.Join(env.folder("ZCODE_DATA_BASE_DIR", home, home), ".zcode")
	case "qoder":
		return env.folder("QODER_CONFIG_DIR", home, in(".qoder"))
	case "qoder-cn":
		return env.folder("QODERCN_CONFIG_DIR", home, in(".qoder-cn"))
	case "minimax":
		return env.folder("MINIMAX_DATA_DIR", home, in(".minimax"))
	case "kimi":
		return env.folder("KIMI_CODE_HOME", home, in(".kimi-code"))
	case "goose":
		if root, _ := env.Lookup("GOOSE_PATH_ROOT"); js.Trim(root) != "" && filepath.IsAbs(root) {
			return filepath.Join(root, "config")
		}
		if runtime.GOOS == "windows" {
			data := env.folder("APPDATA", home, in("AppData", "Roaming"))
			return filepath.Join(data, "Block", "goose", "config")
		}
		return filepath.Join(config(), "goose")
	case "kilo":
		return filepath.Join(config(), "kilo")
	case "gemini":
		return filepath.Join(env.folder("GEMINI_CLI_HOME", home, home), ".gemini")
	case "copilot":
		return env.folder("COPILOT_HOME", home, in(".copilot"))
	case "qwen":
		return in(".qwen")
	case "grok":
		return env.folder("GROK_HOME", home, in(".grok"))
	case "cline":
		return env.folder("CLINE_DIR", home, in(".cline"))
	case "omp":
		return in(".omp")
	case "hermes":
		return env.folder("HERMES_HOME", home, env.folder("HERMES_CONFIG_DIR", home, in(".hermes")))
	case "antigravity":
		return in(".gemini", "antigravity-cli")
	case "devin":
		return in(".config", "devin")
	case "mistral-vibe":
		return env.folder("VIBE_HOME", home, in(".vibe"))
	}
	panic("no configuration folder is known for " + harness)
}

// IsFolder tells whether there is a folder at the path, also through a link.
func IsFolder(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// Exists tells whether there is anything at the path.
func Exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// IsLink tells whether a listed entry leads elsewhere. Windows' junctions do, which Go lists as
// irregular.
func IsLink(entry os.DirEntry) bool {
	kind := entry.Type()
	return kind&os.ModeSymlink != 0 || (runtime.GOOS == "windows" && kind&os.ModeIrregular != 0)
}

// MayBeFolder tells whether a listed entry is a folder or a link, which may lead to one.
func MayBeFolder(entry os.DirEntry) bool { return entry.IsDir() || IsLink(entry) }

// List lists a folder by name. One that is not there is empty, and any other failure is logged.
func (s *Scan) List(folder string) []os.DirEntry {
	entries, err := os.ReadDir(folder)
	if err != nil && !IsMissing(err) {
		s.Log(Warn, "Could not list "+folder+": "+err.Error())
	}
	return entries
}

// RealPath follows the links in a path and gives it the case it has on the disk; a path that is
// not there stays as it is.
func RealPath(path string) string {
	if real, err := Follow(path); err == nil {
		return onDiskCase(real)
	}
	return filepath.Clean(path)
}

// FileKey is the same for every path of one file.
func FileKey(path string) string {
	real := RealPath(path)
	if runtime.GOOS == "windows" {
		return strings.ToLower(real)
	}
	return real
}

// NameKey is a file's name as FileKey holds it.
func NameKey(name string) string {
	if runtime.GOOS == "windows" {
		return strings.ToLower(name)
	}
	return name
}

// FolderKey compares folders a user or a setting names; a relative one is taken from `home`.
func FolderKey(path, home string) string { return RealKey(Resolve(home, js.Trim(path))) }

// RealKey compares paths by what they lead to. It follows links as far as the path is there, so that
// a folder no log was written to yet is still the same under both names.
func RealKey(path string) string {
	if absolute, err := filepath.Abs(path); err == nil {
		path = absolute
	}
	for there, rest := path, ""; ; {
		if real, err := Follow(there); err == nil {
			return PathKey(filepath.Join(real, rest))
		} else if !IsMissing(err) || filepath.Dir(there) == there {
			return PathKey(path)
		}
		there, rest = filepath.Dir(there), filepath.Join(filepath.Base(there), rest)
	}
}

// PathKey compares paths as macOS and Windows find them, in any case.
func PathKey(path string) string {
	path = filepath.Clean(path)
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		return js.Lower(path)
	}
	return path
}

// AddPath adds a path to a list that does not have it.
func AddPath(list []string, path string) []string {
	for _, known := range list {
		if known == path {
			return list
		}
	}
	return append(list, path)
}
