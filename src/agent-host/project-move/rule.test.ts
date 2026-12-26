import { describe, expect, it } from 'vitest'
import { moveJson, movePath, type PathMove } from './rule'

const posix: PathMove = { from: '/a/proj', to: '/b/new', platform: 'linux' }
const win: PathMove = { from: 'C:\\Code\\Proj', to: 'D:\\New', platform: 'win32' }

describe('movePath', () => {
  it('replaces the folder and what lies under it, by path segments', () => {
    expect(movePath('/a/proj', posix)).toBe('/b/new')
    expect(movePath('/a/proj/', posix)).toBe('/b/new')
    expect(movePath('/a/proj/src/x.ts', posix)).toBe('/b/new/src/x.ts')
    expect(movePath('file:///a/proj/with%20space', posix)).toBe('file:///b/new/with%20space')
  })

  it('leaves neighbours, parents, relative paths and text alone', () => {
    for (const value of [
      '/a/proj-2',
      '/a/proj-2/src',
      '/a/project',
      '/a',
      '/a/Proj',
      'proj/src',
      'see /a/proj/src',
      '/x/a/proj',
      'kettu-host:0123456789abcdef0123456789abcdef:/a/proj',
      '',
    ]) {
      expect(movePath(value, posix)).toBeNull()
    }
  })

  it('keeps what follows the folder as it was written when .. does not climb past the root', () => {
    expect(movePath('/a/proj/x//y/../z', posix)).toBe('/b/new/x//y/../z')
    expect(movePath('/a/proj/sub/../src/x.ts', posix)).toBe('/b/new/sub/../src/x.ts')
  })

  it('normalizes POSIX paths whose .. segments climb above the project root before re-entering', () => {
    expect(movePath('/a/proj/../proj/src/x.ts', posix)).toBe('/b/new/src/x.ts')
    expect(movePath('/a/proj/sub/../../proj/src/x.ts', posix)).toBe('/b/new/src/x.ts')
    expect(movePath('file:///a/proj/../proj/src/x.ts', posix)).toBe('file:///b/new/src/x.ts')
    expect(movePath('file:///a/proj/sub/../../proj/src/x.ts', posix)).toBe('file:///b/new/src/x.ts')
    expect(movePath('file:///a/proj/%2e%2e/proj/src/x.ts', posix)).toBe('file:///b/new/src/x.ts')
    expect(movePath('file:///a/proj/sub/%2E%2E/%2e%2e/proj/src/x.ts?line=1#L2', posix)).toBe(
      'file:///b/new/src/x.ts?line=1#L2',
    )
    expect(movePath('/a/proj/../other', posix)).toBeNull()
    expect(movePath('/a/proj/../other/src/x.ts', posix)).toBeNull()
    expect(movePath('file:///a/proj/%2e%2e/other/x.ts', posix)).toBeNull()
  })

  it('compares without case on Windows and takes either separator', () => {
    expect(movePath('c:\\code\\proj\\src', win)).toBe('D:\\New\\src')
    expect(movePath('C:/Code/Proj/src/a.ts', win)).toBe('D:/New/src/a.ts')
    expect(movePath('C:\\Code\\Proj-2', win)).toBeNull()
    expect(movePath('file:///C:/Code/Proj/a%20b', win)).toBe('file:///D:/New/a%20b')
  })
})

describe('moveJson', () => {
  it('moves values and keys, and keeps text, other computers and unknown fields', () => {
    const value = {
      '/a/proj': { on: true },
      '/a/proj-2': { on: false },
      projectPath: '/a/proj/packages/x',
      text: '/a/proj',
      list: ['/a/proj/a', 'b'],
      grants: [
        { hostId: null, path: '/a/proj' },
        { hostId: 'other', path: '/a/proj' },
      ],
      requests: [{ targetHostId: 'other', projectPath: '/a/proj' }],
      remoteStartedBy: { path: '/a/proj' },
      later: { added: 1 },
    }
    const moved = moveJson(value, posix)
    expect(moved).toEqual({
      '/b/new': { on: true },
      '/a/proj-2': { on: false },
      projectPath: '/b/new/packages/x',
      text: '/a/proj',
      list: ['/b/new/a', 'b'],
      grants: [
        { hostId: null, path: '/b/new' },
        { hostId: 'other', path: '/a/proj' },
      ],
      requests: [{ targetHostId: 'other', projectPath: '/a/proj' }],
      remoteStartedBy: { path: '/a/proj' },
      later: { added: 1 },
    })
    expect(value.projectPath).toBe('/a/proj/packages/x')
  })

  it('keeps what agents and people wrote, to the letter', () => {
    const value = {
      output: '/a/proj/src/a.ts is done, see https://example.com//x',
      role: { title: '/a/proj', instructions: '/a/proj/src holds https://example.com//x' },
      generatedTitle: '/a/proj',
      systemPromptAppend: '/a/proj',
      yaml: '/a/proj',
      answers: { question: '/a/proj', answer: '/a/proj/x' },
      comments: ['/a/proj/src looks fine'],
      somethingLater: '/a/proj/src\nhttps://example.com',
      '/a/proj\nas a key': 1,
    }
    expect(moveJson(value, posix)).toBe(value)
  })

  it('answers the same object when nothing moves', () => {
    const value = { projectPath: '/a/proj-2', nested: [{ path: '/c' }] }
    expect(moveJson(value, posix)).toBe(value)
  })

  it('moves a normalised Windows key to a normalised key', () => {
    expect(moveJson({ 'c:\\code\\proj': 1 }, win)).toEqual({ 'd:\\new': 1 })
  })

  it('lets the moved entry win over a leftover one at the new path', () => {
    expect(moveJson({ '/b/new': 'old', '/a/proj': 'moved' }, posix)).toEqual({ '/b/new': 'moved' })
  })
})
