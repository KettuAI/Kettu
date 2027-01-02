// Package kimi reads Kimi Code's usage from the wire logs of its sessions,
// `<KIMI_CODE_HOME>/sessions/<workspace>/<session>/agents/<agent>/wire.jsonl`, or `wire.jsonl` right
// in the session's folder, and those an older version left in `~/.kimi/sessions`. A request is an
// assistant message with its usage, or the end of a step, whose model is told by the usage record
// before it. The input Kimi logs leaves out the cached part.
package kimi

import (
	"os"
	"path/filepath"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const (
	agent    = "kimi"
	wireName = "wire.jsonl"
	// mainAgent is the session's own agent; the others are subagents.
	mainAgent = "main"
)

type reader struct {
	agentID string
	failed  logs.FailedReads
}

// New is the reader of Kimi Code's own logs, or of an added instance's.
func New(agentID string) logs.Reader { return &reader{agentID: agentID} }

func (r *reader) AgentID() string                { return r.agentID }
func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

func folders(scan *logs.Scan) []string {
	found := []string{filepath.Join(logs.ConfigFolder(agent, scan.Env, scan.Home), "sessions")}
	if scan.Env.Get("KIMI_CODE_HOME") == "" {
		if older := filepath.Join(scan.Home, ".kimi", "sessions"); logs.Exists(older) {
			found = logs.AddPath(found, older)
		}
	}
	return shared.WithExtras(scan, found, shared.Inside("sessions"))
}

// wire is one agent's log in a session.
type wire struct {
	folder string // The session's.
	agent  string
}

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	var files []string
	wires := map[string]wire{}
	seen := map[string]bool{}
	for _, folder := range folders(scan) {
		there, err := list(scan, folder, func(path, key string, about wire) {
			if !seen[key] {
				seen[key] = true
				files = append(files, path)
				wires[path] = about
			}
		})
		if err != nil {
			return false, err
		}
		found = found || there
	}
	if !found {
		return false, nil
	}
	changed, err := scan.Changed(r.agentID, files, &r.failed)
	if err != nil {
		return true, err
	}
	return true, scan.ReadEach(changed, &r.failed, func(item logs.Pending) (
		[]logs.Row, *logs.Cursor, *logs.SessionTotals, error,
	) {
		rows, next, err := r.read(scan, item, wires[item.File])
		return rows, next, nil, err
	})
}

// list finds the logs of every session in a folder.
func list(scan *logs.Scan, root string, add func(path, key string, about wire)) (there bool, err error) {
	workspaces, err := os.ReadDir(root)
	if err != nil {
		if logs.IsMissing(err) {
			err = nil
		}
		return false, err
	}
	rootKey := logs.FileKey(root)
	for _, workspace := range workspaces {
		if !logs.MayBeFolder(workspace) {
			continue
		}
		if err := scan.Err(); err != nil {
			return true, err
		}
		folder := filepath.Join(root, workspace.Name())
		folderKey := shared.EntryKey(rootKey, folder, workspace)
		for _, session := range scan.List(folder) {
			if !logs.MayBeFolder(session) {
				continue
			}
			folder := filepath.Join(folder, session.Name())
			if listAgents(scan, folder, add) {
				continue
			}
			path := filepath.Join(folder, wireName)
			if key, ok := wireKey(shared.EntryKey(folderKey, folder, session), path); ok {
				add(path, key, wire{folder, mainAgent})
			}
		}
	}
	return true, nil
}

// listAgents finds the logs of a session's agents; false when it has none.
func listAgents(scan *logs.Scan, session string, add func(path, key string, about wire)) (found bool) {
	folder := filepath.Join(session, "agents")
	folderKey := ""
	for _, entry := range scan.List(folder) {
		if !logs.MayBeFolder(entry) {
			continue
		}
		if folderKey == "" {
			folderKey = logs.FileKey(folder)
		}
		path := filepath.Join(folder, entry.Name())
		key := shared.EntryKey(folderKey, path, entry)
		path = filepath.Join(path, wireName)
		if key, ok := wireKey(key, path); ok {
			add(path, key, wire{session, entry.Name()})
			found = true
		}
	}
	return found
}

// wireKey is the logs.FileKey of a log in a folder of this key; false when there is no such file.
func wireKey(folderKey, path string) (key string, ok bool) {
	info, err := os.Lstat(path)
	if err != nil {
		return "", false
	}
	if info.Mode().IsRegular() {
		return filepath.Join(folderKey, wireName), true
	}
	info, err = os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return "", false
	}
	return logs.FileKey(path), true
}

// projectOf is the working folder a session's own files tell, or nil.
func projectOf(session string) *string {
	for _, name := range []string{"session.json", "meta.json", "state.json"} {
		text, err := os.ReadFile(filepath.Join(session, name))
		if err != nil {
			continue // Any of them may be missing.
		}
		about := js.ParseObject(text)
		for _, member := range []string{"cwd", "workDir", "workspace"} {
			if folder := about[member].Trimmed(); folder != nil {
				return folder
			}
		}
	}
	return nil
}
