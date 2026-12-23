import { expect, it } from 'vitest'
import { movedAnswers } from './answers'

const move = { from: '/w/old', to: '/w/new', platform: 'linux' } as const
const mcp = (folders: unknown, version = 3) =>
  movedAnswers('project-mcp.json', { version, folders }, move)
const hooks = (folders: unknown, version = 2) =>
  movedAnswers('project-hooks.json', { version, folders }, move)

it('takes no server that was allowed to the new folder, only the refused ones', () => {
  expect(
    mcp({
      '/w/old': {
        all: true,
        servers: { a: true, b: false },
        earlier: { c: true, d: false },
        named: { use: ['e'], skip: ['f'] },
      },
      '/w/old/packages/x': { all: true, servers: { a: true } },
      '/w/old-2': { all: true, servers: {} },
    }),
  ).toEqual({
    version: 3,
    folders: {
      '/w/new': { servers: { b: false }, earlier: { d: false }, named: { use: [], skip: ['f'] } },
      '/w/old-2': { all: true, servers: {} },
    },
  })
})

it("keeps the new folder's own answers over the ones that come", () => {
  expect(
    mcp({
      '/w/old': { servers: { a: false, b: false } },
      '/w/new': { servers: { a: true } },
    }),
  ).toEqual({ version: 3, folders: { '/w/new': { servers: { a: true, b: false } } } })
  expect(
    hooks({
      '/w/new': { codex: { decision: 'use', digest: '2' } },
      '/w/old': {
        codex: { decision: 'skip', digest: '1' },
        pi: { decision: 'skip', digest: '3' },
        'claude-code': { decision: 'all' },
        opencode: { decision: 'use', digest: '4' },
      },
    }),
  ).toEqual({
    version: 2,
    folders: {
      '/w/new': {
        codex: { decision: 'use', digest: '2' },
        pi: { decision: 'skip', digest: '3' },
      },
    },
  })
})

it('does the same to files an older version wrote', () => {
  expect(mcp({ '/w/old': { all: true, use: ['a'], skip: ['b'] } }, 1)).toEqual({
    version: 1,
    folders: { '/w/new': { use: [], skip: ['b'] } },
  })
  expect(hooks({ '/w/old': { decision: 'all' } }, 1)).toEqual({ version: 1, folders: {} })
  expect(hooks({ '/w/old': { decision: 'skip' } }, 1)).toEqual({
    version: 1,
    folders: { '/w/new': { decision: 'skip' } },
  })
})

it('returns the same file when nothing in it moves', () => {
  const value = { version: 2, folders: { '/w/other': { codex: { decision: 'all' } } } }
  expect(movedAnswers('project-hooks.json', value, move)).toBe(value)
})
