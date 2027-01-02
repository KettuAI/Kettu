// What the DeepSeek Harness mapper makes of its session events, as dsh 0.3.0-rc.2 sends them.

import { describe, expect, it } from 'vitest'
import { applyPatches, threadEntries, threadFromSnapshot, type ThreadState } from '@shared/thread'
import { newTurnScope, type MapperContext, type MapperEffect } from '../session-updates'
import { SessionMapper, tokenTotals, toolFacts } from './mapper'
import type { SessionEvent } from './protocol'

const CWD = '/work/app'

function run(
  events: [string, unknown, number?][],
  options: { turnStartedAt?: number | null } = {},
) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'deepseek',
      projectPath: CWD,
      acpSessionId: 'kettu-1',
      status: 'running',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: options.turnStartedAt ?? null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  const mapper = new SessionMapper(CWD)
  const scope = newTurnScope()
  const effects: MapperEffect[] = []
  const unknown: string[] = []
  let n = 0
  events.forEach(([type, data, time], seq) => {
    const ctx: MapperContext = {
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: time ?? 1_000 + seq,
      nextId: () => `e:${++n}`,
      sessionIdFor: () => null,
    }
    const event: SessionEvent = { type, seq, time: 0, data } as SessionEvent
    const out = mapper.event(event, ctx)
    if (!out) unknown.push(type)
    else {
      thread = applyPatches(thread, out.patches)
      effects.push(...out.effects)
    }
  })
  return { thread, entries: threadEntries(thread), effects, unknown, mapper }
}

const assistant = (id: string, content: unknown[], usage?: unknown) =>
  [
    'assistant/message',
    { turn: 1, step: 1, message: { id, role: 'assistant', content }, ...(usage ? { usage } : {}) },
  ] as [string, unknown]

const call = (callId: string, name: string, args: unknown) =>
  ['tool/call', { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) }] as [
    string,
    unknown,
  ]

const result = (callId: string, text: string, extra: Record<string, unknown> = {}) =>
  [
    'tool/result',
    {
      turn: 1,
      step: 1,
      message: {
        id: `r-${callId}`,
        role: 'tool',
        toolCallId: callId,
        source: { kind: 'tool', callId },
        content: [{ type: 'text', text }],
        isError: extra.isError === true,
      },
      ...(extra.meta ? { meta: extra.meta } : {}),
      ...(extra.error ? { error: extra.error } : {}),
    },
  ] as [string, unknown]

describe('dsh output speed', () => {
  it('times each whole message from when its request went out', () => {
    const usage = (outputTokens: number) => ({ inputTokens: 1_000, outputTokens })
    const { thread } = run(
      [
        ['turn/start', { turn: 1 }, 1_000],
        [...assistant('a', [{ type: 'text', text: 'Reading.' }], usage(200)), 5_000],
        [...result('c1', 'ok'), 7_000],
        [...assistant('b', [{ type: 'text', text: 'Done.' }], usage(600)), 11_000],
      ],
      { turnStartedAt: 1_000 },
    )
    expect(thread.session.speed).toEqual({
      basis: 'overall',
      last: { tokens: 600, ms: 4_000, approx: false, firstTokenMs: null },
      recent: [
        { rate: 50, approx: false, tokens: 200 },
        { rate: 150, approx: false, tokens: 600 },
      ],
      turn: { since: 1_000, tokens: 800, ms: 8_000, requests: 2, approx: 0 },
      session: { tokens: 800, ms: 8_000, requests: 2, approx: 0 },
    })
  })
})

