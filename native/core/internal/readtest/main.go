// Command readtest runs one reader for the app's own tests of its readers, which give the cursors
// and take what is stored: `pnpm test:core` puts it in place of the TypeScript readers. It is not
// part of the app.
package main

import (
	"bufio"
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"os"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/usage/logs"
	"github.com/kettuai/kettu/native/core/internal/usage/readers"
)

type request struct {
	// Reader is the harness, and Agent the instance; each pair keeps what it remembers.
	Reader       string   `json:"reader"`
	Agent        string   `json:"agent"`
	Instance     int      `json:"instance"`
	Env          logs.Env `json:"env"`
	Home         string   `json:"home"`
	ExtraPaths   []string `json:"extraPaths"`
	ExcludePaths []string `json:"excludePaths"`
	PeerPaths    []string `json:"peerPaths"`
	RowKeys      string   `json:"rowKeys"`
}

// answer is what the test says to a step: the cursor asked for, a failure to store, or to stop.
type answer struct {
	Cursor *logs.Cursor `json:"cursor"`
	Error  string       `json:"error"`
	Cancel bool         `json:"cancel"`
}

type result struct {
	Type    string              `json:"type"`
	Rows    []logs.Row          `json:"rows,omitempty"`
	Cursor  *logs.Cursor        `json:"cursor,omitempty"`
	Totals  *logs.SessionTotals `json:"totals,omitempty"`
	Files   int                 `json:"files,omitzero"`
	Bytes   int64               `json:"bytes,omitzero"`
	Level   logs.Level          `json:"level,omitzero"`
	Message string              `json:"message,omitzero"`
	Found   bool                `json:"found,omitzero"`
	Keys    []string            `json:"keys,omitempty"`
}

func main() {
	in, out := bufio.NewReader(os.Stdin), bufio.NewWriter(os.Stdout)
	send := func(r result) {
		line, err := json.Marshal(r, js.Lenient)
		if err != nil {
			panic(err)
		}
		out.Write(append(line, '\n'))
		out.Flush()
	}
	known := map[string]logs.Reader{}
	for {
		line, err := in.ReadBytes('\n')
		if err != nil {
			return
		}
		var r request
		if err := json.Unmarshal(line, &r, js.Lenient); err != nil {
			panic(err)
		}
		name := fmt.Sprint(r.Agent, r.Instance)
		if known[name] == nil {
			for _, reader := range readers.All() {
				if reader.AgentID() == r.Reader {
					known[name] = reader
					if r.Agent != r.Reader {
						known[name] = reader.For(r.Agent)
					}
				}
			}
		}
		reader := known[name]
		if reader == nil {
			send(result{Type: "error", Message: "there is no reader for " + r.Agent})
			continue
		}
		if r.RowKeys != "" {
			keys, err := reader.(logs.KeyReader).RowKeys(context.Background(), r.RowKeys)
			if err != nil {
				send(result{Type: "error", Message: err.Error()})
				continue
			}
			send(result{Type: "keys", Keys: keys})
			continue
		}
		ctx, cancel := context.WithCancel(context.Background())
		ask := func(step result) (given answer) {
			send(step)
			line, err := in.ReadBytes('\n')
			if err != nil {
				os.Exit(0)
			}
			if err := json.Unmarshal(line, &given, js.Lenient); err != nil {
				panic(err)
			}
			if given.Cancel {
				cancel()
			}
			return given
		}
		found, err := reader.Scan(&logs.Scan{
			Context: ctx, Env: r.Env, Home: r.Home, ExtraPaths: r.ExtraPaths,
			ExcludePaths: r.ExcludePaths, PeerPaths: r.PeerPaths,
			Cursor: func(id string) *logs.Cursor { return ask(result{Type: "cursor", Message: id}).Cursor },
			Commit: func(rows []logs.Row, cursor logs.Cursor, totals *logs.SessionTotals) error {
				if failure := ask(result{Type: "commit", Rows: rows, Cursor: &cursor, Totals: totals}).Error; failure != "" {
					return errors.New(failure)
				}
				return nil
			},
			Plan:   func(files int, bytes int64) { ask(result{Type: "plan", Files: files, Bytes: bytes}) },
			Finish: func(bytes int64) { ask(result{Type: "done", Bytes: bytes}) },
			Log:    func(level logs.Level, message string) { ask(result{Type: "log", Level: level, Message: message}) },
		})
		cancel()
		if err != nil {
			send(result{Type: "error", Message: err.Error()})
			continue
		}
		send(result{Type: "found", Found: found})
	}
}
