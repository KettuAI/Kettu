package antigravity

import "github.com/kettuai/kettu/native/core/internal/agy"

// Antigravity inserts a model's step first and writes its usage into the same row when the model is
// done, so reading may go on only before the first step that still waits for its usage.

// The types of the steps that call a model.
const (
	plannerResponse = 15
	checkpoint      = 23
)

const (
	// stoppedAfterMs: model steps run one after another, so a step without usage has stopped, by an
	// error or by the user, once a later one is done. This is how long before the file's last write
	// the later one must have ended, in case the usage is written late.
	stoppedAfterMs = 10 * 60_000
	// maxReread is the most rows read again for a waiting step; with more after it, it has stopped.
	maxReread = 500
)

// mark is a place between two rows.
type mark struct {
	// index is that of the last row before it, and count how many rows with metadata came before.
	index, count int64
	// used is how many of those of this read gave usage.
	used int
}

// progress is how far the steps of a conversation count as read.
type progress struct {
	session   string
	writtenAt int64
	// at is after the last row passed.
	at mark
	// waiting is before each step that waits for its usage, oldest first.
	waiting []mark
}

// pass goes past the next row and tells whether it has usage of this session. A step without metadata
// is nil.
func (p *progress) pass(index, kind int64, step *agy.Step) bool {
	before := p.at
	p.at = mark{index, before.count + 1, before.used}
	for len(p.waiting) > 0 && p.at.count-p.waiting[0].count > maxReread {
		p.waiting = p.waiting[1:]
	}
	// A step copied from another conversation counts there.
	if step == nil || (step.Origin != "" && step.Origin != p.session) {
		return false
	}
	if step.Usage != nil && step.Usage.Counts() {
		p.at.used++
		if step.EndedAt(p.writtenAt) <= p.writtenAt-stoppedAfterMs {
			p.waiting = nil
		}
		return true
	}
	if kind == plannerResponse || kind == checkpoint {
		p.waiting = append(p.waiting, before)
	}
	return false
}

// resume is where the next read goes on.
func (p *progress) resume() mark {
	if len(p.waiting) > 0 {
		return p.waiting[0]
	}
	return p.at
}
