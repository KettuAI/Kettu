package service

import (
	"context"
	"os"
	"path/filepath"

	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers/shared"
)

// peerFolders are all the log folders of Pi and Oh My Pi, whose logs share a format and which may
// read the same folders.
type peerFolders struct {
	Pi  []string `json:"pi"`
	Omp []string `json:"omp"`
}

// releasePeerLogs removes the rows each of the two harnesses stored from files that now belong to
// the other, or their use would count twice, and returns how many. A file neither lists any more,
// or that is gone, keeps its rows.
func (s *Service) releasePeerLogs(ctx context.Context, request *scanRequest) (int64, error) {
	if request.PeerFolders == nil {
		return 0, nil
	}
	folders := map[string][]string{}
	for harness, list := range map[string][]string{"pi": request.PeerFolders.Pi, "omp": request.PeerFolders.Omp} {
		for _, folder := range list {
			folders[harness] = append(folders[harness], logs.PathKey(folder), logs.FolderKey(folder, request.Home))
		}
	}
	// ownerOf is the harness a file belongs to; empty when it is gone or in neither's folders.
	ownerOf := func(file, reader string) string {
		folder, err := logs.Follow(filepath.Dir(file))
		if err != nil {
			return ""
		}
		real, err := logs.Follow(file)
		if err != nil {
			return ""
		}
		listed := func(harness string) bool {
			for _, path := range []string{file, filepath.Join(folder, filepath.Base(file)), real} {
				if shared.ListedIn(folders[harness], logs.PathKey(path)) {
					return true
				}
			}
			return false
		}
		peer := map[string]string{"pi": "omp", "omp": "pi"}[reader]
		if !listed(peer) {
			return ""
		}
		if !listed(reader) {
			return peer
		}
		if shared.IsOhMyPi(file) {
			return "omp"
		}
		return "pi"
	}

	passed := map[string][]string{}
	var agents []string
	for _, harness := range []string{"pi", "omp"} {
		s.mu.Lock()
		read, err := s.db.CursorsOf(harness)
		s.mu.Unlock()
		if err != nil {
			return 0, err
		}
		for _, cursor := range read {
			if err := ctx.Err(); err != nil {
				return 0, err
			}
			if owner := ownerOf(cursor.ID, harness); owner == "" || owner == harness {
				continue
			}
			if passed[cursor.AgentID] == nil {
				agents = append(agents, cursor.AgentID)
			}
			passed[cursor.AgentID] = append(passed[cursor.AgentID], cursor.ID)
		}
	}

	var removed int64
	for _, agentID := range agents {
		reader, ok := s.readerFor(agentID).(logs.KeyReader)
		if !ok {
			continue
		}
		var files, keys []string
		unread := map[string]bool{}
		for _, file := range passed[agentID] {
			if err := ctx.Err(); err != nil {
				return removed, err
			}
			if info, err := os.Stat(file); err == nil && s.failed.Waits(file, logs.StampOf(info)) {
				unread[file] = true
				continue
			}
			found, err := reader.RowKeys(ctx, file)
			if err != nil {
				if ctx.Err() != nil {
					return removed, err
				}
				unread[file] = true
				s.failed.Add(file, err)
				s.logOnce(logs.Warn, "Could not read "+file+": "+err.Error())
				continue
			}
			files, keys = append(files, file), append(keys, found...)
		}
		s.mu.Lock()
		count, err := s.db.ReleaseLogs(agentID, files, keys, unread)
		s.mu.Unlock()
		removed += count
		if err != nil {
			return removed, err
		}
	}
	return removed, nil
}
