package store

import (
	"github.com/kettuai/kettu/native/core/internal/js"
	"github.com/kettuai/kettu/native/core/internal/sqlite"
)

// What an artifact holds at most.
const (
	mostThreads  = 1000
	mostComments = 200 // In one thread.
)

// author is who wrote a comment: a person, or a session in their name.
type author struct {
	Person  string  `json:"person"`
	Session *string `json:"session"`
}

type comment struct {
	N         int64  `json:"n"`
	Author    author `json:"author"`
	CreatedAt int64  `json:"createdAt"`
	SentAt    *int64 `json:"sentAt"`
	Body      string `json:"body"`
}

// waits tells whether the user wrote it and has not sent it yet.
func (c *comment) waits() bool { return c.Author.Session == nil && c.SentAt == nil }

// thread is CommentThread in src/shared/artifact-comments.ts.
type thread struct {
	ID         string    `json:"id"`
	Anchor     js.Value  `json:"anchor"`
	Comments   []comment `json:"comments"`
	ResolvedAt *int64    `json:"resolvedAt"`
	SentAt     *int64    `json:"sentAt"`
	SentTo     *string   `json:"sentTo"`
	ChangedAt  *int64    `json:"changedAt,omitzero"`
	ChangedBy  *string   `json:"changedBy,omitzero"`
	Batch      *string   `json:"batchId,omitzero"`
	Before     *int64    `json:"beforeVersion,omitzero"`
	After      *int64    `json:"afterVersion,omitzero"`
}

const (
	threadColumns = `SELECT id, anchor, resolved_at, sent_at, sent_to, changed_at, changed_by, batch_id, before_version, after_version
		FROM artifact_threads WHERE artifact_id = ?`
	commentColumns = "SELECT thread_id, n, person, session_id, body, created_at, sent_at FROM artifact_comments WHERE artifact_id = ?"
)

func readThread(v []any) (*thread, error) {
	anchor, err := js.Parse([]byte(textOf(v[1])))
	return &thread{
		ID: textOf(v[0]), Anchor: anchor, ResolvedAt: sqlite.IntOrNil(v[2]), SentAt: sqlite.IntOrNil(v[3]),
		SentTo: sqlite.TextOrNil(v[4]), ChangedAt: sqlite.IntOrNil(v[5]), ChangedBy: sqlite.TextOrNil(v[6]),
		Batch: sqlite.TextOrNil(v[7]), Before: sqlite.IntOrNil(v[8]), After: sqlite.IntOrNil(v[9]),
	}, err
}

func readComment(v []any) comment {
	return comment{
		N: sqlite.Int(v[1]), Author: author{textOf(v[2]), sqlite.TextOrNil(v[3])}, Body: textOf(v[4]),
		CreatedAt: sqlite.Int(v[5]), SentAt: sqlite.IntOrNil(v[6]),
	}
}

// commentThread reads one with its comments.
func (s *Store) commentThread(artifact, id string) (found *thread, err error) {
	err = s.db.Each(threadColumns+" AND id = ?", func(v []any) (err error) {
		found, err = readThread(v)
		return err
	}, artifact, id)
	if err != nil {
		return nil, err
	}
	if found == nil {
		return nil, fail("not_found", "artifacts.noThread", map[string]any{"id": artifact, "thread": id}, "%s has no thread %s", artifact, id)
	}
	return found, s.db.Each(commentColumns+" AND thread_id = ? ORDER BY n", func(v []any) error {
		found.Comments = append(found.Comments, readComment(v))
		return nil
	}, artifact, id)
}

// commentThreads are an artifact's threads, the oldest first. One in Recently deleted keeps them for
// the user.
func (s *Store) commentThreads(r reach) (all []*thread, err error) {
	err = s.attempt(func() error {
		if _, err := s.findFor(r); err != nil {
			return err
		}
		of := map[string]*thread{}
		if err := s.db.Each(threadColumns+" ORDER BY created_at, id", func(v []any) error {
			t, err := readThread(v)
			all, of[t.ID] = append(all, t), t
			return err
		}, r.ID); err != nil {
			return err
		}
		return s.db.Each(commentColumns+" ORDER BY thread_id, n", func(v []any) error {
			if t := of[textOf(v[0])]; t != nil {
				t.Comments = append(t.Comments, readComment(v))
			}
			return nil
		}, r.ID)
	})
	return all, err
}

