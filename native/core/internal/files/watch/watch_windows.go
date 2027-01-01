package watch

import (
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Recursive says that one watch covers all folders below it.
const Recursive = true

const (
	told = windows.FILE_NOTIFY_CHANGE_FILE_NAME | windows.FILE_NOTIFY_CHANGE_DIR_NAME |
		windows.FILE_NOTIFY_CHANGE_LAST_WRITE | windows.FILE_NOTIFY_CHANGE_SIZE
	// bufferWords is 64 KB, the most a network drive allows.
	bufferWords = 16 << 10
	// flushWait is how long the system may take to hand over a change that was made.
	flushWait = time.Millisecond
)

// All watchers share one completion port, so that the number of projects adds no threads.
var (
	openPort = sync.OnceValues(func() (windows.Handle, error) {
		port, err := windows.CreateIoCompletionPort(windows.InvalidHandle, 0, 0, 1)
		if err == nil {
			go pump(port)
		}
		return port, err
	})
	watchers sync.Map
	keyMu    sync.Mutex
	lastKey  uintptr
)

// Watcher is one ReadDirectoryChangesW request, made again after each answer.
type Watcher struct {
	root   string
	events Events

	mu         sync.Mutex // Guards all below.
	closed     bool
	handle     windows.Handle
	key        uintptr
	overlapped windows.Overlapped
	buffer     []uint32 // In words, as the entries must be aligned.
}

// New watches the folder at the real path `root` and everything below it.
func New(root string, events Events) (*Watcher, error) {
	w := &Watcher{root: root, events: events, buffer: make([]uint32, bufferWords)}
	w.mu.Lock()
	defer w.mu.Unlock()
	if err := w.open(); err != nil {
		return nil, err
	}
	return w, nil
}

// open starts watching the folder that is at the path now. The caller holds the lock.
func (w *Watcher) open() error {
	port, err := openPort()
	if err != nil {
		return err
	}
	name, err := windows.UTF16PtrFromString(long(w.root))
	if err != nil {
		return err
	}
	// Sharing the right to delete lets the user still rename and delete the folder.
	handle, err := windows.CreateFile(name, windows.FILE_LIST_DIRECTORY,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OVERLAPPED, 0)
	if err != nil {
		return err
	}
	keyMu.Lock()
	lastKey++
	key := lastKey
	keyMu.Unlock()
	if _, err := windows.CreateIoCompletionPort(handle, port, key, 0); err != nil {
		windows.CloseHandle(handle)
		return err
	}
	w.handle, w.key = handle, key
	watchers.Store(key, w)
	if err := w.read(); err != nil {
		w.drop()
		return err
	}
	return nil
}

func (w *Watcher) read() error {
	w.overlapped = windows.Overlapped{}
	return windows.ReadDirectoryChanges(w.handle, (*byte)(unsafe.Pointer(&w.buffer[0])),
		uint32(len(w.buffer)*4), true, told, nil, &w.overlapped, 0)
}

func pump(port windows.Handle) {
	for {
		var size uint32
		var key uintptr
		var overlapped *windows.Overlapped
		err := windows.GetQueuedCompletionStatus(port, &size, &key, &overlapped, windows.INFINITE)
		if found, ok := watchers.Load(key); ok {
			found.(*Watcher).done(size, err)
		}
	}
}

func (w *Watcher) done(size uint32, err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.handle == 0 {
		return
	}
	if err != nil && err != windows.ERROR_NOTIFY_ENUM_DIR {
		// Letting go of the deleted folder at once is what makes its name free again.
		w.drop()
		w.events.Gone()
		return
	}
	type change struct {
		name string
		came bool
	}
	var changes []change
	if size > 0 && err == nil {
		written := unsafe.Slice((*byte)(unsafe.Pointer(&w.buffer[0])), size)
		for at := uint32(0); ; {
			entry := (*windows.FileNotifyInformation)(unsafe.Pointer(&written[at]))
			changes = append(changes, change{
				windows.UTF16ToString(unsafe.Slice(&entry.FileName, entry.FileNameLength/2)),
				entry.Action != windows.FILE_ACTION_MODIFIED,
			})
			if entry.NextEntryOffset == 0 {
				break
			}
			at += entry.NextEntryOffset
		}
	}
	// Asked again before the names are looked at, so that the gap stays short.
	if err := w.read(); err != nil {
		w.drop()
		w.events.Gone()
		return
	}
	if len(changes) == 0 {
		w.events.Lost()
		return
	}
	for _, change := range changes {
		path := filepath.Join(w.root, change.name)
		if strings.Contains(change.name, "~") {
			path = spelledOut(path)
		}
		w.events.Changed(path, change.came)
	}
}

func (w *Watcher) drop() {
	if w.handle != 0 {
		watchers.Delete(w.key)
		windows.CloseHandle(w.handle)
		w.handle = 0
	}
}

// Add does nothing: the watch covers every folder.
func (w *Watcher) Add(string) error { return nil }

// Remove does nothing either.
func (w *Watcher) Remove(string) {}

// Flush gives the changes made so far the time to be told, and notices what no change tells: that
// the folder was renamed or replaced while the open handle went along with the old one.
func (w *Watcher) Flush() {
	time.Sleep(flushWait)
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.handle == 0 {
		return
	}
	if at, err := finalPath(w.handle); err != nil || !strings.EqualFold(at, w.root) {
		w.drop()
		w.events.Gone()
	}
}

// Close ends the watch.
func (w *Watcher) Close() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.closed = true
	w.drop()
}

// spelledOut turns the short names some programs use, such as RUNNER~1, into the real ones. What
// was deleted has none, so its folder's is looked up.
func spelledOut(path string) string {
	folder, name := filepath.Split(path)
	from, err := windows.UTF16PtrFromString(long(filepath.Clean(folder)))
	if err != nil {
		return path
	}
	buffer := make([]uint16, windows.MAX_LONG_PATH)
	n, err := windows.GetLongPathName(from, &buffer[0], uint32(len(buffer)))
	if err != nil || n == 0 || int(n) > len(buffer) {
		return path
	}
	return filepath.Join(strings.TrimPrefix(windows.UTF16ToString(buffer[:n]), `\\?\`), name)
}

func finalPath(handle windows.Handle) (string, error) {
	buffer := make([]uint16, windows.MAX_LONG_PATH)
	n, err := windows.GetFinalPathNameByHandle(handle, &buffer[0], uint32(len(buffer)), 0)
	if err != nil {
		return "", err
	}
	path := windows.UTF16ToString(buffer[:min(int(n), len(buffer))])
	if share, ok := strings.CutPrefix(path, `\\?\UNC\`); ok {
		return `\\` + share, nil
	}
	return strings.TrimPrefix(path, `\\?\`), nil
}

// RealPath follows links and junctions and spells every folder as the disk does.
func RealPath(path string) (string, error) {
	name, err := windows.UTF16PtrFromString(long(path))
	if err != nil {
		return "", err
	}
	handle, err := windows.CreateFile(name, 0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(handle)
	return finalPath(handle)
}

// long is the form of a path that may be longer than 260 characters.
func long(path string) string {
	if len(path) < 240 || strings.HasPrefix(path, `\\`) {
		return path
	}
	return `\\?\` + path
}

// Local says whether the folder is on a disk of this computer, whose changes are all told.
func Local(root string) bool {
	if strings.HasPrefix(root, `\\`) {
		return false
	}
	volume, err := windows.UTF16PtrFromString(filepath.VolumeName(root) + `\`)
	return err == nil && windows.GetDriveType(volume) != windows.DRIVE_REMOTE
}
