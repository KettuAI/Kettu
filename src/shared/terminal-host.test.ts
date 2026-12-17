import { describe, expect, it } from 'vitest'
import { isAgentPasswordWaiting, type TerminalInfo } from './terminal-host'

type PasswordCheckInput = Pick<TerminalInfo, 'waiting' | 'waitingSource' | 'owner' | 'control'>

const AGENT_OWNER = { agentId: 'claude-code', sessionId: 's1' } as const
const REPLY_OWNER = { agentId: 'claude-code', sessionId: 's1', fromReply: true } as const

function makeInput(overrides: Partial<PasswordCheckInput> = {}): PasswordCheckInput {
  return {
    waiting: 'password',
    waitingSource: 'user',
    owner: null,
    control: { kind: 'idle' },
    ...overrides,
  }
}

describe('isAgentPasswordWaiting', () => {
  it('returns false when the terminal is not waiting for a password', () => {
    expect(
      isAgentPasswordWaiting(
        makeInput({
          waiting: null,
          waitingSource: 'agent',
          owner: AGENT_OWNER,
          control: { kind: 'agent', acting: true },
        }),
      ),
    ).toBe(false)
  })

  it('uses explicit waitingSource when reported by the host', () => {
    expect(
      isAgentPasswordWaiting(
        makeInput({
          waiting: 'password',
          waitingSource: 'user',
          owner: null,
          control: { kind: 'idle' },
        }),
      ),
    ).toBe(false)

    expect(
      isAgentPasswordWaiting(
        makeInput({
          waiting: 'password',
          waitingSource: 'user',
          owner: AGENT_OWNER,
          control: { kind: 'agent', acting: false },
        }),
      ),
    ).toBe(false)

    expect(
      isAgentPasswordWaiting(
        makeInput({
          waiting: 'password',
          waitingSource: null,
          owner: AGENT_OWNER,
          control: { kind: 'agent', acting: false },
        }),
      ),
    ).toBe(false)

    expect(
      isAgentPasswordWaiting(
        makeInput({
          waiting: 'password',
          waitingSource: 'agent',
          owner: null,
          control: { kind: 'idle' },
        }),
      ),
    ).toBe(true)

    expect(
      isAgentPasswordWaiting(
        makeInput({
          waiting: 'password',
          waitingSource: 'agent',
          owner: REPLY_OWNER,
          control: { kind: 'idle' },
        }),
      ),
    ).toBe(true)
  })

  it('falls back safely for older remote hosts that omit waitingSource', () => {
    expect(
      isAgentPasswordWaiting(
        makeInput({
          waiting: 'password',
          waitingSource: undefined,
          owner: null,
          control: { kind: 'idle' },
        }),
      ),
    ).toBe(false)

    expect(
      isAgentPasswordWaiting(
        makeInput({
          waiting: 'password',
          waitingSource: undefined,
          owner: REPLY_OWNER,
          control: { kind: 'idle' },
        }),
      ),
    ).toBe(false)

    expect(
      isAgentPasswordWaiting(
        makeInput({
          waiting: 'password',
          waitingSource: undefined,
          owner: AGENT_OWNER,
          control: { kind: 'you', since: 100 },
        }),
      ),
    ).toBe(false)

    expect(
      isAgentPasswordWaiting(
        makeInput({
          waiting: 'password',
          waitingSource: undefined,
          owner: null,
          control: { kind: 'agent', acting: false },
        }),
      ),
    ).toBe(true)

    expect(
      isAgentPasswordWaiting(
        makeInput({
          waiting: 'password',
          waitingSource: undefined,
          owner: AGENT_OWNER,
          control: { kind: 'idle' },
        }),
      ),
    ).toBe(true)
  })
})
