// What of a turn's patches counts as output, after which it is not tried again by itself.

import { expect, it } from 'vitest'
import type { AgentId, Patch, ThreadState } from '@shared/thread'
import { isTurnOutputPatch } from './thread-activity'

it("counts agy's compactions once they are done, and those of others as they start", () => {
  /** Asks of a compaction that is added or updated so, once the thread has it. */
  const output = (agentId: AgentId, op: 'entry.add' | 'entry.update', status: string) => {
    const entry = { kind: 'compaction', id: 'c:1', status, summary: '' }
    const thread = { order: ['c:1'], byId: { 'c:1': entry }, session: { agentId } }
    const patch = op === 'entry.add' ? { op, entry } : { op, id: 'c:1', changes: { status } }
    return isTurnOutputPatch(thread as unknown as ThreadState, patch as Patch)
  }
  for (const agy of ['antigravity', 'antigravity~2'] as AgentId[]) {
    expect(output(agy, 'entry.add', 'in_progress')).toBe(false)
    expect(output(agy, 'entry.add', 'completed')).toBe(true)
    expect(output(agy, 'entry.update', 'completed')).toBe(true)
    expect(output(agy, 'entry.update', 'failed')).toBe(false)
    expect(output(agy, 'entry.update', 'cancelled')).toBe(false)
  }
  // A later change of one that is done says nothing of the turn that runs then.
  const entry = { kind: 'compaction', id: 'c:1', status: 'completed', summary: '' }
  const session = { agentId: 'antigravity' }
  const thread = { order: ['c:1'], byId: { 'c:1': entry }, session } as unknown as ThreadState
  const changes = { summary: 'What was said' }
  expect(isTurnOutputPatch(thread, { op: 'entry.update', id: 'c:1', changes })).toBe(false)
  expect(output('codex', 'entry.add', 'in_progress')).toBe(true)
  expect(output('codex', 'entry.update', 'completed')).toBe(false)
})
