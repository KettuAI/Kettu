// Package grok reads Grok CLI's usage from its session folders. Terminal and headless sessions, in
// `<GROK_HOME>/{sessions,archived_sessions}/<encoded working folder>/<id>/`, log an update for each
// prompt in `updates.jsonl`, with its usage split by model. Agent-host sessions, in
// `agent-host/sessions/<id>/`, and older builds keep a `usage.json` that is written anew each time,
// with the usage of each turn or a running total, and a `meta.json` beside it. The input Grok logs
// holds the cached part, and reasoning is part of the output.
package grok

import (
	"encoding/json/v2"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const (
	agent        = "grok"
	stateVersion = 1
)

type reader struct {
	agentID string
	failed  logs.FailedReads
}

// New is the reader of Grok CLI's own logs, or of an added instance's.
func New(agentID string) logs.Reader { return &reader{agentID: agentID} }

func (r *reader) AgentID() string                { return r.agentID }
func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

// roots are the folders that hold sessions, or the folders of sessions of one working folder.
func roots(scan *logs.Scan) []string {
	in := func(home string) []string {
		return []string{
			filepath.Join(home, "agent-host", "sessions"),
			filepath.Join(home, "sessions"),
			filepath.Join(home, "archived_sessions"),
		}
	}
	found := in(logs.ConfigFolder(agent, scan.Env, scan.Home))
	for _, extra := range scan.ExtraPaths {
		if extra = js.Trim(extra); extra == "" {
			continue
		}
		folder := logs.Resolve(scan.Home, extra)
		if name := filepath.Base(folder); name != "sessions" && name != "archived_sessions" {
			found = append(found, in(folder)...)
		}
		found = append(found, folder)
	}
	return found
}

// session is a session's folder, with the file its usage is read from.
type session struct {
	file string
	info os.FileInfo
	// id is the folder's name, for a log that names no session.
	id string
	// project is what the folder above it is named after.
	project *string
	// metaMtimeNs is when the meta.json beside a usage.json was written, 0 without one.
	metaMtimeNs int64
}

const (
	usageName   = "usage.json"
	updatesName = "updates.jsonl"
	metaName    = "meta.json"
)

func (s *session) hasUpdates() bool { return filepath.Base(s.file) == updatesName }

// state is what a cursor of a usage.json keeps, which is read again when its meta.json changes.
type state struct {
	Version     int   `json:"v"`
	MetaMtimeNs int64 `json:"metaMtimeNs,string"`
}

func (s *session) sameMeta(cursor *logs.Cursor) bool {
	var known state
	return cursor != nil && cursor.State != nil &&
		json.Unmarshal([]byte(*cursor.State), &known, js.Lenient) == nil &&
		known == state{stateVersion, s.metaMtimeNs}
}

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	sessions, found, err := list(scan)
	if err != nil || !found {
		return false, err
	}
	about := map[string]*session{}
	// The updates are read last, so that theirs is kept of two rows with one key.
	var usages, updates []logs.Pending
	var total int64
	for _, s := range sessions {
		if err := scan.Err(); err != nil {
			return true, err
		}
		item := logs.Pending{
			File: s.file, Cursor: scan.CursorOf(s.file, r.agentID), Bytes: s.info.Size(), Stamp: logs.StampOf(s.info),
		}
		same := item.Cursor.Unchanged(item.Stamp.Size, item.Stamp.MtimeNs)
		if !s.hasUpdates() {
			s.metaMtimeNs = scanMeta(scan, s.file)
			same = same && s.sameMeta(item.Cursor)
		}
		if same || r.failed.Waits(s.file, item.Stamp) {
			continue
		}
		about[s.file] = s
		if s.hasUpdates() {
			if item.Cursor != nil && item.Cursor.Offset <= item.Bytes {
				item.Bytes -= item.Cursor.Offset
			}
			updates = append(updates, item)
		} else {
			usages = append(usages, item)
		}
		total += item.Bytes
	}
	changed := append(usages, updates...)
	scan.Plan(len(changed), total)
	return true, scan.ReadEach(changed, &r.failed, func(item logs.Pending) (
		rows []logs.Row, next *logs.Cursor, _ *logs.SessionTotals, err error,
	) {
		if s := about[item.File]; s.hasUpdates() {
			rows, next, err = r.readUpdates(scan, s, item.Cursor)
		} else {
			rows, next, err = r.readUsage(scan, s)
		}
		return rows, next, nil, err
	})
}

func scanMeta(scan *logs.Scan, usageFile string) (mtimeNs int64) {
	file := filepath.Join(filepath.Dir(usageFile), metaName)
	info, err := os.Stat(file)
	if err != nil {
		if !logs.IsMissing(err) {
			scan.Log(logs.Warn, "Could not check "+file+": "+err.Error())
		}
		return 0
	}
	if !info.Mode().IsRegular() {
		return 0
	}
	return info.ModTime().UnixNano()
}

// list finds the sessions. found tells that there is a folder for them, even one that cannot be
// listed.
func list(scan *logs.Scan) (sessions []*session, found bool, err error) {
	visited, visitedRoots := map[string]bool{}, map[string]bool{}
	// add takes the first of these files a folder has; false when it has none.
	add := func(folder, key string, project *string, names ...string) bool {
		for _, name := range names {
			file := filepath.Join(folder, name)
			info, err := os.Stat(file)
			if err != nil || !info.Mode().IsRegular() {
				continue
			}
			if !visited[key] {
				visited[key] = true
				sessions = append(sessions, &session{file: file, info: info, id: filepath.Base(folder), project: project})
			}
			return true
		}
		return false
	}
	for _, root := range roots(scan) {
		entries, err := os.ReadDir(root)
		if logs.IsMissing(err) {
			continue
		}
		found = true
		if err != nil {
			scan.Log(logs.Warn, "Could not list "+root+": "+err.Error())
			continue
		}
		rootKey := logs.FileKey(root)
		if visitedRoots[rootKey] {
			continue
		}
		visitedRoots[rootKey] = true
		for _, entry := range entries {
			if err := scan.Err(); err != nil {
				return nil, found, err
			}
			if !logs.MayBeFolder(entry) {
				continue
			}
			folder := filepath.Join(root, entry.Name())
			key := shared.EntryKey(rootKey, folder, entry)
			// usage.json comes first here, as it always did, so that what was stored from it is not
			// counted again under the keys of the updates.
			if add(folder, key, nil, usageName, updatesName) {
				continue
			}
			// Else it is a working folder with sessions in it. Their updates hold every prompt, and
			// usage.json may miss the first ones.
			children, _ := os.ReadDir(folder) // One that cannot be listed has none.
			project := workingFolder(entry.Name())
			for _, child := range children {
				if logs.MayBeFolder(child) {
					folder := filepath.Join(folder, child.Name())
					add(folder, shared.EntryKey(key, folder, child), project, updatesName, usageName)
				}
			}
		}
	}
	return sessions, found, nil
}

// workingFolder is the path a folder of sessions is named after, percent-encoded, or nil.
func workingFolder(name string) *string {
	if !strings.Contains(name, "%") {
		return nil
	}
	path, err := url.PathUnescape(name)
	if path = js.Trim(path); err != nil || path == "" || !utf8.ValidString(path) {
		return nil
	}
	return &path
}
