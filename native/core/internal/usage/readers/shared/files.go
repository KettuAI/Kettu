package shared

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

// WithExtras adds the folders the user named. `inside` gives the one that holds the logs of each,
// such as the `sessions` of a home.
func WithExtras(scan *logs.Scan, folders []string, inside func(folder string) string) []string {
	for _, extra := range scan.ExtraPaths {
		if extra = js.Trim(extra); extra != "" {
			folders = logs.AddPath(folders, inside(logs.Resolve(scan.Home, extra)))
		}
	}
	return folders
}

// Inside is the folder of this name in another, if it is there and the other is not the one meant
// itself.
func Inside(name string) func(folder string) string {
	return func(folder string) string {
		if nested := filepath.Join(folder, name); filepath.Base(folder) != name && logs.Exists(nested) {
			return nested
		}
		return folder
	}
}

// Files collects logs, each one once: links may give a file several paths, and the first counts.
type Files struct {
	Paths []string

	seen map[string]bool
	// The folder added from last and its key, which its plain files share.
	folder, key string
}

// Add takes in an entry of a listed folder; false when that file is there already.
func (f *Files) Add(folder string, entry os.DirEntry) bool {
	path := filepath.Join(folder, entry.Name())
	if !entry.Type().IsRegular() {
		return f.add(path, logs.FileKey(path))
	}
	if f.folder != folder {
		f.folder, f.key = folder, logs.FileKey(folder)
	}
	return f.add(path, filepath.Join(f.key, logs.NameKey(entry.Name())))
}

func (f *Files) add(path, key string) bool {
	if f.seen[key] {
		return false
	}
	if f.seen == nil {
		f.seen = map[string]bool{}
	}
	f.seen[key] = true
	f.Paths = append(f.Paths, path)
	return true
}

// EntryKey is logs.FileKey of what a folder lists, worked out from the folder's own key unless it
// is a link, since asking for the real path of every log takes longer than listing them.
func EntryKey(folderKey, path string, entry os.DirEntry) string {
	if entry.IsDir() || entry.Type().IsRegular() {
		return filepath.Join(folderKey, logs.NameKey(entry.Name()))
	}
	return logs.FileKey(path)
}

// Stem is a file's name without its extension; one that is nothing else keeps it.
func Stem(file string) string {
	name := filepath.Base(file)
	if stem := strings.TrimSuffix(name, filepath.Ext(name)); stem != "" {
		return stem
	}
	return name
}

// OwnCursors gives an added instance cursors of its own, `<agent>:<id>`, for a harness whose
// instances may read the same files.
func OwnCursors(scan *logs.Scan, agentID string) *logs.Scan {
	if agentID == logs.HarnessOf(agentID) {
		return scan
	}
	own := *scan
	own.Cursor = func(id string) *logs.Cursor { return scan.Cursor(agentID + ":" + id) }
	own.Commit = func(rows []logs.Row, cursor logs.Cursor, totals *logs.SessionTotals) error {
		cursor.ID = agentID + ":" + cursor.ID
		return scan.Commit(rows, cursor, totals)
	}
	return &own
}

// Resume opens a log and finds where reading it goes on from its cursor.
func Resume(file string, cursor *logs.Cursor) (log *logs.Log, start int64, err error) {
	if log, err = logs.Open(file); err != nil {
		return nil, 0, err
	}
	start, err = log.Resume(cursor)
	return log, start, err
}

// CursorAt is the cursor of a log that was read up to `offset`; `state` may be nil.
func CursorAt(log *logs.Log, agentID string, offset int64, state *string) (*logs.Cursor, error) {
	tail, err := log.Tail(offset)
	if err != nil {
		return nil, err
	}
	return &logs.Cursor{
		ID: log.Path, AgentID: agentID, Size: log.Size, MtimeNs: log.MtimeNs,
		Offset: offset, Tail: tail, State: state,
	}, nil
}

// Rewritten is the logs of an agent that writes each anew when it changes, so that one is always
// read from its start.
type Rewritten struct {
	AgentID string
	// Name is what a message calls such a log.
	Name string
	// Limit is the size past which a log is left unread, as a damaged one is.
	Limit int64
	// Again picks unchanged logs to read once more, by their cursors; none when nil.
	Again func(file string, cursor *logs.Cursor) bool
}

// ReadChanged reads each log that changed since its cursor. `read` returns what it found and the
// state to keep with the cursor.
func (l *Rewritten) ReadChanged(scan *logs.Scan, files []string, failed *logs.FailedReads,
	read func(item logs.Pending) (rows []logs.Row, state *string, err error),
) error {
	var changed []logs.Pending
	var total int64
	for _, file := range files {
		if err := scan.Err(); err != nil {
			return err
		}
		info, err := os.Stat(file)
		if err != nil {
			if !logs.IsMissing(err) {
				scan.Log(logs.Warn, "Could not check "+file+": "+err.Error())
			}
			continue
		}
		if !info.Mode().IsRegular() {
			continue
		}
		stamp := logs.StampOf(info)
		if stamp.Size > l.Limit {
			scan.Log(logs.Warn, "Skipping oversized "+l.Name+" "+file)
			continue
		}
		cursor := scan.CursorOf(file, l.AgentID)
		if cursor.Unchanged(stamp.Size, stamp.MtimeNs) && (l.Again == nil || !l.Again(file, cursor)) {
			continue
		}
		if failed.Waits(file, stamp) {
			continue
		}
		changed = append(changed, logs.Pending{File: file, Cursor: cursor, Bytes: stamp.Size, Stamp: stamp})
		total += stamp.Size
	}
	scan.Plan(len(changed), total)
	return scan.ReadEach(changed, failed, func(item logs.Pending) (
		[]logs.Row, *logs.Cursor, *logs.SessionTotals, error,
	) {
		rows, state, err := read(item)
		if err != nil {
			return nil, nil, nil, err
		}
		return rows, &logs.Cursor{
			ID: item.File, AgentID: l.AgentID, Size: item.Stamp.Size, MtimeNs: item.Stamp.MtimeNs,
			Offset: item.Stamp.Size, State: state,
		}, nil, nil
	})
}

// ChangedMs is when a log was last written, in ms.
func ChangedMs(stamp logs.Stamp) int64 { return stamp.MtimeNs / 1_000_000 }
