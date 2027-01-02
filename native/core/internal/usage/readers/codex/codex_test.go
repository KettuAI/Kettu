package codex

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/klauspost/compress/zstd"
)

const (
	testParent = "01950000-0000-7000-8000-000000000001"
	testFork   = "01950000-0000-7000-8000-000000000002"
)

func testLine(kind string, second int, payload string) string {
	ts := time.Date(2026, 12, 20, 10, 0, second, 0, time.UTC).Format(time.RFC3339)
	return fmt.Sprintf(`{"timestamp":%q,"type":%q,"payload":%s}`+"\n", ts, kind, payload)
}

func testStart(id string, second int, extra string) string {
	meta := fmt.Sprintf(`{"id":%q,"cwd":"/repo/demo"%s}`, id, extra)
	return testLine("session_meta", second, meta) + testLine("turn_context", second, `{"model":"gpt-5.4"}`)
}

func testCount(second int, total, last int64) string {
	p := fmt.Sprintf(
		`{"type":"token_count","info":{"total_token_usage":{"input_tokens":%d,"output_tokens":0,"cached_input_tokens":0,"reasoning_output_tokens":0},"last_token_usage":{"input_tokens":%d,"output_tokens":0,"cached_input_tokens":0,"reasoning_output_tokens":0}}}`,
		total, last,
	)
	return testLine("event_msg", second, p)
}

func writeRollout(t *testing.T, dir, name, body string, compressed bool) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	data := []byte(body)
	if compressed {
		enc, err := zstd.NewWriter(nil)
		if err != nil {
			t.Fatal(err)
		}
		data = enc.EncodeAll(data, nil)
		_ = enc.Close()
		name += ".zst"
	}
	full := filepath.Join(dir, name)
	if err := os.WriteFile(full, data, 0o644); err != nil {
		t.Fatal(err)
	}
	return full
}

func runScan(t *testing.T, r logs.Reader, home string, cursors map[string]*logs.Cursor) ([]logs.Row, []string) {
	t.Helper()
	var rows []logs.Row
	var messages []string
	s := &logs.Scan{
		Context: context.Background(),
		Env:     logs.Env{},
		Home:    home,
		Cursor: func(id string) *logs.Cursor {
			return cursors[id]
		},
		Commit: func(committed []logs.Row, cursor logs.Cursor, _ *logs.SessionTotals) error {
			rows = append(rows, committed...)
			copied := cursor
			cursors[cursor.ID] = &copied
			return nil
		},
		Plan:   func(int, int64) {},
		Finish: func(int64) {},
		Log: func(_ logs.Level, message string) {
			messages = append(messages, message)
		},
	}
	if _, err := r.Scan(s); err != nil {
		t.Fatal(err)
	}
	return rows, messages
}

func hasMessage(messages []string, want string) bool {
	for _, msg := range messages {
		if strings.Contains(msg, want) {
			return true
		}
	}
	return false
}

