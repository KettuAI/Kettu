// Package logs is what the readers of the agents' logs share: the rows and cursors they store, the
// lines of a log that grows, and where each agent keeps its files.
package logs

import (
	"context"
	"math"
	"strings"
)

// QuarterMs is a quarter of an hour. Every time zone's offset is a multiple of it, so a local day
// is a range of these.
const QuarterMs = 900_000

// Row is one request of a log, or one model of a turn in Kettu's own record.
type Row struct {
	// Key is unique across sources; importing the same request again changes nothing.
	Key     string `json:"key"`
	Source  string `json:"source"`
	AgentID string `json:"agentId"`
	// SessionID is the agent's own session id.
	SessionID *string `json:"sessionId"`
	// Project is the working folder, when known.
	Project *string `json:"project"`
	// Model went through NormalizeModel; empty when unknown.
	Model string `json:"model"`
	// At is in ms since the epoch: the request's time, or the turn's end.
	At int64 `json:"at"`
	// Input leaves out the cached part.
	Input  int64 `json:"input"`
	Output int64 `json:"output"`
	// Reasoning is there only where the agent reports it apart from the output.
	Reasoning *int64 `json:"reasoning"`
	CacheRead int64  `json:"cacheRead"`
	// CacheWrite is all cache writes; the hour's part is also counted in CacheWrite1h.
	CacheWrite   int64 `json:"cacheWrite"`
	CacheWrite1h int64 `json:"cacheWrite1h"`
	// Turn is 1 on one row of each of Kettu's turns, else 0.
	Turn int64 `json:"turn"`
	// ModelTurn is 1 on one row of each model of each of Kettu's turns; as Turn when left out.
	ModelTurn *int64 `json:"modelTurn,omitzero"`
	// Cost is in USD as the agent's own log gives it; without one it is worked out from the prices.
	Cost *float64 `json:"cost,omitzero"`
	// Unknown marks token counts that are unknown or a gateway's guess, which no total includes.
	Unknown bool `json:"usageUnknown,omitzero"`
	// Copied marks a line a fork copied; the session it came from keeps the row. Not stored.
	Copied bool `json:"copied,omitzero"`
	// InsertOnly lets a backfill add rows but never replace one. Not stored.
	InsertOnly bool `json:"insertOnly,omitzero"`
}

// ReasoningOr0 is the reasoning, 0 where it is part of the output.
func (r *Row) ReasoningOr0() int64 {
	if r.Reasoning == nil {
		return 0
	}
	return *r.Reasoning
}

// ModelTurns is ModelTurn, or Turn when that was left out.
func (r *Row) ModelTurns() int64 {
	if r.ModelTurn == nil {
		return r.Turn
	}
	return *r.ModelTurn
}

// Total counts reasoning only where it is reported apart from the output.
func (r *Row) Total() int64 {
	return r.Input + r.Output + r.ReasoningOr0() + r.CacheRead + r.CacheWrite
}

// ModelTotal is one model's part of a running total.
type ModelTotal struct {
	Model        string `json:"model"`
	Input        int64  `json:"input"`
	Output       int64  `json:"output"`
	CacheRead    int64  `json:"cacheRead"`
	CacheWrite   int64  `json:"cacheWrite"`
	CacheWrite1h int64  `json:"cacheWrite1h"`
}

// RunningTotal is what a session's log says all its requests have used so far, as Claude Code
// writes it when a process ends. It counts the requests no message is written for, such as the
// permission checks of auto mode, so the messages before it leave a part unaccounted for.
type RunningTotal struct {
	// Seq orders the totals of one session: the offset of its line.
	Seq int64 `json:"seq"`
	// At is the last message before it.
	At int64 `json:"at"`
	// Until is the first message after it, once there is one: what came before is in this total.
	Until *int64 `json:"until"`
	// Start is when the counting began, where the log says so.
	Start *float64 `json:"start"`
	// Base marks a total that may hold what another session used, as after a fork, so it is only
	// where the next one starts from.
	Base   bool         `json:"base"`
	Models []ModelTotal `json:"models"`
}

