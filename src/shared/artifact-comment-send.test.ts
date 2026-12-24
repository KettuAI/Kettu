import { describe, expect, it } from 'vitest'
import {
  OWNER,
  snapshotSentComments,
  type CommentAnchor,
  type CommentThread,
  type SentThreadScope,
} from './artifact-comments'
import {
  CommentSendError,
  createCommentSendCoordinator,
  type CommentSendArtifact,
} from './artifact-comment-send'

const ANCHOR: CommentAnchor = {
  version: 1,
  path: 'index.html',
  page: null,
  offset: 12,
  tag: 'p',
  text: 'Heading',
  missing: false,
}

const ARTIFACT: CommentSendArtifact = {
  id: 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
  title: 'Spec',
  version: 1,
  project: '/repo',
}

const T1 = 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
const T2 = 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D4'

function makeThread(
  id: string,
  comments: CommentThread['comments'],
  overrides: Partial<CommentThread> = {},
): CommentThread {
  return {
    id,
    anchor: ANCHOR,
    comments,
    resolvedAt: null,
    sentAt: null,
    sentTo: null,
    ...overrides,
  }
}

describe('snapshotSentComments', () => {
  it('captures only unsent user comments with stable indices and timestamps', () => {
    const t1 = makeThread(T1, [
      { n: 0, author: { person: OWNER, session: null }, createdAt: 100, sentAt: 105, body: 'Old' },
      { n: 1, author: { person: OWNER, session: 's1' }, createdAt: 110, sentAt: null, body: 'Bot' },
      { n: 2, author: { person: OWNER, session: null }, createdAt: 120, sentAt: null, body: 'New' },
    ])
    const t2 = makeThread(
      T2,
      [
        {
          n: 0,
          author: { person: OWNER, session: null },
          createdAt: 90,
          sentAt: 95,
          body: 'Reopened',
        },
      ],
      { sentAt: null, sentTo: null },
    )

    expect(snapshotSentComments([t1, t1, t2])).toEqual([
      { threadId: T1, comments: [{ n: 2, createdAt: 120 }] },
      { threadId: T2, comments: [] },
    ])
  })

  it('returns undefined for legacy hosts that omit per-comment n indices', () => {
    const legacy = makeThread(T1, [
      {
        n: undefined as unknown as number,
        author: { person: OWNER, session: null },
        createdAt: 100,
        sentAt: null,
        body: 'Legacy',
      },
    ])
    expect(snapshotSentComments([legacy])).toBeUndefined()
  })
})

