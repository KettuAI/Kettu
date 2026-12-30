import { describe, expect, it } from 'vitest'
import type { FromKettuEvent, ThreadEntry, ThreadState } from '@shared/thread'
import { buildItems, lastSent, signatureOf } from '../features/session/thread-items'

function threadState(entries: ThreadEntry[]): ThreadState {
  return {
    session: {
      id: 's1',
      agentId: 'antigravity',
      projectPath: '/repo',
      title: 'Test',
      origin: 'user',
      status: 'idle',
      commands: [],
      config: [],
      turnStartedAt: null,
    },
    order: entries.map((entry) => entry.id),
    byId: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
    hasOlder: false,
    loadingOlder: false,
  } as unknown as ThreadState
}

function userEntry(
  id: string,
  text: string,
  extra: Partial<Extract<ThreadEntry, { kind: 'user' }>> = {},
): ThreadEntry {
  return {
    kind: 'user',
    id,
    content: [{ type: 'text', text }],
    at: 1,
    ...extra,
  }
}

function dividerEntry(id: string, event: FromKettuEvent): ThreadEntry {
  return userEntry(id, 'Continue from where you left off.', {
    kettu: true,
    from: { sessionId: '', title: '', report: false, event },
  })
}

function editTool(id: string, path: string): ThreadEntry {
  return {
    kind: 'tool',
    id,
    title: `Edit ${path}`,
    toolKind: 'edit',
    status: 'completed',
    content: [{ type: 'diff', path, oldText: 'a\n', newText: 'b\n' }],
    locations: [{ path }],
    permission: null,
    permissionResult: null,
  }
}

function execTool(id: string, title: string): ThreadEntry {
  return {
    kind: 'tool',
    id,
    title,
    toolKind: 'execute',
    status: 'completed',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
  }
}

function agentEntry(id: string, markdown: string): ThreadEntry {
  return {
    kind: 'agent',
    id,
    markdown,
    attachments: [],
    streaming: false,
    at: 2,
  }
}

function thoughtEntry(id: string, markdown: string): ThreadEntry {
  return {
    kind: 'thought',
    id,
    markdown,
    streaming: false,
  }
}

function turnEnd(id: string): ThreadEntry {
  return {
    kind: 'turn_end',
    id,
    stopReason: 'end_turn',
    durationMs: 1000,
  }
}

describe('signatureOf Kettu divider events and multi-round tool accumulation', () => {
  it('keeps pre-restart edits attached to the final reply across update-restart and background-ended rounds', () => {
    const state = threadState([
      userEntry('u1', '按推荐的'),
      editTool('t-edit-1', '/repo/a.ts'),
      editTool('t-edit-2', '/repo/b.ts'),
      dividerEntry('u-resumed', { kind: 'resumed', reason: 'update', version: '0.1.111' }),
      execTool('t-test', 'pnpm test'),
      agentEntry('a1', '正在等待单元测试执行完成'),
      turnEnd('e1'),
      {
        kind: 'notice',
        id: 'n-bg',
        severity: 'info',
        title: '后台任务结束',
        backgroundEnded: true,
      },
      execTool('t-verify', 'chrome verify'),
      agentEntry('a2', '校验全部通过，回我 OK 即可提交'),
      turnEnd('e2'),
    ])

    const signature = signatureOf(state)
    expect(signature).toBe('uttotaebtae')
    expect(lastSent(state.order, signature)).toBe('u1')

    const items = buildItems(state.order, signature, false, true)
    expect(items.some((item) => item.type === 'entry' && item.id === 'n-bg')).toBe(false)
    const replies = items.filter(
      (item): item is Extract<typeof item, { type: 'reply' }> => item.type === 'reply',
    )
    expect(replies).toMatchObject([
      { agentIds: ['a1'], toolIds: [] },
      { agentIds: ['a2'], toolIds: ['t-edit-1', 't-edit-2', 't-test', 't-verify'] },
    ])
  })

  it('treats all Kettu continuation divider events as non-turn-boundary entries', () => {
    const events: FromKettuEvent[] = [
      { kind: 'resumed', reason: 'update', version: '0.1.111' },
      { kind: 'resumed', reason: 'restart' },
      { kind: 'resumed', reason: 'crash' },
      { kind: 'retried' },
      { kind: 'file_access_reopened' },
      { kind: 'file_access_allowed', label: 'Documents' },
    ]
    for (const event of events) {
      const state = threadState([
        userEntry('u1', 'fix it'),
        editTool('t1', '/repo/a.ts'),
        dividerEntry('u-div', event),
        agentEntry('a1', 'done'),
        turnEnd('e1'),
      ])
      const signature = signatureOf(state)
      expect(signature).toBe('utoae')
      const replies = buildItems(state.order, signature, false, true).filter(
        (item): item is Extract<typeof item, { type: 'reply' }> => item.type === 'reply',
      )
      expect(replies).toMatchObject([{ agentIds: ['a1'], toolIds: ['t1'] }])
    }
  })
})

