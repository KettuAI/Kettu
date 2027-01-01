package terminal

import "github.com/kettuai/kettu/native/core/internal/files/watch"

// realPath is where a path leads, each name as the disk has it.
func realPath(path string) (string, error) { return watch.RealPath(path) }