describe('createCommentSendCoordinator', () => {
  it('skips sessions.queue on retry when Phase 1 already succeeded and only markSent failed', async () => {
    const queued: { target: string; text: string; requestId: string }[] = []
    const marked: {
      id: string
      threadIds: string[]
      sessionId: string
      sentComments?: SentThreadScope[]
    }[] = []
    let failMarkSent = 2
    let seq = 0

    const coordinator = createCommentSendCoordinator({
      createOpId: () => `op-${++seq}`,
      formatPrompt: (_artifact, threads) =>
        threads.map((th) => th.comments.map((c) => c.body).join('\n')).join('\n---\n'),
      sendToSession: async (_project, target, text, requestId) => {
        queued.push({ target, text, requestId })
        return 'sent'
      },
      markSent: async (params) => {
        marked.push(params)
        if (failMarkSent > 0) {
          failMarkSent -= 1
          throw Object.assign(new Error('writeback failed'), { code: 'timeout' })
        }
      },
    })

    const threadA = makeThread(T1, [
      { n: 0, author: { person: OWNER, session: null }, createdAt: 100, sentAt: null, body: 'A' },
    ])

    let err1: unknown
    try {
      await coordinator.send(ARTIFACT, [threadA], 's1')
    } catch (reason) {
      err1 = reason
    }
    expect(err1).toBeInstanceOf(CommentSendError)
    const sendErr1 = err1 as CommentSendError
    expect(sendErr1.phase).toBe('markSent')
    expect(sendErr1.code).toBe('timeout')
    expect(sendErr1.operation.enqueued).toBe('sent')
    expect(queued).toHaveLength(1)
    expect(marked).toHaveLength(1)
    expect(coordinator.pendingSyncCount()).toBe(1)

    // Even if user appends reply B and picks another target before retrying, retry only reconciles
    // the original enqueued snapshot A against the original target session without re-enqueueing.
    const threadWithB = makeThread(T1, [
      ...threadA.comments,
      { n: 1, author: { person: OWNER, session: null }, createdAt: 200, sentAt: null, body: 'B' },
    ])

    let err2: unknown
    try {
      await coordinator.retry(sendErr1.operation, {
        nextTarget: 's2',
        artifact: ARTIFACT,
        threads: [threadWithB],
      })
    } catch (reason) {
      err2 = reason
    }
    expect(err2).toBeInstanceOf(CommentSendError)
    expect(queued).toHaveLength(1)
    expect(marked).toHaveLength(2)

    const outcome = await coordinator.retry((err2 as CommentSendError).operation, {
      nextTarget: 's2',
      artifact: ARTIFACT,
      threads: [threadWithB],
    })
    expect(outcome).toBe('sent')
    expect(queued).toHaveLength(1)
    expect(marked).toHaveLength(3)
    expect(marked[2]).toEqual({
      id: ARTIFACT.id,
      threadIds: [T1],
      sessionId: 's1',
      sentComments: [{ threadId: T1, comments: [{ n: 0, createdAt: 100 }] }],
    })
    expect(coordinator.pendingSyncCount()).toBe(0)
  })

  it('reconciles a fresh send() call without re-enqueueing when the exact snapshot still awaits markSent', async () => {
    const queued: string[] = []
    const marked: string[][] = []
    let failFirstMark = true

    const coordinator = createCommentSendCoordinator({
      createOpId: () => 'op-fixed',
      formatPrompt: (_artifact, threads) => threads.map((t) => t.id).join(','),
      sendToSession: async (_project, _target, _text, requestId) => {
        queued.push(requestId)
        return 'sent'
      },
      markSent: async (params) => {
        marked.push(params.threadIds)
        if (failFirstMark) {
          failFirstMark = false
          throw new Error('temporary db error')
        }
      },
    })

    const threadA = makeThread(T1, [
      { n: 0, author: { person: OWNER, session: null }, createdAt: 100, sentAt: null, body: 'A' },
    ])

    await expect(coordinator.send(ARTIFACT, [threadA], 's1')).rejects.toBeInstanceOf(
      CommentSendError,
    )
    expect(queued).toHaveLength(1)
    expect(marked).toHaveLength(1)

    // Calling send() again (e.g. after closing select mode or clicking Send from a toast) reconciles
    // markSent without invoking sessions.queue a second time.
    await expect(coordinator.send(ARTIFACT, [threadA], 's1')).resolves.toBe('sent')
    expect(queued).toHaveLength(1)
    expect(marked).toHaveLength(2)
    expect(coordinator.pendingSyncCount()).toBe(0)

    // Once markSent succeeded, a later intentional resend runs Phase 1 again.
    const sentThreadA = makeThread(
      T1,
      [{ n: 0, author: { person: OWNER, session: null }, createdAt: 100, sentAt: 150, body: 'A' }],
      { sentAt: 150, sentTo: 's1' },
    )
    await expect(coordinator.send(ARTIFACT, [sentThreadA], 's1')).resolves.toBe('sent')
    expect(queued).toHaveLength(2)
  })

  it('reuses the same requestId and frozen snapshot when retrying a Phase 1 enqueue failure on the same target', async () => {
    const calls: { target: string; text: string; requestId: string }[] = []
    const marked: SentThreadScope[][] = []
    let failFirstQueue = true
    let seq = 0

    const coordinator = createCommentSendCoordinator({
      createOpId: () => `op-${++seq}`,
      formatPrompt: (_artifact, threads) =>
        threads.map((t) => t.comments.map((c) => c.body).join('+')).join(','),
      sendToSession: async (_project, target, text, requestId) => {
        calls.push({ target, text, requestId })
        if (failFirstQueue) {
          failFirstQueue = false
          throw new Error('confirm timed out')
        }
        return 'sent'
      },
      markSent: async (params) => {
        if (params.sentComments) marked.push(params.sentComments)
      },
    })

    const threadA = makeThread(T1, [
      { n: 0, author: { person: OWNER, session: null }, createdAt: 100, sentAt: null, body: 'A' },
    ])

    let err: unknown
    try {
      await coordinator.send(ARTIFACT, [threadA], 's1')
    } catch (reason) {
      err = reason
    }
    const sendErr = err as CommentSendError
    expect(sendErr.phase).toBe('enqueue')
    expect(sendErr.operation.enqueued).toBeNull()

    await expect(coordinator.retry(sendErr.operation, { nextTarget: 's1' })).resolves.toBe('sent')
    expect(calls).toEqual([
      { target: 's1', text: 'A', requestId: 'op-1' },
      { target: 's1', text: 'A', requestId: 'op-1' },
    ])
    expect(marked).toEqual([[{ threadId: T1, comments: [{ n: 0, createdAt: 100 }] }]])
  })

  it('creates a new requestId when the user switches target after a Phase 1 failure', async () => {
    const calls: { target: string; requestId: string }[] = []
    let seq = 0

    const coordinator = createCommentSendCoordinator({
      createOpId: () => `op-${++seq}`,
      formatPrompt: () => 'body',
      sendToSession: async (_project, target, _text, requestId) => {
        calls.push({ target, requestId })
        if (target === 's1') throw new Error('session unavailable')
        return 'sent'
      },
      markSent: async () => {},
    })

    const threadA = makeThread(T1, [
      { n: 0, author: { person: OWNER, session: null }, createdAt: 100, sentAt: null, body: 'A' },
    ])

    let err: unknown
    try {
      await coordinator.send(ARTIFACT, [threadA], 's1')
    } catch (reason) {
      err = reason
    }
    const sendErr = err as CommentSendError
    await expect(
      coordinator.retry(sendErr.operation, {
        nextTarget: 's2',
        artifact: ARTIFACT,
        threads: [threadA],
      }),
    ).resolves.toBe('sent')

    expect(calls).toEqual([
      { target: 's1', requestId: 'op-1' },
      { target: 's2', requestId: 'op-2' },
    ])
  })

  it('does not call markSent or retain pending sync when drafting into a new session', async () => {
    let markCalls = 0
    const coordinator = createCommentSendCoordinator({
      createOpId: () => 'op-draft',
      formatPrompt: () => 'draft text',
      sendToSession: async () => 'drafted',
      markSent: async () => {
        markCalls += 1
      },
    })
    const threadA = makeThread(T1, [
      { n: 0, author: { person: OWNER, session: null }, createdAt: 100, sentAt: null, body: 'A' },
    ])
    await expect(coordinator.send(ARTIFACT, [threadA], 'new')).resolves.toBe('drafted')
    expect(markCalls).toBe(0)
    expect(coordinator.pendingSyncCount()).toBe(0)
  })
})