// inThread is what a call on one thread of an artifact names.
type inThread struct {
	reach
	Thread string `json:"threadId"`
}

// changeThread runs work on a thread of an artifact that is not in Recently deleted, as one
// transaction, and gives back the thread as it is then.
func (s *Store) changeThread(p inThread, run func(a *artifact, t *thread) error) (now *thread, err error) {
	err = s.together(func() error {
		a, err := s.findLive(p.reach)
		if err != nil {
			return err
		}
		t, err := s.commentThread(p.ID, p.Thread)
		if err != nil {
			return err
		}
		if err := run(a, t); err != nil {
			return err
		}
		now, err = s.commentThread(p.ID, p.Thread)
		return err
	})
	return now, err
}

// remark is a comment as it comes in.
type remark struct {
	inThread
	Author author `json:"author"`
	Body   string `json:"body"`
	At     int64  `json:"at"`
}

func (s *Store) putComment(c remark) error {
	_, err := s.db.Exec(`INSERT INTO artifact_comments (artifact_id, thread_id, n, person, session_id, body, created_at)
		VALUES (?, ?, COALESCE((SELECT MAX(n) FROM artifact_comments WHERE artifact_id = ? AND thread_id = ?), -1) + 1, ?, ?, ?, ?)`,
		c.ID, c.Thread, c.ID, c.Thread, c.Author.Person, c.Author.Session, c.Body, c.At)
	return err
}

func (s *Store) addThread(p struct {
	remark
	Anchor js.Value `json:"anchor"`
}) (added *thread, err error) {
	err = s.together(func() error {
		if _, err := s.findLive(p.reach); err != nil {
			return err
		}
		count, err := s.db.Value("SELECT COUNT(*) FROM artifact_threads WHERE artifact_id = ?", p.ID)
		if err != nil {
			return err
		}
		if sqlite.Int(count) >= mostThreads {
			return fail("conflict", "artifacts.threadsFull", map[string]any{"id": p.ID, "count": mostThreads}, "%s holds %d threads", p.ID, mostThreads)
		}
		if _, err := s.db.Exec("INSERT INTO artifact_threads (artifact_id, id, anchor, created_at) VALUES (?, ?, ?, ?)", p.ID, p.Thread, string(p.Anchor), p.At); err != nil {
			return err
		}
		if err := s.putComment(p.remark); err != nil {
			return err
		}
		added, err = s.commentThread(p.ID, p.Thread)
		return err
	})
	return added, err
}

// replyThread adds a comment. The user's own makes the thread wait to be sent again; a session's is a
// question about what it was sent to do.
func (s *Store) replyThread(p remark) (*thread, error) {
	return s.changeThread(p.inThread, func(_ *artifact, t *thread) error {
		if len(t.Comments) >= mostComments {
			return fail("conflict", "artifacts.commentsFull", map[string]any{"thread": t.ID, "count": mostComments}, "%s holds %d comments", t.ID, mostComments)
		}
		if err := s.putComment(p); err != nil {
			return err
		}
		if p.Author.Session == nil {
			if err := s.setSent(p.ID, t.ID, nil, nil); err != nil {
				return err
			}
			return s.clearChanged(p.ID, t.ID)
		}
		batch, err := s.runningBatch(p.ID, t.ID, *p.Author.Session)
		if err != nil {
			return err
		}
		if batch == nil {
			batch = t.Batch
		}
		if batch == nil {
			return nil
		}
		return s.markAsked(p.ID, *batch, t.ID, p.At)
	})
}

// setSent notes when the thread was sent to which session, or that it waits to be.
func (s *Store) setSent(artifact, thread string, at *int64, to *string) error {
	_, err := s.db.Exec("UPDATE artifact_threads SET sent_at = ?, sent_to = ? WHERE artifact_id = ? AND id = ?", at, to, artifact, thread)
	return err
}

