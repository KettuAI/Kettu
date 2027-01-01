// Package antigravity reads the usage of Antigravity's command line, desktop app and editors from the
// databases they keep, one for each conversation. A conversation whose database is missing or holds
// no steps yet is read from its transcript instead. Only counts, models, times and folders are read,
// never what was said.
package antigravity

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sync"

	"github.com/kettuai/kettu/native/core/internal/agy"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

var sessionID = regexp.MustCompile(`^(?i:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$`)

type reader struct {
	agentID string
	failed  logs.FailedReads
	// workspaces are the summaries read last, by the key of their file.
	workspaces map[string]*workspaces
}

// New is the reader of Antigravity's own logs and those of its added accounts, which share it.
func New(agentID string) logs.Reader { return &reader{agentID: agentID} }

func (r *reader) AgentID() string { return r.agentID }

// For returns nil: the added accounts' folders come with the harness's own scan.
func (r *reader) For(string) logs.Reader { return nil }

// pending is a conversation's log that changed.
type pending struct {
	logs.Pending
	agentID, session string
}

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	roots := r.roots(scan)
	projects := sync.OnceValue(func() projects { return r.projects(scan, roots) })
	// counted are the sessions whose usage comes from their database, so their transcripts are left.
	counted := map[string]bool{}
	folders, hasDatabases, err := list(scan, roots, "conversations")
	if err != nil {
		return false, err
	}
	databases, err := r.databases(scan, folders, counted)
	if err != nil {
		return hasDatabases, err
	}
	err = r.readEach(scan, databases, func(item *pending) ([]logs.Row, *logs.Cursor, error) {
		read, err := readConversation(item, projects().of(item.session))
		if err != nil {
			// The transcript may number the same steps in another way, so it never stands in for a
			// database that was counted before and only cannot be read right now.
			counted[item.session] = counted[item.session] || hadSteps(item.Cursor)
			return nil, nil, err
		}
		counted[item.session] = counted[item.session] || read.state.TotalSteps > 0
		return read.rows, item.cursor(read.state), nil
	})
	if err != nil {
		return hasDatabases, err
	}
	folders, hasTranscripts, err := list(scan, roots, "brain")
	if err != nil {
		return hasDatabases, err
	}
	transcripts, err := r.transcripts(scan, folders, counted)
	if err != nil {
		return true, err
	}
	err = r.readEach(scan, transcripts, func(item *pending) ([]logs.Row, *logs.Cursor, error) {
		return readTranscript(scan, item, projects().of(item.session))
	})
	return hasDatabases || hasTranscripts, err
}

// folder is what one of the roots holds under a name.
type folder struct {
	agentID, path, key string
	entries            []os.DirEntry
}

// list lists the folder of this name in each root, each real folder once and for the first root that
// leads to it.
func list(scan *logs.Scan, roots []root, name string) (folders []folder, found bool, err error) {
	seen := map[string]bool{}
	for _, root := range roots {
		if err := scan.Err(); err != nil {
			return nil, found, err
		}
		path := filepath.Join(root.path, name)
		key := logs.RealKey(path)
		if seen[key] {
			continue
		}
		seen[key] = true
		entries, err := os.ReadDir(path)
		if logs.IsMissing(err) {
			continue
		}
		found = true
		if err != nil {
			scan.Log(logs.Warn, "Could not list "+path+": "+err.Error())
			continue
		}
		folders = append(folders, folder{root.agentID, path, key, entries})
	}
	return folders, found, nil
}

// readEach reads each of these logs and stores what `read` finds. One that cannot be read is tried
// again at a later scan, and the others go on.
func (r *reader) readEach(scan *logs.Scan, items []pending,
	read func(*pending) ([]logs.Row, *logs.Cursor, error),
) error {
	if len(items) == 0 {
		return nil
	}
	var total int64
	for i := range items {
		total += items[i].Bytes
	}
	scan.Plan(len(items), total)
	for i := range items {
		if err := scan.Err(); err != nil {
			return err
		}
		item := &items[i]
		rows, cursor, err := read(item)
		if err == nil {
			err = storable(rows)
		}
		switch {
		case err == nil:
			if err := scan.Commit(rows, *cursor, nil); err != nil {
				return err
			}
		case scan.Err() != nil:
			return err
		default:
			r.failed.Add(item.File, err, item.Stamp)
			if !errors.Is(err, errNotReady) && !logs.IsMissing(err) {
				scan.Log(logs.Warn, "Could not read "+item.File+": "+err.Error())
			}
		}
		scan.Finish(item.Bytes)
	}
	return nil
}

// storable refuses a log with a count or a time past 63 bits, which the usage database cannot hold.
// The counts in a log have no sign, so one that large is negative in a row.
func storable(rows []logs.Row) error {
	for i := range rows {
		row := &rows[i]
		if min(row.Input, row.Output, row.CacheRead, row.CacheWrite) < 0 || row.At == math.MaxInt64 {
			return fmt.Errorf("the usage of %s is out of range", row.Key)
		}
	}
	return nil
}

func rowKey(session, step string) string { return "antigravity:" + session + ":" + step }

func isResolved(model string) bool { return model != "" && !agy.IsPlaceholder(model) }

// fillModels gives the requests that do not name their model the one before them, first the last
// model of an earlier read, or else the first one after them. `last` is the model of the last of the
// first `settled` requests that has one, from where the next read goes on.
func fillModels(rows []logs.Row, before *string, settled int) (last *string, unresolved, inferred bool) {
	model := ""
	if before != nil && isResolved(*before) {
		model = *before
	}
	for i := range rows {
		row := &rows[i]
		if isResolved(row.Model) {
			model = row.Model
		} else {
			for next := i + 1; model == "" && !unresolved && next < len(rows); next++ {
				if isResolved(rows[next].Model) {
					model = rows[next].Model
				}
			}
			if model == "" {
				unresolved = true // Then none of the others names one either.
				continue
			}
			row.Model, inferred = model, true
		}
		if i < settled {
			last = &row.Model
		}
	}
	return last, unresolved, inferred
}
