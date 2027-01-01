import { describe, expect, it } from 'vitest'
import { sessionKey } from './session-keys'
import {
  openSessionCommand,
  parseSessionWindowId,
  parseSessionWindowPlace,
  parseSessionWindowTarget,
  parseSessionWindowView,
  readSessionWindowArg,
  sessionWindowArg,
} from './session-window'

const HOST = 'a'.repeat(32)

describe('what a page asks of the session windows', () => {
  it('takes a session by its key and a target with its folder', () => {
    expect(parseSessionWindowId('s1')).toBe('s1')
    expect(parseSessionWindowId(sessionKey(HOST, 's1'))).toBe(sessionKey(HOST, 's1'))
    expect(parseSessionWindowTarget({ sessionId: 's1', projectPath: '/p', more: 1 })).toEqual({
      sessionId: 's1',
      projectPath: '/p',
    })
  })

  it('refuses what is no session or too long', () => {
    for (const value of [undefined, null, 1, '', '  ', {}, 's'.repeat(513)]) {
      expect(parseSessionWindowId(value)).toBeNull()
    }
    for (const value of [
      null,
      's1',
      { sessionId: 's1' },
      { sessionId: '', projectPath: '/p' },
      { sessionId: 's1', projectPath: 'p'.repeat(8193) },
    ]) {
      expect(parseSessionWindowTarget(value)).toBeNull()
    }
  })

  it('keeps only the known places of a session', () => {
    expect(
      parseSessionWindowPlace({ entryId: 'e', sideSessionId: 2, artifactId: 'a', x: 1 }),
    ).toEqual({ entryId: 'e', artifactId: 'a' })
    expect(parseSessionWindowPlace({ entryId: 'e', pendingFolder: true })).toEqual({
      entryId: 'e',
      pendingFolder: true,
    })
    expect(parseSessionWindowPlace({ pendingFolder: true })).toEqual({})
    expect(parseSessionWindowPlace({ entryId: 'e', pendingFolder: 1 })).toEqual({ entryId: 'e' })
    expect(parseSessionWindowPlace('e')).toEqual({})
  })

  it('passes a view on as plain data and refuses one of another shape', () => {
    expect(
      parseSessionWindowView({
        main: { kind: 'artifact', id: 'a', call: undefined },
        projectPath: '/p',
        settings: null,
      }),
    ).toEqual({ main: { kind: 'artifact', id: 'a' }, projectPath: '/p', settings: null })
    expect(
      parseSessionWindowView({ main: null, settings: { section: 'agents', item: 3, row: 'r' } }),
    ).toEqual({
      main: null,
      projectPath: null,
      settings: { section: 'agents', item: null, row: 'r' },
    })
    const loop: Record<string, unknown> = { kind: 'usage' }
    loop['self'] = loop
    for (const value of [
      null,
      {},
      { main: null, settings: null },
      { main: { kind: 'Not A Kind' } },
      { main: ['usage'] },
      { main: { kind: 'usage', text: 'x'.repeat(70_000) } },
      { main: loop },
    ]) {
      expect(parseSessionWindowView(value)).toBeNull()
    }
  })
})

describe('what a tab in its own window asks to open beside its session', () => {
  const panel = { sessionId: 's1', projectPath: '/p', open: { kind: 'file', path: 'a.ts' } }

  it('passes on what opens in the side panel of a session', () => {
    expect(parseSessionWindowView({ main: null, panel })).toEqual({
      main: null,
      projectPath: null,
      settings: null,
      panel,
    })
  })

  it('refuses one of no session or of no kind', () => {
    for (const change of [{ sessionId: '' }, { projectPath: null }, { open: {} }, { open: 'x' }]) {
      expect(parseSessionWindowView({ main: null, panel: { ...panel, ...change } })).toBeNull()
    }
  })
})

describe('the session a window is told it is for', () => {
  it('reads back what the window was created with, whatever is in the path', () => {
    const target = { sessionId: sessionKey(HOST, 's1'), projectPath: '/a b/"会话"=%20' }
    expect(readSessionWindowArg(['--other', sessionWindowArg(target)])).toEqual(target)
  })

  it('is none in the main window or when the argument is broken', () => {
    expect(readSessionWindowArg(['--other'])).toBeNull()
    expect(readSessionWindowArg(['--kettu-session-window=%7B'])).toBeNull()
    expect(readSessionWindowArg(['--kettu-session-window=%'])).toBeNull()
  })
})

it('opens a session by its own id, beside the computer it is on', () => {
  expect(openSessionCommand('s1')).toEqual({ kind: 'open-session', sessionId: 's1' })
  expect(openSessionCommand(sessionKey(HOST, 's1'), { entryId: 'e' })).toEqual({
    kind: 'open-session',
    sessionId: 's1',
    hostId: HOST,
    entryId: 'e',
  })
})
