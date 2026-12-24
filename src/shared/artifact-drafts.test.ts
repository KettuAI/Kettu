import { describe, expect, it } from 'vitest'
import {
  createDrafts,
  DRAFT_MS,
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
  }
  const window = (client: string) => {
    open.add(client)
    return {
      ...createDrafts({ client, storage, live: async () => open, now: () => clock.now }),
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

  it('have a limit in number, size and age, and never lose the newest to it', async () => {
    const { rows, clock, window } = disk()
    const one = window('one')
    for (let i = 0; i <= DRAFTS_MAX; i++) {
      clock.now += 1
      await one.keep(`a${i}`, 'document', 'x')
    }
    expect(rows.size).toBe(DRAFTS_MAX)
    expect([...rows.values()].some((row) => row.id === 'a0')).toBe(false)

    clock.now += 1
    await one.keep('huge', 'document', 'x')
    // Counted by its row, so that the test makes no text that long.
    for (const row of rows.values()) if (row.id === 'huge') row.size = DRAFTS_CHARS + 1
    await one.prune()
    expect([...rows.values()].map((row) => row.id)).toEqual(['huge'])

    clock.now += DRAFT_MS + 1
    await one.keep('later', 'document', 'x')
    expect([...rows.values()].map((row) => row.id)).toEqual(['later'])
  })
})
