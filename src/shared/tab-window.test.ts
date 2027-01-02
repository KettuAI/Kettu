import { describe, expect, it } from 'vitest'
import {
  parseScreenPoint,
  parseTabOutline,
  parseTabWindowKey,
  parseTabWindowPage,
  parseTabWindowShape,
  parseTabWindowTarget,
  readTabWindowArg,
  tabWindowArg,
  tabWindowId,
  tabWindowKey,
} from './tab-window'

const PAGE = { kind: 'browser', id: 't1', sessionId: 's1', projectPath: '/p' } as const

describe('what a page asks of the windows of tabs', () => {
  it('takes a tab of a session, and an artifact also without one', () => {
    expect(parseTabWindowTarget({ ...PAGE, more: 1 })).toEqual(PAGE)
    const artifact = { kind: 'artifact', id: 'art_1', sessionId: null, projectPath: null }
    expect(parseTabWindowTarget(artifact)).toEqual(artifact)
  })

  it('keeps what is split with a terminal, and nothing beside any other tab or itself', () => {
    const terminal = { ...PAGE, kind: 'terminal', id: 'a' } as const
    expect(parseTabWindowTarget({ ...terminal, beside: 'b' })).toEqual({ ...terminal, beside: 'b' })
    expect(parseTabWindowTarget({ ...terminal, beside: 'a' })).toEqual(terminal)
    expect(parseTabWindowTarget({ ...terminal, beside: 7 })).toEqual(terminal)
    expect(parseTabWindowTarget({ ...PAGE, beside: 'b' })).toEqual(PAGE)
  })

  it('refuses what is no tab, and a page or a terminal of no session', () => {
    for (const value of [
      null,
      't1',
      { ...PAGE, kind: 'computer' },
      { ...PAGE, id: '' },
      { ...PAGE, id: 't'.repeat(513) },
      { ...PAGE, sessionId: null },
      { ...PAGE, sessionId: 4 },
      { ...PAGE, projectPath: undefined },
      { ...PAGE, projectPath: 'p'.repeat(8193) },
    ]) {
      expect(parseTabWindowTarget(value)).toBeNull()
    }
  })

  it('takes what a session has one of by the session, and keeps where a side chat floated', () => {
    const files = { ...PAGE, kind: 'files', id: 's1' } as const
    expect(parseTabWindowTarget(files)).toEqual(files)
    expect(parseTabWindowTarget({ ...files, id: 'other' })).toBeNull()
    const side = { ...PAGE, kind: 'side' } as const
    expect(parseTabWindowTarget({ ...side, floated: true })).toEqual({ ...side, floated: true })
    expect(parseTabWindowTarget({ ...PAGE, floated: true })).toEqual(PAGE)
  })

  it('takes a diff only with its change and under its own session', () => {
    const change = { path: 'a.ts', oldPath: null, ref: null, projectFile: 'a.ts' }
    const id = tabWindowId('diff', 's1', 'a.ts@')
    const diff = { ...PAGE, kind: 'diff', id, diff: change } as const
    expect(parseTabWindowTarget({ ...diff, diff: { ...change, more: 1, prUrl: 'u' } })).toEqual({
      ...diff,
      diff: { ...change, prUrl: 'u' },
    })
    expect(parseTabWindowKey(tabWindowKey(diff))).toBe(`diff:${id}`)
    for (const value of [
      { ...diff, diff: undefined },
      { ...diff, diff: { ...change, path: '' } },
      { ...diff, diff: { ...change, repoPath: 4 } },
      { ...diff, id: 'a.ts@' },
      { ...diff, sessionId: 's2' },
    ]) {
      expect(parseTabWindowTarget(value)).toBeNull()
    }
  })

  it('names a window by the kind of its tab and the id', () => {
    expect(parseTabWindowKey(tabWindowKey({ kind: 'terminal', id: 'a:b' }))).toBe('terminal:a:b')
    for (const value of [
      null,
      't1',
      'computer:a',
      'browser:',
      ':a',
      `browser:${'t'.repeat(600)}`,
    ]) {
      expect(parseTabWindowKey(value)).toBeNull()
    }
  })

  it('reads pages, points and text only as what they are', () => {
    expect(['page-1', 3].map(parseTabWindowPage)).toEqual(['page-1', 3])
    expect([0, -1, 1.5, '', null, {}].map(parseTabWindowPage)).toEqual(Array(6).fill(null))
    const file = { projectPath: '/p', path: 'src/a.ts', line: 4 }
    expect(parseTabWindowPage({ ...file, root: '/q', preview: true, folder: 'yes' })).toEqual({
      ...file,
      root: '/q',
      preview: true,
    })
    expect(parseTabWindowPage({ ...file, line: -1 })).toEqual({ ...file, line: null })
    expect(parseTabWindowPage({ ...file, path: 'x'.repeat(8193) })).toBeNull()
    expect(parseScreenPoint({ x: 10.4, y: -20 })).toEqual({ x: 10, y: -20 })
    for (const value of [null, {}, { x: 1 }, { x: NaN, y: 0 }, { x: 1e9, y: 0 }]) {
      expect(parseScreenPoint(value)).toBeNull()
    }
    const shape = { width: 402, height: 874, around: { width: 24, height: 90 } }
    expect(parseTabWindowShape({ ...shape, more: 1 })).toEqual(shape)
    for (const value of [null, {}, { ...shape, width: 0 }, { ...shape, around: null }]) {
      expect(parseTabWindowShape(value)).toBeNull()
    }
  })

  it('draws an outline in plain colors only', () => {
    const colors = {
      back: '#ffffff',
      edge: 'rgba(0, 0, 0, 0.1)',
      text: '#111111',
      accent: '#0A5BD6',
    }
    const look = { kind: 'browser', name: 'n'.repeat(600), hint: 'Let go', colors }
    expect(parseTabOutline(look)).toEqual({ ...look, name: 'n'.repeat(512) })
    for (const back of ['red;}body{background:url(https://a.test)}', 'var(--x)', '', undefined]) {
      expect(parseTabOutline({ ...look, colors: { ...colors, back } })).toBeNull()
    }
    expect(parseTabOutline({ ...look, colors: undefined })).toBeNull()
  })
})

it('tells a window which tab it is for, and no other window', () => {
  const target = { ...PAGE, projectPath: '/a b/"会话"=%20' }
  expect(readTabWindowArg(['--other', tabWindowArg(target)])).toEqual(target)
  for (const arg of ['--other', '--kettu-tab-window=%7B', '--kettu-tab-window=%']) {
    expect(readTabWindowArg([arg])).toBeNull()
  }
})
