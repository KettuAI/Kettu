package antigravity

import (
	"cmp"
	"fmt"
	"net/url"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"unicode/utf8"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

// maxParents is how many conversations up a subagent's folder is looked for.
const maxParents = 16

// workspaces are the folders of the conversations in one database of summaries.
type workspaces struct {
	stamp   logs.Stamp
	folders map[string]string
}

// projects are the folders of the conversations of all roots, the first root's first.
type projects []map[string]string

func (p projects) of(session string) *string {
	for _, folders := range p {
		if folder, ok := folders[session]; ok {
			return &folder
		}
	}
	return nil
}

// projects reads the summaries of each root, those that did not change from memory.
func (r *reader) projects(scan *logs.Scan, roots []root) (all projects) {
	known := r.workspaces
	r.workspaces = map[string]*workspaces{}
	seen := map[string]bool{}
	for _, root := range roots {
		file := filepath.Join(root.path, "conversation_summaries.db")
		key := logs.RealKey(file)
		if seen[key] {
			continue
		}
		seen[key] = true
		read, err := workspacesIn(file, known[key])
		if err != nil {
			scan.Log(logs.Warn, "Could not read "+file+": "+err.Error())
		} else if read != nil {
			r.workspaces[key] = read
			all = append(all, read.folders)
		}
	}
	return all
}

// workspacesIn is what a database of summaries holds, as known when it did not change; nil when there
// is none.
func workspacesIn(file string, known *workspaces) (*workspaces, error) {
	found, err := lookAt(file)
	if err != nil || found == nil {
		return nil, err
	}
	if known != nil && known.stamp == *found {
		return known, nil
	}
	folders, err := readWorkspaces(file)
	return &workspaces{*found, folders}, err
}

// readWorkspaces reads the folder of each conversation. A subagent without one has its parent's.
func readWorkspaces(file string) (map[string]string, error) {
	db, err := sqlite.OpenReadOnly(file, shared.BusyWait)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	var folders, parents map[string]string
	var children []string // In the order their parents were found.
	link := func(child string, parent any) {
		id := idOf(parent)
		if _, ok := parents[child]; child != "" && id != "" && id != child && !ok {
			parents[child] = id
			children = append(children, child)
		}
	}
	read := func(query string) error {
		folders, parents, children = map[string]string{}, map[string]string{}, nil
		return db.Each(query, func(row []any) error {
			id := idOf(row[0])
			if id == "" {
				return nil
			}
			if folders[id] == "" {
				if folder := workspaceOf(row[1]); folder != "" {
					folders[id] = folder
				}
			}
			link(id, row[2])
			return nil
		})
	}
	const summaries = "SELECT conversation_id, workspace_uris, %s FROM conversation_summaries"
	if read(fmt.Sprintf(summaries, "parent_conversation_id")) != nil {
		// An older database does not know the parents.
		if err := read(fmt.Sprintf(summaries, "NULL")); err != nil {
			return nil, err
		}
	}
	// Some parents are only in this table, which older databases do not have.
	_ = db.Each("SELECT conversation_id, parent_id FROM conversation_parents", func(row []any) error {
		link(idOf(row[0]), row[1])
		return nil
	})
	for _, child := range children {
		if folders[child] != "" {
			continue
		}
		for at, depth := parents[child], 0; at != "" && depth < maxParents; at, depth = parents[at], depth+1 {
			if folder := folders[at]; folder != "" {
				folders[child] = folder
				break
			}
		}
	}
	return folders, nil
}

func idOf(value any) string {
	id, _ := sqlite.Text(value)
	return js.Lower(js.Trim(id))
}

// workspaceOf is the first folder of `workspace_uris`: a JSON list of addresses, or a single one.
func workspaceOf(value any) string {
	text, _ := sqlite.Text(value)
	text = js.Trim(text)
	parsed, err := js.Parse([]byte(text))
	if err != nil {
		return folderOf(text)
	}
	if parsed.IsArray() {
		for _, item := range parsed.Array() {
			if address, ok := item.String(); ok {
				if folder := folderOf(address); folder != "" {
					return folder
				}
			}
		}
		return ""
	}
	if address, ok := parsed.String(); ok {
		return folderOf(address)
	}
	return folderOf(text)
}

var (
	fileAddress  = regexp.MustCompile(`^(?i:file)://`)
	percentRun   = regexp.MustCompile(`(?:%[0-9A-Fa-f]{2})+`)
	driveAddress = regexp.MustCompile(`^/[A-Za-z](?::|%3[aA])(?:[\\/]|%2[fF]|%5[cC]|$)`)
	drivePath    = regexp.MustCompile(`(?s)^/([A-Za-z]:)([\\/].*|)$`)
	notInHost    = regexp.MustCompile(`[\x00-\x20\x7f#%/:<>?@\[\\\]^|]`)
	sharePath    = regexp.MustCompile(`(?s)^(/[^/\\]+)(.*)$`)
)

// folderOf is the path of a folder given as a path or a file:// address; empty for an address of
// another computer, except for a share on Windows.
func folderOf(address string) string {
	address = js.Trim(address)
	host, path := "", address
	isAddress := fileAddress.MatchString(address)
	if isAddress {
		host, path = splitAddress(address)
	}
	if runtime.GOOS == "windows" {
		switch {
		case host != "":
			if share := sharePath.FindStringSubmatch(unescape(path)); share != nil && !notInHost.MatchString(host) {
				return windowsFolder(`\\`+host+`\`+share[1][1:], share[2])
			}
			return ""
		case driveAddress.MatchString(path):
			if drive := drivePath.FindStringSubmatch(unescape(path)); drive != nil {
				return windowsFolder(strings.ToUpper(drive[1]), drive[2])
			}
			return path
		case isAddress:
			return ""
		}
		return path
	}
	switch {
	case host != "":
		return ""
	case isAddress:
		return cmp.Or(strings.TrimRight(unescape(path), "/"), "/")
	}
	return path
}

// windowsFolder follows a path from a drive or a share.
func windowsFolder(root, path string) string {
	var names []string
	for name := range strings.FieldsFuncSeq(path, func(c rune) bool { return c == '/' || c == '\\' }) {
		switch name {
		case ".":
		case "..":
			names = names[:max(0, len(names)-1)]
		default:
			names = append(names, name)
		}
	}
	return root + `\` + strings.Join(names, `\`)
}

// splitAddress takes a file:// address apart as browsers do: a backslash is a slash, `.` and `..` are
// followed, and what comes after a ? or # is left out. The path stays escaped, and characters no
// address may hold are escaped too. The host is empty for this computer.
func splitAddress(address string) (host, path string) {
	address = strings.TrimRight(address, "\x00\x01\x02\x03\x04\x05\x06\x07\x08\t\n\v\f\r\x0e\x0f"+
		"\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1a\x1b\x1c\x1d\x1e\x1f ")
	address = strings.NewReplacer("\t", "", "\n", "", "\r", "", `\`, "/").Replace(address)
	address = address[len("file://"):]
	if end := strings.IndexAny(address, "?#"); end >= 0 {
		address = address[:end]
	}
	host, path, _ = strings.Cut(address, "/")
	if isDrive(host) {
		host, path = "", address // file://C:/folder, which should have three slashes.
	}
	if decoded, err := url.PathUnescape(host); err == nil {
		host = decoded
	}
	if host = js.Lower(host); host == "localhost" {
		host = ""
	}
	parts := []string{}
	names := strings.Split(path, "/")
	for i, name := range names {
		last := i == len(names)-1
		switch strings.ReplaceAll(strings.ToLower(name), "%2e", ".") {
		case "..":
			if n := len(parts); n > 1 || (n == 1 && !isDrive(parts[0])) {
				parts = parts[:n-1]
			}
			if !last {
				continue
			}
			name = ""
		case ".":
			if !last {
				continue
			}
			name = ""
		}
		if len(parts) == 0 && isDrive(name) {
			name = name[:1] + ":"
		}
		parts = append(parts, escape(name))
	}
	return host, "/" + strings.Join(parts, "/")
}

func isDrive(name string) bool {
	return len(name) == 2 && (name[1] == ':' || name[1] == '|') && (name[0]|0x20 >= 'a' && name[0]|0x20 <= 'z')
}

func escape(name string) string {
	var escaped strings.Builder
	for i := range len(name) {
		if c := name[i]; c <= ' ' || c >= 0x7f || strings.IndexByte("\"<>^`{}", c) >= 0 {
			fmt.Fprintf(&escaped, "%%%02X", c)
		} else {
			escaped.WriteByte(c)
		}
	}
	return escaped.String()
}

// unescape decodes the parts that are UTF-8 and leaves the others.
func unescape(path string) string {
	return percentRun.ReplaceAllStringFunc(path, func(run string) string {
		if decoded, err := url.PathUnescape(run); err == nil && utf8.ValidString(decoded) {
			return decoded
		}
		return run
	})
}
