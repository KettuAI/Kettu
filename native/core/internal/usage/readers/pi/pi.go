// Package pi reads Pi's usage from the logs of its sessions, `sessions/<folder>/<time>_<id>.jsonl`.
// In a folder that Oh My Pi reads too, the logs that open with its title are left to it.
package pi

import (
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

var format = shared.PiFormat{Harness: "pi", Folders: folders, Peer: shared.OmpFolder}

// New is the reader of Pi's own logs, or of an added instance's.
func New(agentID string) logs.Reader { return format.Reader(agentID) }

func folders(scan *logs.Scan) []string {
	return shared.WithExtras(scan, []string{shared.PiFolder(scan)}, shared.Inside("sessions"))
}
