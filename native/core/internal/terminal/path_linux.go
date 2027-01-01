package terminal

import "path/filepath"

// realPath is where a path leads, each name as the disk has it.
func realPath(path string) (string, error) { return filepath.EvalSymlinks(path) }
