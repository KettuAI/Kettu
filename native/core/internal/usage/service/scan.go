package service

import (
	"context"
	"runtime/debug"

	"github.com/kettuai/kettu/native/core/internal/usage/logs"
)

// largeRead is how much a scan reads before its memory is given back at once.
const largeRead = 32 << 20

const settleFailed = "Working out what the logs leave out failed: "

// scanRequest leaves out the host's `changed`, which says where to look instead of walking all log
// folders: a scan here walks them, which stores the same.
type scanRequest struct {
	Agents []string `json:"agents"`
	// Envs holds each agent's own environment, with the configuration folder picked for it.
	Envs         map[string]logs.Env `json:"envs"`
	ExtraPaths   map[string][]string `json:"extraPaths"`
	ExcludePaths map[string][]string `json:"excludePaths"`
	PeerPaths    map[string][]string `json:"peerPaths"`
	PeerFolders  *peerFolders        `json:"peerFolders"`
	// IgnoreCursors names agents whose logs are read from their start this time.
	IgnoreCursors []string `json:"ignoreCursors"`
	Home          string   `json:"home"`
}

// scanResult is how one agent's part of a scan went. Found is false when its logs are not there, and
// nil when the scan failed before it could tell.
type scanResult struct {
	AgentID string  `json:"agentId"`
	Found   *bool   `json:"found"`
	Error   *string `json:"error"`
}

type scanOutcome struct {
	Results   []scanResult `json:"results"`
	Cancelled bool         `json:"cancelled"`
}

func (s *Service) readerFor(agentID string) logs.Reader {
	if reader := s.readers[agentID]; reader != nil {
		return reader
	}
	base := s.readers[logs.HarnessOf(agentID)]
	if base == nil {
		return nil
	}
	reader := base.For(agentID)
	if reader != nil {
		s.readers[agentID] = reader
	}
	return reader
}

func (s *Service) removeLogs(agentID string, withAdded bool) error {
	s.mu.Lock()
	err := s.db.RemoveLogs(agentID, withAdded)
	s.reclaimLater(reclaimRest)
	s.mu.Unlock()
	if err != nil {
		return err
	}
	s.saidMu.Lock()
	clear(s.said)
	s.saidMu.Unlock()
	// What a reader remembers of the logs goes too, such as the rollouts Codex's left for later.
	if base := s.readers[logs.HarnessOf(agentID)]; base != nil {
		if agentID != base.AgentID() {
			delete(s.readers, agentID)
		} else if fresh := base.For(agentID); fresh != nil {
			s.readers[agentID] = fresh
		}
	}
	s.changed.call()
	return nil
}

func (s *Service) setProgress(change func(*progress)) {
	s.now.Lock()
	change(s.now.progress)
	s.now.Unlock()
	s.progress.call()
}

func (s *Service) scan(request *scanRequest) (*scanOutcome, error) {
	outcome := &scanOutcome{Results: []scanResult{}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		outcome.Cancelled = true
		return outcome, nil
	}
	s.cancel = cancel
	s.mu.Unlock()
	s.now.Lock()
	s.now.progress = &progress{}
	s.now.Unlock()
	s.progress.call()
	// Right after another scan too: the menu bar panel reads its figures again when one ends.
	s.progress.flush()
	defer func() {
		s.now.Lock()
		read := s.now.progress.DoneBytes
		s.now.progress = nil
		s.now.Unlock()
		if read > largeRead {
			debug.FreeOSMemory() // A first import needs far more than the scans after it.
		}
		s.changed.flush()
		s.progress.call()
		s.progress.flush()
		s.mu.Lock()
		s.cancel = nil
		s.reclaimLater(reclaimRest)
		s.mu.Unlock()
	}()

	released, err := s.releasePeerLogs(ctx, request)
	if released > 0 {
		s.changed.call()
	}
	if err != nil {
		if ctx.Err() != nil {
			outcome.Cancelled = true
			return outcome, nil
		}
		s.log(logs.Warn, "Checking who owns shared logs failed: "+err.Error())
	}
	anew := map[string]bool{}
	for _, agentID := range request.IgnoreCursors {
		anew[agentID] = true
	}
	for _, agentID := range request.Agents {
		reader := s.readerFor(agentID)
		if reader == nil {
			continue
		}
		found, err := reader.Scan(&logs.Scan{
			Context: ctx, Env: request.Envs[agentID], Home: request.Home,
			ExtraPaths: request.ExtraPaths[agentID], ExcludePaths: request.ExcludePaths[agentID],
			PeerPaths: request.PeerPaths[agentID],
			Cursor: func(id string) *logs.Cursor {
				if anew[agentID] {
					return nil
				}
				s.mu.Lock()
				defer s.mu.Unlock()
				cursor, err := s.db.Cursor(id)
				if err != nil {
					s.logOnce(logs.Warn, "Could not tell how far "+id+" was read: "+err.Error())
				}
				return cursor
			},
			Commit: func(rows []logs.Row, cursor logs.Cursor, totals *logs.SessionTotals) error {
				s.mu.Lock()
				defer s.mu.Unlock()
				if s.closed {
					return context.Canceled
				}
				changed, err := s.db.Write(rows, &cursor, totals)
				if changed > 0 {
					s.changed.call()
				}
				return err
			},
			Plan: func(files int, bytes int64) {
				s.setProgress(func(p *progress) { p.Files += files; p.Bytes += bytes })
			},
			Finish: func(bytes int64) {
				s.setProgress(func(p *progress) { p.DoneFiles++; p.DoneBytes += bytes })
			},
			Log: func(level logs.Level, message string) { s.logOnce(level, agentID+": "+message) },
		})
		if err != nil && ctx.Err() != nil {
			outcome.Cancelled = true
			break
		}
		result := scanResult{AgentID: agentID, Found: &found}
		if err != nil {
			s.logOnce(logs.Warn, "Reading "+agentID+"'s logs failed: "+err.Error())
			result.Found, result.Error = nil, new(err.Error())
		}
		outcome.Results = append(outcome.Results, result)
	}
	s.settle(ctx, request.Agents)
	return outcome, nil
}

// settle fills in what the logs just read leave out; it stops early when the scan is cancelled.
func (s *Service) settle(ctx context.Context, agents []string) {
	// step runs `run` on the open database and tells whether to go on.
	step := func(run func() (changed int64, more bool, err error)) bool {
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			return false
		}
		changed, more, err := run()
		s.mu.Unlock()
		if changed > 0 {
			s.changed.call()
		}
		if err != nil {
			s.log(logs.Warn, settleFailed+err.Error())
			return false
		}
		return more
	}
	for _, agentID := range agents {
		if !step(func() (int64, bool, error) {
			changed, err := s.db.SettleHidden(agentID)
			return changed, true, err
		}) {
			return
		}
	}
	for ctx.Err() == nil {
		if !step(func() (int64, bool, error) { return s.db.Settle(settleSessions) }) {
			return
		}
	}
}
