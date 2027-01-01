// Package shared holds what several readers need to tell their logs apart.
package shared

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

// PiDepth is how many folders deep Pi and Oh My Pi, whose logs share a format, keep them.
const PiDepth = 3

const titleProbe = 4096

// IsOhMyPi tells whether a log opens with the title Oh My Pi writes first, which Pi does not.
func IsOhMyPi(file string) bool {
	opened, err := os.Open(file)
	if err != nil {
		return false
	}
	defer opened.Close()
	start, err := io.ReadAll(io.LimitReader(opened, titleProbe))
	if err != nil {
		return false
	}
	first, _, _ := bytes.Cut(start, []byte{'\n'})
	line, err := js.Parse([]byte(js.Trim(string(first))))
	if err != nil {
		return false
	}
	kind, _ := line.Object()["type"].String()
	return kind == "title"
}

// ListedIn tells whether a file lies within the depth both harnesses list of one of these folders.
// All are keys of logs.PathKey or logs.FolderKey.
func ListedIn(folders []string, key string) bool {
	for _, folder := range folders {
		relative, err := filepath.Rel(folder, key)
		if err != nil || relative == "." {
			continue
		}
		parts := strings.Split(relative, string(filepath.Separator))
		if parts[0] != ".." && len(parts)-1 <= PiDepth {
			return true
		}
	}
	return false
}

// PeerFolders are the folders the harness that shares an agent's format reads: its default one and
// those the scan names.
func PeerFolders(scan *logs.Scan, primary string) []string {
	keys := []string{logs.FolderKey(primary, scan.Home)}
	for _, folder := range scan.PeerPaths {
		keys = append(keys, logs.FolderKey(folder, scan.Home))
	}
	return keys
}
