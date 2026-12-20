import { describe, expect, it } from 'vitest'
import type { AgentTerminal, TerminalCall, TerminalCallAnswer } from '@shared/terminal-agent'
import type { Caller } from '../artifacts/tools'
import { TerminalTools } from './tools'

const CALLER: Caller = { sessionId: 'session-1', project: '/work/bot-space' }

function makeTerminal(overrides: Partial<AgentTerminal> = {}): AgentTerminal {
  return {
    id: 'term-1',
    shell: 'zsh',
    title: 'python3 remote_sudo.py',
    name: null,
    namedBy: null,
    busy: true,
    exitCode: null,
    password: false,
    opener: 'agent',
    usable: true,
    ...overrides,
  }
}

function makeTools(responder: (call: TerminalCall) => TerminalCallAnswer): TerminalTools {
  return new TerminalTools({
    call: async (call) => responder(call),
    sessionOf: (sessionId) => sessionId,
    agentOf: () => 'claude-code',
    folderOf: () => '/work/bot-space',
    accessOf: () => ({ fullAccess: false, planning: false }),
    ask: async () => 'allow',
    used: () => undefined,
    shared: () => false,
  })
}

function textOf(result: Awaited<ReturnType<TerminalTools['call']>>): string {
  const first = result.content[0]
  return first?.type === 'text' ? first.text : ''
}

describe('TerminalTools password-wait vs user-takeover status (#7956)', () => {
  it('reports password wait (never user takeover) when terminal_wait stops at a password prompt', async () => {
    const tools = makeTools(() => ({
      result: {
        kind: 'output',
        terminal: makeTerminal({ password: true }),
        output: 'Password:',
        reason: 'password',
      },
    }))

    const result = await tools.call(CALLER, 'terminal_wait', { terminalId: 'term-1' })
    const text = textOf(result)

    expect(text).toContain('waits for the user to type a password')
    expect(text).toContain('It waits for a password.')
    expect(text).not.toContain('taken this terminal over')
    expect(result.structuredContent).toMatchObject({
      reason: 'password',
      output: 'Password:',
      terminal: { id: 'term-1', password: true },
    })
    expect(result.structuredContent).not.toHaveProperty('held')
  })

  it('reports explicit user takeover when terminal_wait returns held without a password prompt', async () => {
    const tools = makeTools(() => ({
      result: { kind: 'held' },
    }))

    const result = await tools.call(CALLER, 'terminal_wait', { terminalId: 'term-1' })
    const text = textOf(result)

    expect(text).toBe(
      'The user has taken this terminal over and still uses it. Call again to keep waiting until they hand it back.',
    )
    expect(result.structuredContent).toEqual({
      held: true,
      status: text,
    })
  })

  it('distinguishes explicit user takeover during a password prompt from plain takeover', async () => {
    const tools = makeTools(() => ({
      result: { kind: 'held', waiting: 'password' },
    }))

    const result = await tools.call(CALLER, 'terminal_wait', { terminalId: 'term-1' })
    const text = textOf(result)

    expect(text).toBe(
      'The user has taken this terminal over while it waits for a password. Call again to keep waiting until they enter it and hand the terminal back.',
    )
    expect(result.structuredContent).toEqual({
      held: true,
      password: true,
      status: text,
    })
  })

  it('reports waiting for password (not user takeover) when terminal_input waits on a password prompt', async () => {
    const tools = makeTools(() => ({
      result: { kind: 'password' },
    }))

    const result = await tools.call(CALLER, 'terminal_input', {
      terminalId: 'term-1',
      text: 'ls',
    })
    const text = textOf(result)

    expect(text).toBe(
      'This terminal is waiting for the user to enter a password. Call again to keep waiting.',
    )
    expect(text).not.toContain('taken this terminal over')
    expect(result.structuredContent).toEqual({
      password: true,
      status: text,
    })
  })
})