// resolveThread marks a thread as done, or opens it so that it waits to be sent again.
func (s *Store) resolveThread(p struct {
	inThread
	Resolved bool  `json:"resolved"`
	At       int64 `json:"at"`
}) (*thread, error) {
	return s.changeThread(p.inThread, func(*artifact, *thread) (err error) {
		if p.Resolved {
			_, err = s.db.Exec("UPDATE artifact_threads SET resolved_at = ?, changed_at = NULL, changed_by = NULL WHERE artifact_id = ? AND id = ?", p.At, p.ID, p.Thread)
			return err
		}
		_, err = s.db.Exec(`UPDATE artifact_threads SET resolved_at = NULL, sent_at = NULL, sent_to = NULL, changed_at = NULL, changed_by = NULL, batch_id = NULL
			WHERE artifact_id = ? AND id = ?`, p.ID, p.Thread)
		return err
	})
}

func (s *Store) deleteThread(p inThread) (any, error) {
	return nil, s.together(func() error {
		if _, err := s.findLive(p.reach); err != nil {
			return err
		}
		if _, err := s.commentThread(p.ID, p.Thread); err != nil {
			return err
		}
		return s.removeThread(p.ID, p.Thread)
	})
}

func (s *Store) removeThread(artifact, thread string) error {
	_, err := s.db.Exec("DELETE FROM artifact_threads WHERE artifact_id = ? AND id = ?", artifact, thread)
	return err
}

// numbered names one comment of a thread.
type numbered struct {
	inThread
	N int64 `json:"commentN"`
}

func (t *thread) comment(n int64) *comment {
	for i := range t.Comments {
		if t.Comments[i].N == n {
			return &t.Comments[i]
		}
	}
	return nil
}

// deleteComment takes back a comment the user has not sent yet, and the thread with its last one.
func (s *Store) deleteComment(p numbered) (left *thread, err error) {
	err = s.together(func() error {
		if _, err := s.findLive(p.reach); err != nil {
			return err
		}
		t, err := s.commentThread(p.ID, p.Thread)
		if err != nil {
			return err
		}
		c := t.comment(p.N)
		if c == nil {
			return fail("not_found", "artifacts.noComment", map[string]any{"thread": t.ID, "comment": p.N}, "%s has no comment %d", t.ID, p.N)
		}
		if !c.waits() {
			return fail("conflict", "artifacts.commentCannotDelete", nil, "Comment %d in %s cannot be deleted individually", p.N, t.ID)
		}
		if _, err := s.db.Exec("DELETE FROM artifact_comments WHERE artifact_id = ? AND thread_id = ? AND n = ?", p.ID, t.ID, p.N); err != nil {
			return err
		}
		if len(t.Comments) == 1 {
			return s.removeThread(p.ID, t.ID)
		}
		if err := s.sentAsBefore(p.ID, t, p.N); err != nil {
			return err
		}
		left, err = s.commentThread(p.ID, t.ID)
		return err
	})
	return left, err
}

// sentAsBefore makes a thread count as sent again once nothing in it waits but the comment taken
// out: since the user last sent it, or else since a session last wrote in it.
func (s *Store) sentAsBefore(artifact string, t *thread, out int64) error {
	var agents *comment
	for i := range t.Comments {
		c := &t.Comments[i]
		switch {
		case c.N == out:
		case c.waits():
			return nil
		case c.Author.Session != nil:
			agents = c
		}
	}
	var at *int64
	var to *string
	if err := s.db.Each(`SELECT sent_at, sent_to FROM artifact_comments WHERE artifact_id = ? AND thread_id = ? AND session_id IS NULL AND sent_at IS NOT NULL
		ORDER BY sent_at DESC, n DESC LIMIT 1`, func(v []any) error {
		at, to = sqlite.IntOrNil(v[0]), sqlite.TextOrNil(v[1])
		return nil
	}, artifact, t.ID); err != nil {
		return err
	}
	if at == nil && agents != nil {
		at, to = &agents.CreatedAt, agents.Author.Session
	}
	if at == nil {
		return nil
	}
	return s.setSent(artifact, t.ID, at, to)
}

