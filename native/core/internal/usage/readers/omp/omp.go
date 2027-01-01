// Package omp reads Oh My Pi's usage from the logs of its sessions, which are in Pi's format. In a
// folder that Pi reads too, only those that open with Oh My Pi's title are read.
package omp

import (
	"path/filepath"

	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

var format = shared.PiFormat{Harness: "omp", Titled: true, Folders: folders, Peer: shared.PiFolder}

// New is the reader of Oh My Pi's own logs, or of an added instance's.
func New(agentID string) logs.Reader { return format.Reader(agentID) }

func folders(scan *logs.Scan) []string {
	return shared.WithExtras(scan, []string{shared.OmpFolder(scan)}, func(folder string) string {
		if filepath.Base(folder) == "sessions" {
			return folder
		}
		for _, nested := range []string{filepath.Join(folder, "agent", "sessions"), filepath.Join(folder, "sessions")} {
			if logs.Exists(nested) {
				return nested
			}
		}
		return folder
	})
}
