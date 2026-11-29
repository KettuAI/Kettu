import { describe, expect, it } from 'vitest'
import { hasAgentOutput } from './rewind'
import type { StopReason, ThreadEntry } from './thread'

const userEntry = (id = 'e:1', text = 'hello'): ThreadEntry => ({
  kind: 'user',
  id,
  content: [{ type: 'text', text }],
})

const noticeEntry = (id = 'e:2'): ThreadEntry => ({
  kind: 'notice',
  id,
  severity: 'warning',
  title: 'Stopped',
})

const turnEnd = (stopReason: StopReason, id = 'e:3'): ThreadEntry => ({
  kind: 'turn_end',
  id,
  stopReason,
  durationMs: 120,
})

describe('hasAgentOutput', () => {
  it('returns false for empty, user-only, notice-only, and zero-output cancelled turns', () => {
    expect(hasAgentOutput([])).toBe(false)
    expect(hasAgentOutput([userEntry()])).toBe(false)
    expect(hasAgentOutput([userEntry(), noticeEntry()])).toBe(false)
    expect(hasAgentOutput([userEntry(), turnEnd('cancelled')])).toBe(false)
    expect(
      hasAgentOutput([
        userEntry(),
        noticeEntry(),
        {
          kind: 'turn_end',
          id: 'e:4',
          stopReason: 'cancelled',
          durationMs: 250,
          used: 4096,
        },
      ]),
    ).toBe(false)
  })

  it.each<StopReason>(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal'])(
    'returns true for a completed turn_end with stopReason %s',
    (stopReason) => {
      expect(hasAgentOutput([userEntry(), turnEnd(stopReason)])).toBe(true)
    },
  )

  it('returns true when a cancelled turn contains any recorded agent output entry', () => {
    const outputs: ThreadEntry[] = [
      { kind: 'agent', id: 'a:1', markdown: 'partial', attachments: [], streaming: false },
      { kind: 'thought', id: 'th:1', markdown: 'thinking', streaming: false },
      {
        kind: 'tool',
        id: 't:1',
        title: 'Read',
        toolKind: 'read',
        status: 'cancelled',
        content: [],
        locations: [],
        permission: null,
        permissionResult: null,
      },
      {
        kind: 'plan',
        id: 'p:1',
        items: [{ content: 'step', status: 'pending', priority: 'medium' }],
      },
      { kind: 'subagent', id: 's:1', sessionId: 'child-1' },
      { kind: 'compaction', id: 'c:1', status: 'completed', summary: 'compacted' },
    ]
    for (const output of outputs) {
      expect(hasAgentOutput([userEntry(), output, turnEnd('cancelled')])).toBe(true)
    }
  })
})