// editComment changes a comment the user has not sent yet.
func (s *Store) editComment(p struct {
	numbered
	Body string `json:"body"`
}) (*thread, error) {
	return s.changeThread(p.inThread, func(_ *artifact, t *thread) error {
		c := t.comment(p.N)
		if c == nil {
			return fail("not_found", "", nil, "%s has no comment %d", t.ID, p.N)
		}
		if !c.waits() {
			return fail("conflict", "", nil, "Comment %d in %s cannot be edited", p.N, t.ID)
		}
		_, err := s.db.Exec("UPDATE artifact_comments SET body = ? WHERE artifact_id = ? AND thread_id = ? AND n = ?", p.Body, p.ID, t.ID, p.N)
		return err
	})
}

// sending is threads on their way to a session.
type sending struct {
	Session string   `json:"sessionId"`
	Threads []string `json:"threadIds"`
	// Sent are the comments that went along, for the threads it lists; of another every one went.
	Sent []sentThread `json:"sentComments"`
	At   int64        `json:"at"`
}

type sentThread struct {
	Thread   string `json:"threadId"`
	Comments []struct {
		N int64 `json:"n"`
		// CreatedAt tells the comment from a later one that took its number.
		CreatedAt *int64 `json:"createdAt"`
	} `json:"comments"`
}

// markSent notes that the user's comments of a thread went to the session, with the batch they belong
// to if there is one. It tells whether none is left that waits.
func (s *Store) markSent(artifact, thread string, p *sending, batch *string) (all bool, err error) {
	const mark = `UPDATE artifact_comments SET sent_at = ?, sent_to = ?, sent_batch_id = COALESCE(?, sent_batch_id)
		WHERE artifact_id = ? AND thread_id = ? AND session_id IS NULL AND sent_at IS NULL`
	var scope *sentThread
	for i := range p.Sent {
		if p.Sent[i].Thread == thread {
			scope = &p.Sent[i]
		}
	}
	if scope == nil {
		_, err := s.db.Exec(mark, p.At, p.Session, batch, artifact, thread)
		return true, err
	}
	for _, c := range scope.Comments {
		if _, err := s.db.Exec(mark+" AND n = ? AND created_at = COALESCE(?, created_at)", p.At, p.Session, batch, artifact, thread, c.N, c.CreatedAt); err != nil {
			return false, err
		}
	}
	waits, err := s.waits(artifact, thread)
	return !waits, err
}

// waits tells whether the thread has a comment the user has not sent.
func (s *Store) waits(artifact, thread string) (bool, error) {
	return s.exists("SELECT 1 FROM artifact_comments WHERE artifact_id = ? AND thread_id = ? AND session_id IS NULL AND sent_at IS NULL LIMIT 1", artifact, thread)
}

// markThreadsSent notes that the user sent the threads to a session.
func (s *Store) markThreadsSent(p struct {
	reach
	sending
}) (any, error) {
	return nil, s.together(func() error {
		if _, err := s.findLive(p.anywhere()); err != nil {
			return err
		}
		for _, id := range p.Threads {
			if _, err := s.commentThread(p.ID, id); err != nil {
				return err
			}
			all, err := s.markSent(p.ID, id, &p.sending, nil)
			if err != nil {
				return err
			}
			at, to := &p.At, &p.Session
			if !all {
				at, to = nil, nil
			}
			if err := s.setSent(p.ID, id, at, to); err != nil {
				return err
			}
		}
		return nil
	})
}

// reanchorThreads puts anchors found again in a later version in place of the old ones.
func (s *Store) reanchorThreads(p struct {
	reach
	Anchors []struct {
		Thread string   `json:"threadId"`
		Anchor js.Value `json:"anchor"`
	} `json:"anchors"`
}) (any, error) {
	return nil, s.together(func() error {
		if _, err := s.find(p.anywhere()); err != nil {
			return err
		}
		for _, a := range p.Anchors {
			if _, err := s.db.Exec("UPDATE artifact_threads SET anchor = ? WHERE artifact_id = ? AND id = ?", string(a.Anchor), p.ID, a.Thread); err != nil {
				return err
			}
		}
		return nil
	})
}
