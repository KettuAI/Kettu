import { describe, expect, it } from 'vitest'
import { moveClientPath, moveClientStorage, type ClientStorage } from './client-moves'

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
