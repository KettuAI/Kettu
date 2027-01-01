package shared

import (
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

// skipped are folders of a home that are never one themselves.
var skipped = map[string]bool{
	".git": true, "node_modules": true, "cache": true, "plugins": true, "backups": true,
	"downloads": true, "tmp": true, "logs": true, "file-history": true, "shell-snapshots": true,
	"session-env": true, "debug": true, "telemetry": true, "todos": true, "plans": true, "ide": true,
	"statsig": true, "skills": true, "memory": true, "projects": true, "sessions": true,
	"archived_sessions": true,
}

// homes finds the other homes of an agent whose own is moved by a variable, as people do to keep
// several accounts: the default one, those beside it whose name starts with the agent's, and one
// level of folders in them.
type homes struct {
	scan *logs.Scan
	// logs are the folders of a home that hold its logs.
	logs  []string
	known map[string]bool
	found []string
}

func (h *homes) hasLogs(home string) bool {
	return slices.ContainsFunc(h.logs, func(name string) bool { return logs.IsFolder(filepath.Join(home, name)) })
}

func newHomes(scan *logs.Scan, primary string, folders ...string) *homes {
	h := &homes{scan: scan, logs: folders, known: map[string]bool{logs.FolderKey(primary, scan.Home): true}}
	return h
}

// add takes a home in unless it is known, has no logs or belongs to another instance.
func (h *homes) add(home string) {
	key := logs.FolderKey(home, h.scan.Home)
	if h.known[key] {
		return
	}
	for _, path := range h.scan.ExcludePaths {
		if strings.TrimSpace(path) == "" {
			continue
		}
		excluded := logs.FolderKey(path, h.scan.Home)
		if excluded == key {
			return
		}
		for _, name := range h.logs {
			if excluded == logs.FolderKey(filepath.Join(home, name), h.scan.Home) {
				return
			}
		}
	}
	if h.hasLogs(home) {
		h.known[key] = true
		h.found = append(h.found, home)
	}
}

func (h *homes) named(primary, prefix string) {
	h.add(filepath.Join(h.scan.Home, "."+prefix))
	seen := map[string]bool{}
	for _, root := range []string{h.scan.Home, filepath.Dir(primary)} {
		key := logs.FolderKey(root, h.scan.Home)
		if root == "" || seen[key] {
			continue
		}
		seen[key] = true
		for _, entry := range byName(root) {
			name := strings.ToLower(strings.TrimLeft(entry.Name(), "."))
			home := filepath.Join(root, entry.Name())
			if !strings.HasPrefix(name, prefix) || !logs.IsFolder(home) {
				continue
			}
			if h.hasLogs(home) {
				h.add(home)
				continue
			}
			// A folder of profiles, such as ~/.claude-profiles/work.
			for _, child := range byName(home) {
				if !skipped[strings.ToLower(child.Name())] {
					h.add(filepath.Join(home, child.Name()))
				}
			}
		}
	}
}

// byName lists a folder without regard to case, so that the same home comes first everywhere.
func byName(folder string) []os.DirEntry {
	entries, _ := os.ReadDir(folder) // One that cannot be listed has nothing to find.
	slices.SortStableFunc(entries, func(a, b os.DirEntry) int {
		return strings.Compare(strings.ToLower(a.Name()), strings.ToLower(b.Name()))
	})
	return entries
}

// MoreCodexHomes finds Codex's homes beside the primary one.
func MoreCodexHomes(scan *logs.Scan, primary string) []string {
	h := newHomes(scan, primary, "sessions", "archived_sessions")
	h.named(primary, "codex")
	return h.found
}

// MoreClaudeHomes finds Claude Code's homes beside the primary one, and those the Claude desktop
// app makes for its own sessions.
func MoreClaudeHomes(scan *logs.Scan, primary string) []string {
	h := newHomes(scan, primary, "projects")
	h.named(primary, "claude")
	sessions := filepath.Join(claudeDesktop(scan), "local-agent-mode-sessions")
	folders := func(folder string, each func(path, name string)) {
		entries, _ := os.ReadDir(folder)
		for _, entry := range entries {
			if logs.MayBeFolder(entry) {
				each(filepath.Join(folder, entry.Name()), entry.Name())
			}
		}
	}
	folders(sessions, func(organization, _ string) {
		folders(organization, func(user, _ string) {
			folders(user, func(session, name string) {
				if strings.HasPrefix(name, "local_") {
					h.add(filepath.Join(session, ".claude"))
				}
			})
		})
	})
	return h.found
}

func claudeDesktop(scan *logs.Scan) string {
	switch runtime.GOOS {
	case "darwin":
		return filepath.Join(scan.Home, "Library", "Application Support", "Claude")
	case "windows":
		if data := scan.Env.Get("APPDATA"); data != "" {
			return filepath.Join(data, "Claude")
		}
		return filepath.Join(scan.Home, "AppData", "Roaming", "Claude")
	}
	if config := scan.Env.Get("XDG_CONFIG_HOME"); config != "" {
		return filepath.Join(logs.Resolve(scan.Home, config), "Claude")
	}
	return filepath.Join(scan.Home, ".config", "Claude")
}
