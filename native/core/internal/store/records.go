package store

import (
	"encoding/json/v2"
	"fmt"

	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
)

// The records of routines, tasks and pull requests are the app's own JSON. It checks what it reads,
// so they are given back as they were stored; only what is no JSON at all is left out here.

// freedAtOnce is how many free pages a deletion gives back, so that no request waits for more.
const freedAtOnce = 200

// readParams reads what a call was given, which may be nothing.
func readParams(params js.Value, into any) error {
	if !params.Exists() {
		return nil
	}
	return json.Unmarshal(params, into, js.Lenient)
}

// Routine answers a call on the routines' runs, by its name in src/agent-host/routines/calls.ts.
func (s *Store) Routine(name string, params js.Value) (any, error) {
	var p struct {
		Routine  string   `json:"routineId"`
		Run      js.Value `json:"run"`
		ID       string   `json:"runId"`
		Session  *string  `json:"sessionId"`
		Before   *int64   `json:"before"`
		Limit    int      `json:"limit"`
		Keep     int      `json:"keep"`
		Delivery js.Value `json:"delivery"`
	}
	if err := readParams(params, &p); err != nil {
		return nil, err
	}
	switch name {
	case "put":
		return s.putRun(p.Routine, p.Run)
	case "page":
		return s.pageOfRuns(p.Routine, p.Before, p.Limit)
	case "stats":
		return s.runStats(p.Routine)
	case "beyond":
		return s.runsBeyond(p.Routine, p.Keep)
	case "active":
		runs := []js.Value{}
		err := s.read(func() (err error) {
			runs, err = s.stored("SELECT json FROM routine_runs WHERE status IN ('queued', 'starting', 'running', 'waiting') ORDER BY routine_id, seq")
			return err
		})
		return runs, err
	case "clearSession":
		return s.changeRuns("sessionId", js.Value("null"), "session_id = ?", p.Session)
	case "markSeen":
		return s.changeRuns("seen", js.Value("true"), `routine_id = ?1 AND (?2 IS NULL OR session_id = ?2) AND json_extract(json, '$.seen') = 0
			AND status IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')`, p.Routine, p.Session)
	case "deliver":
		runs, err := s.changeRuns("delivery", p.Delivery, "run_id = ?", p.ID)
		if err != nil || len(runs) == 0 {
			return nil, err
		}
		return runs[0], nil
	case "remove":
		return nil, s.read(func() error {
			if _, err := s.db.Exec("DELETE FROM routine_runs WHERE routine_id = ?", p.Routine); err != nil {
				return err
			}
			_, err := s.db.Reclaim(freedAtOnce)
			return err
		})
	}
	return nil, fmt.Errorf("unknown routine call %q", name)
}

// stored reads a column of JSON and leaves out what is none.
func (s *Store) stored(query string, values ...any) (all []js.Value, err error) {
	all = []js.Value{}
	err = s.db.Each(query, func(v []any) error {
		if value, ok := jsonIn(v[0]); ok {
			all = append(all, value)
		}
		return nil
	}, values...)
	return all, err
}

// jsonIn is the JSON a column of text holds; ok is false when it is none.
func jsonIn(column any) (value js.Value, ok bool) {
	text, _ := sqlite.Text(column)
	value, err := js.Parse([]byte(text))
	return value, err == nil
}

// first is the first of them, or nil.
func first(values []js.Value) js.Value {
	if len(values) == 0 {
		return nil
	}
	return values[0]
}

