import { describe, expect, it } from 'vitest'
import { splitTerminalInput } from '@shared/terminal-input'
import { ValidationError, validators } from './validate'

describe('terminal request validators', () => {
  it('accepts well-formed requests', () => {
    expect(
      validators['terminals.create']({
        projectPath: '/work/app',
        cols: 80,
        rows: 24,
        command: { text: 'pnpm test\n--watch', run: false },
      }),
    ).toEqual({
      projectPath: '/work/app',
      cols: 80,
      rows: 24,
      command: { text: 'pnpm test\n--watch', run: false },
    })
    expect(
      validators['terminals.create']({ projectPath: '/p', sessionId: 's1', cols: 80, rows: 24 }),
    ).toEqual({ projectPath: '/p', sessionId: 's1', cols: 80, rows: 24 })
    expect(
      validators['terminals.create']({ projectPath: '/p', folder: 'src/a', cols: 80, rows: 24 }),
    ).toEqual({ projectPath: '/p', folder: 'src/a', cols: 80, rows: 24 })
    expect(validators['terminals.assign']({ projectPath: '/p', sessionId: 's1' })).toEqual({
      projectPath: '/p',
      sessionId: 's1',
    })
    expect(validators['terminals.rename']({ id: 't', name: 'Dev server' })).toEqual({
      id: 't',
      name: 'Dev server',
    })
    expect(validators['terminals.rename']({ id: 't', name: '' })).toEqual({ id: 't', name: '' })
    expect(validators['terminals.list']({})).toEqual({})
    expect(validators['terminals.list'](undefined)).toEqual({})
    expect(validators['terminals.input']({ id: 't', data: '\x03' })).toEqual({
      id: 't',
      data: '\x03',
    })
    expect(validators['terminals.resize']({ id: 't', cols: 1000, rows: 1 })).toEqual({
      id: 't',
      cols: 1000,
      rows: 1,
    })
    expect(validators['terminals.ack']({ id: 't', chars: 5000 })).toEqual({ id: 't', chars: 5000 })
    expect(validators['terminals.detach']({ id: 't' })).toEqual({ id: 't' })

    // Every chunk produced by splitTerminalInput for oversized pastes passes host validation.
    for (const payload of [
      'x'.repeat(70 * 1024),
      '中'.repeat(25_000),
      `\x1b[200~${'😀'.repeat(17_000)}\x1b[201~`,
    ]) {
      for (const chunk of splitTerminalInput(payload)) {
        expect(validators['terminals.input']({ id: 't', data: chunk })).toEqual({
          id: 't',
          data: chunk,
        })
      }
    }
  })

  it.each([
    ['terminals.create', null],
    ['terminals.create', { projectPath: '/p', cols: 80 }],
    ['terminals.create', { projectPath: '', cols: 80, rows: 24 }],
    ['terminals.create', { projectPath: '/p', cols: 0, rows: 24 }],
    ['terminals.create', { projectPath: '/p', cols: 80, rows: 1001 }],
    ['terminals.create', { projectPath: '/p', cols: 80.5, rows: 24 }],
    ['terminals.create', { projectPath: '/p', cols: 80, rows: 24, shell: '/bin/sh' }],
    ['terminals.create', { projectPath: '/p\0', cols: 80, rows: 24 }],
    ['terminals.signIn', { command: '', cols: 80, rows: 24 }],
    ['terminals.signIn', { command: 'login\x03', cols: 80, rows: 24 }],
    ['terminals.signIn', { command: 'login', projectPath: '/p', cols: 80, rows: 24 }],
    ['terminals.create', { projectPath: '/p', folder: '../x', cols: 80, rows: 24 }],
    ['terminals.create', { projectPath: '/p', folder: 'a/../..', cols: 80, rows: 24 }],
    ['terminals.create', { projectPath: '/p', folder: '/etc', cols: 80, rows: 24 }],
    ['terminals.create', { projectPath: '/p', folder: 'C:\\x', cols: 80, rows: 24 }],
    ['terminals.create', { projectPath: '/p', folder: '', cols: 80, rows: 24 }],
    ['terminals.create', { projectPath: '/p', cols: 80, rows: 24, command: { text: 'x' } }],
    [
      'terminals.create',
      { projectPath: '/p', cols: 80, rows: 24, command: { text: 'a\x1b[A', run: false } },
    ],
    [
      'terminals.create',
      { projectPath: '/p', cols: 80, rows: 24, command: { text: 'a\rb', run: false } },
    ],
    ['terminals.create', { projectPath: '/p', sessionId: '', cols: 80, rows: 24 }],
    ['terminals.create', { projectPath: '/p', sessionId: 7, cols: 80, rows: 24 }],
    ['terminals.create', { projectPath: '/p', sessionId: 's'.repeat(200), cols: 80, rows: 24 }],
    ['terminals.assign', { projectPath: '/p' }],
    ['terminals.assign', { sessionId: 's1' }],
    ['terminals.assign', { projectPath: '/p', sessionId: null }],
    ['terminals.assign', { projectPath: '/p', sessionId: 's1', all: true }],
    ['terminals.input', { id: 't', data: 'x'.repeat(64 * 1024 + 1) }],
    ['terminals.input', { id: 't', data: 'é'.repeat(32 * 1024 + 1) }],
    ['terminals.input', { id: 't' }],
    ['terminals.resize', { id: 't', cols: 80, rows: -1 }],
    ['terminals.ack', { id: 't', chars: -1 }],
    ['terminals.kill', { id: '' }],
    ['terminals.kill', { id: 'x'.repeat(200) }],
    ['terminals.attach', 'id'],
    ['terminals.detach', 'id'],
    ['terminals.detach', { id: '' }],
    ['terminals.rename', { id: 't' }],
    ['terminals.rename', { id: 't', name: 7 }],
    ['terminals.rename', { id: 't', name: 'x'.repeat(257) }],
    ['terminals.rename', { id: 't', name: 'x', by: 'agent' }],
  ] as const)('rejects %s %j', (method, params) => {
    expect(() => validators[method](params as never)).toThrow(ValidationError)
  })
})