// SessionTotals is the running totals one read of a session's log found.
type SessionTotals struct {
	SessionID string  `json:"sessionId"`
	AgentID   string  `json:"agentId"`
	Project   *string `json:"project"`
	// Whole tells that the log was read from its start, so these replace the ones stored before.
	Whole bool `json:"whole"`
	// Next is the first message of this read, which closes a total an earlier read left open.
	Next   *int64         `json:"next"`
	Totals []RunningTotal `json:"totals"`
}

// Cursor is how far a log file, or a reader's database, has been read.
type Cursor struct {
	// ID is the file's path, or a name that survives the file moving.
	ID      string `json:"id"`
	AgentID string `json:"agentId"`
	Size    int64  `json:"size"`
	MtimeNs int64  `json:"mtimeNs,string"`
	// Offset counts the bytes of complete lines read.
	Offset int64 `json:"offset"`
	// Tail is 32 bits of a hash of the 4 KB before Offset; nil at offset 0.
	Tail *uint32 `json:"tail"`
	// State is a reader's own, such as Codex's running totals.
	State *string `json:"state"`
}

// Unchanged tells whether a file is exactly as its cursor saw it.
func (c *Cursor) Unchanged(size, mtimeNs int64) bool {
	return c != nil && c.Size == size && c.MtimeNs == mtimeNs
}

// Scan is what a reader is given for one scan. Everything it writes goes through Commit.
type Scan struct {
	context.Context
	// Env is the environment the agent runs with, so CLAUDE_CONFIG_DIR and the like are honored.
	Env  Env
	Home string
	// ExtraPaths are log folders or files the user added.
	ExtraPaths []string
	// ExcludePaths belong to other instances of the harness and are left out of discovery.
	ExcludePaths []string
	// PeerPaths are the log folders of the harness that shares this one's format.
	PeerPaths []string

	// Cursor is a file's stored cursor, whichever agent it belongs to, or nil.
	Cursor func(id string) *Cursor
	// Commit stores a file's new rows, its running totals and its cursor in one transaction. An
	// error means the database cannot be written: the reader returns it.
	Commit func(rows []Row, cursor Cursor, totals *SessionTotals) error
	// Plan announces how much this scan will read, once the files are listed.
	Plan func(files int, bytes int64)
	// Finish reports a file done, with the bytes it accounted for in Plan.
	Finish func(bytes int64)
	Log    func(level Level, message string)
}

// Level is how serious a message is.
type Level string

const (
	Info  Level = "info"
	Warn  Level = "warn"
	Error Level = "error"
)

// CursorOf is a file's cursor if this agent stored it. One of another agent is left out, so that
// a file that changed hands is read again.
func (s *Scan) CursorOf(id, agentID string) *Cursor {
	if c := s.Cursor(id); c != nil && c.AgentID == agentID {
		return c
	}
	return nil
}

// Reader reads one agent's logs.
type Reader interface {
	AgentID() string
	// Scan reads what changed since the cursors; found is false when the agent's logs are not there.
	Scan(scan *Scan) (found bool, err error)
	// For creates an independent reader for an added instance of this harness, or returns nil.
	For(agentID string) Reader
}

// KeyReader is a reader of a harness whose files can change owner.
type KeyReader interface {
	Reader
	// RowKeys lists the keys of the rows it stores from a file.
	RowKeys(ctx context.Context, file string) ([]string, error)
}

// HarnessOf is the harness of an agent, whose added instances are named `<harness>~<name>`.
func HarnessOf(agentID string) string {
	harness, _, _ := strings.Cut(agentID, "~")
	return harness
}

// Cost is a cost as it is stored: a finite number that is not negative, or nil.
func Cost(value float64, ok bool) *float64 {
	if !ok || math.IsNaN(value) || math.IsInf(value, 0) || value < 0 {
		return nil
	}
	return &value
}
