import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const TIMEOUT = Object.assign(new Error('No answer in time'), { code: 'timeout' })

let stored: Map<string, string>
let arrived: Set<string>
let asked: string[]

/** The modules as a start of the app loads them, over what is stored. */
async function openApp() {
  vi.resetModules()
  const [send, drafts] = await Promise.all([import('./draft-send'), import('./drafts')])
  const taken = (prompt: string) => ({
    prompt,
    held: [],
    artifacts: [],
    browserAnnotations: [],
    delegateTarget: null,
    pending: drafts.readPendingSend('s1'),
  })
  return { ...send, ...drafts, taken }
}

/** A send of `prompt` that timed out, back in its draft. */
async function timedOutSend(prompt: string) {
  const app = await openApp()
  const made = app.draftSend('s1', 's1', app.taken(prompt), ['opus'])
  app.writeDraft('s1', prompt)
  app.keepDraftSend('s1', 'other', made, TIMEOUT)
  return { app, requestId: made.pending.requestId }
}

beforeEach(() => {
  vi.useFakeTimers()
  stored = new Map()
  arrived = new Set()
  asked = []
  vi.stubGlobal('localStorage', {
    get length() {
      return stored.size
    },
    key: (index: number) => [...stored.keys()][index] ?? null,
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  })
  vi.stubGlobal('window', {
    addEventListener: () => {},
    removeEventListener: () => {},
    kettu: {
      agents: {
        request: async (method: string, params: { requestId: string }) => {
          expect(method).toBe('sessions.checkSend')
          asked.push(params.requestId)
          return { sent: arrived.has(params.requestId) }
        },
      },
      hosts: {
        request: async (_hostId: string, method: string, params: { requestId: string }) => {
          expect(method).toBe('sessions.checkSend')
          asked.push(params.requestId)
          return { sent: arrived.has(params.requestId) }
        },
      },
    },
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('a draft whose send timed out', () => {
  it('is cleared once the host has the message, if it was not touched', async () => {
    const { app, requestId } = await timedOutSend('Ship it')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(asked).toEqual([requestId])
    expect(app.readDraft('s1')).toBe('Ship it')

    arrived.add(requestId)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(app.readDraft('s1')).toBe('')
    expect(app.readPendingSend('s1')).toBeNull()
    // Sent on purpose after that, the same words are a message of their own.
    expect(app.draftSend('s1', 's1', app.taken('Ship it'), ['opus']).pending.requestId).not.toBe(
      requestId,
    )
  })

  it('is cleared too for a message that went elsewhere, whose retry kept its id', async () => {
    const app = await openApp()
    const { sendOnce } = await import('@renderer/lib/send-once')
    const ids: string[] = []
    const send = (prompt: string) =>
      sendOnce({
        place: 'bot-handoff',
        hostId: 'other',
        scope: 'bot-1',
        sent: prompt,
        send: (requestId) => {
          ids.push(requestId)
          return Promise.reject(TIMEOUT)
        },
        onArrived: () => app.clearArrived('s1', app.taken(prompt)),
      }).catch(() => app.writeDraft('s1', prompt))
    await send('@dev Ship it')
    await send('@dev Ship it')
    expect(ids[1]).toBe(ids[0])
    arrived.add(ids[0]!)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(app.readDraft('s1')).toBe('')

    await send('@dev Ship it')
    expect(ids[2]).not.toBe(ids[0])
    app.writeDraft('s1', '@dev Ship it, then rest')
    arrived.add(ids[2]!)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(app.readDraft('s1')).toBe('@dev Ship it, then rest')
  })

  it('keeps every character of one the user changed, in the draft or still in its box', async () => {
    const { app, requestId } = await timedOutSend('Ship it')
    app.writeDraft('s1', 'Ship it, then rest')
    arrived.add(requestId)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(app.readDraft('s1')).toBe('Ship it, then rest')
    expect(app.readPendingSend('s1')).toBeNull()

    const second = await timedOutSend('Ship it')
    second.app.showsDraft('s1', () => 'Ship it now')
    arrived.add(second.requestId)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(second.app.readDraft('s1')).toBe('Ship it')
  })

  it('is sent again under its id after a restart, and under a new one when anything changed', async () => {
    const { requestId } = await timedOutSend('Ship it')
    const app = await openApp()
    const idOf = (prompt: string, options: unknown) =>
      app.draftSend('s1', 's1', app.taken(prompt), options)
    expect(idOf('Ship it', ['opus'])).toMatchObject({ again: true, pending: { requestId } })
    for (const made of [idOf('Ship it!', ['opus']), idOf('Ship it', ['sonnet'])]) {
      expect(made.again).toBe(false)
      expect(made.pending.requestId).not.toBe(requestId)
    }

    arrived.add(requestId)
    app.watchDraftSend('s1', 'other')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(app.readDraft('s1')).toBe('')
  })

  it('is another message once one of the thread was edited in it, until that is put back', async () => {
    const { app, requestId } = await timedOutSend('Ship it')
    const send = (prompt: string) => app.draftSend('s1', 's1', app.taken(prompt), ['opus'])

    // The message had arrived, and is edited from the thread: it goes above what the draft held.
    app.setSendAside('s1', false)
    app.writeDraft('s1', 'Ship it\n\nShip it')
    for (const prompt of ['Ship it\n\nShip it', 'Ship it now', 'Ship it']) {
      const made = send(prompt)
      expect(made.again).toBe(false)
      expect(made.pending.requestId).not.toBe(requestId)
    }

    // An edit from an earlier message meanwhile keeps the first draft for Put back.
    app.setSendAside('s1', true)
    app.writeDraft('s1', 'Ship it')
    app.bringSendBack('s1', 'other')
    expect(send('Ship it')).toMatchObject({ again: true, pending: { requestId } })
  })

  it('keeps no id for a message the host refused', async () => {
    const app = await openApp()
    const made = app.draftSend('s1', 's1', app.taken('Ship it'), ['opus'])
    app.writeDraft('s1', 'Ship it')
    app.keepDraftSend(
      's1',
      'other',
      made,
      Object.assign(new Error('No'), { code: 'invalid_params' }),
    )
    expect(app.readPendingSend('s1')).toBeNull()
    expect(asked).toEqual([])
  })

  it('stops polling a local host after bounded checks, marks unconfirmed while keeping requestId for safe retry, and lets the user dismiss (#11278)', async () => {
    const app = await openApp()
    const made = app.draftSend('s1', 's1', app.taken('Ship locally'), ['opus'])
    app.writeDraft('s1', 'Ship locally')
    app.keepDraftSend('s1', null, made, TIMEOUT)

    // Bounded local checks finish well under a minute instead of polling for half an hour.
    await vi.advanceTimersByTimeAsync(25_000)
    expect(asked.length).toBeLessThanOrEqual(5)
    expect(asked.length).toBeGreaterThanOrEqual(2)
    expect(app.readDraft('s1')).toBe('Ship locally')
    expect(app.readPendingSend('s1')).toMatchObject({
      requestId: made.pending.requestId,
      unsure: true,
      unconfirmed: true,
    })

    // Retrying the same draft still reuses the original requestId so the host cannot duplicate it.
    const retried = app.draftSend('s1', 's1', app.taken('Ship locally'), ['opus'])
    expect(retried.again).toBe(true)
    expect(retried.pending.requestId).toBe(made.pending.requestId)

    // Reloading does not restart endless polling for an already unconfirmed send.
    const countAfterGiveUp = asked.length
    const reloaded = await openApp()
    reloaded.watchDraftSend('s1', null)
    await vi.advanceTimersByTimeAsync(25_000)
    expect(asked.length).toBe(countAfterGiveUp)
    expect(reloaded.readPendingSend('s1')).toMatchObject({
      requestId: made.pending.requestId,
      unconfirmed: true,
    })

    // Dismissing clears the stuck pending state while keeping the user's draft text intact.
    reloaded.dismissPendingSend('s1')
    expect(reloaded.readPendingSend('s1')).toBeNull()
    expect(reloaded.readDraft('s1')).toBe('Ship locally')
  })
})

describe('session card drafts (#11326)', () => {
  it('persists non-secret question, plan, and form drafts across remounts and isolates by session and request', async () => {
    const app = await openApp()
    app.writeCardDraft(
      's1',
      'req-q1',
      {
        kind: 'question',
        step: 1,
        review: false,
        drafts: [
          { choices: [0], text: '' },
          { choices: [], text: 'Use PostgreSQL' },
        ],
      },
      new Set(),
    )
    app.writeCardDraft('s1', 'req-plan', {
      kind: 'plan',
      chosen: 'exit-plan-auto',
      note: 'Add migration rollback',
    })
    app.writeCardDraft('s2', 'req-q1', {
      kind: 'question',
      step: 0,
      review: false,
      drafts: [{ choices: [2], text: 'Other session' }],
    })
    app.flushDraft('s1')
    app.flushDraft('s2')

    // Card drafts do not turn on the composer's drafted-session badge.
    expect(app.draftedIds().has('s1')).toBe(false)
    expect(app.draftedSessions()).toEqual([])

    // Reloading from localStorage restores each session and request independently.
    const reloaded = await openApp()
    expect(reloaded.readCardDraft('s1', 'req-q1')).toEqual({
      kind: 'question',
      step: 1,
      review: false,
      drafts: [
        { choices: [0], text: '' },
        { choices: [], text: 'Use PostgreSQL' },
      ],
    })
    expect(reloaded.readCardDraft('s1', 'req-plan')).toEqual({
      kind: 'plan',
      chosen: 'exit-plan-auto',
      note: 'Add migration rollback',
    })
    expect(reloaded.readCardDraft('s2', 'req-q1')).toEqual({
      kind: 'question',
      step: 0,
      review: false,
      drafts: [{ choices: [2], text: 'Other session' }],
    })
    expect(reloaded.readCardDraft('s1', 'req-other')).toBeNull()
  })

  it('keeps secret question answers in memory only and never writes them to localStorage', async () => {
    const app = await openApp()
    app.writeCardDraft(
      's1',
      'req-secret',
      {
        kind: 'question',
        step: 0,
        review: false,
        drafts: [
          { choices: [1], text: 'public-choice' },
          { choices: [], text: 'my-secret-token' },
        ],
      },
      new Set([1]),
    )
    app.flushDraft('s1')

    expect(stored.get('draft:s1') ?? '').not.toContain('my-secret-token')
    expect(app.readCardDraft('s1', 'req-secret', new Set([1]))).toEqual({
      kind: 'question',
      step: 0,
      review: false,
      drafts: [
        { choices: [1], text: 'public-choice' },
        { choices: [], text: 'my-secret-token' },
      ],
    })

    // Clearing the request clears both stored and in-memory secret text.
    app.clearCardDraft('s1', 'req-secret')
    expect(app.readCardDraft('s1', 'req-secret', new Set([1]))).toBeNull()
  })

  it('preserves card drafts when sending a composer message and cleans them on answer, withdraw, or session delete', async () => {
    const app = await openApp()
    app.writeDraft('s1', 'composer text')
    app.writeCardDraft('s1', 'req-1', { kind: 'option', winner: 'allow_once' })
    app.writeCardDraft('s1', 'req-2', {
      kind: 'form',
      values: { env: 'staging' },
    })

    // Sending a composer message clears composer text without wiping pending card drafts.
    app.clearDraft('s1')
    expect(app.readDraft('s1')).toBe('')
    expect(app.readCardDraft('s1', 'req-1')).toEqual({ kind: 'option', winner: 'allow_once' })
    expect(app.readCardDraft('s1', 'req-2')).toEqual({ kind: 'form', values: { env: 'staging' } })

    // Pruning drops withdrawn/answered requests while keeping still-pending ones.
    app.pruneCardDrafts('s1', new Set(['req-2']))
    expect(app.readCardDraft('s1', 'req-1')).toBeNull()
    expect(app.readCardDraft('s1', 'req-2')).toEqual({ kind: 'form', values: { env: 'staging' } })

    // Deleting the session clears both composer and card drafts and removes the storage entry.
    app.clearSessionDrafts('s1')
    expect(app.readCardDraft('s1', 'req-2')).toBeNull()
    expect(stored.has('draft:s1')).toBe(false)
  })

  it('allocates a fresh requestId when carried reply-card values change after a timed-out send', async () => {
    const app = await openApp()
    const [{ rememberCard }, { finalizeComposerMessage }] = await Promise.all([
      import('@renderer/stores/reply-cards'),
      import('./expand-prompt'),
    ])

    rememberCard('form-1', {
      values: { count: 2 },
      unsent: { sessionId: 's1', title: 'Sizing', values: 'Count 2' },
    })

    const firstMsg = finalizeComposerMessage('s1', 'Ship it', 'Ship it', [])
    expect(firstMsg.carriedCards).toEqual([{ title: 'Sizing', values: 'Count 2' }])
    const firstSend = app.draftSend('s1', 's1', app.taken('Ship it'), [
      'opus',
      null,
      'en',
      firstMsg.carriedCards,
    ])
    firstMsg.restoreCards()
    app.writeDraft('s1', 'Ship it')
    app.keepDraftSend('s1', 'other', firstSend, TIMEOUT)

    // Retrying unchanged reuses the same requestId.
    const unchangedRetryMsg = finalizeComposerMessage('s1', 'Ship it', 'Ship it', [])
    const unchangedRetry = app.draftSend('s1', 's1', app.taken('Ship it'), [
      'opus',
      null,
      'en',
      unchangedRetryMsg.carriedCards,
    ])
    expect(unchangedRetry.again).toBe(true)
    expect(unchangedRetry.pending.requestId).toBe(firstSend.pending.requestId)
    unchangedRetryMsg.restoreCards()
    app.writeDraft('s1', 'Ship it')
    app.keepDraftSend('s1', 'other', unchangedRetry, TIMEOUT)

    // Editing the card value before retrying the same draft text produces a new requestId.
    rememberCard('form-1', {
      values: { count: 4 },
      unsent: { sessionId: 's1', title: 'Sizing', values: 'Count 4' },
    })
    const editedRetryMsg = finalizeComposerMessage('s1', 'Ship it', 'Ship it', [])
    expect(editedRetryMsg.carriedCards).toEqual([{ title: 'Sizing', values: 'Count 4' }])
    const editedRetry = app.draftSend('s1', 's1', app.taken('Ship it'), [
      'opus',
      null,
      'en',
      editedRetryMsg.carriedCards,
    ])
    expect(editedRetry.again).toBe(false)
    expect(editedRetry.pending.requestId).not.toBe(firstSend.pending.requestId)
  })
})
