import { describe, expect, it } from 'vitest'
import type { MemoryAction, MemoryLayer, MemoryWriteStatus } from '@shared/memory'
import type {
  MemoryWriteEntry,
  StopReason,
  ThreadEntry,
  ThreadState,
  ToolEntry,
} from '@shared/thread'
import { completedTurnDuration } from './entries/turn-end'
import {
  buildItems,
  estimateOf,
  findItemForEntry,
  shareSignatureSlot,
  signatureOf,
  withoutHidden,
  type Item,
} from './thread-items'

function user(id: string, text = 'Hello'): ThreadEntry {
  return { kind: 'user', id, content: [{ type: 'text', text }] }
}

function agent(id: string, markdown = 'Reply'): ThreadEntry {
  return { kind: 'agent', id, markdown, attachments: [], streaming: false, at: 1_000 }
}

function tool(id: string): ToolEntry {
  return {
    kind: 'tool',
    id,
    title: 'Run command',
    toolKind: 'execute',
    status: 'completed',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
  }
}

function notice(id: string): ThreadEntry {
  return { kind: 'notice', id, severity: 'info', title: 'Info' }
}

function turnEnd(id: string, durationMs: number, stopReason: StopReason = 'end_turn'): ThreadEntry {
  return { kind: 'turn_end', id, stopReason, durationMs }
}

function memory(
  id: string,
  layer: MemoryLayer,
  status: MemoryWriteStatus,
  action: MemoryAction = 'remember',
): MemoryWriteEntry {
  const proposal = status === 'proposed' || status === 'accepted' || status === 'declined'
  return {
    kind: 'memory',
    id,
    layer,
    action,
    memoryId: proposal ? null : `mem-${id}`,
    title: `Memory ${id}`,
    status,
    undo: status === 'written' ? `undo-${id}` : null,
    draft: proposal ? { title: `Memory ${id}`, description: 'Summary', body: 'Details' } : null,
    after: null,
  }
}

function threadOf(entries: ThreadEntry[]): ThreadState {
  return {
    session: {} as ThreadState['session'],
    order: entries.map((entry) => entry.id),
    byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
  }
}

function itemsFor(entries: ThreadEntry[], live = false, autoCollapseAfterTurn = false): Item[] {
  const thread = threadOf(entries)
  const { order, signature } = withoutHidden(thread.order, signatureOf(thread))
  return buildItems(order, signature, live, autoCollapseAfterTurn)
}

describe('signatureOf turn_end classification', () => {
  it('distinguishes normal end_turn entries from abnormal stop reasons', () => {
    const thread = threadOf([
      user('u1'),
      agent('a1'),
      turnEnd('e1', 17_000, 'end_turn'),
      turnEnd('e2', 2_000, 'cancelled'),
      turnEnd('e3', 3_000, 'max_tokens'),
      turnEnd('e4', 4_000, 'max_turn_requests'),
      turnEnd('e5', 5_000, 'refusal'),
    ])
    expect(signatureOf(thread)).toBe('uaeEEEE')
  })

  it('reuses cached signatures in O(1) across shared slots without re-scanning state.order', () => {
    const base = threadOf([user('u1'), agent('a1', 'Hello')])
    expect(signatureOf(base)).toBe('ua')

    let orderReads = 0
    const next: ThreadState = {
      session: base.session,
      byId: { ...base.byId, a1: agent('a1', 'Hello world') },
      get order(): string[] {
        orderReads++
        return base.order
      },
    }
    shareSignatureSlot(base, next)
    expect(signatureOf(next)).toBe('ua')
    expect(orderReads).toBe(0)

    // Sharing before the first computation also populates the shared slot on demand.
    const uncomputed = threadOf([user('u2'), tool('t1')])
    const chained: ThreadState = {
      session: uncomputed.session,
      byId: { ...uncomputed.byId },
      get order(): string[] {
        orderReads++
        return uncomputed.order
      },
    }
    shareSignatureSlot(uncomputed, chained)
    expect(signatureOf(uncomputed)).toBe('ut')
    expect(signatureOf(chained)).toBe('ut')
    expect(orderReads).toBe(0)
  })
})

