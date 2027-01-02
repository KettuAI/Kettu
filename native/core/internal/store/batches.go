package store

import (
	"slices"

	"github.com/kettuai/kettu/native/core/internal/sqlite"
)

// mostBatches is how many batches of an artifact stay; older ones that ended go.
const mostBatches = 200

// How a batch is getting on.
const (
	batchQueued  = "queued"
	batchRunning = "running"
)

// What came of a thread in a batch.
const (
	outcomeQueued   = "queued"   // The session has not got to it.
	outcomeChanged  = "changed"  // It changed something for it.
	outcomeAsked    = "asked"    // It asked back.
	outcomeReturned = "returned" // The batch ended before it got there.
)

// batch is CommentBatch in src/shared/artifact-comments.ts: threads sent to a session together.
type batch struct {
	ID          string      `json:"id"`
	Artifact    string      `json:"artifactId"`
	By          string      `json:"sentBy"`
	Session     string      `json:"sessionId"`
	Note        *string     `json:"note"`
	Before      int64       `json:"beforeVersion"`
	After       *int64      `json:"afterVersion"`
	Status      string      `json:"status"`
	CreatedAt   int64       `json:"createdAt"`
	EndedAt     *int64      `json:"endedAt"`
	DismissedAt *int64      `json:"reviewDismissedAt"`
	Items       []batchItem `json:"items"`
}

type batchItem struct {
	Thread    string `json:"threadId"`
	Outcome   string `json:"outcome"`
	Changed   *int64 `json:"changedVersion"`
	UpdatedAt int64  `json:"updatedAt"`
}

func (b *batch) ended() bool { return b.Status != batchQueued && b.Status != batchRunning }

const batchColumns = `SELECT b.id, b.artifact_id, b.sent_by, b.session_id, b.note, b.before_version, b.after_version,
		b.status, b.created_at, b.ended_at, b.review_dismissed_at
	FROM artifact_comment_batches b `

// batches reads those a query finds with what came of their threads.
func (s *Store) batches(where string, values ...any) (all []*batch, err error) {
	err = s.db.Each(batchColumns+where, func(v []any) error {
		all = append(all, &batch{
			ID: textOf(v[0]), Artifact: textOf(v[1]), By: textOf(v[2]), Session: textOf(v[3]), Note: sqlite.TextOrNil(v[4]),
			Before: sqlite.Int(v[5]), After: sqlite.IntOrNil(v[6]), Status: textOf(v[7]), CreatedAt: sqlite.Int(v[8]),
			EndedAt: sqlite.IntOrNil(v[9]), DismissedAt: sqlite.IntOrNil(v[10]),
		})
		return nil
	}, values...)
	for _, b := range all {
		if err != nil {
			break
		}
		err = s.db.Each(`SELECT thread_id, outcome, changed_version, updated_at FROM artifact_comment_batch_items
			WHERE artifact_id = ? AND batch_id = ? ORDER BY seq`, func(v []any) error {
			b.Items = append(b.Items, batchItem{textOf(v[0]), textOf(v[1]), sqlite.IntOrNil(v[2]), sqlite.Int(v[3])})
			return nil
		}, b.Artifact, b.ID)
	}
	return all, err
}

// batch is one of an artifact's, or nil.
func (s *Store) batch(artifact, id string) (*batch, error) {
	found, err := s.batches("WHERE b.artifact_id = ? AND b.id = ?", artifact, id)
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return found[0], nil
}

// commentBatches are an artifact's batches, the newest first.
func (s *Store) commentBatches(r reach) (all []*batch, err error) {
	err = s.attempt(func() (err error) {
		if _, err = s.find(r); err != nil {
			return err
		}
		all, err = s.batches("WHERE b.artifact_id = ? ORDER BY b.created_at DESC, b.id DESC", r.ID)
		return err
	})
	return all, err
}

