import { describe, expect, it } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { TrayHostAgents } from '@shared/tray'
import { dueReads } from './model'

const MINUTE = 60_000
const NOW = 100 * 60 * MINUTE

function agent(id: string, email: string | null, readAt: number | null, extra = {}): AgentStatus {
  return {
    id,
    name: id,
    harnessId: 'claude-code',
    harnessName: 'Claude Code',
    registered: true,
    hidden: false,
    state: 'ready',
    capabilities: { reports: true },
    account: { kind: 'account', label: 'Claude Max', email },
    limits:
      readAt === null
        ? []
        : [
            {
              window: 'five_hour',
              label: '5-hour',
              usedPercent: 10,
              resetsAt: NOW + 60 * MINUTE,
              state: 'ok',
              observedAt: readAt,
            },
          ],
    ...extra,
  } as unknown as AgentStatus
}

describe('dueReads', () => {
  it('reads an account once, and only once its newest reading anywhere is old', () => {
    const local = [
      agent('a', 'one@example.com', NOW - 10 * MINUTE),
      agent('b', 'one@example.com', NOW - 10 * MINUTE),
      agent('c', 'two@example.com', NOW - 10 * MINUTE),
      agent('d', null, null),
    ]
    const others: TrayHostAgents[] = [
      {
        hostId: 'other',
        agents: [
          {
            id: 'claude-code',
            harnessId: 'claude-code',
            account: { kind: 'account', label: 'Claude Max', email: 'two@example.com' },
            limits: agent('x', null, NOW - MINUTE).limits,
          },
        ],
      },
    ]
    const due = dueReads(local, others, NOW)
    expect([...due.values()]).toEqual(['a', 'd'])
  })

  it('never asks an agent that is not running, turned off or unable to report', () => {
    const local = [
      agent('starting', 'a@example.com', null, { state: 'starting' }),
      agent('off', 'b@example.com', null, { disabled: true }),
      agent('silent', 'c@example.com', null, { capabilities: { reports: false } }),
      agent('gone', 'd@example.com', null, { registered: false }),
    ]
    expect(dueReads(local, [], NOW).size).toBe(0)
  })
})
