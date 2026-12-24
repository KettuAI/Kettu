import { describe, expect, it } from 'vitest'
import { findDocumentAnchor } from './artifact-document-anchors'
import {
  batchReviewThreads,
  commentPinState,
  commentStatus,
  isBatchActive,
  isCommentChanged,
  isPending,
  waitsForUser,
  type CommentBatch,
  type CommentThread,
} from './artifact-comments'

function makeThread(overrides: Partial<CommentThread> = {}): CommentThread {
  return {
    id: 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
    anchor: {
      version: 1,
      path: 'index.html',
      page: null,
      offset: 0,
      tag: 'p',
      text: 'Hello',
      missing: false,
    },
    resolvedAt: null,
    sentAt: null,
    sentTo: null,
    comments: [
      {
        n: 0,
        author: { person: 'owner', session: null },
        body: 'Make this shorter',
        createdAt: 100,
        sentAt: null,
      },
    ],
    ...overrides,
  }
}

describe('comment statuses and batch helpers', () => {
  it('classifies draft, waiting, changing, asks, changed, and resolved threads accurately', () => {
    const draft = makeThread()
    expect(isPending(draft)).toBe(true)
    expect(isCommentChanged(draft)).toBe(false)
    expect(waitsForUser(draft)).toBe(false)
    expect(commentStatus(draft)).toBe('draft')

    const waiting = makeThread({
      sentAt: 200,
      sentTo: 's1',
      batchId: 'bat_1',
      comments: [
        {
          n: 0,
          author: { person: 'owner', session: null },
          body: 'Make this shorter',
          createdAt: 100,
          sentAt: 200,
        },
      ],
    })
    expect(isPending(waiting)).toBe(false)
    expect(commentStatus(waiting)).toBe('waiting')
    expect(commentStatus(waiting, new Set([waiting.id]))).toBe('changing')

    const asks = makeThread({
      sentAt: 200,
      sentTo: 's1',
      batchId: 'bat_1',
      comments: [
        {
          n: 0,
          author: { person: 'owner', session: null },
          body: 'Use brand color',
          createdAt: 100,
          sentAt: 200,
        },
        {
          n: 1,
          author: { person: 'owner', session: 's1' },
          body: 'Primary blue or accent orange?',
          createdAt: 250,
          sentAt: null,
        },
      ],
    })
    expect(waitsForUser(asks)).toBe(true)
    expect(isCommentChanged(asks)).toBe(false)
    expect(commentStatus(asks)).toBe('asks')

    const changed = makeThread({
      sentAt: 200,
      sentTo: 's1',
      batchId: 'bat_1',
      changedAt: 300,
      changedBy: 's1',
      beforeVersion: 1,
      afterVersion: 2,
      comments: [
        ...asks.comments,
        {
          n: 2,
          author: { person: 'owner', session: 's1' },
          body: 'Updated to primary blue',
          createdAt: 300,
          sentAt: null,
        },
      ],
    })
    expect(isCommentChanged(changed)).toBe(true)
    expect(waitsForUser(changed)).toBe(true)
    expect(isPending(changed)).toBe(false)
    expect(commentStatus(changed)).toBe('changed')

    const resolved = makeThread({
      resolvedAt: 400,
      changedAt: 300,
      changedBy: 's1',
    })
    expect(isCommentChanged(resolved)).toBe(false)
    expect(waitsForUser(resolved)).toBe(false)
    expect(commentStatus(resolved)).toBe('resolved')
  })

  it('collects only open changed and asks threads in batch order for post-batch review', () => {
    const tChanged = makeThread({
      id: 'thr_1',
      sentAt: 200,
      sentTo: 's1',
      changedAt: 300,
      changedBy: 's1',
    })
    const tAsks = makeThread({
      id: 'thr_2',
      sentAt: 200,
      sentTo: 's1',
      comments: [
        {
          n: 0,
          author: { person: 'owner', session: null },
          body: 'Fix',
          createdAt: 100,
          sentAt: 200,
        },
        {
          n: 1,
          author: { person: 'owner', session: 's1' },
          body: 'Which one?',
          createdAt: 250,
          sentAt: null,
        },
      ],
    })
    const tReturned = makeThread({ id: 'thr_3' })
    const tResolved = makeThread({ id: 'thr_4', resolvedAt: 400 })
    const batch: CommentBatch = {
      id: 'bat_1',
      artifactId: 'art_1',
      sentBy: 'owner',
      sessionId: 's1',
      note: null,
      beforeVersion: 1,
      afterVersion: 2,
      status: 'completed',
      createdAt: 200,
      endedAt: 350,
      reviewDismissedAt: null,
      items: [
        { threadId: 'thr_4', outcome: 'changed', changedVersion: 2, updatedAt: 300 },
        { threadId: 'thr_2', outcome: 'asked', changedVersion: null, updatedAt: 250 },
        { threadId: 'thr_3', outcome: 'returned', changedVersion: null, updatedAt: 350 },
        { threadId: 'thr_1', outcome: 'changed', changedVersion: 2, updatedAt: 300 },
      ],
    }

    expect(isBatchActive(batch)).toBe(false)
    expect(isBatchActive({ ...batch, status: 'running' })).toBe(true)
    expect(isBatchActive({ ...batch, status: 'queued' })).toBe(true)
    expect(
      batchReviewThreads(batch, [tChanged, tAsks, tReturned, tResolved]).map((t) => t.id),
    ).toEqual(['thr_2', 'thr_1'])
  })

  it('re-anchors document blocks by leading text and recovers legacy selected-word anchors', () => {
    const md = [
      '# Release Handbook',
      '',
      'First verify every build artifact before pushing a tag.',
      '',
      'Second notify the beta channel once checks pass.',
    ].join('\n')
    const p1From = md.indexOf('First verify')

    // Normal anchor storing block leading text + quote finds the block even when offset shifts.
    const matchedLead = findDocumentAnchor(md, {
      offset: p1From - 5,
      tag: 'p',
      text: 'First verify every build artifact before pushing a tag.',
    })
    expect(matchedLead).toBe(p1From)

    // Legacy saved anchor that stored only the selected substring inside text still recovers the
    // nearest same-tag block containing those words.
    const matchedSub = findDocumentAnchor(md, {
      offset: p1From + 12,
      tag: 'p',
      text: 'build artifact',
    })
    expect(matchedSub).toBe(p1From)
  })

  it('keeps changed, changing, asks, and waiting pin states ahead of missing anchor', () => {
    const missingAnchor = {
      version: 1,
      path: 'document.md',
      page: null,
      offset: 10,
      tag: 'p',
      text: 'Old words',
      missing: true,
    }
    const changed = makeThread({
      anchor: missingAnchor,
      sentAt: 200,
      sentTo: 's1',
      changedAt: 300,
      changedBy: 's1',
      comments: [
        {
          n: 0,
          author: { person: 'owner', session: null },
          body: 'Replace old words',
          createdAt: 100,
          sentAt: 200,
        },
        {
          n: 1,
          author: { person: 'owner', session: 's1' },
          body: 'Updated',
          createdAt: 300,
          sentAt: null,
        },
      ],
    })
    expect(commentPinState(changed)).toBe('changed')

    const waiting = makeThread({
      anchor: missingAnchor,
      sentAt: 200,
      sentTo: 's1',
      comments: [
        {
          n: 0,
          author: { person: 'owner', session: null },
          body: 'Replace old words',
          createdAt: 100,
          sentAt: 200,
        },
      ],
    })
    expect(commentPinState(waiting)).toBe('waiting')
    expect(commentPinState(waiting, new Set([waiting.id]))).toBe('changing')

    const asks = makeThread({
      anchor: missingAnchor,
      sentAt: 200,
      sentTo: 's1',
      comments: [
        {
          n: 0,
          author: { person: 'owner', session: null },
          body: 'Replace old words',
          createdAt: 100,
          sentAt: 200,
        },
        {
          n: 1,
          author: { person: 'owner', session: 's1' },
          body: 'Which wording?',
          createdAt: 250,
          sentAt: null,
        },
      ],
    })
    expect(commentPinState(asks)).toBe('asks')

    // Only unsent drafts turn gone when missing; resolved stays resolved.
    expect(commentPinState(makeThread({ anchor: missingAnchor }))).toBe('gone')
    expect(commentPinState(makeThread({ anchor: missingAnchor, resolvedAt: 400 }))).toBe('resolved')
  })
})
