import { describe, expect, it } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import {
  buildStepTurnEndedPayload,
  isPreemptedCancelledStep,
  latestOwnUserText,
  readLatestOwnUserText,
  userContentText,
} from './step-user-text'

describe('step-user-text helpers', () => {
  it('joins text blocks and trims empty content', () => {
    expect(userContentText(undefined)).toBeNull()
    expect(userContentText([])).toBeNull()
    expect(userContentText([{ type: 'text', text: '   ' }])).toBeNull()
    expect(
      userContentText([
        { type: 'text', text: 'Stop' },
        { type: 'text', text: 'now' },
      ]),
    ).toBe('Stop\nnow')
  })

  it('extracts only the latest own-user entry, skipping kettu, approval, and delegated prompts', () => {
    const entries: ThreadEntry[] = [
      { kind: 'user', id: 'u1', at: 1, content: [{ type: 'text', text: '停止' }] },
      { kind: 'user', id: 'u2', at: 2, kettu: true, content: [{ type: 'text', text: 'Reminder' }] },
      {
        kind: 'user',
        id: 'u3',
        at: 3,
        approval: true,
        content: [{ type: 'text', text: 'Approved' }],
      },
      {
        kind: 'user',
        id: 'u4',
        at: 4,
        from: { sessionId: 'other', title: 'Other' },
        content: [{ type: 'text', text: 'Delegated' }],
      },
    ]
    expect(latestOwnUserText(entries)).toBe('停止')
  })

  it('detects cancelled turns preempted by a queued send-now or inter-session prompt', () => {
    expect(isPreemptedCancelledStep('cancelled', true, false, 1, 0)).toBe(true)
    expect(isPreemptedCancelledStep('cancelled', false, true, 0, 1)).toBe(true)
    expect(isPreemptedCancelledStep('cancelled', false, false, 1, 0)).toBe(false)
    expect(isPreemptedCancelledStep('cancelled', true, false, 0, 0)).toBe(false)
    expect(isPreemptedCancelledStep('end_turn', true, false, 1, 0)).toBe(false)
    expect(isPreemptedCancelledStep('end_turn', true, false, 1, 0, true)).toBe(true)
  })

  it.each([
    [true, false, null, { mcpDisconnected: true, error: 'fallback' }],
    [false, true, null, { cancelled: true }],
    [false, false, 'turn failed', { error: 'turn failed' }],
  ] as const)(
    'prioritizes fallback=%s, cancelled=%s and error=%s over missing tools',
    (fallback, cancelled, error, expected) => {
      const payload = buildStepTurnEndedPayload(
        { id: 's1', userTurn: false, record: { agentId: 'codex' } },
        {},
        cancelled,
        error,
        false,
        {
          stepTools: {
            connected: false,
            shared: false,
            listedTools: null,
            reportViaGateway: false,
          },
          didMcpFallback: () => fallback,
          fallbackDescription: () => 'fallback',
          limit: null,
          output: null,
        },
      )
      expect(payload).toEqual({ byUser: false, limit: null, ...expected })
    },
  )

  it('propagates cancelledByUser and userText into turnEnded payload', () => {
    const deps = {
      didMcpFallback: () => false,
      fallbackDescription: () => 'fallback',
      limit: null,
      output: 'Okay, stopping.',
    }
    const payload = buildStepTurnEndedPayload(
      { id: 's1', userTurn: false, record: { agentId: 'claude-code' } },
      { lastUserText: '停止' },
      true,
      null,
      true,
      deps,
    )
    expect(payload).toEqual({
      byUser: false,
      cancelled: true,
      cancelledByUser: true,
      userText: '停止',
      limit: null,
      output: 'Okay, stopping.',
    })

    const systemCancel = buildStepTurnEndedPayload(
      { id: 's1', userTurn: false, record: { agentId: 'claude-code' } },
      { lastUserText: null },
      true,
      null,
      false,
      deps,
    )
    expect(systemCancel.cancelled).toBe(true)
    expect(systemCancel.cancelledByUser).toBeUndefined()
  })

  it('reads stored entries only when live entries are absent and userTurnAt is set', async () => {
    let reads = 0
    const readStored = async () => {
      reads++
      return {
        entries: [
          {
            entry: {
              kind: 'user' as const,
              id: 'u1',
              at: 1,
              content: [{ type: 'text' as const, text: 'cancel' }],
            },
          },
        ],
      }
    }
    expect(await readLatestOwnUserText(null, false, readStored)).toBeNull()
    expect(reads).toBe(0)
    expect(await readLatestOwnUserText(null, true, readStored)).toBe('cancel')
    expect(reads).toBe(1)
  })
})