// activeBatches are those under way for a session, or for all, the oldest first.
func (s *Store) activeBatches(p struct {
	Session *string `json:"sessionId"`
	Account *string `json:"accountId"`
}) (all []*batch, err error) {
	err = s.attempt(func() (err error) {
		const under = `JOIN artifacts a ON a.id = b.artifact_id
			WHERE b.status IN ('running', 'queued') AND a.deleted_at IS NULL AND (a.owner_account_id IS NULL OR a.owner_account_id = ?)`
		const order = " ORDER BY b.created_at, b.id"
		if p.Session == nil {
			all, err = s.batches(under+order, p.Account)
		} else {
			all, err = s.batches(under+" AND b.session_id = ?"+order, p.Account, *p.Session)
		}
		return err
	})
	return all, err
}

// inBatch is what a call on one batch names, which is always the user's own.
type inBatch struct {
	reach
	Batch string `json:"batchId"`
	At    int64  `json:"at"`
}

// startBatch sends threads to a session together. A batch that is there already is given back as it is.
func (s *Store) startBatch(p struct {
	reach
	sending
	Batch  string  `json:"batchId"`
	By     string  `json:"sentBy"`
	Note   *string `json:"note"`
	Queued bool    `json:"queued"`
}) (started *batch, err error) {
	err = s.together(func() error {
		a, err := s.findLive(p.anywhere())
		if err != nil {
			return err
		}
		if started, err = s.batch(a.ID, p.Batch); err != nil || started != nil {
			return err
		}
		var threads []string
		for _, id := range p.Threads {
			if slices.Contains(threads, id) {
				continue
			}
			if _, err := s.commentThread(a.ID, id); err != nil {
				return err
			}
			threads = append(threads, id)
		}
		status := batchRunning
		if p.Queued {
			status = batchQueued
		}
		if _, err := s.db.Exec(`INSERT INTO artifact_comment_batches (artifact_id, id, sent_by, session_id, note, before_version, status, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, a.ID, p.Batch, p.By, p.Session, p.Note, a.Head, status, p.At); err != nil {
			return err
		}
		for seq, id := range threads {
			if _, err := s.db.Exec(`INSERT INTO artifact_comment_batch_items (artifact_id, batch_id, seq, thread_id, outcome, updated_at)
				VALUES (?, ?, ?, ?, ?, ?)`, a.ID, p.Batch, seq, id, outcomeQueued, p.At); err != nil {
				return err
			}
			all, err := s.markSent(a.ID, id, &p.sending, &p.Batch)
			if err != nil {
				return err
			}
			if !all {
				continue // What waits in it keeps the thread as it was.
			}
			if _, err := s.db.Exec(`UPDATE artifact_threads SET sent_at = ?, sent_to = ?, batch_id = ?, changed_at = NULL, changed_by = NULL
				WHERE artifact_id = ? AND id = ?`, p.At, p.Session, p.Batch, a.ID, id); err != nil {
				return err
			}
		}
		if _, err := s.db.Exec(`DELETE FROM artifact_comment_batches WHERE artifact_id = ? AND status IN ('completed', 'stopped')
			AND id NOT IN (SELECT id FROM artifact_comment_batches WHERE artifact_id = ? ORDER BY created_at DESC, id DESC LIMIT ?)`,
			a.ID, a.ID, mostBatches); err != nil {
			return err
		}
		started, err = s.batch(a.ID, p.Batch)
		return err
	})
	return started, err
}

type settled struct {
	Batch    *batch   `json:"batch"`
	Returned []string `json:"returnedThreadIds"`
}

// settleBatch ends a batch. The threads its session did not get to wait to be sent again.
func (s *Store) settleBatch(p struct {
	inBatch
	Status string `json:"status"`
}) (done settled, err error) {
	err = s.together(func() error {
		a, err := s.find(p.anywhere())
		if err != nil {
			return err
		}
		b, err := s.batch(a.ID, p.Batch)
		if err != nil {
			return err
		}
		if b == nil {
			return fail("not_found", "", nil, "No batch %s", p.Batch)
		}
		if b.ended() {
			done.Batch = b
			return nil
		}
		after, err := s.versionAfter(a, b)
		if err != nil {
			return err
		}
		for _, item := range b.Items {
			switch {
			case item.Outcome == outcomeQueued:
				if err := s.setOutcome(b, item.Thread, outcomeReturned, nil, p.At); err != nil {
					return err
				}
				if err := s.returnThread(b, item.Thread); err != nil {
					return err
				}
				done.Returned = append(done.Returned, item.Thread)
			case item.Outcome == outcomeChanged && after != nil:
				if _, err := s.db.Exec("UPDATE artifact_threads SET before_version = ?, after_version = ? WHERE artifact_id = ? AND id = ?", b.Before, after, a.ID, item.Thread); err != nil {
					return err
				}
			}
		}
		if _, err := s.db.Exec("UPDATE artifact_comment_batches SET status = ?, after_version = ?, ended_at = ? WHERE artifact_id = ? AND id = ?",
			p.Status, after, p.At, a.ID, b.ID); err != nil {
			return err
		}
		done.Batch, err = s.batch(a.ID, b.ID)
		return err
	})
	return done, err
}

// versionAfter is the last version written for a batch, or the latest one when none says so; nil when
// there is no newer one than before.
func (s *Store) versionAfter(a *artifact, b *batch) (*int64, error) {
	written, err := s.db.Value("SELECT MAX(n) FROM artifact_versions WHERE artifact_id = ? AND batch_id = ?", a.ID, b.ID)
	if err != nil {
		return nil, err
	}
	for _, n := range []int64{sqlite.Int(written), a.Head} {
		if n > b.Before {
			return &n, nil
		}
	}
	return nil, nil
}

func (s *Store) setOutcome(b *batch, thread, outcome string, version *int64, at int64) error {
	_, err := s.db.Exec("UPDATE artifact_comment_batch_items SET outcome = ?, changed_version = ?, updated_at = ? WHERE artifact_id = ? AND batch_id = ? AND thread_id = ?",
		outcome, version, at, b.Artifact, b.ID, thread)
	return err
}

// returnThread makes the comments of a batch wait again. Those another batch took stay sent, and the
// thread belongs to that one then.
func (s *Store) returnThread(b *batch, thread string) error {
	if _, err := s.db.Exec(`UPDATE artifact_comments SET sent_at = NULL, sent_to = NULL, sent_batch_id = NULL
		WHERE artifact_id = ? AND thread_id = ? AND session_id IS NULL AND (sent_batch_id = ? OR (sent_batch_id IS NULL AND sent_at = ?))`,
		b.Artifact, thread, b.ID, b.CreatedAt); err != nil {
		return err
	}
	others, err := s.batches(`JOIN artifact_comment_batch_items i ON i.artifact_id = b.artifact_id AND i.batch_id = b.id
		WHERE b.artifact_id = ? AND i.thread_id = ? AND b.id != ? AND b.status IN ('running', 'queued') AND i.outcome = 'queued'
		ORDER BY b.created_at DESC, b.id DESC LIMIT 1`, b.Artifact, thread, b.ID)
	if err != nil {
		return err
	}
	if len(others) == 0 {
		_, err = s.db.Exec(`UPDATE artifact_threads SET sent_at = NULL, sent_to = NULL, batch_id = NULL, changed_at = NULL, changed_by = NULL
			WHERE artifact_id = ? AND id = ? AND resolved_at IS NULL`, b.Artifact, thread)
		return err
	}
	other := others[0]
	waits, err := s.waits(b.Artifact, thread)
	if err != nil {
		return err
	}
	if waits {
		_, err = s.db.Exec(`UPDATE artifact_threads SET sent_at = NULL, sent_to = NULL, batch_id = ?, changed_at = NULL, changed_by = NULL
			WHERE artifact_id = ? AND id = ? AND resolved_at IS NULL`, other.ID, b.Artifact, thread)
		return err
	}
	_, err = s.db.Exec(`UPDATE artifact_threads SET sent_at = COALESCE(sent_at, ?), sent_to = COALESCE(sent_to, ?), batch_id = ?
		WHERE artifact_id = ? AND id = ? AND resolved_at IS NULL`, other.CreatedAt, other.Session, other.ID, b.Artifact, thread)
	return err
}

// promoteBatch starts a queued batch from the latest version; nil when it is not queued.
func (s *Store) promoteBatch(p inBatch) (started *batch, err error) {
	err = s.together(func() error {
		a, err := s.findLive(p.anywhere())
		if err != nil {
			return err
		}
		n, err := s.db.Exec("UPDATE artifact_comment_batches SET status = 'running', before_version = ? WHERE artifact_id = ? AND id = ? AND status = 'queued'", a.Head, a.ID, p.Batch)
		if err != nil || n == 0 {
			return err
		}
		started, err = s.batch(a.ID, p.Batch)
		return err
	})
	return started, err
}

// dismissBatch notes that the user has looked at what a batch changed.
func (s *Store) dismissBatch(p inBatch) (any, error) {
	return nil, s.attempt(func() error {
		if _, err := s.find(p.anywhere()); err != nil {
			return err
		}
		_, err := s.db.Exec("UPDATE artifact_comment_batches SET review_dismissed_at = ? WHERE artifact_id = ? AND id = ?", p.At, p.ID, p.Batch)
		return err
	})
}

// runningBatch is the batch a session works on a thread for, or nil.
func (s *Store) runningBatch(artifact, thread, session string) (*string, error) {
	id, err := s.db.Value(`SELECT b.id FROM artifact_comment_batches b
		JOIN artifact_comment_batch_items i ON i.artifact_id = b.artifact_id AND i.batch_id = b.id
		WHERE b.artifact_id = ? AND i.thread_id = ? AND b.session_id = ? AND b.status = 'running' AND i.outcome IN ('queued', 'asked')
		ORDER BY b.created_at DESC, b.id DESC LIMIT 1`, artifact, thread, session)
	return sqlite.TextOrNil(id), err
}

func (s *Store) markAsked(artifact, batch, thread string, at int64) error {
	_, err := s.db.Exec("UPDATE artifact_comment_batch_items SET outcome = ?, updated_at = ? WHERE artifact_id = ? AND batch_id = ? AND thread_id = ? AND outcome = ?",
		outcomeAsked, at, artifact, batch, thread, outcomeQueued)
	return err
}

// clearChanged takes back that a session changed something for a thread, which leaves its batch
// unless that has yet to get to it.
func (s *Store) clearChanged(artifact, thread string) error {
	_, err := s.db.Exec(`UPDATE artifact_threads SET changed_at = NULL, changed_by = NULL,
		batch_id = CASE WHEN EXISTS (
			SELECT 1 FROM artifact_comment_batches b
			JOIN artifact_comment_batch_items i ON i.artifact_id = b.artifact_id AND i.batch_id = b.id
			WHERE b.artifact_id = artifact_threads.artifact_id AND b.id = artifact_threads.batch_id AND i.thread_id = artifact_threads.id
				AND b.status IN ('running', 'queued') AND i.outcome = 'queued'
		) THEN batch_id END
		WHERE artifact_id = ? AND id = ?`, artifact, thread)
	return err
}

// markThreadChanged notes that a session changed something for an open thread, which the user has yet
// to look at.
func (s *Store) markThreadChanged(p struct {
	inThread
	Session string `json:"sessionId"`
	At      int64  `json:"at"`
}) (*thread, error) {
	return s.changeThread(p.inThread, func(a *artifact, t *thread) error {
		if t.ResolvedAt != nil {
			return nil
		}
		id, err := s.runningBatch(a.ID, t.ID, p.Session)
		if err != nil {
			return err
		}
		if id == nil {
			id = t.Batch
		}
		var b *batch
		if id != nil {
			if b, err = s.batch(a.ID, *id); err != nil {
				return err
			}
		}
		var before, after *int64
		if b != nil {
			before = &b.Before
			if a.Head > b.Before {
				after = &a.Head
			}
			if err := s.setOutcome(b, t.ID, outcomeChanged, &a.Head, p.At); err != nil {
				return err
			}
		}
		_, err = s.db.Exec(`UPDATE artifact_threads SET changed_at = ?, changed_by = ?, before_version = COALESCE(?, before_version), after_version = ?
			WHERE artifact_id = ? AND id = ?`, p.At, p.Session, before, after, a.ID, t.ID)
		return err
	})
}
