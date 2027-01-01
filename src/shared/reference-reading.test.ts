import { describe, expect, it } from 'vitest'
import { ReadingMemory, freshReading, reduceReading, threadExpanded } from './reference-reading'

describe('reduceReading', () => {
  it('keeps the view, the files open and the folds', () => {
    let state = freshReading('s')
    state = reduceReading(state, { type: 'view', view: 'files' })
    state = reduceReading(state, { type: 'toggle', path: 'a.ts' })
    state = reduceReading(state, { type: 'expand', id: 't1', open: false })
    expect(state.view).toBe('files')
    expect([...state.openPaths]).toEqual(['a.ts'])
    expect(state.picked).toEqual({ kind: 'file', path: 'a.ts' })
    expect(threadExpanded(state.expanded, { id: 't1', resolved: false })).toBe(false)
    expect(threadExpanded(state.expanded, { id: 't2', resolved: true })).toBe(false)
    expect(threadExpanded(state.expanded, { id: 't3', resolved: false })).toBe(true)
  })

  it('shows the files for a jump and unfolds its thread', () => {
    let state = reduceReading(freshReading('s'), { type: 'expand', id: 't1', open: false })
    state = reduceReading(state, {
      type: 'jump',
      path: 'a.ts',
      threadId: 't1',
      seq: 7,
      view: 'files',
    })
    expect(state.view).toBe('files')
    expect(state.jump).toEqual({ path: 'a.ts', threadId: 't1', seq: 7 })
    expect(state.expanded.get('t1')).toBe(true)
    // Another jump's end leaves this one.
    expect(reduceReading(state, { type: 'end', seq: 6, missed: null })).toBe(state)
    state = reduceReading(state, { type: 'show', seq: 7, to: { kind: 'file', path: 'a.ts' } })
    expect(state.openPaths.has('a.ts')).toBe(true)
  })

  it('gives up a jump when a view is picked by hand', () => {
    let state = reduceReading(freshReading('s'), {
      type: 'jump',
      path: 'a.ts',
      threadId: null,
      seq: 1,
      view: 'files',
    })
    state = reduceReading(state, { type: 'view', view: 'conversation' })
    expect(state.view).toBe('conversation')
    expect(state.jump).toBeNull()
    expect(reduceReading(state, { type: 'view', view: 'conversation' })).toBe(state)
  })

  it('opens the file chosen in the split layout when the list shows', () => {
    let state = reduceReading(freshReading('s'), {
      type: 'pick',
      picked: { kind: 'file', path: 'b.ts' },
      inSplit: true,
    })
    state = reduceReading(state, { type: 'listShown' })
    expect(state.openPaths.has('b.ts')).toBe(true)
    expect(state.pickedInSplit).toBe(false)
  })
})

describe('ReadingMemory', () => {
  it('gives back the same reading for the same tab and account', () => {
    const memory = new ReadingMemory(4)
    const first = memory.read('k', 'h', 'me')
    memory.dispatch('k', { type: 'view', view: 'checks' })
    const again = memory.read('k', 'h', 'me')
    expect(again.state.view).toBe('checks')
    expect(again.anchor).toBe(first.anchor)
    expect(again.scroll).toBe(first.scroll)
  })

  it('keeps the reading while the account is unknown, and starts over for another one', () => {
    const memory = new ReadingMemory(4)
    memory.read('k', 'h', 'me')
    memory.dispatch('k', { type: 'view', view: 'files' })
    expect(memory.read('k', 'h', null).state.view).toBe('files')
    const other = memory.read('k', 'h', 'someone')
    expect(other.state.view).toBeNull()
    expect(other.account).toBe('someone')
  })

  it('takes a reading begun with the account unknown as the first account known', () => {
    const memory = new ReadingMemory(4)
    memory.read('k', 'h', null)
    memory.dispatch('k', { type: 'view', view: 'files' })
    const known = memory.read('k', 'h', 'me')
    expect(known.state.view).toBe('files')
    expect(known.account).toBe('me')
  })

  it('starts over on another host', () => {
    const memory = new ReadingMemory(4)
    memory.read('k', 'h1', 'me')
    memory.dispatch('k', { type: 'view', view: 'files' })
    expect(memory.read('k', 'h2', 'me').state.view).toBeNull()
  })

  it('gives every fresh reading a scope of its own', () => {
    const memory = new ReadingMemory(4)
    const first = memory.read('k', 'h', 'me').state.scope
    memory.drop('k')
    expect(memory.read('k', 'h', 'me').state.scope).not.toBe(first)
  })

  it('evicts the reading used longest ago, never one shown', () => {
    const memory = new ReadingMemory(2)
    memory.read('a', null, null)
    const stop = memory.subscribe('a', () => {})
    memory.read('b', null, null)
    memory.read('c', null, null)
    expect(memory.peek('a')).toBeDefined()
    expect(memory.peek('b')).toBeUndefined()
    expect(memory.peek('c')).toBeDefined()
    stop()
    memory.read('d', null, null)
    expect(memory.peek('a')).toBeUndefined()
    expect(memory.size).toBe(2)
  })

  it('tells those who show a reading of its changes, and only of real ones', () => {
    const memory = new ReadingMemory(4)
    memory.read('k', null, null)
    let calls = 0
    const stop = memory.subscribe('k', () => calls++)
    memory.dispatch('k', { type: 'view', view: 'files' })
    memory.dispatch('k', { type: 'view', view: 'files' })
    expect(calls).toBe(1)
    stop()
    memory.dispatch('k', { type: 'view', view: 'checks' })
    expect(calls).toBe(1)
  })

  it('forgets readings of another account unless shown, and drops a closed tab at once', () => {
    const memory = new ReadingMemory(8)
    memory.read('a', 'h', 'old')
    memory.read('b', 'h', 'old')
    memory.read('c', 'other', 'old')
    const stop = memory.subscribe('b', () => {})
    memory.forget((_, entry) => entry.hostId === 'h' && entry.account !== 'new')
    expect(memory.peek('a')).toBeUndefined()
    expect(memory.peek('b')).toBeDefined()
    expect(memory.peek('c')).toBeDefined()
    memory.drop('b')
    expect(memory.peek('b')).toBeUndefined()
    stop()
  })
})
