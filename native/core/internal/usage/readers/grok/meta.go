package grok

import (
	"net/url"
	"path/filepath"
	"runtime"
	"strings"
	"unicode/utf8"

	"github.com/kettuai/kettu/native/core/internal/js"
)

// meta is what a meta.json says about its session.
type meta struct {
	project *string
	session *string
	at      *int64
}

func metaOf(members js.Object) meta {
	found := meta{
		session: members.Or("sessionId", "session_id", "id").Trimmed(),
		at: timeOf(members.Or("updatedAt", "updated_at", "lastUpdatedAt", "last_updated_at",
			"createdAt", "created_at", "timestamp")),
	}
	for _, item := range members.Or("workspacePaths", "workspace_paths", "workspaces").Array() {
		if folder := item.Object(); folder != nil {
			item = folder.Or("path", "uri", "root")
		}
		if found.project = folderOf(item); found.project != nil {
			return found
		}
	}
	found.project = folderOf(members.Or("workspacePath", "workspace_path", "workingDirectory",
		"working_directory", "cwd", "project"))
	return found
}

// folderOf is a working folder, which may be given as a file URL; nil for none.
func folderOf(value js.Value) *string {
	text := value.Trimmed()
	if text == nil || len(*text) < len("file://") || !strings.EqualFold((*text)[:len("file://")], "file://") {
		return text
	}
	at, err := url.Parse(strings.ReplaceAll(*text, `\`, "/"))
	if err != nil || at.User != nil || at.Port() != "" || !utf8.ValidString(at.Path) {
		return nil
	}
	host, path := strings.ToLower(at.Host), at.ResolveReference(at).Path // Without `.` and `..`.
	if len(host) == 2 && host[1] == ':' {
		host, path = "", "/"+at.Host+path // A drive, after two slashes instead of three.
	}
	if path == "" {
		path = "/"
	}
	if runtime.GOOS == "windows" {
		if host != "" && host != "localhost" {
			path = "//" + host + path
		} else if len(path) > 2 && path[2] == ':' {
			path = path[1:]
		}
		path = filepath.FromSlash(path)
	}
	return &path
}