func TestCompressedParentSettlement(t *testing.T) {
	afterFork := time.Date(2026, 12, 20, 10, 5, 0, 0, time.UTC)
	beforeFork := time.Date(2026, 12, 20, 10, 0, 30, 0, time.UTC)
	forkBody := testStart(testFork, 60, fmt.Sprintf(`,"forked_from_id":%q`, testParent)) +
		testCount(1, 10, 10) + testCount(65, 25, 15)
	parentBody := testStart(testParent, 0, "") + testCount(1, 10, 10)

	t.Run("compressed parent with mtime past cutoff settles fork", func(t *testing.T) {
		home := t.TempDir()
		dir := filepath.Join(home, ".codex", "sessions", "2026", "12", "20")
		pf := writeRollout(t, dir, "rollout-2026-12-20T10-00-00-"+testParent+".jsonl", parentBody, true)
		if err := os.Chtimes(pf, afterFork, afterFork); err != nil {
			t.Fatal(err)
		}
		writeRollout(t, dir, "rollout-2026-12-20T10-01-00-"+testFork+".jsonl", forkBody, true)

		rows, msgs := runScan(t, New(agent), home, map[string]*logs.Cursor{})
		if hasMessage(msgs, "has not been written up to the fork yet") {
			t.Fatalf("unexpected deferral logs: %v", msgs)
		}
		if len(rows) != 2 {
			t.Fatalf("expected 2 rows, got %d (%v)", len(rows), msgs)
		}
	})

	t.Run("plain parent with mtime past cutoff still defers fork even with archived zst copy", func(t *testing.T) {
		home := t.TempDir()
		dir := filepath.Join(home, ".codex", "sessions", "2026", "12", "20")
		pf := writeRollout(t, dir, "rollout-2026-12-20T10-00-00-"+testParent+".jsonl", parentBody, false)
		if err := os.Chtimes(pf, afterFork, afterFork); err != nil {
			t.Fatal(err)
		}
		arch := writeRollout(t, filepath.Join(home, ".codex", "archived_sessions"), "rollout-2026-12-20T10-00-00-"+testParent+".jsonl", parentBody, true)
		if err := os.Chtimes(arch, afterFork, afterFork); err != nil {
			t.Fatal(err)
		}
		writeRollout(t, dir, "rollout-2026-12-20T10-01-00-"+testFork+".jsonl", forkBody, true)

		rows, msgs := runScan(t, New(agent), home, map[string]*logs.Cursor{})
		if !hasMessage(msgs, "has not been written up to the fork yet") {
			t.Fatalf("expected deferral log, got %v", msgs)
		}
		if len(rows) != 1 {
			t.Fatalf("expected only parent row, got %d", len(rows))
		}
	})

	t.Run("unreadable sibling folder defers compressed parent and still settles plain parent", func(t *testing.T) {
		if runtime.GOOS == "windows" || os.Geteuid() == 0 {
			t.Skip("chmod 0000 is not enforced on Windows or as root")
		}
		// Compressed parent waits for complete discovery.
		home1 := t.TempDir()
		dir1 := filepath.Join(home1, ".codex", "sessions", "2026", "12", "20")
		pf1 := writeRollout(t, dir1, "rollout-2026-12-20T10-00-00-"+testParent+".jsonl", parentBody, true)
		if err := os.Chtimes(pf1, afterFork, afterFork); err != nil {
			t.Fatal(err)
		}
		writeRollout(t, dir1, "rollout-2026-12-20T10-01-00-"+testFork+".jsonl", forkBody, true)
		badDir1 := filepath.Join(home1, ".codex", "sessions", "2026", "12", "19")
		if err := os.MkdirAll(badDir1, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(badDir1, 0o000); err != nil {
			t.Fatal(err)
		}
		defer os.Chmod(badDir1, 0o755)

		r1 := New(agent)
		cursors1 := map[string]*logs.Cursor{}
		rows, msgs := runScan(t, r1, home1, cursors1)
		if !hasMessage(msgs, "cannot be confirmed while a session folder could not be listed") {
			t.Fatalf("expected incomplete deferral log, got %v", msgs)
		}
		if len(rows) != 1 {
			t.Fatalf("expected 1 row while folder unreadable, got %d", len(rows))
		}
		if err := os.Chmod(badDir1, 0o755); err != nil {
			t.Fatal(err)
		}
		rows2, msgs2 := runScan(t, r1, home1, cursors1)
		if len(rows2) != 1 {
			t.Fatalf("expected fork row after chmod 0755, got %d (%v)", len(rows2), msgs2)
		}

		// Plain parent with mtime < cutoff still settles immediately.
		home2 := t.TempDir()
		dir2 := filepath.Join(home2, ".codex", "sessions", "2026", "12", "20")
		pf2 := writeRollout(t, dir2, "rollout-2026-12-20T10-00-00-"+testParent+".jsonl", parentBody, false)
		if err := os.Chtimes(pf2, beforeFork, beforeFork); err != nil {
			t.Fatal(err)
		}
		writeRollout(t, dir2, "rollout-2026-12-20T10-01-00-"+testFork+".jsonl", forkBody, true)
		badDir2 := filepath.Join(home2, ".codex", "sessions", "2026", "12", "19")
		if err := os.MkdirAll(badDir2, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(badDir2, 0o000); err != nil {
			t.Fatal(err)
		}
		defer os.Chmod(badDir2, 0o755)

		rowsPlain, msgsPlain := runScan(t, New(agent), home2, map[string]*logs.Cursor{})
		if hasMessage(msgsPlain, "cannot be confirmed while a session folder could not be listed") {
			t.Fatalf("plain parent should not be blocked by incomplete scan: %v", msgsPlain)
		}
		if len(rowsPlain) != 2 {
			t.Fatalf("expected 2 rows for plain parent, got %d", len(rowsPlain))
		}
	})

	t.Run("unstatable sibling rollout defers compressed parent until accessible", func(t *testing.T) {
		if runtime.GOOS == "windows" || os.Geteuid() == 0 {
			t.Skip("chmod 0444 is not enforced on Windows or as root")
		}
		home := t.TempDir()
		dir := filepath.Join(home, ".codex", "sessions", "2026", "12", "20")
		pf := writeRollout(t, dir, "rollout-2026-12-20T10-00-00-"+testParent+".jsonl", parentBody, true)
		if err := os.Chtimes(pf, afterFork, afterFork); err != nil {
			t.Fatal(err)
		}
		writeRollout(t, dir, "rollout-2026-12-20T10-01-00-"+testFork+".jsonl", forkBody, true)
		siblingDir := filepath.Join(home, ".codex", "sessions", "2026", "12", "19")
		siblingID := "01950000-0000-7000-8000-000000000099"
		writeRollout(t, siblingDir, "rollout-2026-12-19T10-00-00-"+siblingID+".jsonl", testStart(siblingID, 0, "")+testCount(1, 10, 10), false)
		if err := os.Chmod(siblingDir, 0o444); err != nil {
			t.Fatal(err)
		}
		defer os.Chmod(siblingDir, 0o755)

		r := New(agent)
		cursors := map[string]*logs.Cursor{}
		rows, msgs := runScan(t, r, home, cursors)
		if !hasMessage(msgs, "Could not stat ") {
			t.Fatalf("expected stat warning log, got %v", msgs)
		}
		if !hasMessage(msgs, "cannot be confirmed while a session folder could not be listed") {
			t.Fatalf("expected incomplete deferral log, got %v", msgs)
		}
		if len(rows) != 1 {
			t.Fatalf("expected 1 row while sibling rollout unstatable, got %d", len(rows))
		}
		if err := os.Chmod(siblingDir, 0o755); err != nil {
			t.Fatal(err)
		}
		rows2, msgs2 := runScan(t, r, home, cursors)
		if len(rows2) != 2 {
			t.Fatalf("expected sibling and fork rows after chmod 0755, got %d (%v)", len(rows2), msgs2)
		}
	})
}