describe('dsh mapper', () => {
  it('shows a committed message as its thought and its reply', () => {
    const { entries } = run([
      assistant('m1', [
        { type: 'reasoning', text: 'Tool came back.' },
        { type: 'text', text: 'Done. All tool calls finished.' },
      ]),
    ])
    expect(entries.map((entry) => [entry.kind, entry.id])).toEqual([
      ['thought', 'm:m1#thought'],
      ['agent', 'm:m1'],
    ])
    expect(entries[1]).toMatchObject({
      markdown: 'Done. All tool calls finished.',
      streaming: false,
    })
  })

  it('runs a shell call from its call to its fenced output', () => {
    const { entries, effects } = run([
      call('toolu_2', 'bash', { description: 'Say hi', command: 'echo hi && ls' }),
      result('toolu_2', 'hi\n', { meta: { cwd: CWD } }),
    ])
    expect(entries[0]).toMatchObject({
      kind: 'tool',
      id: 't:toolu_2',
      toolKind: 'execute',
      title: 'echo hi && ls',
      rawInput: 'echo hi && ls',
      description: 'Say hi',
      status: 'completed',
      content: [{ type: 'markdown', markdown: '```\nhi\n```' }],
    })
    expect(effects.map((effect) => effect.kind === 'tool' && effect.phase)).toEqual([
      'started',
      'ended',
    ])
  })

  it('shows an edit with the diff dsh attaches to its result', () => {
    const { entries } = run([
      call('toolu_4', 'edit', { file_path: 'notes.txt', old_string: 'two', new_string: 'three' }),
      result('toolu_4', 'The file has been updated successfully.', {
        meta: {
          path: `${CWD}/notes.txt`,
          diffs: [{ path: `${CWD}/notes.txt`, oldText: 'one\ntwo', newText: 'one\nthree' }],
        },
      }),
    ])
    expect(entries[0]).toMatchObject({
      toolKind: 'edit',
      locations: [{ path: `${CWD}/notes.txt` }],
      content: [
        { type: 'diff', path: `${CWD}/notes.txt`, oldText: 'one\ntwo', newText: 'one\nthree' },
      ],
    })
  })

  it('keeps a new file as the call wrote it, since dsh gives a creation no diff', () => {
    const { entries } = run([
      call('toolu_3', 'write', { file_path: 'notes.txt', content: 'one\ntwo\n' }),
      result('toolu_3', 'Created file', {
        meta: { operation: 'create', path: `${CWD}/notes.txt`, diffs: [] },
      }),
    ])
    expect(entries[0]).toMatchObject({
      status: 'completed',
      content: [{ type: 'diff', path: `${CWD}/notes.txt`, oldText: null, newText: 'one\ntwo\n' }],
    })
  })

  it('shows no change for a file written over with what it already held', () => {
    const { entries } = run([
      call('toolu_3', 'write', { file_path: 'notes.txt', content: 'one\ntwo\n' }),
      result('toolu_3', 'Updated file', {
        meta: { operation: 'update', path: `${CWD}/notes.txt`, diffs: [] },
      }),
    ])
    expect(entries[0]).toMatchObject({ status: 'completed', content: [] })
  })

  it('maps apply_patch calls and resolves diffs from dsh 0.3.0 result meta', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: notes.txt',
      '@@',
      ' one',
      '-two',
      '+three',
      '*** End Patch',
    ].join('\n')
    const { entries } = run([
      call('toolu_ap1', 'apply_patch', { input: patch }),
      result('toolu_ap1', 'Success. Updated the following files:\nM notes.txt', {
        meta: {
          diffs: [{ path: 'notes.txt', oldText: 'one\ntwo', newText: 'one\nthree' }],
          stopped: false,
        },
      }),
    ])
    expect(entries[0]).toMatchObject({
      toolKind: 'edit',
      title: "Edit file 'notes.txt'",
      locations: [{ path: `${CWD}/notes.txt` }],
      status: 'completed',
      content: [
        { type: 'diff', path: `${CWD}/notes.txt`, oldText: 'one\ntwo', newText: 'one\nthree' },
      ],
    })
  })

  it('keeps creation diffs for apply_patch when dsh omits creation hunks, and appends stopped output', () => {
    const addPatch = ['*** Begin Patch', '*** Add File: made.txt', '+hello', '*** End Patch'].join(
      '\n',
    )
    const { entries } = run([
      call('toolu_ap2', 'apply_patch', { input: addPatch }),
      result('toolu_ap2', 'Success. Updated the following files:\nA made.txt', {
        meta: { diffs: [], stopped: false },
      }),
      call('toolu_ap3', 'apply_patch', {
        input: [
          '*** Begin Patch',
          '*** Update File: a.txt',
          '@@',
          '-old',
          '+new',
          '*** Delete File: gone.txt',
          '*** End Patch',
        ].join('\n'),
      }),
      result('toolu_ap3', 'Patch stopped after 1 of 2 operations.', {
        meta: {
          diffs: [{ path: 'a.txt', oldText: 'old', newText: 'new' }],
          stopped: true,
        },
      }),
    ])
    expect(entries[0]).toMatchObject({
      toolKind: 'edit',
      locations: [{ path: `${CWD}/made.txt` }],
      content: [{ type: 'diff', path: `${CWD}/made.txt`, oldText: null, newText: 'hello' }],
    })
    expect(entries[1]).toMatchObject({
      toolKind: 'edit',
      locations: [{ path: `${CWD}/a.txt` }, { path: `${CWD}/gone.txt` }],
      content: [
        { type: 'diff', path: `${CWD}/a.txt`, oldText: 'old', newText: 'new' },
        { type: 'markdown', markdown: 'Patch stopped after 1 of 2 operations.' },
      ],
    })
  })

  it('shows a failed call with its reason', () => {
    const { entries } = run([
      call('toolu_1', 'edit', { file_path: 'notes.txt', old_string: 'two', new_string: 'three' }),
      result('toolu_1', 'Error: cannot edit', { isError: true }),
    ])
    expect(entries[0]).toMatchObject({
      status: 'failed',
      content: [{ type: 'markdown', markdown: 'Error: cannot edit' }],
    })
  })

  it('turns todo_write into the plan and shows no row for it or for Kettu’s plan tool', () => {
    const todos = [
      { content: 'Run echo', status: 'in_progress' },
      { content: 'Read file', status: 'pending' },
    ]
    const { entries } = run([
      call('toolu_1', 'todo_write', { todos }),
      ['todo/write', { todos }],
      result('toolu_1', 'Updated todo list'),
      call('toolu_9', 'mcp__kettu__set_plan', { steps: [] }),
      ['todo/write', { todos: [{ ...todos[0], status: 'completed' }, todos[1]] }],
    ])
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      kind: 'plan',
      items: [
        { content: 'Run echo', status: 'completed' },
        { content: 'Read file', status: 'pending' },
      ],
    })
  })

  it('shows no row for a memory write, unless it failed and so wrote nothing', () => {
    const { entries } = run([
      call('toolu_1', 'mcp__kettu__remember', { title: 'a' }),
      result('toolu_1', 'Saved to project memory as a.'),
      call('toolu_2', 'mcp__kettu__forget_memory', { layer: 'project', id: 'b' }),
      result('toolu_2', 'No project memory entry has the id b.', { isError: true }),
    ])
    expect(entries.map((entry) => entry.id)).toEqual(['t:toolu_2'])
    expect(entries[0]).toMatchObject({ status: 'failed' })
  })

  it('shows a subagent as its session, and its call only when no subagent started', () => {
    const { entries } = run([
      call('toolu_7', 'subagent', { description: 'Child task', prompt: 'hi', name: 'kid' }),
      result('toolu_7', 'started kid'),
      call('toolu_8', 'subagent', { description: 'Again', prompt: 'hi', name: 'kid' }),
      result('toolu_8', 'Error: name kid is taken', { isError: true }),
    ])
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      id: 't:toolu_8',
      status: 'failed',
      title: 'Again',
      content: [{ type: 'markdown', markdown: 'Error: name kid is taken' }],
    })
  })

  it('names an MCP tool by its server and tool', () => {
    expect(toolFacts('mcp__probe__ping', {}, CWD).title).toBe('probe: ping')
  })

  it('reports a step’s tokens and the context window as the session’s usage', () => {
    const { thread, effects } = run([
      [
        'request/context',
        { provider: 'deepseek-official', model: 'deepseek-flash', contextWindow: 1048576 },
      ],
      assistant('m1', [{ type: 'text', text: 'hi' }], {
        inputTokens: 1200,
        outputTokens: 42,
        cacheReadTokens: 300,
        totalTokens: 1542,
      }),
    ])
    expect(thread.session.usage).toMatchObject({ used: 1542, size: 1048576 })
    expect(effects.some((effect) => effect.kind === 'request')).toBe(true)
  })

  it('keeps pending post-compaction usage on zero-token messages until a real call arrives', () => {
    let thread: ThreadState = threadFromSnapshot({
      session: {
        id: 's',
        agentId: 'deepseek',
        projectPath: CWD,
        acpSessionId: 'kettu-1',
        status: 'running',
        title: null,
        config: [],
        commands: [],
        usage: { used: 0, size: 1048576, cost: null, tokens: null, pending: true },
        error: null,
        turnStartedAt: null,
        turnStartUsed: null,
        createdAt: 0,
        updatedAt: 0,
        parentId: null,
        origin: 'user',
        subagent: null,
        routine: null,
        queue: [],
        queuePaused: false,
      },
      entries: [],
      seq: 0,
    })
    const mapper = new SessionMapper(CWD)
    const scope = newTurnScope()
    const effects: MapperEffect[] = []
    let n = 0
    const feed = (type: string, data: unknown, seq: number) => {
      const ctx: MapperContext = {
        thread,
        replaying: false,
        cancelling: false,
        scope,
        now: 1_000 + seq,
        nextId: () => `e:${++n}`,
        sessionIdFor: () => null,
      }
      const out = mapper.event({ type, seq, time: 0, data } as SessionEvent, ctx)
      if (out) {
        thread = applyPatches(thread, out.patches)
        effects.push(...out.effects)
      }
    }

    feed(
      assistant('m0', [{ type: 'text', text: '' }], { inputTokens: 0, outputTokens: 0 })[0],
      assistant('m0', [{ type: 'text', text: '' }], { inputTokens: 0, outputTokens: 0 })[1],
      0,
    )
    expect(thread.session.usage).toMatchObject({ used: 0, size: 1048576, pending: true })
    expect(effects).toEqual([])

    feed(
      assistant('m1', [{ type: 'text', text: 'hi' }], {
        inputTokens: 1200,
        outputTokens: 42,
        cacheReadTokens: 300,
      })[0],
      assistant('m1', [{ type: 'text', text: 'hi' }], {
        inputTokens: 1200,
        outputTokens: 42,
        cacheReadTokens: 300,
      })[1],
      1,
    )
    expect(thread.session.usage?.used).toBe(1542)
    expect(thread.session.usage?.pending).toBeUndefined()
    expect(thread.session.lastRequest).toMatchObject({
      input: 1200,
      cacheRead: 300,
      cacheWrite: null,
      output: 42,
    })
    expect(effects.some((effect) => effect.kind === 'request')).toBe(true)

    const countBefore = effects.length
    feed(
      assistant('m2', [{ type: 'text', text: '' }], { inputTokens: 0, outputTokens: 0 })[0],
      assistant('m2', [{ type: 'text', text: '' }], { inputTokens: 0, outputTokens: 0 })[1],
      2,
    )
    expect(thread.session.usage?.used).toBe(1542)
    expect(effects.slice(countBefore)).toEqual([])
  })

  it('keeps cache reads out of input, as dsh’s counts do not overlap', () => {
    expect(
      tokenTotals({
        inputTokens: 1200,
        outputTokens: 42,
        cacheReadTokens: 300,
        reasoningTokens: 5,
      }),
    ).toEqual({
      total: 1542,
      input: 1200,
      output: 42,
      thought: 5,
      cacheRead: 300,
      cacheWrite: null,
    })
  })

  it('lists only the commands that run beside the turn on the session board', () => {
    const job = (id: string, callId: string) => ({
      jobId: id,
      owner: 'kettu-1',
      kind: 'bash',
      label: `cmd ${id}`,
      startedAt: 5,
      toolCall: { callId, rootCallId: callId },
    })
    const { effects } = run([
      call('c1', 'bash', { command: 'echo hi' }),
      ['job/registered', job('j1', 'c1')],
      ['job/settled', { ...job('j1', 'c1'), status: 'completed', finishedAt: 6 }],
      result('c1', 'hi'),
      call('c2', 'bash', { command: 'pnpm dev', run_in_background: true }),
      ['job/registered', job('j2', 'c2')],
      call('c3', 'bash', { command: 'sleep 99' }),
      ['job/registered', job('j3', 'c3')],
      result('c3', '[still running after 30000ms; moved to background job j3]'),
    ])
    const tasks = effects.filter((effect) => effect.kind === 'tasks')
    expect(tasks.at(-1)).toMatchObject({
      tasks: [
        {
          id: 'j2',
          kind: 'shell',
          title: 'cmd j2',
          command: 'pnpm dev',
          status: 'running',
          stopCapability: 'process_tree',
        },
        {
          id: 'j3',
          kind: 'shell',
          title: 'cmd j3',
          command: 'sleep 99',
          status: 'running',
          stopCapability: 'process_tree',
        },
      ],
    })
  })

  it('keeps non-bash background jobs non-stoppable and settles running jobs cleanly', () => {
    const { mapper, effects } = run([
      call('c1', 'bash', { command: 'echo fg' }),
      [
        'job/registered',
        { jobId: 'fg', kind: 'bash', label: 'echo fg', startedAt: 1, toolCall: { callId: 'c1' } },
      ],
      call('c2', 'bash', { command: 'sleep 10', run_in_background: true }),
      [
        'job/registered',
        { jobId: 'sh1', kind: 'bash', label: 'sleep', startedAt: 2, toolCall: { callId: 'c2' } },
      ],
      call('c3', 'monitor', { run_in_background: true }),
      [
        'job/registered',
        {
          jobId: 'other1',
          kind: 'other',
          label: 'watch',
          startedAt: 3,
          toolCall: { callId: 'c3' },
        },
      ],
    ])
    const initial = effects.filter((e) => e.kind === 'tasks').at(-1)
    expect(initial).toMatchObject({
      tasks: [
        { id: 'sh1', kind: 'shell', command: 'sleep 10', stopCapability: 'process_tree' },
        { id: 'other1', kind: 'other', stopCapability: 'none' },
      ],
    })
    expect(mapper.jobById('fg')).toBeNull()
    expect(mapper.jobById('missing')).toBeNull()
    expect(mapper.jobById('sh1')?.command).toBe('sleep 10')

    const one = mapper.settleJobs('Stopped from board', 'sh1', true)
    expect(one?.effects[0]).toMatchObject({
      kind: 'tasks',
      tasks: [
        { id: 'sh1', status: 'stopped', summary: 'Stopped from board' },
        { id: 'other1', status: 'running' },
      ],
    })
    expect(mapper.settleJobs('Again', 'sh1')).toBeNull()
    expect(mapper.settleJobs('Empty id', '')).toBeNull()

    const rest = mapper.settleJobs('Process had already exited')
    expect(rest?.effects[0]).toMatchObject({
      kind: 'tasks',
      tasks: [
        { id: 'sh1', status: 'stopped', summary: 'Stopped from board' },
        { id: 'other1', status: 'stopped', summary: 'Process had already exited' },
      ],
    })
    expect(mapper.settleJobs('Again')).toBeNull()
  })

  it('separates shell kind from tool-call command and supports pwsh jobs', () => {
    const { mapper, effects } = run([
      call('c1', 'bash', { command: '', run_in_background: true }),
      [
        'job/registered',
        { jobId: 'no-cmd', kind: 'bash', label: 'empty', startedAt: 1, toolCall: { callId: 'c1' } },
      ],
      call('c2', 'pwsh', { command: 'Start-Sleep 30', run_in_background: true }),
      [
        'job/registered',
        { jobId: 'ps1', kind: 'pwsh', label: 'sleep', startedAt: 2, toolCall: { callId: 'c2' } },
      ],
      ['job/registered', { jobId: 'orphan', kind: 'bash', label: 'orphan', startedAt: 3 }],
    ])
    const tasks = effects.filter((e) => e.kind === 'tasks').at(-1)
    expect(tasks).toMatchObject({
      tasks: [
        { id: 'no-cmd', kind: 'shell', title: 'empty', stopCapability: 'none' },
        {
          id: 'ps1',
          kind: 'shell',
          title: 'sleep',
          command: 'Start-Sleep 30',
          stopCapability: 'process_tree',
        },
      ],
    })
    expect(mapper.jobById('no-cmd')?.command).toBeUndefined()
    expect(mapper.jobById('ps1')?.command).toBe('Start-Sleep 30')
    expect(mapper.jobById('orphan')).toBeNull()
  })

  it('preserves user stop status across job/settled race orderings and detects duplicate commands', () => {
    const { mapper, effects } = run([
      call('c1', 'bash', { command: 'sleep 99', run_in_background: true }),
      [
        'job/registered',
        { jobId: 'j1', kind: 'bash', label: 'sleep', startedAt: 1, toolCall: { callId: 'c1' } },
      ],
      call('c2', 'bash', { command: 'sleep 99', run_in_background: true }),
      [
        'job/registered',
        { jobId: 'j2', kind: 'bash', label: 'sleep', startedAt: 2, toolCall: { callId: 'c2' } },
      ],
      call('c3', 'bash', { command: 'sleep 50', run_in_background: true }),
      [
        'job/registered',
        { jobId: 'j3', kind: 'bash', label: 'sleep', startedAt: 3, toolCall: { callId: 'c3' } },
      ],
    ])
    const j1 = mapper.jobById('j1')!
    const j3 = mapper.jobById('j3')!
    expect(mapper.hasRunningCommand(j1)).toBe(true)
    expect(mapper.hasRunningCommand(j3)).toBe(false)

    // Ordering 1: user stop settles first, then job/settled arrives with failed.
    const stopped1 = mapper.settleJobs('Stopped from board', 'j1', true)
    expect(stopped1?.effects[0]).toMatchObject({
      tasks: expect.arrayContaining([
        expect.objectContaining({ id: 'j1', status: 'stopped', summary: 'Stopped from board' }),
      ]),
    })
    const ctx = {
      thread: threadFromSnapshot({
        session: {
          id: 's',
          agentId: 'deepseek',
          projectPath: '/repo',
          acpSessionId: 'kettu-1',
          status: 'running',
          title: null,
          config: [],
          commands: [],
          usage: null,
          error: null,
          turnStartedAt: null,
          turnStartUsed: null,
          createdAt: 0,
          updatedAt: 0,
          parentId: null,
          origin: 'user',
          subagent: null,
          routine: null,
          queue: [],
          queuePaused: false,
        },
        entries: [],
        seq: 0,
      }),
      scope: newTurnScope(),
      now: 100,
      replaying: false,
      cancelling: false,
      nextId: () => 'x',
      sessionIdFor: () => null,
    }
    const lateSettled = mapper.event(
      {
        type: 'job/settled',
        seq: 1,
        time: 100,
        data: { jobId: 'j1', kind: 'bash', status: 'failed', finishedAt: 100, detail: 'signal 15' },
      },
      ctx,
    )
    expect(lateSettled?.effects).toEqual([])
    expect(mapper.jobById('j1')).toMatchObject({
      status: 'stopped',
      summary: 'Stopped from board',
    })
    expect(mapper.hasRunningCommand(mapper.jobById('j2')!)).toBe(false)

    // Ordering 2: job/settled arrives first during grace wait, then user stop overrides it.
    mapper.event(
      {
        type: 'job/settled',
        seq: 2,
        time: 200,
        data: { jobId: 'j2', kind: 'bash', status: 'failed', finishedAt: 200, detail: 'signal 15' },
      },
      ctx,
    )
    expect(mapper.jobById('j2')).toMatchObject({
      status: 'failed',
      endedAt: 200,
      summary: 'signal 15',
    })
    const override = mapper.settleJobs('Stopped from board', 'j2', true)
    expect(override?.effects[0]).toMatchObject({
      tasks: expect.arrayContaining([
        expect.objectContaining({
          id: 'j2',
          status: 'stopped',
          endedAt: 200,
          summary: 'Stopped from board',
        }),
      ]),
    })
    expect(effects.length).toBeGreaterThan(0)
  })

  it('finds the open question call a question without an id answers', () => {
    const { mapper, thread } = run([
      call('toolu_6', 'ask_user_question', {
        questions: [{ id: 'color', question: 'Which color?' }],
      }),
    ])
    const ctx = { thread } as MapperContext
    expect(mapper.openCall('ask_user_question', ctx)).toBe('toolu_6')
    expect(threadEntries(thread)[0]).toMatchObject({ question: 'Which color?' })
  })

  it('leaves events it does not show to the caller', () => {
    const { unknown } = run([
      ['agent/inbox/spliced', {}],
      ['approval/asked', {}],
    ])
    expect(unknown).toEqual(['agent/inbox/spliced', 'approval/asked'])
  })
})