describe('buildItems deduplication of redundant turn_end entries', () => {
  it('keeps the real reply duration and suppresses stacked empty end_turn rows in historical threads', () => {
    const entries = [
      user('u1'),
      agent('a1', 'Started background task.'),
      turnEnd('e1', 17_000),
      turnEnd('e2', 15),
      turnEnd('e3', 8),
      turnEnd('e4', 12),
    ]
    const thread = threadOf(entries)
    const items = itemsFor(entries)

    expect(items).toEqual([
      { key: 'u1', type: 'entry', id: 'u1', turnStart: true, char: 'u', endId: undefined },
      { key: 'a1', type: 'entry', id: 'a1', turnStart: false, char: 'a', endId: undefined },
      {
        key: 'reply:u1',
        type: 'reply',
        agentIds: ['a1'],
        endId: 'e1',
        latest: true,
        toolIds: [],
      },
    ])

    const reply = items.find((item) => item.type === 'reply')
    expect(reply?.type).toBe('reply')
    const end = reply?.type === 'reply' && reply.endId ? thread.byId[reply.endId] : undefined
    expect(end?.kind).toBe('turn_end')
    expect(completedTurnDuration(end?.kind === 'turn_end' ? end : null)?.label).toBe(
      'Worked for 17s',
    )
  })

  it('keeps separate reply footers when a real follow-up reply comes after stacked empty end_turns', () => {
    const entries = [
      user('u1'),
      tool('t1'),
      agent('a1', 'First reply'),
      turnEnd('e1', 17_000),
      turnEnd('e2', 10),
      turnEnd('e3', 9),
      agent('a2', 'Background agent finished.'),
      turnEnd('e4', 4_000),
    ]
    const items = itemsFor(entries)

    expect(
      items.filter((item) => item.type === 'entry' && (item.char === 'e' || item.char === 'E')),
    ).toEqual([])
    const replies = items.filter((item) => item.type === 'reply')
    expect(replies).toEqual([
      {
        key: 'reply:u1',
        type: 'reply',
        agentIds: ['a1'],
        endId: 'e1',
        latest: false,
        toolIds: ['t1'],
      },
      {
        key: 'reply:a2',
        type: 'reply',
        agentIds: ['a2'],
        endId: 'e4',
        latest: true,
        toolIds: [],
      },
    ])
  })

  it('keeps the settled reply footer clean without mounting thread-level still-running items (#2951)', () => {
    const entries = [
      user('u1'),
      agent('a1', 'Running in background.'),
      turnEnd('e1', 17_000),
      turnEnd('e2', 12),
      turnEnd('e3', 7),
    ]
    const items = itemsFor(entries, false)

    expect(items.at(-1)).toEqual({
      key: 'reply:u1',
      type: 'reply',
      agentIds: ['a1'],
      endId: 'e1',
      latest: true,
      toolIds: [],
    })
  })

  it('suppresses trailing empty end_turns even when non-work entries appear after the real turn_end', () => {
    const entries = [
      user('u1'),
      agent('a1', 'Done.'),
      turnEnd('e1', 17_000),
      notice('n1'),
      turnEnd('e2', 10),
      turnEnd('e3', 5),
    ]
    const items = itemsFor(entries)

    expect(items).toEqual([
      { key: 'u1', type: 'entry', id: 'u1', turnStart: true, char: 'u', endId: undefined },
      { key: 'a1', type: 'entry', id: 'a1', turnStart: false, char: 'a', endId: undefined },
      {
        key: 'reply:u1',
        type: 'reply',
        agentIds: ['a1'],
        endId: 'e1',
        latest: true,
        toolIds: [],
      },
      { key: 'n1', type: 'entry', id: 'n1', turnStart: false, char: 'o', endId: undefined },
    ])
  })

  it('preserves abnormal stop markers after a normal reply turn_end while dropping empty end_turns', () => {
    const entries = [
      user('u1'),
      agent('a1', 'Done.'),
      turnEnd('e1', 17_000, 'end_turn'),
      turnEnd('e2', 10, 'end_turn'),
      turnEnd('e3', 2_000, 'cancelled'),
      turnEnd('e4', 5, 'end_turn'),
    ]
    const items = itemsFor(entries)

    expect(items).toEqual([
      { key: 'u1', type: 'entry', id: 'u1', turnStart: true, char: 'u', endId: undefined },
      { key: 'a1', type: 'entry', id: 'a1', turnStart: false, char: 'a', endId: undefined },
      {
        key: 'reply:u1',
        type: 'reply',
        agentIds: ['a1'],
        endId: 'e1',
        latest: true,
        toolIds: [],
      },
      { key: 'e3', type: 'entry', id: 'e3', turnStart: false, char: 'E', endId: undefined },
    ])
  })

  it('keeps an abnormal stop marker on ReplyFooter when followed by trailing empty end_turns', () => {
    const entries = [
      user('u1'),
      agent('a1', 'Partial reply'),
      turnEnd('e1', 12_000, 'cancelled'),
      turnEnd('e2', 10, 'end_turn'),
      turnEnd('e3', 8, 'end_turn'),
    ]
    const items = itemsFor(entries)

    expect(items).toEqual([
      { key: 'u1', type: 'entry', id: 'u1', turnStart: true, char: 'u', endId: undefined },
      { key: 'a1', type: 'entry', id: 'a1', turnStart: false, char: 'a', endId: undefined },
      {
        key: 'reply:u1',
        type: 'reply',
        agentIds: ['a1'],
        endId: 'e1',
        latest: true,
        toolIds: [],
      },
    ])
  })

  it('deduplicates trailing empty end_turns in turns without an agent reply', () => {
    // User message with no reply followed by stacked end_turn entries.
    expect(
      itemsFor([user('u1'), turnEnd('e1', 5_000), turnEnd('e2', 10), turnEnd('e3', 5)]),
    ).toEqual([{ key: 'u1', type: 'entry', id: 'u1', turnStart: true, char: 'u', endId: 'e1' }])

    // User message cancelled before any reply, followed by an empty end_turn.
    expect(itemsFor([user('u1'), turnEnd('e1', 2_000, 'cancelled'), turnEnd('e2', 10)])).toEqual([
      { key: 'u1', type: 'entry', id: 'u1', turnStart: true, char: 'u', endId: 'e1' },
    ])

    // Tool-only turn followed by stacked empty end_turns and then a cancelled marker.
    expect(
      itemsFor([
        user('u1'),
        tool('t1'),
        turnEnd('e1', 17_000),
        turnEnd('e2', 12),
        turnEnd('e3', 2_000, 'cancelled'),
      ]),
    ).toEqual([
      { key: 'u1', type: 'entry', id: 'u1', turnStart: true, char: 'u', endId: undefined },
      { key: 'run:t1', type: 'run', ids: ['t1'], signature: 't' },
      { key: 'e1', type: 'entry', id: 'e1', turnStart: false, char: 'e', endId: undefined },
      { key: 'e3', type: 'entry', id: 'e3', turnStart: false, char: 'E', endId: undefined },
    ])
  })

  it('renders a stopped reply footer and no live TurnStatus when waitingBackground settles (#2855, #2951)', () => {
    const entries = [
      user('u1', 'Run worker'),
      tool('t1'),
      agent('a1', 'Started.'),
      turnEnd('e1', 12_000),
    ]
    // SessionView passes working=false during waitingBackground; background work lives in the dock.
    const items = itemsFor(entries, false)
    expect(items.some((item) => item.type === 'status')).toBe(false)
    expect(items.at(-1)).toEqual({
      key: 'reply:u1',
      type: 'reply',
      agentIds: ['a1'],
      endId: 'e1',
      latest: true,
      toolIds: ['t1'],
    })
  })

  it('keeps prior turn tool changes above a follow-up sent during waitingBackground even if cancelled (#2845)', () => {
    const entries = [
      user('u1', 'Edit file and run background task'),
      tool('t1'),
      agent('a1', 'Edited file and started background task.'),
      turnEnd('e1', 14_000, 'end_turn'),
      user('u2', 'Follow-up during background wait'),
      turnEnd('e2', 1_500, 'cancelled'),
    ]
    const items = itemsFor(entries, false)
    expect(items).toEqual([
      { key: 'u1', type: 'entry', id: 'u1', turnStart: true, char: 'u', endId: undefined },
      { key: 'run:t1', type: 'run', ids: ['t1'], signature: 't' },
      { key: 'a1', type: 'entry', id: 'a1', turnStart: false, char: 'a', endId: undefined },
      {
        key: 'reply:u1',
        type: 'reply',
        agentIds: ['a1'],
        endId: 'e1',
        latest: false,
        toolIds: ['t1'],
      },
      { key: 'u2', type: 'entry', id: 'u2', turnStart: true, char: 'u', endId: 'e2' },
    ])
  })
})

