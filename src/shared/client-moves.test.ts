import { describe, expect, it } from 'vitest'
import {
  moveClientPath,
  moveClientStorage,
  takeMoves,
  type ClientStorage,
  type KeptMoves,
} from './client-moves'

const HOST = `kettu-host:${'ab'.repeat(16)}:`

function memory(entries: Record<string, string>, limit = Infinity): ClientStorage {
  const map = new Map(Object.entries(entries))
  return {
    get length() {
      return map.size
    },
    key: (index) => [...map.keys()][index] ?? null,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      if (value.length > limit) throw new Error('full')
      map.set(key, value)
    },
    removeItem: (key) => void map.delete(key),
  }
}

function read(storage: ClientStorage): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i < storage.length; i++) out[storage.key(i)!] = storage.getItem(storage.key(i)!)!
  return out
}

describe('a client path after a project got another folder', () => {
  const move = { from: '/a/proj', to: '/b/new' }

  it.each([
    ['/a/proj', '/b/new'],
    ['/a/proj/src', '/b/new/src'],
    ['new:project:/a/proj', 'new:project:/b/new'],
    ['draft:new:project:/a/proj', 'draft:new:project:/b/new'],
    ['/a/proj-2', null],
    ['/x/a/proj', null],
    ['see /a/proj', null],
    [`${HOST}/a/proj`, null],
  ])('%s becomes %s', (text, expected) => {
    expect(moveClientPath(text, move)).toBe(expected)
  })

  it('moves only the folder of the host it is on', () => {
    const remote = { from: `${HOST}/a/proj`, to: `${HOST}/b/new` }
    expect(moveClientPath(`new:project:${HOST}/a/proj/x`, remote)).toBe(
      `new:project:${HOST}/b/new/x`,
    )
    expect(moveClientPath('/a/proj', remote)).toBeNull()
    expect(moveClientPath(`kettu-host:${'cd'.repeat(16)}:/a/proj`, remote)).toBeNull()
  })

  it('compares Windows folders without case', () => {
    const windows = { from: 'C:\\Code\\Proj', to: 'D:\\New' }
    expect(moveClientPath('draft:new:project:c:/code/proj/x', windows)).toBe(
      'draft:new:project:D:\\New/x',
    )
    expect(moveClientPath('C:\\Code\\Proj-2', windows)).toBeNull()
  })
})

describe('client storage after a project got another folder', () => {
  const move = { from: '/a/proj', to: '/b/new' }

  it('moves keys and values, and leaves what was written and what hosts send again', () => {
    const storage = memory({
      'draft:new:project:/a/proj': JSON.stringify({ text: '/a/proj' }),
      'view:v1': JSON.stringify({ projectPath: '/a/proj', collapsed: { '/a/proj': true } }),
      'hosts.sessions:x': JSON.stringify([{ projectPath: '/a/proj' }]),
      other: 'not json /a/proj',
    })
    expect(moveClientStorage(storage, [move], undefined, true)).toBe(2)
    expect(moveClientStorage(storage, [move])).toBe(2)
    expect(read(storage)).toEqual({
      'draft:new:project:/b/new': JSON.stringify({ text: '/a/proj' }),
      'view:v1': JSON.stringify({ projectPath: '/b/new', collapsed: { '/b/new': true } }),
      'hosts.sessions:x': JSON.stringify([{ projectPath: '/a/proj' }]),
      other: 'not json /a/proj',
    })
    expect(moveClientStorage(storage, [move])).toBe(0)
  })

  it('keeps an entry that cannot be written', () => {
    const entries = { 'draft:new:project:/a/proj': JSON.stringify({ text: 'hi' }) }
    const storage = memory(entries)
    const full: ClientStorage = {
      ...storage,
      length: 1,
      setItem: (key, value) => {
        if (key.includes('/b/new')) throw new Error('full')
        storage.setItem(key, value)
      },
    }
    moveClientStorage(full, [move])
    expect(read(storage)).toEqual(entries)
  })
})

describe('a client that takes the moves of a host', () => {
  // P leaves `app`, then D takes it.
  const P = { id: '1', from: '/w/app', to: '/w/app-old' }
  const D = { id: '2', from: '/w/app-new', to: '/w/app' }
  const NONE: KeptMoves = { seen: [], pending: [] }

  /** What a start and the lists after it do; the next start makes what waits. */
  function start(storage: ClientStorage, kept: KeptMoves, moves: (typeof P)[]): KeptMoves {
    moveClientStorage(storage, kept.pending)
    const now = { ...kept, pending: [] }
    const next = takeMoves(storage, now, moves) ?? now
    moveClientStorage(storage, next.pending)
    return { ...next, pending: [] }
  }

  it('makes each once, however often it starts', () => {
    const storage = memory({ 'draft:/w/app': '"P"', 'draft:/w/app-new': '"D"' })
    let kept = start(storage, NONE, [P])
    kept = start(storage, kept, [P, D])
    const right = { 'draft:/w/app-old': '"P"', 'draft:/w/app': '"D"' }
    for (let n = 0; n < 3; n++) {
      expect(read(storage)).toEqual(right)
      kept = start(storage, kept, [P, D])
    }
    // What D keeps by the folder from now on stays its own.
    storage.setItem('view:/w/app', '"D"')
    start(storage, kept, [P, D])
    expect(read(storage)).toEqual({ ...right, 'view:/w/app': '"D"' })
  })

  it('brings all along after it was away for both', () => {
    const storage = memory({ 'draft:/w/app': '"P"', 'draft:/w/app-new': '"D"' })
    const kept = start(storage, NONE, [P, D])
    expect(read(storage)).toEqual({ 'draft:/w/app-old': '"P"', 'draft:/w/app': '"D"' })
    start(storage, kept, [P, D])
    expect(read(storage)).toEqual({ 'draft:/w/app-old': '"P"', 'draft:/w/app': '"D"' })
  })

  it('keeps a move that only matters after one that still waits', () => {
    const storage = memory({ 'draft:/w/app': '"P"' })
    const waits = takeMoves(storage, NONE, [P])!
    const again = { id: '3', from: '/w/app-old', to: '/w/older' }
    const next = takeMoves(storage, waits, [P, again])!
    moveClientStorage(storage, next.pending)
    expect(read(storage)).toEqual({ 'draft:/w/older': '"P"' })
  })

  it('remembers a move that concerns nothing here without waiting for a start', () => {
    expect(takeMoves(memory({}), NONE, [P])).toEqual({ seen: ['1'], pending: [] })
    expect(takeMoves(memory({}), { seen: ['1'], pending: [] }, [P])).toBeNull()
  })
})
