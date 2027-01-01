package antigravity

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

// errNotReady is a database Antigravity is about to create or to write without a write-ahead log.
// Opening it then could make Antigravity's own write fail, for which it gives up on the database.
var errNotReady = errors.New("not ready to be read")

const (
	smallestDatabase = 4096
	headerSize       = 100
	walHeaderSize    = 32
)

// lookAt tells whether a database changed; nil when there is none that can be read now. The stamp
// counts the bytes of its write-ahead log too, and has the later of the two times.
func lookAt(file string) (*logs.Stamp, error) {
	info, err := os.Stat(file)
	if err != nil {
		if logs.IsMissing(err) {
			err = nil
		}
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() < smallestDatabase {
		return nil, nil
	}
	if journal, err := os.Stat(file + "-journal"); err == nil && journal.Size() > 0 {
		return nil, nil
	}
	found := &logs.Stamp{Size: info.Size(), MtimeNs: info.ModTime().UnixNano()}
	// An empty log holds no change; opening the database to read makes one.
	if wal, err := os.Stat(file + "-wal"); err == nil && wal.Mode().IsRegular() && wal.Size() > 0 {
		found.Size += wal.Size()
		found.MtimeNs = max(found.MtimeNs, wal.ModTime().UnixNano())
	}
	if !hasTables(file, found.Size-info.Size()) {
		return nil, nil
	}
	return found, nil
}

// hasTables reads a database's header, without a lock, to tell whether its tables are there: in the
// file, or still in the write-ahead log.
func hasTables(file string, walSize int64) bool {
	opened, err := os.Open(file)
	if err != nil {
		return false
	}
	defer opened.Close()
	header := make([]byte, headerSize)
	if _, err := io.ReadFull(opened, header); err != nil || !bytes.HasPrefix(header, []byte("SQLite format 3\x00")) {
		return false
	}
	pages, schema := binary.BigEndian.Uint32(header[28:]), binary.BigEndian.Uint32(header[40:])
	usesWAL := header[18] == 2 && header[19] == 2
	return (pages >= 2 && schema > 0) || (usesWAL && walSize > walHeaderSize)
}

// databases lists the conversations to read: those that changed, but for the ones that failed and
// wait. The others are counted when they hold steps.
func (r *reader) databases(scan *logs.Scan, folders []folder, counted map[string]bool) ([]pending, error) {
	var changed []pending
	seen := map[string]bool{}
	for _, folder := range folders {
		for _, entry := range folder.entries {
			if err := scan.Err(); err != nil {
				return nil, err
			}
			extension := filepath.Ext(entry.Name())
			session := strings.TrimSuffix(entry.Name(), extension)
			if entry.IsDir() || !strings.EqualFold(extension, ".db") || !sessionID.MatchString(session) {
				continue
			}
			session = strings.ToLower(session)
			file := filepath.Join(folder.path, entry.Name())
			key := logs.PathKey(filepath.Join(folder.key, entry.Name()))
			if !entry.Type().IsRegular() {
				key = logs.RealKey(file)
			}
			if seen[key] {
				continue
			}
			seen[key] = true
			cursor := scan.CursorOf(file, folder.agentID)
			found, err := lookAt(file)
			if err != nil || found == nil {
				// Antigravity is writing it; as in Scan, its transcript never stands in for it then.
				counted[session] = counted[session] || hadSteps(cursor)
				continue
			}
			if cursor.Unchanged(found.Size, found.MtimeNs) {
				if known := conversationStateOf(cursor); known != nil {
					counted[session] = counted[session] || known.TotalSteps > 0
					continue
				}
			}
			if r.failed.Waits(file, *found) {
				counted[session] = counted[session] || hadSteps(cursor)
				continue
			}
			changed = append(changed, pending{
				Pending: logs.Pending{File: file, Cursor: cursor, Bytes: found.Size, Stamp: *found},
				agentID: folder.agentID, session: session,
			})
		}
	}
	return changed, nil
}

// cursor is a database's cursor once it was read.
func (p *pending) cursor(state *conversationState) *logs.Cursor {
	return &logs.Cursor{
		ID: p.File, AgentID: p.agentID, Size: p.Stamp.Size, MtimeNs: p.Stamp.MtimeNs, Offset: p.Stamp.Size,
		State: new(js.Stringify(state)),
	}
}