describe('memory entry classification and run grouping (#3163)', () => {
  it('folds direct project and Bot memory writes into runs while keeping proposals standalone', () => {
    const entries: ThreadEntry[] = [
      user('u1'),
      tool('t1'),
      memory('m1', 'bot', 'written'),
      memory('m2', 'bot', 'undone'),
      memory('m3', 'project', 'written'),
      memory('p1', 'bot', 'proposed'),
      memory('p2', 'bot', 'accepted'),
      memory('p3', 'bot', 'declined'),
      memory('g1', 'global', 'proposed'),
      agent('a1', 'Done.'),
      turnEnd('e1', 5_000),
    ]
    const thread = threadOf(entries)
    expect(signatureOf(thread)).toBe('utmmmooooae')

    const items = itemsFor(entries)
    expect(items).toEqual([
      { key: 'u1', type: 'entry', id: 'u1', turnStart: true, char: 'u', endId: undefined },
      { key: 'run:t1', type: 'run', ids: ['t1', 'm1', 'm2', 'm3'], signature: 'tmmm' },
      { key: 'p1', type: 'entry', id: 'p1', turnStart: false, char: 'o', endId: undefined },
      { key: 'p2', type: 'entry', id: 'p2', turnStart: false, char: 'o', endId: undefined },
      { key: 'p3', type: 'entry', id: 'p3', turnStart: false, char: 'o', endId: undefined },
      { key: 'g1', type: 'entry', id: 'g1', turnStart: false, char: 'o', endId: undefined },
      { key: 'a1', type: 'entry', id: 'a1', turnStart: false, char: 'a', endId: undefined },
      {
        key: 'reply:u1',
        type: 'reply',
        agentIds: ['a1'],
        endId: 'e1',
        latest: true,
        toolIds: ['t1'],
      },
    ])
  })

  it('folds a standalone direct Bot memory write as a single-item run', () => {
    const items = itemsFor([user('u1'), memory('m1', 'bot', 'written'), agent('a1')])
    expect(items).toEqual([
      { key: 'u1', type: 'entry', id: 'u1', turnStart: true, char: 'u', endId: undefined },
      { key: 'run:m1', type: 'run', ids: ['m1'], signature: 'm' },
      { key: 'a1', type: 'entry', id: 'a1', turnStart: false, char: 'a', endId: undefined },
      {
        key: 'reply:u1',
        type: 'reply',
        agentIds: ['a1'],
        endId: null,
        latest: true,
        toolIds: [],
      },
    ])
  })
})