// putRun adds a run with its routine's next number, or changes it where it is.
func (s *Store) putRun(routine string, run js.Value) (any, error) {
	var head struct {
		ID      string  `json:"id"`
		Session *string `json:"sessionId"`
		Status  string  `json:"status"`
	}
	if err := json.Unmarshal(run, &head, js.Lenient); err != nil {
		return nil, err
	}
	var put struct {
		Seq int64 `json:"seq"`
	}
	return &put, s.attempt(func() error {
		there, err := s.db.Value("SELECT seq FROM routine_runs WHERE run_id = ?", head.ID)
		if err != nil {
			return err
		}
		if there != nil {
			put.Seq = sqlite.Int(there)
			_, err = s.db.Exec("UPDATE routine_runs SET session_id = ?, status = ?, json = ? WHERE run_id = ?", head.Session, head.Status, string(run), head.ID)
			return err
		}
		last, err := s.db.Value("SELECT MAX(seq) FROM routine_runs WHERE routine_id = ?", routine)
		if err != nil {
			return err
		}
		put.Seq = sqlite.Int(last) + 1
		_, err = s.db.Exec("INSERT INTO routine_runs (routine_id, seq, run_id, session_id, status, json) VALUES (?, ?, ?, ?, ?, ?)",
			routine, put.Seq, head.ID, head.Session, head.Status, string(run))
		return err
	})
}

func (s *Store) pageOfRuns(routine string, before *int64, limit int) (any, error) {
	page := struct {
		Runs  []js.Value `json:"runs"`
		Older *int64     `json:"older"`
	}{Runs: []js.Value{}}
	from := int64(js.MaxSafe)
	if before != nil {
		from = *before
	}
	return &page, s.attempt(func() error {
		var last int64
		count := 0
		return s.db.Each("SELECT seq, json FROM routine_runs WHERE routine_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?", func(v []any) error {
			if count++; count > limit {
				page.Older = &last
				return nil
			}
			last = sqlite.Int(v[0])
			if run, ok := jsonIn(v[1]); ok {
				page.Runs = append(page.Runs, run)
			}
			return nil
		}, routine, from, limit+1)
	})
}

// recentRuns is how many runs a list shows of each routine, and recentOutput how many characters of
// what they wrote: RECENT_RUNS and RUN_DIGEST_OUTPUT_CHARS in src/shared/routines.ts.
const (
	recentRuns   = 24
	recentOutput = 400
)

func (s *Store) runStats(routine string) (any, error) {
	var stats struct {
		Runs         int64      `json:"runs"`
		Sessions     int64      `json:"sessions"`
		UnseenFailed int64      `json:"unseenFailed"`
		UnseenEnded  int64      `json:"unseenEnded"`
		Last         js.Value   `json:"last"`
		Active       js.Value   `json:"active"`
		Recent       []js.Value `json:"recent"`
	}
	return &stats, s.attempt(func() error {
		err := s.db.Each(`
			SELECT COUNT(*), COUNT(session_id),
				COUNT(CASE WHEN status IN ('failed', 'timed_out') AND json_extract(json, '$.seen') = 0 THEN 1 END),
				COUNT(CASE WHEN status IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted') AND json_extract(json, '$.seen') = 0 THEN 1 END)
			FROM routine_runs WHERE routine_id = ?`, func(v []any) error {
			stats.Runs, stats.Sessions, stats.UnseenFailed, stats.UnseenEnded = sqlite.Int(v[0]), sqlite.Int(v[1]), sqlite.Int(v[2]), sqlite.Int(v[3])
			return nil
		}, routine)
		if err != nil {
			return err
		}
		last, err := s.stored("SELECT json FROM routine_runs WHERE routine_id = ? ORDER BY seq DESC LIMIT 1", routine)
		if err != nil {
			return err
		}
		active, err := s.stored("SELECT json FROM routine_runs WHERE routine_id = ? AND status IN ('queued', 'starting', 'running', 'waiting') ORDER BY seq DESC LIMIT 1", routine)
		if err != nil {
			return err
		}
		stats.Last, stats.Active = first(last), first(active)
		// SQLite takes out what a list does not show, which may be 64 KB of each run.
		stats.Recent, err = s.stored(`
			SELECT json_set(json_remove(json, '$.error.detail'), '$.usage', NULL, '$.changedFiles', json('[]'),
				'$.output', substr(json_extract(json, '$.output'), 1, ?))
			FROM routine_runs WHERE routine_id = ? ORDER BY seq DESC LIMIT ?`, recentOutput, routine, recentRuns)
		return err
	})
}

type runSession struct {
	Run     string `json:"runId"`
	Session string `json:"sessionId"`
}