describe('createCommentSendCoordinator with comment batches', () => {
  it('starts a comment batch before queueing, passes optional note, and rolls back on definite send failure', async () => {
    const events: string[] = []
    let failSend: Error | null = null
    const coordinator = createCommentSendCoordinator({
      createOpId: () => 'op-batch-1',
      createBatchId: () => 'bat_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
      supportsBatches: (_id, target) => target !== 'new',
      formatPrompt: (_artifact, threads, note) =>
        `${note ?? ''}|${threads.map((t) => t.id).join(',')}`,
      startBatch: async (params) => {
        events.push(`start:${params.batchId}:${params.note ?? ''}`)
        return { id: params.batchId ?? 'bat_fallback' }
      },
      stopBatch: async (params) => {
        events.push(`stop:${params.batchId}`)
      },
      sendToSession: async (_project, target, text, requestId) => {
        events.push(`send:${target}:${requestId}:${text}`)
        if (failSend) throw failSend
        return 'sent'
      },
      markSent: async () => {
        events.push('legacy-markSent')
      },
    })

    const t1 = makeThread(T1, [
      { n: 0, author: { person: OWNER, session: null }, createdAt: 100, sentAt: null, body: 'Fix' },
    ])

    // Definite send error rolls back started batch so zero comments are stuck waiting.
    failSend = Object.assign(new Error('Session not found'), { code: 'not_found' })
    await expect(coordinator.send(ARTIFACT, [t1], 's1', 'Keep it concise')).rejects.toBeInstanceOf(
      CommentSendError,
    )
    expect(events).toEqual([
      'start:bat_01J9Z3K4V5W6X7Y8Z9A0B1C2D3:Keep it concise',
      `send:s1:op-batch-1:Keep it concise|${T1}`,
      'stop:bat_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
    ])

    // Succeeds cleanly once send succeeds; never calls legacy markSent.
    events.length = 0
    failSend = null
    expect(await coordinator.send(ARTIFACT, [t1], 's1', 'Keep it concise')).toBe('sent')
    expect(events).toEqual([
      'start:bat_01J9Z3K4V5W6X7Y8Z9A0B1C2D3:Keep it concise',
      `send:s1:op-batch-1:Keep it concise|${T1}`,
    ])
  })

  it('reconciles a started batch when sessions.queue throws a mayHaveArrived transport error', async () => {
    const reconciled: { id: string; batchId: string; requestId?: string }[] = []
    const coordinator = createCommentSendCoordinator({
      createOpId: () => 'op-ambiguous',
      createBatchId: () => 'bat_01J9Z3K4V5W6X7Y8Z9A0B1C2D4',
      supportsBatches: () => true,
      formatPrompt: () => 'body',
      startBatch: async (params) => ({ id: params.batchId ?? 'bat_fallback' }),
      reconcileBatch: async (params) => {
        reconciled.push(params)
        return { status: 'stopped' }
      },
      sendToSession: async () => {
        throw Object.assign(new Error('Request timed out'), { code: 'timeout' })
      },
      markSent: async () => {},
    })

    const t1 = makeThread(T1, [
      { n: 0, author: { person: OWNER, session: null }, createdAt: 100, sentAt: null, body: 'Fix' },
    ])

    await expect(coordinator.send(ARTIFACT, [t1], 's1')).rejects.toBeInstanceOf(CommentSendError)
    expect(reconciled).toEqual([
      {
        id: ARTIFACT.id,
        batchId: 'bat_01J9Z3K4V5W6X7Y8Z9A0B1C2D4',
        requestId: 'op-ambiguous',
      },
    ])
  })
})
