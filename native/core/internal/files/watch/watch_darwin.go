package watch

import (
	"errors"
	"os"
	"runtime"
	"sync"
	"unsafe"

	"github.com/ebitengine/purego"
	"golang.org/x/sys/unix"
)

// Recursive says that one watch covers all folders below it.
const Recursive = true

// What FSEvents calls its flags.
const (
	createNoDefer    = 0x02
	createWatchRoot  = 0x04
	createFileEvents = 0x10

	eventMustScan    = 0x01 | 0x02 | 0x04 // Also set when events were dropped.
	eventRootChanged = 0x20
	eventCame        = 0x100 | 0x200 | 0x800 | 0x400000 // Created, removed, renamed and cloned.

	sinceNow = ^uint64(0)
	utf8     = 0x08000100
	// latency is how long the system may gather events; Flush does not wait for it.
	latency = 0.05
)

var (
	streamCreate     func(alloc, callback, context, paths uintptr, since uint64, latency float64, flags uint32) uintptr
	streamSetQueue   func(stream, queue uintptr)
	streamStart      func(stream uintptr) bool
	streamFlush      func(stream uintptr)
	streamStop       func(stream uintptr)
	streamInvalidate func(stream uintptr)
	streamRelease    func(stream uintptr)
	stringCreate     func(alloc uintptr, text string, encoding uint32) uintptr
	arrayCreate      func(alloc uintptr, values unsafe.Pointer, count int, callbacks uintptr) uintptr
	release          func(object uintptr)
	queueCreate      func(label string, attributes uintptr) uintptr
	queueRelease     func(queue uintptr)

	callback uintptr
	// watchers finds the watcher a callback is for, since C cannot hold a pointer of Go's.
	watchers sync.Map
	lastID   uintptr
	idMu     sync.Mutex
)

// load finds the system's functions once; without them nothing can be watched.
var load = sync.OnceValue(func() error {
	open := func(path string) (uintptr, error) {
		return purego.Dlopen(path, purego.RTLD_NOW|purego.RTLD_GLOBAL)
	}
	services, err := open("/System/Library/Frameworks/CoreServices.framework/CoreServices")
	if err != nil {
		return err
	}
	foundation, err := open("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
	if err != nil {
		return err
	}
	system, err := open("/usr/lib/libSystem.B.dylib")
	if err != nil {
		return err
	}
	purego.RegisterLibFunc(&streamCreate, services, "FSEventStreamCreate")
	purego.RegisterLibFunc(&streamSetQueue, services, "FSEventStreamSetDispatchQueue")
	purego.RegisterLibFunc(&streamStart, services, "FSEventStreamStart")
	purego.RegisterLibFunc(&streamFlush, services, "FSEventStreamFlushSync")
	purego.RegisterLibFunc(&streamStop, services, "FSEventStreamStop")
	purego.RegisterLibFunc(&streamInvalidate, services, "FSEventStreamInvalidate")
	purego.RegisterLibFunc(&streamRelease, services, "FSEventStreamRelease")
	purego.RegisterLibFunc(&stringCreate, foundation, "CFStringCreateWithCString")
	purego.RegisterLibFunc(&arrayCreate, foundation, "CFArrayCreate")
	purego.RegisterLibFunc(&release, foundation, "CFRelease")
	purego.RegisterLibFunc(&queueCreate, system, "dispatch_queue_create")
	purego.RegisterLibFunc(&queueRelease, system, "dispatch_release")
	callback = purego.NewCallback(func(_, id, count uintptr, paths **byte, flags *uint32, _ *uint64) uintptr {
		found, ok := watchers.Load(id)
		if !ok {
			return 0
		}
		events := found.(*Watcher).events
		for i, path := range unsafe.Slice(paths, count) {
			switch flag := unsafe.Slice(flags, count)[i]; {
			case flag&eventRootChanged != 0:
				events.Gone()
			case flag&eventMustScan != 0:
				events.Lost()
			default:
				events.Changed(unix.BytePtrToString(path), flag&eventCame != 0)
			}
		}
		return 0
	})
	return nil
})

// Watcher is one FSEvents stream.
type Watcher struct {
	events Events
	id     uintptr
	queue  uintptr

	mu     sync.Mutex
	stream uintptr
}

// New watches the folder at the real path `root` and everything below it.
func New(root string, events Events) (*Watcher, error) {
	if err := load(); err != nil {
		return nil, err
	}
	idMu.Lock()
	lastID++
	w := &Watcher{events: events, id: lastID}
	idMu.Unlock()
	path := stringCreate(0, root, utf8)
	if path == 0 {
		return nil, errors.New("the folder's name cannot be watched")
	}
	defer release(path)
	paths := arrayCreate(0, unsafe.Pointer(&path), 1, 0)
	defer release(paths)
	context := [5]uintptr{0, w.id}
	w.stream = streamCreate(0, callback, uintptr(unsafe.Pointer(&context)), paths, sinceNow, latency,
		createNoDefer|createWatchRoot|createFileEvents)
	runtime.KeepAlive(&context)
	if w.stream == 0 {
		return nil, errors.New("the system made no event stream")
	}
	watchers.Store(w.id, w)
	w.queue = queueCreate("sh.kettu.files", 0)
	streamSetQueue(w.stream, w.queue)
	if !streamStart(w.stream) {
		w.Close()
		return nil, errors.New("the system did not start the event stream")
	}
	return w, nil
}

// Add does nothing: the stream covers every folder.
func (w *Watcher) Add(string) error { return nil }

// Remove does nothing either.
func (w *Watcher) Remove(string) {}

// Flush asks for what the system has gathered. It may hold a change back for a tenth of a second all
// the same, so what must not be missed has to be looked at.
func (w *Watcher) Flush() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.stream != 0 {
		streamFlush(w.stream)
	}
}

// Close ends the watch.
func (w *Watcher) Close() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.stream == 0 {
		return
	}
	streamStop(w.stream)
	streamInvalidate(w.stream)
	streamRelease(w.stream)
	w.stream = 0
	watchers.Delete(w.id)
	queueRelease(w.queue)
}

// Local says whether the folder is on a disk of this computer, whose changes are all told.
func Local(root string) bool {
	var info unix.Statfs_t
	return unix.Statfs(root, &info) == nil && info.Flags&unix.MNT_LOCAL != 0
}

// RealPath follows every link in a path and spells each name as the disk does, as the events do.
func RealPath(path string) (string, error) {
	file, err := unix.Open(path, unix.O_EVTONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return "", &os.PathError{Op: "open", Path: path, Err: err}
	}
	defer unix.Close(file)
	buffer := make([]byte, unix.PathMax)
	_, _, errno := unix.Syscall(unix.SYS_FCNTL, uintptr(file), unix.F_GETPATH, uintptr(unsafe.Pointer(&buffer[0])))
	if errno != 0 {
		return "", &os.PathError{Op: "fcntl", Path: path, Err: errno}
	}
	return unix.ByteSliceToString(buffer), nil
}