// runsBeyond is the runs with a session beyond the newest `keep` of them, the oldest first.
func (s *Store) runsBeyond(routine string, keep int) ([]runSession, error) {
	var runs []runSession
	err := s.attempt(func() error {
		return s.db.Each(`SELECT run_id, session_id FROM (
				SELECT seq, run_id, session_id FROM routine_runs WHERE routine_id = ? AND session_id IS NOT NULL
				ORDER BY seq DESC LIMIT -1 OFFSET ?)
			ORDER BY seq`, func(v []any) error {
			run, _ := sqlite.Text(v[0])
			session, _ := sqlite.Text(v[1])
			runs = append(runs, runSession{run, session})
			return nil
		}, routine, keep)
	})
	return runs, err
}

// changeRuns sets a member of the runs a condition finds and gives them back changed.
func (s *Store) changeRuns(member string, value js.Value, which string, values ...any) ([]js.Value, error) {
	changed := []js.Value{}
	err := s.attempt(func() error {
		return s.db.Transaction(func() error {
			var ids []string
			if err := s.db.Each("SELECT run_id, json FROM routine_runs WHERE "+which, func(v []any) error {
				if run, ok := jsonIn(v[1]); ok && run.IsObject() {
					id, _ := sqlite.Text(v[0])
					ids, changed = append(ids, id), append(changed, withMember(run, member, value))
				}
				return nil
			}, values...); err != nil {
				return err
			}
			for i, id := range ids {
				if _, err := s.db.Exec("UPDATE routine_runs SET session_id = json_extract(?1, '$.sessionId'), json = ?1 WHERE run_id = ?2", string(changed[i]), id); err != nil {
					return err
				}
			}
			return nil
		})
	})
	return changed, err
}

// storedTask is a task as it is stored; its JSON is missing when it is none.
type storedTask struct {
	ID   string   `json:"id"`
	Task js.Value `json:"task"`
}

// Task answers a call on the workflows' tasks, by its name in src/agent-host/workflow/model.ts.
func (s *Store) Task(name string, params js.Value) (any, error) {
	var p struct {
		ID   string   `json:"taskId"`
		Task js.Value `json:"task"`
	}
	if err := readParams(params, &p); err != nil {
		return nil, err
	}
	switch name {
	case "put":
		var head struct {
			ID      string `json:"id"`
			Project string `json:"projectPath"`
			Status  string `json:"status"`
			Updated int64  `json:"updatedAt"`
		}
		if err := json.Unmarshal(p.Task, &head, js.Lenient); err != nil {
			return nil, err
		}
		return nil, s.attempt(func() error {
			_, err := s.db.Exec(`INSERT INTO workflow_tasks (task_id, project_path, status, updated_at, json) VALUES (?, ?, ?, ?, ?)
				ON CONFLICT (task_id) DO UPDATE SET project_path = excluded.project_path, status = excluded.status,
					updated_at = excluded.updated_at, json = excluded.json`,
				head.ID, head.Project, head.Status, head.Updated, string(p.Task))
			return err
		})
	case "all": // The oldest change first.
		var tasks []storedTask
		err := s.read(func() error {
			return s.db.Each("SELECT task_id, json FROM workflow_tasks ORDER BY updated_at", func(v []any) error {
				id, _ := sqlite.Text(v[0])
				task, _ := jsonIn(v[1])
				tasks = append(tasks, storedTask{id, task})
				return nil
			})
		})
		return tasks, err
	case "remove":
		return nil, s.read(func() error {
			_, err := s.db.Exec("DELETE FROM workflow_tasks WHERE task_id = ?", p.ID)
			return err
		})
	}
	return nil, fmt.Errorf("unknown task call %q", name)
}

// watch is a pull request the app watches: AutoFixWatch in src/shared/autofix.ts.
type watch struct {
	URL         string  `json:"prUrl"`
	Project     string  `json:"projectPath"`
	Owner       string  `json:"owner"`
	Repo        string  `json:"repo"`
	Number      int64   `json:"number"`
	Head        string  `json:"headBranch"`
	Base        string  `json:"baseBranch"`
	Phase       string  `json:"phase"`
	LastHead    *string `json:"lastHeadSha"`
	LastReview  *string `json:"lastReviewId"`
	LastTrigger *string `json:"lastTriggerDigest"`
	Pushed      *string `json:"pushedSha"`
	Fails       int64   `json:"failCount"`
	Attempts    int64   `json:"attemptCount"`
	HaltReason  *string `json:"haltReason"`
	Summary     *string `json:"summary"`
	Session     *string `json:"sessionId"`
	Isolated    bool    `json:"worktreeIsolated"`
	Updated     int64   `json:"updatedAt"`
}

