//go:build unix

package logs

import "path/filepath"

// Follow is a path without the links in it; an error when it leads nowhere.
func Follow(path string) (string, error) { return filepath.EvalSymlinks(path) }
