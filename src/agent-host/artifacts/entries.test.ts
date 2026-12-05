import { describe, expect, it } from 'vitest'
import type { FromSession, ThreadEntry, ThreadState } from '@shared/thread'
import { agentEntryBefore, ReplayKeeper } from './entries'

const user = (id: string, extra: Partial<Extract<ThreadEntry, { kind: 'user' }>> = {}) =>
  ({ kind: 'user', id, content: [{ type: 'text', text: id }], ...extra }) as ThreadEntry
const agent = (id: string) =>
  ({ kind: 'agent', id, markdown: id, attachments: [], streaming: false }) as ThreadEntry

const handoffResult: FromSession = {
  sessionId: 'main-ops',
  title: 'Ops',
  ended: { agent: 'Ops', stopReason: 'end_turn', completedAt: 1 },
  handoff: {
    id: 'ho-1',
    botId: 'bot_ops',
    name: 'Ops',
    title: 'Rotate the logs',
    status: 'completed',
    result: 'Rotated.',
    tookMs: 60_000,
  },
}

function thread(entries: ThreadEntry[]): ThreadState {
  return {
    order: entries.map((entry) => entry.id),
    byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
  } as ThreadState
}

/** The thread a replay of `replayed` rebuilds, with what the keeper puts back. */
function replay(kept: ThreadState, replayed: ThreadEntry[]): string[] {
  const keeper = new ReplayKeeper(kept)
  const out: string[] = []
  for (const entry of replayed) {
    out.push(...keeper.before(entry).map((item) => item.id))
    out.push(entry.id)
    out.push(...keeper.after(entry).map((item) => item.id))
  }
  out.push(...keeper.rest().map((item) => item.id))
  return out
}

describe('ReplayKeeper', () => {
  it("keeps a hand-off result only shown to the user, which the agent's replay never sends", () => {
    const shown = user('result', { from: handoffResult, shown: true, at: 5 })
    const before = thread([
      user('u1'),
      agent('a1'),
      shown,
      user('u2'),
      agent('a2'),
      { kind: 'bot_receipt', id: 'receipt', botId: 'bot_dev', jobs: [], after: 'a2' },
    ])
    const rebuilt = replay(before, [user('u1'), agent('a1'), user('u2'), agent('a2')])
    expect(rebuilt).toEqual(['u1', 'a1', 'result', 'u2', 'a2', 'receipt'])
  })

  it('leaves a message the agent got to its replay', () => {
    const delivered = user('report', { from: handoffResult })
    const before = thread([user('u1'), agent('a1'), delivered, agent('a2')])
    const rebuilt = replay(before, [user('u1'), agent('a1'), user('report'), agent('a2')])
    expect(rebuilt).toEqual(['u1', 'a1', 'report', 'a2'])
  })

  it('never anchors a later entry of its own to a message only shown', () => {
    const shown = user('result', { from: handoffResult, shown: true })
    expect(agentEntryBefore(thread([user('u1'), agent('a1'), shown]))).toBe('a1')
  })
})
