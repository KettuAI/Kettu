// Package vibe reads Mistral Vibe's usage from the `meta.json` of each session in its log folder,
// `logs/session`: those in `unified/<id>`, and the `session_*` folders of older versions. A file
// holds only the session's total, so each session is one row, stored anew as it grows.
package vibe

import (
	"encoding/json/v2"
	"math"
	"os"
	"path/filepath"
	"strings"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

const (
	agent   = "mistral-vibe"
	unified = "unified"
	// maxBytes is the size past which a file is left unread, as a damaged one.
	maxBytes = 16 << 20
	// stored is the state of a file whose row was stored, which an empty total then replaces.
	stored = "row"
)

type reader struct {
	agentID string
	failed  logs.FailedReads
}

// New is the reader of Mistral Vibe's own logs, or of an added instance's.
func New(agentID string) logs.Reader { return &reader{agentID: agentID} }

func (r *reader) AgentID() string                { return r.agentID }
func (r *reader) For(agentID string) logs.Reader { return New(agentID) }

func folders(scan *logs.Scan) []string {
	own := filepath.Join(logs.ConfigFolder(agent, scan.Env, scan.Home), "logs", "session")
	if folder := scan.Env.Get("VIBE_SESSION_LOGGING__SAVE_DIR"); folder != "" {
		if rest, ok := strings.CutPrefix(folder, "~"); ok && (rest == "" || rest[0] == '/' || rest[0] == '\\') {
			folder = filepath.Join(scan.Home, rest)
		}
		own = logs.Resolve(scan.Home, folder)
	}
	return shared.WithExtras(scan, []string{own}, func(folder string) string {
		if nested := filepath.Join(folder, "logs", "session"); logs.Exists(nested) {
			return nested
		}
		return folder
	})
}

func (r *reader) Scan(scan *logs.Scan) (found bool, err error) {
	var files []string
	seen := map[string]bool{}
	for _, folder := range folders(scan) {
		listed, there, err := list(folder)
		if err != nil {
			scan.Log(logs.Warn, "Could not list "+folder+": "+err.Error())
			continue
		}
		found = found || there
		for _, file := range listed {
			if key := logs.NameKey(file); !seen[key] {
				seen[key] = true
				files = append(files, file)
			}
		}
	}
	if !found {
		return false, nil
	}
	whole := shared.Rewritten{AgentID: r.agentID, Name: "Mistral Vibe session file", Limit: maxBytes}
	return true, whole.ReadChanged(shared.OwnCursors(scan, r.agentID), files, &r.failed, r.read)
}

// list gives the file of each session in a log folder, which may not be there.
func list(folder string) (files []string, there bool, err error) {
	entries, err := os.ReadDir(folder)
	if err != nil {
		if logs.IsMissing(err) {
			err = nil
		}
		return nil, false, err
	}
	for _, entry := range entries {
		if !logs.MayBeFolder(entry) {
			continue
		}
		path := filepath.Join(folder, entry.Name())
		if entry.Name() != unified {
			files = append(files, filepath.Join(path, "meta.json"))
			continue
		}
		sessions, err := os.ReadDir(path)
		if err != nil && !logs.IsMissing(err) {
			return nil, false, err
		}
		for _, session := range sessions {
			// A subagent's folder has no totals of its own.
			if logs.MayBeFolder(session) && !strings.HasPrefix(session.Name(), "child-") {
				files = append(files, filepath.Join(path, session.Name(), "meta.json"))
			}
		}
	}
	return files, true, nil
}

// meta is what counts of a session's file.
type meta struct {
	SessionID   js.Value `json:"session_id"`
	StartTime   js.Value `json:"start_time"`
	Origin      js.Value `json:"origin_directory"`
	Environment js.Value `json:"environment"`
	Config      js.Value `json:"config"`
	// Usage is the total of a session in `unified`, and Stats the one of an older session.
	Usage js.Value `json:"token_usage"`
	Stats js.Value `json:"stats"`
}

func (r *reader) read(item logs.Pending) (rows []logs.Row, state *string, err error) {
	file, err := os.Open(item.File)
	if err != nil {
		return nil, nil, err
	}
	defer file.Close()
	var content js.ObjectOf[meta]
	if err := json.UnmarshalRead(file, &content, js.Lenient); err != nil {
		return nil, nil, err
	}
	if content.It == nil {
		return nil, nil, nil
	}
	about := content.It
	var input, output, cached js.Value
	if usage := about.Usage.Object(); usage != nil {
		input, output, cached = usage["input_tokens"], usage["output_tokens"], usage["cached_input_tokens"]
	} else if stats := about.Stats.Object(); stats != nil {
		input, output, cached = stats["session_prompt_tokens"], stats["session_completion_tokens"], stats["session_cached_tokens"]
	} else {
		return nil, nil, nil
	}
	session := about.SessionID.Trimmed()
	if session == nil {
		session = new(filepath.Base(filepath.Dir(item.File)))
	}
	row := logs.Row{
		Key: "mistral-vibe:" + *session, Source: "log", AgentID: r.agentID, SessionID: session,
		Project: about.Environment.Object()["working_directory"].Trimmed(),
		At:      shared.ChangedMs(item.Stamp),
		Input:   input.CountOf(math.Trunc), Output: output.CountOf(math.Trunc),
	}
	// The input includes the cached part.
	row.CacheRead = min(cached.CountOf(math.Trunc), row.Input)
	row.Input -= row.CacheRead
	if row.Project == nil {
		row.Project = about.Origin.Trimmed()
	}
	// `model_name` is the provider's name, and `active_model` the user's name for it.
	config := about.Config.Object()
	model := config["model_name"].Trimmed()
	if model == nil {
		model = config["active_model"].Trimmed()
	}
	row.Model = logs.ModelOf(model)
	if at, ok := about.StartTime.Date(); ok {
		row.At = at
	}
	if row.Total() > 0 {
		return []logs.Row{row}, new(stored), nil
	}
	if item.Cursor != nil && item.Cursor.State != nil && *item.Cursor.State == stored {
		return []logs.Row{row}, nil, nil
	}
	return nil, nil, nil
}
