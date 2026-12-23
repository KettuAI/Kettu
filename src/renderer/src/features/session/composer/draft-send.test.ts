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
})
