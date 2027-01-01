package watch

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"unsafe"

	"golang.org/x/sys/unix"
)

// Recursive says that one watch covers all folders below it.
const Recursive = false

const (
	folderEvents = unix.IN_CREATE | unix.IN_DELETE | unix.IN_MOVED_FROM | unix.IN_MOVED_TO |
		unix.IN_CLOSE_WRITE | unix.IN_ATTRIB | unix.IN_ONLYDIR | unix.IN_EXCL_UNLINK
	rootEvents = folderEvents | unix.IN_DELETE_SELF | unix.IN_MOVE_SELF
	came       = unix.IN_CREATE | unix.IN_DELETE | unix.IN_MOVED_FROM | unix.IN_MOVED_TO

	// A user's programs share the system's limit, so one project takes an eighth of it at most.
	leastFolders = 2_000
	mostFolders  = 50_000
)

// Watcher is one inotify instance, with a watch for each folder added to it.
type Watcher struct {
	root   string
	events Events
	most   int
	file   int
	wake   int
	ended  chan struct{}

	mu      sync.Mutex // Guards all below and the reading of `file`.
	closed  bool
	folders map[int32]string
	watches map[string]int32
	buffer  []byte
}

// New watches the folder at the real path `root`. The folders below it are added one by one.
func New(root string, events Events) (*Watcher, error) {
	file, err := unix.InotifyInit1(unix.IN_CLOEXEC | unix.IN_NONBLOCK)
	if err != nil {
		return nil, err
	}
	wake, err := unix.Eventfd(0, unix.EFD_CLOEXEC|unix.EFD_NONBLOCK)
	if err != nil {
		unix.Close(file)
		return nil, err
	}
	w := &Watcher{
		root: root, events: events, most: folderLimit(), file: file, wake: wake,
		ended: make(chan struct{}), folders: map[int32]string{}, watches: map[string]int32{},
		buffer: make([]byte, 32<<10),
	}
	if err := w.add(root, rootEvents); err != nil {
		unix.Close(file)
		unix.Close(wake)
		return nil, err
	}
	go w.run()
	return w, nil
}

func folderLimit() int {
	text, err := os.ReadFile("/proc/sys/fs/inotify/max_user_watches")
	if err != nil {
		return leastFolders
	}
	most, err := strconv.Atoi(strings.TrimSpace(string(text)))
	if err != nil {
		return leastFolders
	}
	return min(max(most/8, leastFolders), mostFolders)
}

// Add watches what is directly in the folder at `path`.
func (w *Watcher) Add(path string) error { return w.add(path, folderEvents) }

func (w *Watcher) add(path string, events uint32) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return os.ErrClosed
	}
	if _, ok := w.watches[path]; ok && path == w.root {
		return nil
	}
	if len(w.folders) >= w.most {
		return ErrLimit
	}
	watch, err := unix.InotifyAddWatch(w.file, path, events)
	if err == unix.ENOSPC {
		return ErrLimit
	}
	if err != nil {
		return err
	}
	// A folder that was moved keeps its watch, which then goes by the new path.
	if before, ok := w.folders[int32(watch)]; ok && before != path {
		delete(w.watches, before)
	}
	w.folders[int32(watch)] = path
	w.watches[path] = int32(watch)
	return nil
}

// Remove ends the watch of a folder that is no longer listed.
func (w *Watcher) Remove(path string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	watch, ok := w.watches[path]
	if !ok || w.closed || path == w.root {
		return
	}
	delete(w.watches, path)
	delete(w.folders, watch)
	unix.InotifyRmWatch(w.file, uint32(watch))
}

func (w *Watcher) run() {
	defer close(w.ended)
	for {
		waits := []unix.PollFd{{Fd: int32(w.file), Events: unix.POLLIN}, {Fd: int32(w.wake), Events: unix.POLLIN}}
		if _, err := unix.Poll(waits, -1); err != nil && err != unix.EINTR {
			w.events.Gone()
			return
		}
		if waits[1].Revents != 0 {
			return
		}
		w.Flush()
	}
}

// Flush returns once everything that happened before it was told: the system queues a change before
// the call that made it returns.
func (w *Watcher) Flush() {
	w.mu.Lock()
	defer w.mu.Unlock()
	for !w.closed {
		n, err := unix.Read(w.file, w.buffer)
		if err == unix.EINTR {
			continue
		}
		if err != nil || n <= 0 {
			return
		}
		for at := 0; at+unix.SizeofInotifyEvent <= n; {
			event := (*unix.InotifyEvent)(unsafe.Pointer(&w.buffer[at]))
			name := w.buffer[at+unix.SizeofInotifyEvent:][:event.Len]
			at += unix.SizeofInotifyEvent + int(event.Len)
			w.tell(event.Wd, event.Mask, strings.TrimRight(string(name), "\x00"))
		}
	}
}

func (w *Watcher) tell(watch int32, mask uint32, name string) {
	folder, known := w.folders[watch]
	switch {
	case mask&unix.IN_Q_OVERFLOW != 0:
		w.events.Lost()
	case !known:
	case mask&(unix.IN_DELETE_SELF|unix.IN_MOVE_SELF|unix.IN_UNMOUNT) != 0:
		if folder == w.root {
			w.events.Gone()
		}
	case mask&unix.IN_IGNORED != 0:
		delete(w.folders, watch)
		if w.watches[folder] == watch {
			delete(w.watches, folder)
		}
	case name != "":
		w.events.Changed(filepath.Join(folder, name), mask&came != 0)
	}
}

// Close ends the watch.
func (w *Watcher) Close() {
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}
	w.closed = true
	w.mu.Unlock()
	unix.Write(w.wake, []byte{1, 0, 0, 0, 0, 0, 0, 0})
	<-w.ended
	unix.Close(w.file)
	unix.Close(w.wake)
}

// What statfs calls the file systems whose changes may be made elsewhere, unseen by inotify:
// network drives and the folders that containers and Windows share with Linux.
var shared = map[int64]bool{
	unix.NFS_SUPER_MAGIC: true, unix.SMB_SUPER_MAGIC: true, unix.SMB2_SUPER_MAGIC: true,
	unix.CIFS_SUPER_MAGIC: true, unix.FUSE_SUPER_MAGIC: true, unix.V9FS_MAGIC: true,
	unix.CEPH_SUPER_MAGIC: true, unix.AFS_SUPER_MAGIC: true, unix.CODA_SUPER_MAGIC: true,
}

// Local says whether the folder is on a disk of this computer, whose changes are all told.
func Local(root string) bool {
	var info unix.Statfs_t
	return unix.Statfs(root, &info) == nil && !shared[int64(uint32(info.Type))]
}

// RealPath follows every link in a path.
func RealPath(path string) (string, error) { return filepath.EvalSymlinks(path) }
