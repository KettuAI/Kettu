// Package codex reads Codex's usage from its rollout logs. Codex writes running totals, so each
// request's own usage is worked out here, and the history a forked or subagent rollout replays from
// its parent is left out.
//
// Ported from cc-switch, https://github.com/farion1231/cc-switch/blob/7da2553/src-tauri/src/services/session_usage_codex.rs
// Copyright (c) 2025 Jason Young. MIT License.
package codex

import (
	"cmp"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const agent = "codex"

type reader struct {
	agentID string
	// A deferred rollout is read again only once it or the files it waits on change.
	deferred map[string]deferred
	failed   logs.FailedReads
	// The rollouts that could not be read for one that forks or continues them.
	failedParents logs.FailedReads
}

// New is the reader of Codex's own logs, or of an added instance's.
func New(agentID string) logs.Reader {
	return &reader{agentID: agentID, deferred: map[string]deferred{}}
}

func (r *reader) AgentID() string                { return r.agentID }
func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

func (r *reader) cursorID(name string) string {
	if r.agentID == agent {
		return name
	}
	return r.agentID + ":" + name
}

// rollout is one log file. Codex names it `rollout-<time>-<id>.jsonl`, and a page of a thread
// `rollout-<time>-<thread>_<id>.jsonl`.
type rollout struct {
	path string
	// name is the file's without `.zst`: the same when Codex compresses or archives it.
	name       string
	id         string
	leading    string // The thread's id in a page's name, or empty.
	compressed bool
	stamp      logs.Stamp
}

type deferred struct {
	stamp       logs.Stamp
	waitsFor    []string
	fingerprint string
}

// deferral says why a rollout cannot be read correctly yet.
type deferral struct {
	reason string
	// waitsFor are the threads whose files decide the outcome.
	waitsFor []string
	// later tries again after a while instead, whatever changes.
	later bool
}

func (d *deferral) Error() string { return d.reason }

// scan is one pass over the rollouts.
type scan struct {
	*logs.Scan
	reader     *reader
	byThread   map[string][]*rollout
	timelines  map[string]*timeline
	incomplete bool
}

func (r *reader) Scan(context *logs.Scan) (found bool, err error) {
	var files []*rollout
	primary := logs.Resolve(context.Home, cmp.Or(context.Env.Get("CODEX_HOME"), ".codex"))
	homes := []string{primary}
	if r.agentID == agent {
		for _, home := range shared.MoreCodexHomes(context, primary) {
			homes = logs.AddPath(homes, home)
		}
	}
	var alone [][]string // Folders of sessions the user named without their home.
	for _, extra := range context.ExtraPaths {
		if extra = js.Trim(extra); extra == "" {
			continue
		}
		folder := logs.Resolve(context.Home, extra)
		if name := filepath.Base(folder); name == "sessions" || name == "archived_sessions" {
			alone = append(alone, []string{folder})
		} else {
			homes = logs.AddPath(homes, folder)
		}
	}
	var folders [][]string
	for _, home := range homes {
		folders = append(folders, []string{filepath.Join(home, "sessions"), filepath.Join(home, "archived_sessions")})
	}
	incomplete := false
	for _, folders := range append(folders, alone...) {
		listed, there, partial, err := list(context, folders)
		if err != nil {
			return false, err
		}
		files, found, incomplete = append(files, listed...), found || there, incomplete || partial
	}
	if !found {
		return false, nil
	}
	s := &scan{Scan: context, reader: r, byThread: map[string][]*rollout{}, timelines: map[string]*timeline{}, incomplete: incomplete}
	there := map[string]bool{}
	for _, file := range files {
		there[file.path] = true
		s.byThread[file.id] = append(s.byThread[file.id], file)
		if file.leading != "" && file.leading != file.id {
			s.byThread[file.leading] = append(s.byThread[file.leading], file)
		}
	}
	for path := range r.deferred {
		if !there[path] {
			delete(r.deferred, path)
		}
	}
	var changed []*rollout
	var total int64
	for _, file := range pick(files) {
		cursor := s.CursorOf(r.cursorID(file.name), r.agentID)
		if cursor.Unchanged(file.stamp.Size, file.stamp.MtimeNs) && restore(cursor.State) != nil {
			continue
		}
		if r.failed.Waits(file.path, file.stamp) {
			continue
		}
		if known, ok := r.deferred[file.path]; ok && known.stamp == file.stamp &&
			known.fingerprint == s.fingerprint(known.waitsFor) {
			continue
		}
		changed = append(changed, file)
		total += file.stamp.Size
	}
	s.Plan(len(changed), total)
	for _, file := range changed {
		if err := s.Err(); err != nil {
			return true, err
		}
		rows, cursor, err := s.read(file)
		var wait *deferral
		switch {
		case err == nil:
			delete(r.deferred, file.path)
			if err := s.Commit(rows, *cursor, nil); err != nil {
				return true, err
			}
		// Being stopped while reading a parent is no reason to defer the file.
		case s.Err() != nil:
			return true, err
		case errors.As(err, &wait):
			if wait.later {
				delete(r.deferred, file.path)
				r.failed.Add(file.path, err, file.stamp)
			} else {
				r.deferred[file.path] = deferred{file.stamp, wait.waitsFor, s.fingerprint(wait.waitsFor)}
			}
			s.Log(logs.Info, "Codex rollout "+file.path+" is left for a later scan: "+err.Error())
		default:
			r.failed.Add(file.path, err, file.stamp)
			s.Log(logs.Warn, "Cannot read Codex rollout "+file.path+": "+err.Error())
		}
		s.Finish(file.stamp.Size)
	}
	return true, nil
}

// list finds the rollouts in a home's folders: `sessions/YYYY/MM/DD` and `archived_sessions`. A
// folder named `sessions` alone is listed as deep.
func list(scan *logs.Scan, folders []string) (files []*rollout, there bool, incomplete bool, err error) {
	var paths []string
	var walk func(folder string, entries []os.DirEntry, levels int)
	walk = func(folder string, entries []os.DirEntry, levels int) {
		for _, entry := range entries {
			path := filepath.Join(folder, entry.Name())
			isFolder := entry.IsDir()
			if !isFolder && logs.IsLink(entry) {
				if levels <= 0 && rolloutName(entry.Name()) == "" {
					continue
				}
				linkInfo, linkErr := os.Stat(path)
				if linkErr != nil {
					if !logs.IsMissing(linkErr) {
						incomplete = true
						scan.Log(logs.Warn, "Could not stat "+path+": "+linkErr.Error())
					}
					continue
				}
				isFolder = linkInfo.IsDir()
			}
			if !isFolder {
				if rolloutName(entry.Name()) != "" {
					paths = append(paths, path)
				}
			} else if levels > 0 {
				children, readErr := os.ReadDir(path)
				if readErr != nil {
					if !logs.IsMissing(readErr) {
						incomplete = true
						scan.Log(logs.Warn, "Could not list "+path+": "+readErr.Error())
					}
					continue
				}
				walk(path, children, levels-1)
			}
		}
	}
	for _, folder := range folders {
		entries, err := os.ReadDir(folder)
		if err != nil {
			if logs.IsMissing(err) {
				continue
			}
			return nil, false, false, err
		}
		there = true
		levels := 3
		if len(folders) > 1 && filepath.Base(folder) == "archived_sessions" {
			levels = 0
		}
		walk(folder, entries, levels)
	}
	slices.Sort(paths)
	for _, path := range paths {
		plain, compressed := strings.CutSuffix(path, ".zst")
		// While Codex compresses or inflates a rollout both forms exist; the plain one is newer.
		if _, both := slices.BinarySearch(paths, plain); compressed && both {
			continue
		}
		info, err := os.Stat(path)
		if err != nil {
			race := false
			if logs.IsMissing(err) {
				counterpart := plain + ".zst"
				if compressed {
					counterpart = plain
				}
				_, race = slices.BinarySearch(paths, counterpart)
				if !race {
					if _, cErr := os.Stat(counterpart); cErr == nil || !logs.IsMissing(cErr) {
						race = true
					}
				}
			}
			if !logs.IsMissing(err) || race {
				incomplete = true
				scan.Log(logs.Warn, "Could not stat "+path+": "+err.Error())
			}
			continue
		}
		if !info.Mode().IsRegular() {
			continue
		}
		name := rolloutName(filepath.Base(path))
		files = append(files, &rollout{
			path: path, name: name, id: trailingID(name), leading: leadingID(name),
			compressed: compressed, stamp: logs.StampOf(info),
		})
	}
	return files, there, incomplete, nil
}

// pick takes one file per name: copies left in both folders would otherwise share one cursor.
func pick(files []*rollout) []*rollout {
	picked := map[string]*rollout{}
	for _, file := range files {
		other := picked[file.name]
		if other == nil || (other.compressed && !file.compressed) ||
			(other.compressed == file.compressed && file.stamp.MtimeNs > other.stamp.MtimeNs) {
			picked[file.name] = file
		}
	}
	list := make([]*rollout, 0, len(picked))
	for _, file := range picked {
		list = append(list, file)
	}
	slices.SortFunc(list, func(a, b *rollout) int { return cmp.Compare(a.path, b.path) })
	return list
}

func (s *scan) fingerprint(threads []string) string {
	var text strings.Builder
	for _, thread := range threads {
		for _, file := range s.byThread[thread] {
			text.WriteString(file.path)
			for _, n := range []int64{file.stamp.Size, file.stamp.MtimeNs, int64(file.stamp.Ino)} {
				text.WriteByte(0)
				text.WriteString(strconv.FormatInt(n, 10))
			}
			text.WriteByte('\n')
		}
		text.WriteByte('\t')
	}
	return text.String()
}

// rolloutName is the name a file's cursor goes by, or empty when it is no rollout.
func rolloutName(file string) string {
	if strings.HasSuffix(file, ".jsonl.zst") {
		file = strings.TrimSuffix(file, ".zst")
	}
	if strings.HasPrefix(file, "rollout-") && strings.HasSuffix(file, ".jsonl") && trailingID(file) != "" {
		return file
	}
	return ""
}

func isUUID(text string) bool {
	if len(text) != 36 {
		return false
	}
	for i := range len(text) {
		c := text[i]
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if c != '-' {
				return false
			}
		} else if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F') {
			return false
		}
	}
	return true
}

func trailingID(name string) string {
	stem := strings.TrimSuffix(name, ".jsonl")
	if from := len(stem) - 36; from >= 0 && isUUID(stem[from:]) {
		return strings.ToLower(stem[from:])
	}
	return ""
}

func leadingID(name string) string {
	stem := strings.TrimSuffix(name, ".jsonl")
	from := len(stem) - 73
	if from < 0 || stem[from+36] != '_' || !isUUID(stem[from:from+36]) {
		return ""
	}
	return strings.ToLower(stem[from : from+36])
}

// uuid reads an id in any of the forms Codex's uuid crate does; empty when it is none.
func uuid(text string) string {
	if len(text) >= 9 && strings.EqualFold(text[:9], "urn:uuid:") {
		text = text[9:]
	} else if strings.HasPrefix(text, "{") && strings.HasSuffix(text, "}") && len(text) > 1 {
		text = text[1 : len(text)-1]
	}
	if len(text) == 32 {
		text = text[:8] + "-" + text[8:12] + "-" + text[12:16] + "-" + text[16:20] + "-" + text[20:]
	}
	if isUUID(text) {
		return strings.ToLower(text)
	}
	return ""
}
