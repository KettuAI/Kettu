import { describe, expect, it } from 'vitest'
import {
  createDrafts,
  DRAFT_MS,
  DRAFT_STALE_MS,
  DRAFTS_CHARS,
  DRAFTS_MAX,
  type DraftRow,
  type DraftStorage,
} from './artifact-drafts'

/** The disk, which outlives the windows, and the windows open on it. */
function disk() {
  const rows = new Map<string, DraftRow>()
  const drafts = new Map<string, unknown>()
  const open = new Set<string>()
  const clock = { now: 1_000_000 }
  const storage: DraftStorage = {
    rows: async () => [...rows.values()],
    put: async (row, draft) => {
      rows.set(row.key, row)
      drafts.set(row.key, structuredClone(draft))
    },
    remove: async (keys) => {
      for (const key of keys) {
        rows.delete(key)
        drafts.delete(key)
      }
    },
    move: async (key, row) => {
      const draft = drafts.get(key)
      if (draft === undefined) return null
      rows.delete(key)
      drafts.delete(key)
      rows.set(row.key, row)
      drafts.set(row.key, draft)
      return draft
    },
    mark: async (keys, staleAt) => {
      for (const row of rows.values()) {
        if (!keys.includes(row.key)) continue
        if (staleAt === null) delete row.staleAt
        else row.staleAt = staleAt
      }
    },
  }
  const window = (client: string, live = async (): Promise<ReadonlySet<string>> => open) => {
    open.add(client)
    return {
      ...createDrafts({ client, storage, live, now: () => clock.now }),
      close: () => open.delete(client),
    }
  }
  return { rows, clock, window }
}

describe('changes that did not save, kept on disk', () => {
  it('come back in the next window, the newest text of each, once', async () => {
    const { rows, window } = disk()
    const first = window('one')
    await first.keep('a', 'document', 'small')
    await first.keep('a', 'document', 'large '.repeat(50_000))
    await first.keep('a', 'params:f', { values: 1 })
    await first.keep('b', 'sheet', 'other')
    first.close()

    const second = window('two')
    expect(await second.claim('a', [])).toEqual([
      { slot: 'document', draft: 'large '.repeat(50_000) },
      { slot: 'params:f', draft: { values: 1 } },
    ])
    // It is still on disk, now the second window's.
    expect(await second.claim('a', [])).toEqual([])
    second.close()
    const third = window('three')
    expect(await third.claim('a', [])).toHaveLength(2)
    await third.drop('a', 'document')
    await third.drop('a', 'params:f')
    expect([...rows.values()].map((row) => row.id)).toEqual(['b'])
  })

  it('stay with a window that is open, whatever the others save or discard', async () => {
    const { window } = disk()
    const one = window('one')
    const two = window('two')
    await one.keep('a', 'sheet', 'mine')
    await two.keep('a', 'sheet', 'theirs')
    expect(await two.claim('a', [])).toEqual([])
    await two.drop('a', 'sheet')
    one.close()
    expect(await two.claim('a', [])).toEqual([{ slot: 'sheet', draft: 'mine' }])
  })

  it('leave one waiting while the window holds another of its own', async () => {
    const { clock, window } = disk()
    for (const client of ['old', 'new']) {
      const gone = window(client)
      await gone.keep('a', 'document', client)
      gone.close()
      clock.now += 1
    }
    const now = window('now')
    expect(await now.claim('a', ['document'])).toEqual([])
    expect(await now.claim('a', [])).toEqual([{ slot: 'document', draft: 'new' }])
    expect(await now.claim('a', ['document'])).toEqual([])
    await now.drop('a', 'document')
    expect(await now.claim('a', [])).toEqual([{ slot: 'document', draft: 'old' }])
  })

  it('have a limit in number and size once their window is gone, never the newest', async () => {
    const { rows, clock, window } = disk()
    const one = window('one')
    for (let i = 0; i <= DRAFTS_MAX; i++) {
      clock.now += 1
      await one.keep(`a${i}`, 'document', 'x')
    }
    // Its window is open: none goes.
    expect(rows.size).toBe(DRAFTS_MAX + 1)
    one.close()
    const two = window('two')
    await two.prune()
    expect(rows.size).toBe(DRAFTS_MAX)
    expect([...rows.values()].some((row) => row.id === 'a0')).toBe(false)

    clock.now += 1
    const three = window('three')
    await three.keep('huge', 'document', 'x')
    three.close()
    // Counted by its row, so that the test makes no text that long.
    for (const row of rows.values()) if (row.id === 'huge') row.size = DRAFTS_CHARS + 1
    await two.prune()
    expect([...rows.values()].map((row) => row.id)).toEqual(['huge'])
  })

  /** A draft a closed window left at the clock's time, and a window to prune it. */
  async function left() {
    const on = disk()
    const gone = on.window('gone')
    await gone.keep('a', 'document', 'x')
    gone.close()
    return { ...on, now: on.window('now') }
  }

  it('go when they are too old, the newest too', async () => {
    const { rows, clock, now } = await left()
    clock.now += DRAFT_MS
    await now.prune()
    clock.now += DRAFT_STALE_MS
    await now.prune()
    expect(rows.size).toBe(1)
    clock.now += DRAFT_STALE_MS
    await now.prune()
    expect(rows.size).toBe(0)
  })

  it('stay however old while a window has them open', async () => {
    const { rows, clock, window, now } = await left()
    const other = window('other')
    await other.keep('b', 'document', 'x')
    expect(await now.claim('a', [])).toHaveLength(1)
    for (let i = 0; i < 3; i++) {
      clock.now += DRAFT_MS
      await now.prune()
    }
    expect([...rows.values()].map((row) => row.id).sort()).toEqual(['a', 'b'])
  })

  it('stay when the clock was ahead for a while, or went back', async () => {
    const { rows, clock, now } = await left()
    const right = clock.now
    clock.now = right + 100 * DRAFT_MS
    await now.prune()
    // Set right again, whether or not it was looked at then.
    clock.now = right + 1
    await now.prune()
    clock.now = right + 100 * DRAFT_MS + DRAFT_STALE_MS
    await now.prune()
    clock.now = right + DRAFT_MS + 1
    await now.prune()
    clock.now = 0
    await now.prune()
    expect(rows.size).toBe(1)
  })

  it('stay when it cannot be told which windows are open', async () => {
    for (const live of [
      async () => new Set<string>(),
      () => Promise.reject(new Error('no locks')),
    ]) {
      const { rows, clock, window } = await left()
      const blind = window('blind', live)
      for (let i = 0; i < 3; i++) {
        clock.now += DRAFT_MS
        await blind.prune().catch(() => {})
      }
      expect(rows.size).toBe(1)
    }
  })

  it('start their wait again in the window that takes them', async () => {
    const { rows, clock, window, now } = await left()
    clock.now += DRAFT_MS + 1
    await now.prune()
    await now.claim('a', [])
    now.close()
    clock.now += DRAFT_STALE_MS
    await window('next').prune()
    expect(rows.size).toBe(1)
  })
})
