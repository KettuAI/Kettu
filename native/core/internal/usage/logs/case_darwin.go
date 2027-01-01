package logs

import (
	"bytes"
	"os"
	"runtime"
	"unsafe"

	"golang.org/x/sys/unix"
)

// onDiskCase asks the system for a file's path as it is stored, since a volume that does not tell
// upper and lower case apart also finds it under other spellings.
func onDiskCase(path string) string {
	file, err := os.Open(path)
	if err != nil {
		return path
	}
	defer file.Close()
	stored := make([]byte, unix.PathMax)
	_, err = unix.FcntlInt(file.Fd(), unix.F_GETPATH, int(uintptr(unsafe.Pointer(&stored[0]))))
	runtime.KeepAlive(stored)
	if err != nil {
		return path
	}
	if end := bytes.IndexByte(stored, 0); end > 0 {
		return string(stored[:end])
	}
	return path
}
