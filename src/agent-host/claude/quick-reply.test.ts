import { describe, expect, it, vi } from 'vitest'
import type { UserContent } from '@shared/thread'
import type { PromptBlock, RequeuedMessage } from '../connection'
import {
  createForegroundSteerState,
  dispatchSteer,
  promoteQuickReply,
  settleTurnSteers,
  type QuickReplySession,
} from './quick-reply'
import type { Query } from './sdk'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeSession(cancelAsyncMessage?: (uuid: string) => Promise<boolean>) {
  const query = {
    cancelAsyncMessage,
    backgroundTasks: vi.fn(async () => {}),
  } as unknown as Query
  const session: QuickReplySession & { capabilities: Set<string> } = {
    query,
    input: {},
    process: null,
    stale: false,
    turn: {
      cancelled: false,
      texts: null,
      resultSettling: false,
      awaitingSteer: false,
      pendingSteers: new Set(),
    },
    quickReplies: new Map(),
    foregroundSteer: createForegroundSteerState(),
    capabilities: new Set(['quick_reply_v1']),
  }
  return session
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('promoteQuickReply unread-steer ordering and race handling (#13214)', () => {
  it('does not mark steer read or drop held state when cancelAsyncMessage returns false or throws', async () => {
    let cancelOutcome: 'false' | 'throw' | 'true' = 'false'
    const session = makeSession(async () => {
      if (cancelOutcome === 'throw') throw new Error('transport closed')
      return cancelOutcome === 'true'
    })
    const prompt: PromptBlock[] = [{ type: 'text', text: 'check failing lint' }]
    let readState: 'pending' | boolean = 'pending'
    let ref = ''

    dispatchSteer(
      session,
      prompt,
      {
        quickReply: true,
        onQuickReplySent: (uuid) => {
          ref = uuid
        },
        read: (promise) => {
          void promise.then((value) => {
            readState = value
          })
        },
      },
      () => 'qr-1',
    )

    const send = vi.fn(() => 'now-1')
    const requeue = vi.fn()

    // 1. cancelAsyncMessage returns false: stays unread and retryable.
    await expect(promoteQuickReply(() => false, session, ref, send, requeue)).resolves.toEqual({
      interrupted: false,
    })
    await flushMicrotasks()
    expect(readState).toBe('pending')
    expect(session.quickReplies.get(ref)?.promoting).toBe(false)
    expect(session.turn!.pendingSteers.has(ref)).toBe(true)
    expect(send).not.toHaveBeenCalled()
    expect(requeue).not.toHaveBeenCalled()

    // 2. cancelAsyncMessage throws: still stays unread and retryable.
    cancelOutcome = 'throw'
    await expect(promoteQuickReply(() => false, session, ref, send, requeue)).resolves.toEqual({
      interrupted: false,
    })
    await flushMicrotasks()
    expect(readState).toBe('pending')
    expect(session.quickReplies.get(ref)?.promoting).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(requeue).not.toHaveBeenCalled()

    // 3. Subsequent retry succeeds once cancelAsyncMessage returns true.
    cancelOutcome = 'true'
    await expect(promoteQuickReply(() => false, session, ref, send, requeue)).resolves.toEqual({
      interrupted: true,
      ref: 'now-1',
    })
    await flushMicrotasks()
    expect(readState).toBe(true)
    expect(session.quickReplies.has(ref)).toBe(false)
    expect(session.turn!.pendingSteers.has(ref)).toBe(false)
    expect(session.turn!.pendingSteers.has('now-1')).toBe(true)
    expect(send).toHaveBeenCalledWith(prompt, 'now')
    expect(requeue).not.toHaveBeenCalled()
  })

  it.each(['idle', 'finished', 'cancelled'])('requeues across turns (%s)', async (state) => {
    const cancelGate = deferred<boolean>()
    const session = makeSession(() => cancelGate.promise)
    const prompt: PromptBlock[] = [{ type: 'text', text: 'do not drop me' }]
    const requeueContent: UserContent[] = [
      { type: 'text', text: 'do not drop me' },
      { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: 'abc123' } },
    ]
    let readState: 'pending' | boolean = 'pending'

    dispatchSteer(
      session,
      prompt,
      {
        quickReply: true,
        requeueContent,
        read: (promise) => {
          void promise.then((value) => {
            readState = value
          })
        },
      },
      () => 'qr-race',
    )

    const send = vi.fn(() => 'now-unused')
    const requeued: RequeuedMessage[] = []
    const promoting = promoteQuickReply(
      () => false,
      session,
      'qr-race',
      send,
      (item) => requeued.push(item),
    )

    // Turn settles while cancelAsyncMessage is in flight: must NOT prematurely mark read.
    const endedTurn = session.turn!
    endedTurn.cancelled = state === 'cancelled'
    session.turn = null
    settleTurnSteers(session, endedTurn)
    const nextRead = vi.fn()
    if (state !== 'idle') {
      session.turn = makeSession().turn!
      const read = (p: Promise<boolean>) => void p.then(nextRead)
      dispatchSteer(session, [], { quickReply: true, read }, () => 'qr-race')
    }
    const next = session.quickReplies.get('qr-race')
    await flushMicrotasks()
    expect(readState).toBe('pending')

    // Now cancelAsyncMessage reports cancellation succeeded: message must resolve unread & requeue.
    cancelGate.resolve(true)
    await expect(promoting).resolves.toEqual({ interrupted: false })
    await flushMicrotasks()

    expect(readState).toBe(false)
    expect(nextRead).not.toHaveBeenCalled()
    expect(session.quickReplies.get('qr-race')).toBe(next)
    if (session.turn) expect(session.turn.pendingSteers).toEqual(new Set(['qr-race']))
    expect(send).not.toHaveBeenCalled()
    expect(requeued).toEqual([{ text: 'do not drop me', content: requeueContent }])
  })

  it('requeues plain-text and image prompts when resultSettling flips canSteer false before cancel resolves', async () => {
    const cancelGate = deferred<boolean>()
    const session = makeSession(() => cancelGate.promise)
    const prompt: PromptBlock[] = [
      { type: 'text', text: 'look at screenshot' },
      { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    ]
    let readState: 'pending' | boolean = 'pending'

    dispatchSteer(
      session,
      prompt,
      {
        quickReply: true,
        read: (promise) => {
          void promise.then((value) => {
            readState = value
          })
        },
      },
      () => 'qr-settling',
    )

    const send = vi.fn(() => 'now-unused')
    const requeued: RequeuedMessage[] = []
    const promoting = promoteQuickReply(
      () => false,
      session,
      'qr-settling',
      send,
      (item) => requeued.push(item),
    )

    // Turn enters resultSettling so canSteer becomes false.
    session.turn!.resultSettling = true
    cancelGate.resolve(true)
    await expect(promoting).resolves.toEqual({ interrupted: false })
    await flushMicrotasks()

    expect(readState).toBe(false)
    expect(session.turn!.pendingSteers.has('qr-settling')).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(requeued).toEqual([
      {
        text: 'look at screenshot',
        images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
      },
    ])
  })

  it('resolves read as true without requeueing if turn settled normally and cancelAsyncMessage returned false', async () => {
    const cancelGate = deferred<boolean>()
    const session = makeSession(() => cancelGate.promise)
    let readState: 'pending' | boolean = 'pending'

    dispatchSteer(
      session,
      [{ type: 'text', text: 'already consumed before idle' }],
      {
        quickReply: true,
        read: (promise) => {
          void promise.then((value) => {
            readState = value
          })
        },
      },
      () => 'qr-consumed',
    )

    const send = vi.fn(() => 'now-unused')
    const requeue = vi.fn()
    const promoting = promoteQuickReply(() => false, session, 'qr-consumed', send, requeue)

    const endedTurn = session.turn!
    session.turn = null
    settleTurnSteers(session, endedTurn)
    await flushMicrotasks()
    expect(readState).toBe('pending')

    cancelGate.resolve(false)
    await expect(promoting).resolves.toEqual({ interrupted: false })
    await flushMicrotasks()

    expect(readState).toBe(true)
    expect(send).not.toHaveBeenCalled()
    expect(requeue).not.toHaveBeenCalled()
  })

  it('requeues and marks unread if send throws after cancelAsyncMessage succeeded', async () => {
    const session = makeSession(async () => true)
    let readState: 'pending' | boolean = 'pending'
    dispatchSteer(
      session,
      [{ type: 'text', text: 'keep me safe' }],
      {
        quickReply: true,
        read: (promise) => {
          void promise.then((value) => {
            readState = value
          })
        },
      },
      () => 'qr-send-fail',
    )

    const requeued: RequeuedMessage[] = []
    await expect(
      promoteQuickReply(
        () => false,
        session,
        'qr-send-fail',
        () => {
          throw new Error('stdin closed')
        },
        (item) => requeued.push(item),
      ),
    ).rejects.toThrow('stdin closed')
    await flushMicrotasks()

    expect(readState).toBe(false)
    expect(session.quickReplies.has('qr-send-fail')).toBe(false)
    expect(requeued).toEqual(['keep me safe'])
  })

  it('escalates with priority next + foreground backgrounding when a movable foreground call is running', async () => {
    const session = makeSession(async () => true)
    session.foregroundSteer.calls.set('tu-1', 'Bash')
    let readState: 'pending' | boolean = 'pending'

    dispatchSteer(
      session,
      [{ type: 'text', text: 'status update' }],
      {
        quickReply: true,
        read: (promise) => {
          void promise.then((value) => {
            readState = value
          })
        },
      },
      () => 'qr-fg',
    )

    const send = vi.fn(() => 'fg-next-1')
    const requeue = vi.fn()
    await expect(promoteQuickReply(() => false, session, 'qr-fg', send, requeue)).resolves.toEqual({
      interrupted: true,
      ref: 'fg-next-1',
    })
    await flushMicrotasks()

    expect(readState).toBe(true)
    expect(send).toHaveBeenCalledWith([{ type: 'text', text: 'status update' }], 'next')
    expect(session.foregroundSteer.moving.get('fg-next-1')).toBe(false)
    expect(session.turn!.pendingSteers.has('fg-next-1')).toBe(true)
    expect(requeue).not.toHaveBeenCalled()
  })
})
