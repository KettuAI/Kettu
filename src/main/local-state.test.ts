import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ WebContentsView: class {} }))

import { addItems } from './local-state'

function storageOf(items: Record<string, string>) {
  const kept = new Map(Object.entries(items))
  return {
    kept,
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
  }
}

describe('addItems', () => {
  it('adds what is missing and keeps what is newer', () => {
    const storage = storageOf({ 'draft:a': 'newer', empty: '' })
    addItems(
      [
        ['draft:a', 'older'],
        ['empty', 'older'],
        ['draft:b', 'kept \u2028 "quoted" \ud83e\udd8a'],
      ],
      storage,
    )
    expect(Object.fromEntries(storage.kept)).toEqual({
      'draft:a': 'newer',
      empty: '',
      'draft:b': 'kept \u2028 "quoted" \ud83e\udd8a',
    })
  })

  it('reads the same once written into the page', () => {
    // Sent as source, so it may use nothing outside itself.
    const sent = new Function(`return (${addItems})`)() as typeof addItems
    const storage = storageOf({})
    sent([['view', '{}']], storage)
    expect(storage.kept.get('view')).toBe('{}')
  })
})
