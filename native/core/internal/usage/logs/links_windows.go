package logs

import (
	"os"
	"strings"

	"golang.org/x/sys/windows"
)

// Follow is a path without the links in it; an error when it leads nowhere. The system is asked,
// since Go leaves junctions in a path, which folders of agents are often moved with.
func Follow(path string) (string, error) {
	failed := func(err error) (string, error) { return "", &os.PathError{Op: "follow", Path: path, Err: err} }
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return failed(err)
	}
	file, err := windows.CreateFile(name, 0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return failed(err)
	}
	defer windows.CloseHandle(file)
	buffer := make([]uint16, windows.MAX_PATH)
	for {
		length, err := windows.GetFinalPathNameByHandle(file, &buffer[0], uint32(len(buffer)), 0)
		if err != nil {
			return failed(err)
		}
		if int(length) < len(buffer) {
			break
		}
		buffer = make([]uint16, length+1)
	}
	real := windows.UTF16ToString(buffer)
	if share, ok := strings.CutPrefix(real, `\\?\UNC\`); ok {
		return `\\` + share, nil
	}
	return strings.TrimPrefix(real, `\\?\`), nil
}