describe('mid-turn steer turn_steps grouping (#13477)', () => {
  it('keeps pre-steer partial assistant text in the main stream when tool calls happen after the steer', () => {
    const state = threadState([
      userEntry('u1', 'Inspect the build'),
      thoughtEntry('h1', 'Initial thought'),
      agentEntry('a1', 'Partial answer emitted before steering'),
      userEntry('s1', 'Switch to checking tests', { steered: true }),
      execTool('t1', 'pnpm test'),
      agentEntry('a2', 'Tests pass.'),
      turnEnd('e1'),
    ])

    const signature = signatureOf(state)
    expect(signature).toBe('uhastae')

    const items = buildItems(state.order, signature, false, true)
    expect(items.map((item) => (item.type === 'entry' ? item.id : item.type))).toEqual([
      'u1',
      'turn_steps',
      'a1',
      's1',
      'turn_steps',
      'a2',
      'reply',
    ])
    expect(items[1]).toMatchObject({ type: 'turn_steps', ids: ['h1'] })
    expect(items[4]).toMatchObject({ type: 'turn_steps', ids: ['t1'] })
  })

  it('does not fold pre-steer partial assistant text into turn_steps when a trailing thought precedes the steer', () => {
    const state = threadState([
      userEntry('u1', 'Explain the architecture'),
      agentEntry('a1', 'First part of the answer before steer'),
      thoughtEntry('h1', 'Interleaved trailing thought'),
      userEntry('s1', 'Run the linter too', { steered: true }),
      execTool('t1', 'pnpm lint'),
      agentEntry('a2', 'Lint is clean.'),
      turnEnd('e1'),
    ])

    const signature = signatureOf(state)
    expect(signature).toBe('uahstae')

    const items = buildItems(state.order, signature, false, true)
    expect(items.map((item) => (item.type === 'entry' ? item.id : item.type))).toEqual([
      'u1',
      'a1',
      'turn_steps',
      's1',
      'turn_steps',
      'a2',
      'reply',
    ])
    expect(items[2]).toMatchObject({ type: 'turn_steps', ids: ['h1'] })
    expect(items[4]).toMatchObject({ type: 'turn_steps', ids: ['t1'] })
  })

  it('preserves pre-steer partial text across multiple steers while still folding pre-tool commentary', () => {
    const state = threadState([
      userEntry('u1', 'Audit and fix'),
      thoughtEntry('h1', 'Plan'),
      agentEntry('a0', 'Checking file first'),
      editTool('t0', '/repo/a.ts'),
      agentEntry('a1', 'Updated a.ts, next looking at b.ts'),
      thoughtEntry('h2', 'Considering b.ts'),
      userEntry('s1', 'Also check c.ts', { steered: true }),
      execTool('t1', 'rg foo c.ts'),
      agentEntry('a2', 'Checked c.ts'),
      thoughtEntry('h3', 'Wrapping up'),
      userEntry('s2', 'Run typecheck', { steered: true }),
      execTool('t2', 'pnpm typecheck:fast'),
      agentEntry('a3', 'All clean.'),
      turnEnd('e1'),
    ])

    const signature = signatureOf(state)
    expect(signature).toBe('uhatahstahstae')

    const items = buildItems(state.order, signature, false, true)
    expect(items.map((item) => (item.type === 'entry' ? item.id : item.type))).toEqual([
      'u1',
      'turn_steps',
      'a1',
      'turn_steps',
      's1',
      'turn_steps',
      'a2',
      'turn_steps',
      's2',
      'turn_steps',
      'a3',
      'reply',
    ])
    expect(items[1]).toMatchObject({ type: 'turn_steps', ids: ['h1', 'a0', 't0'] })
    expect(items[3]).toMatchObject({ type: 'turn_steps', ids: ['h2'] })
    expect(items[5]).toMatchObject({ type: 'turn_steps', ids: ['t1'] })
    expect(items[7]).toMatchObject({ type: 'turn_steps', ids: ['h3'] })
    expect(items[9]).toMatchObject({ type: 'turn_steps', ids: ['t2'] })
  })
})