describe('auto-collapse completed turns (#3811)', () => {
  function thought(id: string, durationMs = 4_000): ThreadEntry {
    return { kind: 'thought', id, markdown: 'Thinking...', streaming: false, durationMs }
  }

  function readTool(id: string, path: string): ThreadEntry {
    return {
      kind: 'tool',
      id,
      title: `Read ${path}`,
      toolKind: 'read',
      status: 'completed',
      content: [],
      locations: [{ path }],
      permission: null,
      permissionResult: null,
    }
  }

  function answeredTool(id: string): ThreadEntry {
    return {
      ...tool(id),
      permissionResult: { optionId: 'allow', kind: 'allow_once', name: 'Allow once' },
    }
  }

  function waitingTool(id: string): ThreadEntry {
    return {
      ...tool(id),
      status: 'pending',
      permission: {
        requestId: `req-${id}`,
        options: [{ id: 'allow', kind: 'allow_once', name: 'Allow once' }],
      },
    }
  }

  function compaction(id: string): ThreadEntry {
    return { kind: 'compaction', id, status: 'completed', summary: 'Compacted earlier messages.' }
  }

  it('collapses all intermediate runs, thoughts, and narration into one turn_steps bar above the final reply', () => {
    const entries: ThreadEntry[] = [
      user('u1'),
      thought('h1'),
      readTool('t1', '/repo/a.ts'),
      agent('a1', 'Checking the implementation...'),
      tool('t2'),
      answeredTool('t3'),
      compaction('p1'),
      tool('t4'),
      agent('a2', 'Final answer.'),
      turnEnd('e1', 18_000),
    ]
    const items = itemsFor(entries, false, true)
    expect(items).toEqual([
      { key: 'u1', type: 'entry', id: 'u1', turnStart: true, char: 'u', endId: undefined },
      {
        key: 'turn_steps:h1',
        type: 'turn_steps',
        ids: ['h1', 't1', 'a1', 't2', 't3', 'p1', 't4'],
        items: [
          { key: 'run:h1', type: 'run', ids: ['h1', 't1'], signature: 'hg' },
          { key: 'a1', type: 'entry', id: 'a1', char: 'a' },
          { key: 'run:t2', type: 'run', ids: ['t2'], signature: 't' },
          { key: 't3', type: 'entry', id: 't3', char: 'r' },
          { key: 'p1', type: 'entry', id: 'p1', char: 'p' },
          { key: 'run:t4', type: 'run', ids: ['t4'], signature: 't' },
        ],
        endId: 'e1',
      },
      { key: 'a2', type: 'entry', id: 'a2', turnStart: false, char: 'a', endId: undefined },
      {
        key: 'reply:u1',
        type: 'reply',
        agentIds: ['a2'],
        endId: 'e1',
        latest: true,
        toolIds: ['t1', 't2', 't3', 't4'],
      },
    ])

    // Search/reveal locates nested entries inside the collapsed turn_steps item.
    expect(findItemForEntry(items, 'h1')).toBe(1)
    expect(findItemForEntry(items, 'a1')).toBe(1)
    expect(findItemForEntry(items, 't3')).toBe(1)
    expect(findItemForEntry(items, 'turn_steps:h1')).toBe(1)
    expect(estimateOf(items[1]!, threadOf(entries).byId)).toBe(32)
  })

  it('keeps an actively running turn uncollapsed while still collapsing earlier completed turns', () => {
    const entries: ThreadEntry[] = [
      user('u1'),
      thought('h1'),
      tool('t1'),
      agent('a1', 'First reply'),
      turnEnd('e1', 12_000),
      user('u2'),
      thought('h2'),
      tool('t2'),
      agent('a2', 'Interim note'),
      tool('t3'),
    ]
    const items = itemsFor(entries, true, true)
    expect(items.map((item) => item.key)).toEqual([
      'u1',
      'turn_steps:h1',
      'a1',
      'reply:u1',
      'u2',
      'run:h2',
      'a2',
      'run:t3',
      'status',
    ])
  })

  it('never collapses a turn with a pending permission request', () => {
    const entries: ThreadEntry[] = [user('u1'), tool('t1'), waitingTool('w1')]
    const items = itemsFor(entries, false, true)
    expect(items.map((item) => item.key)).toEqual(['u1', 'run:t1', 'w1'])
  })

  it('keeps standalone cards, steered user messages, and non-work turns visible outside turn_steps', () => {
    const steeredUser: ThreadEntry = {
      kind: 'user',
      id: 's1',
      content: [{ type: 'text', text: 'Steer' }],
      steered: true,
    }
    const entries: ThreadEntry[] = [
      user('u1'),
      tool('t1'),
      notice('n1'),
      steeredUser,
      tool('t2'),
      agent('a1', 'Done'),
      turnEnd('e1', 9_000),
      user('u2'),
      compaction('p1'),
      agent('a2', 'Compacted only'),
      turnEnd('e2', 2_000),
      user('u3'),
      agent('a3', 'Direct answer'),
      turnEnd('e3', 1_000),
    ]
    const items = itemsFor(entries, false, true)
    expect(items.map((item) => item.key)).toEqual([
      'u1',
      'turn_steps:t1',
      'n1',
      's1',
      'turn_steps:t2',
      'a1',
      'reply:u1',
      'u2',
      'p1',
      'a2',
      'reply:u2',
      'u3',
      'a3',
      'reply:u3',
    ])
    // Split collapsed blocks do not attribute the entire turn duration to each partial block.
    const first = items.find((item) => item.key === 'turn_steps:t1')
    const second = items.find((item) => item.key === 'turn_steps:t2')
    expect(first?.type === 'turn_steps' && first.endId).toBeNull()
    expect(second?.type === 'turn_steps' && second.endId).toBeNull()
  })

  it('keeps the only agent reply visible when a completed turn ends on work', () => {
    const entries: ThreadEntry[] = [
      user('u1'),
      tool('t1'),
      agent('a1', 'Running final cleanup'),
      tool('t2'),
      turnEnd('e1', 6_000),
    ]
    const items = itemsFor(entries, false, true)
    expect(items.map((item) => item.key)).toEqual([
      'u1',
      'turn_steps:t1',
      'a1',
      'turn_steps:t2',
      'reply:u1',
    ])
  })
})
