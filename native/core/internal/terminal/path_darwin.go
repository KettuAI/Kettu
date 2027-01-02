package terminal

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/unix"
)

// realPath is where a path leads, each name as the disk has it. The system gives it without the
// file being opened, which for a folder of the user's documents would ask them for access.
func realPath(path string) (string, error) {
	name, err := unix.BytePtrFromString(path)
	if err != nil {
		return "", err
	}
	asked := struct {
		count, reserved                  uint16
		common, volume, dir, file, forks uint32
	}{count: 5, common: 0x08000000} // ATTR_CMN_FULLPATH
	// The answer is its length, where the path is from the field that says so, and the path's length.
	answer := make([]byte, 12+unix.PathMax*4)
	_, _, errno := unix.Syscall6(unix.SYS_GETATTRLIST, uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(&asked)),
		uintptr(unsafe.Pointer(&answer[0])), uintptr(len(answer)), 0, 0)
	if errno == unix.ENOTSUP || errno == unix.EINVAL { // Some network disks.
		return filepath.EvalSymlinks(path)
	}
	if errno != 0 {
		return "", &os.PathError{Op: "getattrlist", Path: path, Err: errno}
	}
	from := 4 + int(binary.NativeEndian.Uint32(answer[4:]))
	return unix.ByteSliceToString(answer[from:]), nil
}
