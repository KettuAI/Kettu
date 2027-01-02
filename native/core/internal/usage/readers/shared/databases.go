package shared

import (
	"cmp"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

// BusyWait outlasts an agent's own write transactions, which are short.
const BusyWait = time.Second

// Database is what tells whether an agent's database changed.
type Database struct {
	File string
	// Size and time are those of the file or of its write-ahead log, whichever was written last.
	logs.Stamp
	// Bytes counts both, for the progress.
	Bytes int64
}

// LookAt looks at a database; nil when there is none.
func LookAt(file string) (*Database, error) {
	info, err := os.Stat(file)
	if err != nil || !info.Mode().IsRegular() {
		if logs.IsMissing(err) {
			err = nil
		}
		return nil, err
	}
	found := &Database{file, logs.Stamp{Size: info.Size(), MtimeNs: info.ModTime().UnixNano()}, info.Size()}
	wal, err := os.Stat(file + "-wal")
	if err != nil {
		if logs.IsMissing(err) {
			err = nil
		}
		return found, err
	}
	found.Bytes += wal.Size()
	// An empty log holds no change; opening the database to read makes one when its agent is not
	// running.
	if at := wal.ModTime().UnixNano(); wal.Size() > 0 && at > found.MtimeNs {
		found.Size, found.MtimeNs = wal.Size(), at
	}
	return found, nil
}

// Databases is what the readers of agents' SQLite databases have in common: which of them changed,
// and what becomes of one that cannot be read.
type Databases struct {
	// Harness is the agent whose cursors carry no prefix; an added instance's start with its id.
	Harness string
	Agent   string
	// GoOn logs a database that cannot be read and goes on with the others; else the scan fails
	// with it. One that is only busy never fails the scan.
	GoOn   bool
	failed logs.FailedReads
	// partly are the databases with a session that could not be read.
	partly logs.FailedReads
}

var errLeftOut = errors.New("sessions left out")

// Changed is a database that is not as its cursor saw it.
type Changed struct {
	*Database
	CursorID string
	// Cursor is nil for one to read from its start.
	Cursor *logs.Cursor
}

// ChangedMs is when the database was last written, for a request without a time of its own.
func (c *Changed) ChangedMs() int64 { return c.MtimeNs / 1_000_000 }

// Read reads one database and stores what it finds, the cursor of the database included. Whole is
// false when a session was left out, so that the database is read again.
type Read func(scan *logs.Scan, db *sqlite.DB, file *Changed) (whole bool, err error)

func (d *Databases) AgentID() string { return d.Agent }

func (d *Databases) cursorID(id string) string {
	if d.Agent == d.Harness {
		return id
	}
	return d.Agent + ":" + id
}

// CursorAt is the cursor of a database that was read as it is now.
func (d *Databases) CursorAt(file *Changed) logs.Cursor {
	return logs.Cursor{ID: file.CursorID, AgentID: d.Agent, Size: file.Size, MtimeNs: file.MtimeNs}
}

// Changed lists the databases to read. Found tells whether any of the files is there.
func (d *Databases) Changed(scan *logs.Scan, files []string) (changed []*Changed, found bool, err error) {
	for _, file := range files {
		if err := scan.Err(); err != nil {
			return nil, found, err
		}
		database, err := LookAt(file)
		if err != nil {
			return nil, found, err
		}
		if database == nil {
			continue
		}
		found = true
		id := d.cursorID(file)
		cursor := scan.CursorOf(id, d.Agent)
		if cursor.Unchanged(database.Size, database.MtimeNs) || d.partly.Waits(file, database.Stamp) ||
			(d.GoOn && d.failed.Waits(file, database.Stamp)) {
			continue
		}
		changed = append(changed, &Changed{database, id, cursor})
	}
	return changed, found, nil
}

// Announce tells how much there is to read.
func Announce(scan *logs.Scan, changed []*Changed) {
	var bytes int64
	for _, file := range changed {
		bytes += file.Bytes
	}
	scan.Plan(len(changed), bytes)
}

// ReadEach reads these databases one after another.
func (d *Databases) ReadEach(scan *logs.Scan, changed []*Changed, read Read) error {
	Announce(scan, changed)
	for _, file := range changed {
		if err := scan.Err(); err != nil {
			return err
		}
		err := d.ReadOne(scan, file, read)
		scan.Finish(file.Bytes)
		if err != nil {
			return err
		}
	}
	return nil
}

// ReadOne reads a database, unless it failed just now and did not change since. An error ends the
// scan.
func (d *Databases) ReadOne(scan *logs.Scan, file *Changed, read Read) error {
	whole, err := false, d.failed.Recall(file.File, file.Stamp)
	if err == nil {
		whole, err = open(scan, file, read)
	}
	switch {
	case err == nil:
		if !whole {
			d.partly.Add(file.File, errLeftOut, file.Stamp)
		}
		return nil
	case scan.Err() != nil:
		return err
	}
	d.failed.Add(file.File, err, file.Stamp)
	switch {
	case sqlite.IsBusy(err):
		scan.Log(logs.Info, file.File+" is busy; it is read again later")
	case d.GoOn:
		scan.Log(logs.Warn, "Could not read "+file.File+": "+err.Error())
	default:
		return err
	}
	return nil
}

func open(scan *logs.Scan, file *Changed, read Read) (whole bool, err error) {
	db, err := sqlite.OpenReadOnly(file.File, BusyWait)
	if err != nil {
		return false, err
	}
	defer db.Close()
	return read(scan, db, file)
}

// Session is a session of a database that has a cursor of its own, so that only those that changed
// are read again.
type Session struct {
	ID string
	// Seen tells from the state of its cursor that the session did not change.
	Seen func(state js.Object) bool
	// Read lists its requests. Running tells that one of them has not ended: the session keeps the
	// state it had and is read again.
	Read func() (rows []logs.Row, running bool, err error)
	// State is what its cursor holds once all its requests have ended.
	State any
}

// ReadSession reads a session that changed. One that cannot be read is logged, and whole is false.
func (d *Databases) ReadSession(scan *logs.Scan, file *Changed, session Session) (whole bool, err error) {
	if err := scan.Err(); err != nil {
		return false, err
	}
	id := d.cursorID(file.File + "#" + session.ID)
	var before *string
	if cursor := scan.CursorOf(id, d.Agent); cursor != nil {
		before = cursor.State
	}
	if before != nil && session.Seen(js.ParseObject([]byte(*before))) {
		return true, nil
	}
	rows, running, err := session.Read()
	if err != nil {
		if sqlite.IsBusy(err) || scan.Err() != nil {
			return false, err
		}
		scan.Log(logs.Warn, "Session "+cmp.Or(session.ID, "(none)")+" could not be read: "+err.Error())
		return false, nil
	}
	state := before
	if !running {
		state = new(js.Stringify(session.State))
	}
	if len(rows) == 0 && (state == before || (before != nil && *state == *before)) {
		return true, nil
	}
	return true, scan.Commit(rows, logs.Cursor{ID: id, AgentID: d.Agent, State: state}, nil)
}

// IsDatabase tells whether a path the user added names a database rather than a folder.
func IsDatabase(path string) bool {
	return strings.HasSuffix(path, ".db") || strings.HasSuffix(path, ".sqlite")
}

// DatabasePaths is the agent's own database, if it has one, and those the user added, each once.
// `within` is where the agent keeps it in a folder.
func DatabasePaths(scan *logs.Scan, own string, within func(folder string) string) []string {
	var files []string
	seen := map[string]bool{}
	add := func(file string) {
		if key := logs.NameKey(file); !seen[key] {
			seen[key] = true
			files = append(files, file)
		}
	}
	if own != "" {
		add(own)
	}
	for _, extra := range scan.ExtraPaths {
		if extra = js.Trim(extra); extra == "" {
			continue
		}
		path := logs.Resolve(scan.Home, extra)
		if !IsDatabase(path) {
			path = within(path)
		}
		add(path)
	}
	return files
}

// DataHome is the XDG data folder below which agents keep their data, or where it is without one.
func DataHome(home, xdg string) string {
	if xdg == "" {
		return filepath.Join(home, ".local", "share")
	}
	return logs.Resolve(home, xdg)
}