const watchColumns = `pr_url, project_path, owner, repo, number, head_branch, base_branch, phase, last_head_sha,
	last_review_id, last_trigger_digest, pushed_sha, fail_count, attempt_count, halt_reason, summary, session_id,
	worktree_isolated, updated_at`

// Autofix answers a call on the watched pull requests, by its name in src/agent-host/autofix/calls.ts.
func (s *Store) Autofix(name string, params js.Value) (any, error) {
	var p struct {
		URL   string `json:"prUrl"`
		Watch watch  `json:"watch"`
	}
	if err := readParams(params, &p); err != nil {
		return nil, err
	}
	switch name {
	case "put":
		w := p.Watch
		return nil, s.attempt(func() error {
			_, err := s.db.Exec("INSERT INTO autofix_watches ("+watchColumns+`)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (pr_url) DO UPDATE SET project_path = excluded.project_path, owner = excluded.owner, repo = excluded.repo,
					number = excluded.number, head_branch = excluded.head_branch, base_branch = excluded.base_branch,
					phase = excluded.phase, last_head_sha = excluded.last_head_sha, last_review_id = excluded.last_review_id,
					last_trigger_digest = excluded.last_trigger_digest, pushed_sha = excluded.pushed_sha,
					fail_count = excluded.fail_count, attempt_count = excluded.attempt_count, halt_reason = excluded.halt_reason,
					summary = excluded.summary, session_id = excluded.session_id, worktree_isolated = excluded.worktree_isolated,
					updated_at = excluded.updated_at`,
				w.URL, w.Project, w.Owner, w.Repo, w.Number, w.Head, w.Base, w.Phase, w.LastHead, w.LastReview, w.LastTrigger,
				w.Pushed, w.Fails, w.Attempts, w.HaltReason, w.Summary, w.Session, w.Isolated, w.Updated)
			return err
		})
	case "get":
		watches, err := s.watches("WHERE pr_url = ?", p.URL)
		if err != nil || len(watches) == 0 {
			return nil, err
		}
		return watches[0], nil
	case "all":
		return s.watches("ORDER BY updated_at DESC")
	case "active":
		return s.watches("WHERE phase != 'idle' ORDER BY updated_at DESC")
	case "remove":
		return nil, s.read(func() error {
			_, err := s.db.Exec("DELETE FROM autofix_watches WHERE pr_url = ?", p.URL)
			return err
		})
	}
	return nil, fmt.Errorf("unknown autofix call %q", name)
}

func (s *Store) watches(which string, values ...any) ([]watch, error) {
	var all []watch
	err := s.read(func() error {
		return s.db.Each("SELECT "+watchColumns+" FROM autofix_watches "+which, func(v []any) error {
			text := func(i int) string { t, _ := sqlite.Text(v[i]); return t }
			all = append(all, watch{
				URL: text(0), Project: text(1), Owner: text(2), Repo: text(3), Number: sqlite.Int(v[4]), Head: text(5), Base: text(6), Phase: text(7),
				LastHead: sqlite.TextOrNil(v[8]), LastReview: sqlite.TextOrNil(v[9]), LastTrigger: sqlite.TextOrNil(v[10]), Pushed: sqlite.TextOrNil(v[11]),
				Fails: sqlite.Int(v[12]), Attempts: sqlite.Int(v[13]), HaltReason: sqlite.TextOrNil(v[14]), Summary: sqlite.TextOrNil(v[15]), Session: sqlite.TextOrNil(v[16]),
				Isolated: sqlite.Int(v[17]) != 0, Updated: sqlite.Int(v[18]),
			})
			return nil
		}, values...)
	})
	return all, err
}
