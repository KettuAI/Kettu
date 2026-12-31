// What the Pi mapper makes of the events and stored entries of `pi --mode rpc`, as pi 1.5.2 and
// 0.81.0 sent them.

import { describe, expect, it } from 'vitest'
import { cacheHitOf } from '@shared/prompt-cache'
import {
  applyPatches,
  isStepInfoNotice,
  threadEntries,
  threadFromSnapshot,
  type Patch,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import { newTurnScope, type MapperContext, type MapperEffect } from '../session-updates'
import abort from './fixtures/abort.json'
import stored from './fixtures/entries.json'
import old from './fixtures/old-081.json'
import failed from './fixtures/provider-error.json'
import reply from './fixtures/reply.json'
import skill from './fixtures/skill.json'
import steer from './fixtures/steer.json'
import thinking from './fixtures/thinking.json'
import tools from './fixtures/tools.json'
import {
  activeBranch,
  forkEntry,
  isMachineSubagentTitle,
  mcpTool,
  piLastRequest,
  rewindEntry,
  SessionMapper,
  TIMESTAMP_REF_PREFIX,
  tokenTotals,
  toolFacts,
  typedText,
} from './mapper'
import type { PiEntry, PiEvent } from './protocol'

const CWD = '/work/app'

function fresh(): ThreadState {
  return threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'pi',
      projectPath: CWD,
      acpSessionId: 'pi-1',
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
  })
}

interface Run {
  thread: ThreadState
  entries: ThreadEntry[]
  effects: MapperEffect[]
  unknown: string[]
  patches: Patch[]
}

/** Maps events, or stored entries when `replaying`, each against the thread the ones before left. */
function run(
  records: readonly unknown[],
  options: { replaying?: boolean; before?: Record<string, string | null> } = {},
): Run {
  let thread = fresh()
  const mapper = new SessionMapper(CWD)
  mapper.setContextWindow(1_000_000)
  const scope = newTurnScope()
  const effects: MapperEffect[] = []
  const unknown: string[] = []
  const patches: Patch[] = []
  let n = 0
  records.forEach((record, seq) => {
    const ctx: MapperContext = {
      thread,
      replaying: options.replaying === true,
      cancelling: false,
      scope,
      now: 1_000 + seq * 10,
      nextId: () => `e:${++n}`,
      sessionIdFor: () => null,
    }
    const event = record as PiEvent & { toolCallId?: string }
    const out = options.replaying
      ? mapper.entry(record as PiEntry, ctx)
      : mapper.event(event, ctx, event.toolCallId ? options.before?.[event.toolCallId] : undefined)
    if (!out) unknown.push((record as { type: string }).type)
    else {
      patches.push(...out.patches)
      thread = applyPatches(thread, out.patches)
      effects.push(...out.effects)
    }
  })
  return { thread, entries: threadEntries(thread), effects, unknown, patches }
}

const rows = (entries: readonly ThreadEntry[]) =>
  entries.map((entry) =>
    entry.kind === 'tool'
      ? [entry.kind, entry.status, entry.title]
      : entry.kind === 'agent' || entry.kind === 'thought'
        ? [entry.kind, entry.markdown]
        : [entry.kind],
  )

describe('a reply', () => {
  it('streams into one message named after its time, and ends it', () => {
    const { entries, thread, effects } = run(reply)
    expect(entries).toEqual([
      {
        kind: 'agent',
        id: 'm:1795102903400-0',
        markdown: 'pong',
        attachments: [],
        streaming: false,
        at: expect.any(Number),
      },
    ])
    expect(thread.session.usage).toMatchObject({ used: 3216, size: 1_000_000 })
    expect(thread.session.lastRequest).toEqual({
      at: 1_010,
      input: 2956,
      cacheRead: 256,
      cacheWrite: 0,
      output: 4,
      ms: 3217,
    })
    expect(cacheHitOf(thread.session.lastRequest)).toMatchObject({
      cacheRead: 256,
      cacheWrite: 0,
      uncachedInput: 2956,
      totalInput: 3212,
      share: 256 / 3212,
    })
    expect(effects).toEqual([{ kind: 'request', cache: { read: 256, written: 0 } }])
  })

  it('is a message while it still streams', () => {
    const upTo = reply.findIndex(
      (event) => event.type === 'message_end' && event.message?.role === 'assistant',
    )
    const { entries } = run(reply.slice(0, upTo))
    expect(entries).toMatchObject([{ kind: 'agent', markdown: 'pong', streaming: true }])
  })

  it('keeps a thought apart from the text after it, and times it', () => {
    const { entries } = run(thinking)
    expect(entries).toMatchObject([
      {
        kind: 'thought',
        id: 'm:1795103333534-0',
        markdown: '**Preparing red image**',
        streaming: false,
      },
      { kind: 'agent', id: 'm:1795103333534-1', markdown: 'Red' },
    ])
    expect((entries[0] as { durationMs?: number }).durationMs).toBeGreaterThanOrEqual(0)
  })

  it('shows nothing of the prompt pi echoes, which the host already shows', () => {
    expect(rows(run(skill).entries)).toEqual([['agent', 'skill loaded']])
  })

  it('adds nothing for a reply the provider refused, which the turn reports', () => {
    const { entries, thread } = run(failed)
    expect(entries).toEqual([])
    expect(thread.session.usage).toBeNull()
  })

  it('goes on through a message sent into the run', () => {
    expect(rows(run(steer).entries)).toEqual([
      ['tool', 'completed', 'sleep 4'],
      ['agent', 'Otter'],
      ['agent', 'bye'],
    ])
  })
})

describe('tool calls', () => {
  const { entries, effects } = run(tools)

  it('show a read with its file and what it read', () => {
    expect(entries[0]).toMatchObject({
      kind: 'tool',
      id: 't:call_4528bbefcfa34bda82dd7521',
      status: 'completed',
      toolKind: 'read',
      title: "Read file 'notes.txt'",
      locations: [{ path: '/work/app/notes.txt' }],
      content: [{ type: 'markdown', markdown: '```\nhello from notes\nline two\nline three\n```' }],
    })
  })

  it("show an edit as the hunks of pi's own patch, at the line it changed first", () => {
    expect(entries[2]).toMatchObject({
      toolKind: 'edit',
      title: "Edit file 'notes.txt'",
      locations: [{ path: '/work/app/notes.txt', line: 2 }],
      content: [
        {
          type: 'diff',
          path: '/work/app/notes.txt',
          oldStart: 1,
          newStart: 1,
          oldText: 'hello from notes\nline two\nline three',
          newText: 'hello from notes\nline 2\nline three',
        },
      ],
    })
  })

  it('marks a write as beforeUnknown while nobody read what it replaced, and clean when confirmed absent', () => {
    expect(entries[3]).toMatchObject({
      toolKind: 'edit',
      title: "Write file 'out.txt'",
      content: [
        {
          type: 'diff',
          path: '/work/app/out.txt',
          oldText: null,
          newText: 'made by pi\n',
          beforeUnknown: true,
        },
      ],
    })
    const call = 'call_96ddf24f0313431db56cca5b'
    const confirmedNew = run(tools, { before: { [call]: null } }).entries[3]
    expect(confirmedNew).toMatchObject({
      content: [
        { type: 'diff', path: '/work/app/out.txt', oldText: null, newText: 'made by pi\n' },
      ],
    })
    if (confirmedNew?.kind === 'tool' && confirmedNew.content[0]?.type === 'diff') {
      expect(confirmedNew.content[0].beforeUnknown).toBeUndefined()
    }
  })

  it('show a write against the text its file held before, keeping unchanged writes as no-op edits', () => {
    const call = 'call_96ddf24f0313431db56cca5b'
    const withBefore = run(tools, { before: { [call]: 'older\n' } }).entries[3]
    expect(withBefore).toMatchObject({
      content: [{ type: 'diff', oldText: 'older\n', newText: 'made by pi\n' }],
    })
    const withCrlf = run(tools, { before: { [call]: 'older\r\n' } }).entries[3]
    expect(withCrlf).toMatchObject({
      content: [{ type: 'diff', oldText: 'older\n', newText: 'made by pi\n', oldEol: 'crlf' }],
    })
    // An unchanged write to an existing file must never turn into oldText: null (which undo deletes).
    const sameAsWritten = run(tools, { before: { [call]: 'made by pi\n' } }).entries[3]
    expect(sameAsWritten).toMatchObject({
      content: [{ type: 'diff', oldText: 'made by pi\n', newText: 'made by pi\n' }],
    })
  })

  it('show a command with its output fenced', () => {
    expect(entries[4]).toMatchObject({
      toolKind: 'execute',
      title: 'wc -l notes.txt',
      rawInput: 'wc -l notes.txt',
      content: [{ type: 'markdown', markdown: '```\n       3 notes.txt\n```' }],
    })
  })

  it('report each call once as started and once as ended', () => {
    const phases = effects.flatMap((effect) => (effect.kind === 'tool' ? [effect.phase] : []))
    expect(phases).toEqual(Array.from({ length: 4 }, () => ['started', 'ended']).flat())
  })

  it('fail a command the user stopped', () => {
    expect(run(abort).entries).toMatchObject([
      {
        kind: 'tool',
        status: 'failed',
        title: 'sleep 30',
        content: [{ type: 'markdown', markdown: 'Command aborted' }],
      },
    ])
  })

  it('read the call a block starts from the message so far, as pi 0.81.0 names it', () => {
    expect(rows(run(old).entries)).toEqual([
      ['tool', 'completed', "Read file 'notes.txt'"],
      ['thought', 'Now edit.'],
      ['tool', 'completed', "Edit file 'notes.txt'"],
      ['tool', 'completed', 'wc -l notes.txt'],
      ['agent', 'Done. `notes.txt` now reads "hallo from notes" and has 2 lines.'],
    ])
  })
})

describe('what a call shows before its result', () => {
  it("titles pi's own tools, with the file each names", () => {
    expect(toolFacts('read', { path: 'src/a.ts', offset: 40 }, CWD)).toMatchObject({
      toolKind: 'read',
      locations: [{ path: '/work/app/src/a.ts', line: 40 }],
    })
    expect(toolFacts('edit', { path: '/abs/b.ts', oldText: 'a', newText: 'b' }, CWD)).toMatchObject(
      {
        toolKind: 'edit',
        content: [{ type: 'diff', path: '/abs/b.ts', oldText: 'a', newText: 'b' }],
      },
    )
    expect(
      toolFacts('edit', { path: 'b.ts', edits: '[{"oldText":"x","newText":"y"}]' }, CWD).content,
    ).toEqual([{ type: 'diff', path: '/work/app/b.ts', oldText: 'x', newText: 'y' }])
    expect(toolFacts('bash', { command: 'ls\r\n-la' }, CWD)).toMatchObject({
      toolKind: 'execute',
      title: 'ls\n-la',
      rawInput: 'ls\n-la',
    })
    expect(toolFacts('grep', { pattern: 'TODO', path: 'src' }, CWD).toolKind).toBe('search')
    expect(toolFacts('codemode', { code: 'text(1)' }, CWD)).toMatchObject({
      toolKind: 'execute',
      rawInput: 'text(1)',
    })
  })

  it('names an MCP tool by its server and tool, and any other tool by its name', () => {
    expect(mcpTool('mcp__kettu__read_artifact')).toEqual({ server: 'kettu', tool: 'read_artifact' })
    expect(mcpTool('mcp__my_server__do__it')).toEqual({ server: 'my_server', tool: 'do__it' })
    expect(mcpTool('bash')).toBeNull()
    expect(toolFacts('mcp__kettu__read_artifact', { id: 'a1' }, CWD)).toMatchObject({
      title: 'kettu: read_artifact',
      toolKind: 'other',
    })
    expect(toolFacts('ask_question', {}, CWD)).toMatchObject({ title: 'ask_question', content: [] })
  })
})

describe("Kettu's own tools", () => {
  const call = (id: string, name: string, isError = false): unknown[] => [
    { type: 'tool_execution_start', toolCallId: id, toolName: name, args: { title: 't' } },
    {
      type: 'tool_execution_end',
      toolCallId: id,
      toolName: name,
      result: { content: [{ type: 'text', text: isError ? 'no such entry' : 'saved' }] },
      isError,
    },
  ]

  it('show no row for the plan and memory writes, unless a write fails', () => {
    const { entries } = run([
      ...call('c1', 'mcp__kettu__set_plan'),
      ...call('c2', 'mcp__kettu__remember'),
      ...call('c3', 'mcp__kettu__update_memory', true),
      ...call('c4', 'mcp__kettu__read_memory'),
    ])
    expect(rows(entries)).toEqual([
      ['tool', 'failed', 'kettu: update_memory'],
      ['tool', 'completed', 'kettu: read_memory'],
    ])
  })
})

describe('a running command', () => {
  it('shows its output as it grows, not more often than the thread can take', () => {
    const update = (text: string) => ({
      type: 'tool_execution_update',
      toolCallId: 'c1',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text }] },
    })
    const start = {
      type: 'tool_execution_start',
      toolCallId: 'c1',
      toolName: 'bash',
      args: { command: 'make' },
    }
    // Events are 10 ms apart here: the first update shows, and the next 150 ms after it.
    const some = run([start, ...Array.from({ length: 15 }, (_, i) => update(`line ${i}`))])
    expect(some.entries[0]).toMatchObject({
      status: 'in_progress',
      content: [{ type: 'markdown', markdown: '```\nline 0\n```' }],
    })
    const more = run([start, ...Array.from({ length: 16 }, (_, i) => update(`line ${i}`))])
    expect(more.entries[0]).toMatchObject({
      content: [{ type: 'markdown', markdown: '```\nline 15\n```' }],
    })

    // 输出按前缀递增时仅发 entry.appendOutput 增量；发生覆盖回写时自动回退 entry.update
    const filler = Array.from({ length: 14 }, () => update('a\n'))
    const growing = run([start, update('a\n'), ...filler, update('a\nb\n')])
    expect(growing.patches.filter((p) => p.op === 'entry.appendOutput')).toEqual([
      { op: 'entry.appendOutput', id: 't:c1', text: 'a\n' },
      { op: 'entry.appendOutput', id: 't:c1', text: 'b\n' },
    ])
    expect(growing.entries[0]).toMatchObject({
      content: [{ type: 'markdown', markdown: '```\na\nb\n```' }],
    })
  })
})

describe('other events', () => {
  it('draw a compaction as a divider with its summary, or with why it failed', () => {
    const done = run([
      { type: 'compaction_start', reason: 'manual' },
      { type: 'compaction_end', reason: 'manual', result: { summary: 'So far: A, B.' } },
    ])
    expect(done.entries).toMatchObject([
      { kind: 'compaction', status: 'completed', summary: 'So far: A, B.' },
    ])
    const none = run([
      { type: 'compaction_start', reason: 'manual' },
      { type: 'compaction_end', aborted: false, errorMessage: 'Nothing to compact' },
    ])
    expect(none.entries).toMatchObject([
      { kind: 'compaction', status: 'failed', summary: 'Nothing to compact' },
    ])
    const stopped = run([{ type: 'compaction_start' }, { type: 'compaction_end', aborted: true }])
    expect(stopped.entries).toMatchObject([{ kind: 'compaction', status: 'cancelled' }])
  })

  it('show a retry, an extension notification and a new session name', () => {
    const { entries, effects, thread } = run([
      { type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: '529' },
      {
        type: 'extension_ui_request',
        id: 'n1',
        method: 'notify',
        message: 'MCP servers need attention:\n  docs: failed: HTTP 500\nRun /mcp to fix.',
        notifyType: 'warning',
      },
      { type: 'session_info_changed', name: 'Refactor auth' },
    ])
    expect(entries).toMatchObject([
      { kind: 'notice', severity: 'warning', description: '529' },
      {
        kind: 'notice',
        severity: 'warning',
        title: 'MCP servers need attention',
        description: 'docs: failed: HTTP 500',
      },
    ])
    expect(thread.session.title).toBe('Refactor auth')
    expect(effects).toEqual([
      {
        kind: 'modelRetry',
        attempt: 1,
        maxAttempts: 3,
        error: '529',
        nextRetryAt: 3000,
        observedAt: 1000,
      },
      { kind: 'title', title: 'Refactor auth' },
    ])
  })

  it('maps info extension notifications as collapsible step info notices while keeping warning and error top-level (#4559)', () => {
    const { entries } = run([
      {
        type: 'extension_ui_request',
        id: 'n-info',
        method: 'notify',
        message: 'RTK: git status -> rtk git status',
        notifyType: 'info',
      },
      {
        type: 'extension_ui_request',
        id: 'n-default',
        method: 'notify',
        message: 'RTK: saved 82% tokens',
      },
      {
        type: 'extension_ui_request',
        id: 'n-warn',
        method: 'notify',
        message: 'RTK binary missing',
        notifyType: 'warning',
      },
      {
        type: 'extension_ui_request',
        id: 'n-err',
        method: 'notify',
        message: 'RTK rewrite failed',
        notifyType: 'error',
      },
    ])
    expect(entries).toMatchObject([
      { kind: 'notice', severity: 'info', title: 'RTK: git status -> rtk git status' },
      { kind: 'notice', severity: 'info', title: 'RTK: saved 82% tokens' },
      { kind: 'notice', severity: 'warning', title: 'RTK binary missing' },
      { kind: 'notice', severity: 'error', title: 'RTK rewrite failed' },
    ])
    expect(entries.map((entry) => isStepInfoNotice(entry))).toEqual([true, true, false, false])
  })

  it("leave what belongs to the run or to pi's terminal UI to the connection", () => {
    const { unknown } = run([
      { type: 'agent_start' },
      { type: 'queue_update', steering: [], followUp: [] },
      {
        type: 'extension_ui_request',
        id: 's1',
        method: 'setStatus',
        statusKey: 'k',
        statusText: 'v',
      },
      { type: 'something_new' },
    ])
    expect(unknown).toEqual([
      'agent_start',
      'queue_update',
      'extension_ui_request',
      'something_new',
    ])
  })
})

describe('the usage', () => {
  it("keeps a reply's cached input out of its input, as Kettu's totals do", () => {
    expect(
      tokenTotals({
        input: 100,
        output: 20,
        cacheRead: 3000,
        cacheWrite: 50,
        reasoning: 5,
        totalTokens: 3170,
      }),
    ).toEqual({ total: 3170, input: 100, output: 20, thought: 5, cacheRead: 3000, cacheWrite: 50 })
    expect(
      tokenTotals({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }),
    ).toBeNull()
  })

  it("sums a reply's total from its parts when the provider reported none", () => {
    expect(
      tokenTotals({ input: 100, output: 20, cacheRead: 3000, cacheWrite: 50, totalTokens: 0 }),
    ).toEqual({
      total: 3170,
      input: 100,
      output: 20,
      thought: null,
      cacheRead: 3000,
      cacheWrite: 50,
    })
  })

  it("takes pi's own count of the context and the session's cost once a turn settled", () => {
    let thread = fresh()
    const mapper = new SessionMapper(CWD)
    const ctx = (): MapperContext => ({
      thread,
      replaying: false,
      cancelling: false,
      scope: newTurnScope(),
      now: 1,
      nextId: () => 'e:1',
      sessionIdFor: () => null,
    })
    const out = mapper.stats(
      { cost: 0.0123, contextUsage: { tokens: 6291, contextWindow: 512_000, percent: 1.2 } },
      ctx(),
    )
    thread = applyPatches(thread, out!.patches)
    expect(thread.session.usage).toEqual({
      used: 6291,
      size: 512_000,
      cost: { amount: 0.0123, currency: 'USD' },
      tokens: null,
    })
    // Right after a compaction pi reports null tokens, so usage enters pending until the next reply.
    const after = mapper.stats(
      { contextUsage: { tokens: null, contextWindow: 512_000, percent: null } },
      ctx(),
    )
    const afterCompaction = applyPatches(thread, after!.patches).session.usage
    expect(afterCompaction).toMatchObject({ used: 0, size: 512_000, pending: true })
    expect(afterCompaction?.cache).toBeUndefined()

    // compaction_end also marks existing usage pending and clears lastRequest immediately.
    const compactionOut = run([
      { type: 'compaction_start', reason: 'manual' },
      { type: 'compaction_end', reason: 'manual', result: { summary: 'Earlier.' } },
    ])
    expect(compactionOut.thread.session.lastRequest).toBeNull()
    const mapperWithUsage = new SessionMapper('/repo')
    let t2 = applyPatches(
      thread,
      mapperWithUsage.stats(
        { cost: 0.05, contextUsage: { tokens: 120_000, contextWindow: 200_000, percent: 60 } },
        ctx(),
      )!.patches,
    )
    const endPatches = mapperWithUsage.event(
      { type: 'compaction_end', reason: 'manual', result: { summary: 'Compacted.' } },
      { ...ctx(), thread: t2 },
    )!.patches
    t2 = applyPatches(t2, endPatches)
    expect(t2.session.usage).toMatchObject({ used: 0, size: 200_000, pending: true })
    expect(t2.session.lastRequest).toBeNull()

    // Fallback stats() transition to pending (null tokens with prior positive usage) also clears lastRequest.
    const mapperFallback = new SessionMapper('/repo')
    const withLastReq = applyPatches(thread, [
      ...mapperFallback.stats(
        { contextUsage: { tokens: 120_000, contextWindow: 200_000, percent: 60 } },
        ctx(),
      )!.patches,
      {
        op: 'session.update',
        changes: {
          lastRequest: {
            at: 1_000,
            input: 1_000,
            cacheRead: 9_000,
            cacheWrite: null,
            output: 100,
            ms: 500,
          },
        },
      },
    ])
    const fallbackOut = mapperFallback.stats(
      { contextUsage: { tokens: null, contextWindow: 200_000, percent: null } },
      { ...ctx(), thread: withLastReq },
    )
    const fallbackState = applyPatches(withLastReq, fallbackOut!.patches)
    expect(fallbackState.session.usage).toMatchObject({ used: 0, size: 200_000, pending: true })
    expect(fallbackState.session.lastRequest).toBeNull()
    expect(mapper.stats({}, ctx())).toBeNull()
  })

  it('records lastRequest cache hit metrics for live Pi replies and skips aborted or errored ones', () => {
    const thinkingRun = run(thinking)
    expect(thinkingRun.thread.session.lastRequest).toEqual({
      at: 1_010,
      input: 241,
      cacheRead: 6016,
      cacheWrite: 0,
      output: 19,
      ms: 3606,
    })
    expect(cacheHitOf(thinkingRun.thread.session.lastRequest)).toMatchObject({
      cacheRead: 6016,
      cacheWrite: 0,
      uncachedInput: 241,
      totalInput: 6257,
      share: 6016 / 6257,
    })

    // Cache write counts in totalInput for hit-share calculation (Anthropic-style usage).
    const writeRun = run([
      { type: 'message_start', message: { role: 'assistant', timestamp: 2_000 } },
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Done' }],
          stopReason: 'stop',
          usage: {
            input: 200,
            output: 100,
            cacheRead: 8_000,
            cacheWrite: 1_800,
            totalTokens: 10_100,
          },
        },
      },
    ])
    expect(writeRun.thread.session.lastRequest).toEqual({
      at: 1_000,
      input: 200,
      cacheRead: 8_000,
      cacheWrite: 1_800,
      output: 100,
      ms: 10,
    })
    expect(cacheHitOf(writeRun.thread.session.lastRequest)).toMatchObject({
      cacheRead: 8_000,
      cacheWrite: 1_800,
      uncachedInput: 200,
      totalInput: 10_000,
      share: 0.8,
    })

    // Cold cache (cacheRead = 0) reports 0% hit; omitted cacheRead stays null (no fabricated 0%).
    const omittedCache = piLastRequest(
      {
        role: 'assistant',
        stopReason: 'stop',
        usage: { input: 1_000, output: 50, totalTokens: 1_050 } as never,
      },
      5_000,
      400,
    )
    expect(omittedCache).toEqual({
      at: 5_000,
      input: 1_000,
      cacheRead: null,
      cacheWrite: null,
      output: 50,
      ms: 400,
    })
    expect(cacheHitOf(omittedCache)).toBeNull()

    // Aborted and errored replies never overwrite an existing lastRequest.
    const abortRun = run(abort)
    expect(abortRun.thread.session.lastRequest).toMatchObject({
      input: 143,
      cacheRead: 6016,
      cacheWrite: 0,
      output: 24,
      ms: 2287,
    })
    expect(run(failed).thread.session.lastRequest).toBeUndefined()

    // Cancelling turns do not overwrite lastRequest.
    const mapper = new SessionMapper(CWD)
    const cancellingOut = mapper.event(
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'partial' }],
          stopReason: 'stop',
          usage: {
            input: 500,
            output: 20,
            cacheRead: 1_500,
            cacheWrite: 0,
            totalTokens: 2_020,
          },
        },
      },
      {
        thread: fresh(),
        replaying: false,
        cancelling: true,
        scope: newTurnScope(),
        now: 2_000,
        nextId: () => 'e:1',
        sessionIdFor: () => null,
      },
    )
    expect(applyPatches(fresh(), cancellingOut!.patches).session.lastRequest).toBeUndefined()
  })
})

describe('output speed', () => {
  /** Each unknown event moves the clock 10 ms. */
  const wait = (ms: number) => Array.from({ length: ms / 10 }, () => ({ type: 'tick' }))
  const speedOf = (before: unknown[], reasoning?: number) => {
    const message = { role: 'assistant', timestamp: 5, content: [], stopReason: 'stop' }
    const usage = { input: 10, output: 500, cacheRead: 0, cacheWrite: 0, reasoning }
    const update = { type: 'text_delta', contentIndex: 1, delta: 'Hi' }
    const { thread } = run([
      { type: 'turn_start' },
      ...wait(1_000),
      { type: 'message_start', message },
      ...before,
      ...wait(1_000),
      { type: 'message_update', assistantMessageEvent: update },
      ...wait(1_000),
      { type: 'message_end', message: { ...message, usage: { ...usage, totalTokens: 510 } } },
    ])
    return thread.session.speed!.last
  }

  it('counts thinking after the first output only once its block started', () => {
    const update = { type: 'thinking_start', contentIndex: 0 }
    const started = speedOf([{ type: 'message_update', assistantMessageEvent: update }], 300)
    expect(started).toMatchObject({ firstTokenMs: 1_020, streamedTokens: 500 })
    // Counted but never shown: it came before the text.
    const hidden = speedOf([], 300)
    expect(hidden).toMatchObject({ firstTokenMs: 2_020, streamedTokens: 200 })
    // Not counted either, so whether there was any is unknown.
    expect(speedOf([]).streamedTokens).toBeUndefined()
  })
})

describe('a replay of stored entries', () => {
  const branch = activeBranch(stored.entries as PiEntry[], stored.leafId)
  const { entries, effects, thread } = run(branch, { replaying: true })

  it('shows the prompts, replies and calls of the active branch, in order', () => {
    expect(rows(entries)).toEqual([
      ['user'],
      ['agent', 'pong'],
      ['user'],
      ['tool', 'completed', "Read file 'notes.txt'"],
      ['agent', 'The second line is: `line two`'],
      ['user'],
      ['tool', 'completed', "Edit file 'notes.txt'"],
      ['tool', 'completed', "Write file 'out.txt'"],
      ['tool', 'completed', 'wc -l notes.txt'],
      ['agent', expect.stringContaining('Done:')],
    ])
    expect(entries[0]).toMatchObject({
      content: [{ type: 'text', text: 'Reply with exactly: pong' }],
      agentRef: 'd1fed4b3',
    })
  })

  it('names replies as the live turn did, and marks none as streaming or as a request', () => {
    expect(entries[1]).toEqual({
      kind: 'agent',
      id: 'm:1795102903400-0',
      markdown: 'pong',
      attachments: [],
      streaming: false,
    })
    expect(effects.some((effect) => effect.kind === 'request')).toBe(false)
    expect(thread.session.lastRequest).toEqual({
      at: 1795102924624,
      input: 135,
      cacheRead: 3456,
      cacheWrite: 0,
      output: 44,
      ms: 2159,
    })
    expect(cacheHitOf(thread.session.lastRequest)).toMatchObject({
      cacheRead: 3456,
      cacheWrite: 0,
      uncachedInput: 135,
      totalInput: 3591,
      share: 3456 / 3591,
    })
  })

  it('keeps an edit as its patch and a result as its call', () => {
    expect(entries[6]).toMatchObject({
      locations: [{ path: '/work/app/notes.txt', line: 2 }],
      content: [{ type: 'diff', oldText: 'hello from notes\nline two\nline three' }],
    })
  })

  it('leaves out a branch the user left', () => {
    const tree: PiEntry[] = [
      { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'one' } },
      { type: 'message', id: 'b', parentId: 'a', message: { role: 'user', content: 'left' } },
      { type: 'message', id: 'c', parentId: 'a', message: { role: 'user', content: 'taken' } },
    ]
    expect(activeBranch(tree, 'c').map((entry) => entry.id)).toEqual(['a', 'c'])
    expect(activeBranch(tree, null)).toEqual([])
    expect(activeBranch(tree, 'gone')).toEqual([])
  })

  it('shows a prompt as it was typed: without what Kettu sent ahead, a skill as its command', () => {
    const prompt = (text: string): PiEntry => ({
      type: 'message',
      id: 'u',
      parentId: null,
      message: { role: 'user', content: [{ type: 'text', text }] },
    })
    const ahead =
      '<kettu-guide>\nUse Kettu.\n</kettu-guide>\n\n<kettu-memory>\nNone.\n</kettu-memory>\n\nFix it'
    expect(run([prompt(ahead)], { replaying: true }).entries).toMatchObject([
      { kind: 'user', content: [{ type: 'text', text: 'Fix it' }] },
    ])
    const botAhead = [
      '<kettu-guide>\nUse Kettu.\n</kettu-guide>',
      '<kettu-role name="Dev">\nFocus.\n</kettu-role>',
      '<kettu-workspace>\n- kettu: /repo\n</kettu-workspace>',
      '<kettu-bot-context>\nYou are Kettu Bot.\n</kettu-bot-context>',
      'Check status',
    ].join('\n\n')
    expect(run([prompt(botAhead)], { replaying: true }).entries).toMatchObject([
      { kind: 'user', content: [{ type: 'text', text: 'Check status' }] },
    ])
    expect(
      run(
        [
          {
            type: 'session_info',
            id: 'n1',
            parentId: null,
            name: '<kettu-bot-context>\nYou are Kettu Bot…',
          },
          {
            type: 'session_info',
            id: 'n2',
            parentId: 'n1',
            name: '<kettu-bot-context>\nYou are Kettu Bot.\n</kettu-bot-context>\n\nStatus review',
          },
        ],
        { replaying: true },
      ).effects,
    ).toEqual([{ kind: 'title', title: 'Status review' }])
    const expanded = (skill[2] as { message: { content: { text: string }[] } }).message.content[0]!
      .text
    expect(typedText(expanded)).toBe('/skill:find-skills just say "skill loaded" and nothing else')
    expect(typedText('<skill name="x" location="/s/x/SKILL.md">\nBody\n</skill>')).toBe('/skill:x')
    expect(typedText('plain <skill> text')).toBe('plain <skill> text')
  })

  it('brings back an image and a file a prompt carried', () => {
    const { entries, effects } = run(
      [
        {
          type: 'message',
          id: 'u',
          parentId: null,
          message: {
            role: 'user',
            content: [
              { type: 'text', text: 'Look at [@a.ts](file:///work/app/a.ts)\nand this' },
              { type: 'image', data: 'AAAA', mimeType: 'image/png' },
            ],
          },
        },
      ],
      { replaying: true },
    )
    const content = (
      entries[0] as { content: { type: string; ref?: { attachment: { type: string } } }[] }
    ).content
    expect(
      content.map((part) => (part.type === 'ref' ? part.ref!.attachment.type : 'text')),
    ).toEqual(['text', 'file', 'text', 'image'])
    expect(effects).toMatchObject([{ kind: 'replayImage', mimeType: 'image/png', data: 'AAAA' }])
  })

  it('shows a compaction, a command the user ran and a new session name', () => {
    const { entries, effects } = run(
      [
        {
          type: 'compaction',
          id: 'k',
          parentId: null,
          summary: 'Earlier: A.',
          firstKeptEntryId: 'x',
        },
        {
          type: 'message',
          id: 'b',
          parentId: 'k',
          message: { role: 'bashExecution', command: 'ls', output: 'a\nb', exitCode: 0 },
        },
        { type: 'session_info', id: 'n', parentId: 'b', name: 'Named' },
        { type: 'model_change', id: 'm', parentId: 'n' },
      ],
      { replaying: true },
    )
    expect(entries).toMatchObject([
      { kind: 'compaction', status: 'completed', summary: 'Earlier: A.' },
      { kind: 'tool', toolKind: 'execute', title: 'ls', status: 'completed' },
    ])
    expect(effects).toEqual([{ kind: 'title', title: 'Named' }])
  })

  it('marks replayed usage pending when stored history ends with a compaction entry', () => {
    const mapper = new SessionMapper(CWD)
    mapper.setContextWindow(200_000)
    const entries: PiEntry[] = [
      {
        type: 'message',
        id: 'a1',
        parentId: null,
        timestamp: '2026-11-30T10:00:00Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Before compact' }],
          usage: {
            input: 50_000,
            output: 100,
            cacheRead: 100_000,
            cacheWrite: 0,
            totalTokens: 150_100,
          },
        },
      },
      {
        type: 'compaction',
        id: 'c1',
        parentId: 'a1',
        summary: 'Compacted context',
        firstKeptEntryId: 'a1',
      },
    ]
    const out = run(entries, { replaying: true })
    expect(out.entries.some((entry) => entry.kind === 'compaction')).toBe(true)
    const manualThread = entries.reduce((acc, entry, idx) => {
      const res = mapper.entry(entry, {
        thread: acc,
        replaying: true,
        cancelling: false,
        scope: newTurnScope(),
        now: 1_000 + idx,
        nextId: () => `e:${idx}`,
        sessionIdFor: () => null,
      })
      return res ? applyPatches(acc, res.patches) : acc
    }, fresh())
    expect(manualThread.session.usage).toMatchObject({ used: 0, size: 200_000, pending: true })
    expect(manualThread.session.lastRequest).toBeNull()
  })

  it('accumulates usage.tokens and usage.cost across replayed entries without double-counting pre-seeded usage (#6560)', () => {
    const entries: PiEntry[] = [
      {
        type: 'message',
        id: 'u1',
        parentId: null,
        timestamp: '2026-12-16T10:00:00Z',
        message: { role: 'user', content: 'Inspect auth flow' },
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-12-16T10:00:02Z',
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Step 1' }],
          usage: {
            input: 1_000,
            output: 200,
            cacheRead: 500,
            cacheWrite: 100,
            reasoning: 50,
            totalTokens: 1_800,
            cost: { total: 0.0045 },
          },
        },
      },
      {
        type: 'message',
        id: 'a2',
        parentId: 'a1',
        timestamp: '2026-12-16T10:00:05Z',
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Step 2' }],
          usage: {
            input: 400,
            output: 300,
            cacheRead: 1_500,
            cacheWrite: 0,
            reasoning: 25,
            totalTokens: 2_200,
            cost: { total: 0.0055 },
          },
        },
      },
    ]

    const replayWith = (seed: ThreadState, replaying: boolean): ThreadState => {
      const mapper = new SessionMapper(CWD, undefined, { ignoreSessionInfo: true })
      return entries.reduce((acc, entry, idx) => {
        const out = mapper.entry(entry, {
          thread: acc,
          replaying,
          cancelling: false,
          scope: newTurnScope(),
          now: 2_000 + idx,
          nextId: () => `e:${idx}`,
          sessionIdFor: () => null,
        })
        return out ? applyPatches(acc, out.patches) : acc
      }, seed)
    }

    // Fresh offline replay accumulates tokens and reported USD cost across both assistant messages.
    const first = replayWith(fresh(), true)
    expect(first.session.usage?.used).toBe(2_200)
    expect(first.session.usage?.tokens).toEqual({
      total: 4_000,
      input: 1_400,
      output: 500,
      thought: 75,
      cacheRead: 2_000,
      cacheWrite: 100,
    })
    expect(first.session.usage?.cost?.currency).toBe('USD')
    expect(first.session.usage?.cost?.amount).toBeCloseTo(0.01, 6)

    // Reopening a standalone subagent seeds `temp.thread.session.usage` from `priorPage.session.usage`
    // before replaying with a fresh `SessionMapper`: totals and cost MUST NOT double-count!
    const seeded: ThreadState = {
      ...fresh(),
      session: { ...fresh().session, usage: first.session.usage },
    }
    const reopened = replayWith(seeded, true)
    expect(reopened.session.usage?.tokens).toEqual(first.session.usage?.tokens)
    expect(reopened.session.usage?.cost?.amount).toBeCloseTo(0.01, 6)

    // Live incremental `.jsonl` tailing (replaying: false, single mapper instance) accumulates cleanly.
    const tailed = replayWith(fresh(), false)
    expect(tailed.session.usage?.tokens).toEqual(first.session.usage?.tokens)
    expect(tailed.session.usage?.cost?.amount).toBeCloseTo(0.01, 6)
  })

  it('falls back to built-in API pricing for unpriced Pi entries and keeps unknown models null (#6560)', () => {
    const pricedEntries: PiEntry[] = [
      {
        type: 'message',
        id: 'a1',
        parentId: null,
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Done' }],
          usage: {
            input: 1_000,
            output: 200,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 1_200,
            cost: { total: 0 },
          },
        },
      },
    ]
    const priced = run(pricedEntries, { replaying: true })
    expect(priced.thread.session.usage?.tokens).toMatchObject({
      total: 1_200,
      input: 1_000,
      output: 200,
    })
    expect(priced.thread.session.usage?.cost).toMatchObject({
      currency: 'USD',
      source: 'estimated',
    })
    expect(priced.thread.session.usage?.cost?.amount).toBeGreaterThan(0)

    const unknownEntries: PiEntry[] = [
      {
        type: 'message',
        id: 'a1',
        parentId: null,
        message: {
          role: 'assistant',
          model: 'custom-unpriced-local-llm',
          content: [{ type: 'text', text: 'Done' }],
          usage: {
            input: 500,
            output: 100,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 600,
            cost: { total: 0 },
          },
        },
      },
    ]
    const unknown = run(unknownEntries, { replaying: true })
    expect(unknown.thread.session.usage?.tokens).toMatchObject({ total: 600 })
    expect(unknown.thread.session.usage?.cost).toBeNull()
  })
})

describe('where a fork that ends at a reply starts', () => {
  const branch = activeBranch(stored.entries as PiEntry[], stored.leafId)
  const user = (text: string) =>
    branch.find(
      (entry) =>
        entry.message?.role === 'user' && JSON.stringify(entry.message.content).includes(text),
    )!

  it('is the prompt after the reply, found by the time its entry is named after', () => {
    const point = { messageId: '1795102903400-0', text: 'pong', occurrence: 1 }
    expect(forkEntry(branch, point)).toEqual({ found: true, entryId: user('Read notes.txt').id })
  })

  it('is found by the text, the nth with it, when the entry was named otherwise', () => {
    const point = { messageId: 'e:12', text: 'The second line is: `line two`', occurrence: 1 }
    expect(forkEntry(branch, point)).toEqual({ found: true, entryId: user('Use the edit tool').id })
    expect(forkEntry(branch, { ...point, occurrence: 2 })).toEqual({ found: false, entryId: null })
  })

  it('is nowhere after the last reply, so the fork takes the whole branch', () => {
    const last = branch.at(-1)!
    const point = { messageId: `${last.message!.timestamp}-0`, text: 'x', occurrence: 1 }
    expect(forkEntry(branch, point)).toEqual({ found: true, entryId: null })
  })
})

describe('where an edit from a message cuts', () => {
  const branch = activeBranch(stored.entries as PiEntry[], stored.leafId)
  const users = branch.filter((entry) => entry.type === 'message' && entry.message?.role === 'user')

  it('matches by replayed entry id and live timestamp reference', () => {
    const second = users[1]!
    expect(rewindEntry(branch, { ref: second.id, text: 'unrelated', occurrence: 1 })).toEqual({
      entry: second,
      hasPriorHistory: true,
    })
    expect(
      rewindEntry(branch, {
        ref: `${TIMESTAMP_REF_PREFIX}${second.message!.timestamp}`,
        text: 'unrelated',
        occurrence: 1,
      }),
    ).toEqual({ entry: second, hasPriorHistory: true })
  })

  it('marks the first user message as having no prior conversation even after metadata entries', () => {
    const first = users[0]!
    expect(rewindEntry(branch, { ref: first.id, text: '', occurrence: 1 })).toEqual({
      entry: first,
      hasPriorHistory: false,
    })
  })

  it('falls back to matching prompt text and occurrence, including wrapped guide and skill prompts', () => {
    const wrapped: PiEntry[] = [
      {
        type: 'message',
        id: 'u1',
        parentId: null,
        message: {
          role: 'user',
          content: [{ type: 'text', text: '<kettu-guide>\nGuide\n</kettu-guide>\n\ncheck src' }],
        },
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      },
      {
        type: 'message',
        id: 'u2',
        parentId: 'a1',
        message: {
          role: 'user',
          content: [
            {
              type: 'text',
              text: '<skill name="lint" location="/s/lint/SKILL.md">\nBody\n</skill>\n\ncheck src',
            },
          ],
        },
      },
    ]
    expect(rewindEntry(wrapped, { ref: null, text: 'check src', occurrence: 1 })).toEqual({
      entry: wrapped[0],
      hasPriorHistory: false,
    })
    expect(rewindEntry(wrapped, { ref: null, text: 'check src', occurrence: 2 })).toEqual({
      entry: wrapped[2],
      hasPriorHistory: true,
    })
    expect(
      rewindEntry(wrapped, { ref: null, text: '/skill:lint check src', occurrence: 1 }),
    ).toEqual({
      entry: wrapped[2],
      hasPriorHistory: true,
    })
    expect(rewindEntry(wrapped, { ref: null, text: 'missing', occurrence: 1 })).toBeNull()
  })

  it('ignores abandoned branches outside the active branch', () => {
    const tree: PiEntry[] = [
      { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'first' } },
      {
        type: 'message',
        id: 'abandoned',
        parentId: 'u1',
        message: { role: 'user', content: 'old' },
      },
      { type: 'message', id: 'kept', parentId: 'u1', message: { role: 'user', content: 'new' } },
    ]
    const active = activeBranch(tree, 'kept')
    expect(rewindEntry(active, { ref: 'abandoned', text: 'old', occurrence: 1 })).toBeNull()
    expect(rewindEntry(active, { ref: 'kept', text: 'new', occurrence: 1 })).toEqual({
      entry: tree[2],
      hasPriorHistory: true,
    })
  })
})

describe('pi-subagents tool semantics and subagent-notify custom messages (#5556)', () => {
  it('formats semantic titles for subagent, bg_wait, subagent_supervisor, and subagents_enable', () => {
    expect(
      toolFacts(
        'subagent',
        { agent: 'scout', label: 'Map auth flow', task: 'Find token refresh' },
        '/repo',
      ),
    ).toMatchObject({
      title: 'Subagent (scout): Map auth flow',
      description: 'Find token refresh',
      toolKind: 'other',
    })
    expect(
      toolFacts(
        'subagent',
        {
          tasks: [
            { agent: 'scout', label: 'Auth' },
            { agent: 'worker', label: 'Cache' },
          ],
        },
        '/repo',
      ),
    ).toMatchObject({ title: 'Subagents (2): Auth, Cache' })
    expect(
      toolFacts('subagent', { chain: [{ agent: 'worker' }, { agent: 'reviewer' }] }, '/repo'),
    ).toMatchObject({ title: 'Subagent chain (2): worker -> reviewer' })
    expect(toolFacts('subagent', { workflow: 'release-check' }, '/repo')).toMatchObject({
      title: 'Subagent workflow: release-check',
    })
    expect(toolFacts('bg_wait', { ids: ['run-01a2b3c4'] }, '/repo')).toMatchObject({
      title: 'Wait for subagent: run-01a2b3c4',
    })
    expect(toolFacts('bg_wait', { ids: ['r1', 'r2'] }, '/repo')).toMatchObject({
      title: 'Wait for 2 subagents',
    })
    expect(
      toolFacts('subagent_supervisor', { action: 'inspect', asyncId: 'wf-09e8d7c6' }, '/repo'),
    ).toMatchObject({
      title: 'Subagent supervisor: inspect (wf-09e8d7c6)',
    })
    expect(toolFacts('subagents_enable', { enabled: true }, '/repo')).toMatchObject({
      title: 'Enable subagents',
    })
    expect(toolFacts('subagents_enable', { enabled: false }, '/repo')).toMatchObject({
      title: 'Disable subagents',
    })
  })

  it('forwards subagent-notify details even when display is false without dumping raw text into agent entries', () => {
    const notified: Array<{ content: string; details: unknown; replaying: boolean }> = []
    const mapper = new SessionMapper('/repo', {
      onSubagentNotify: (payload) => notified.push(payload),
    })
    const thread = fresh()
    const scope = newTurnScope()
    let seq = 0
    const context = (replaying: boolean): MapperContext => ({
      thread,
      replaying,
      cancelling: false,
      scope,
      now: 1000,
      nextId: () => `e:${++seq}`,
      sessionIdFor: () => null,
    })

    const hiddenOut = mapper.entry(
      {
        type: 'custom_message',
        id: 'entry_notify_01',
        parentId: null,
        customType: 'subagent-notify',
        content: 'Background task completed: **scout**\n\nFound 3 handlers.',
        display: false,
        details: {
          runs: [{ runId: 'run-01a2b3c4', agent: 'scout', status: 'completed' }],
        },
      },
      context(true),
    )
    expect(notified).toHaveLength(1)
    expect(notified[0]).toMatchObject({
      replaying: true,
      details: { runs: [{ runId: 'run-01a2b3c4', agent: 'scout', status: 'completed' }] },
    })
    expect(hiddenOut?.patches).toEqual([])

    // Visible notifications render as a structured notice rather than a plain agent message.
    const visibleOut = mapper.event(
      {
        type: 'message_end',
        message: {
          role: 'custom',
          customType: 'subagent-notify',
          content: 'Background task failed: **worker**\n\nBuild exited with code 1.',
          display: true,
          details: {
            runs: [{ runId: 'run-fail-1', agent: 'worker', status: 'failed' }],
          },
        },
      },
      context(false),
    )
    expect(notified).toHaveLength(2)
    expect(visibleOut?.patches).toHaveLength(1)
    const added = visibleOut?.patches[0]
    expect(added).toMatchObject({
      op: 'entry.add',
      entry: {
        kind: 'notice',
        severity: 'error',
        title: 'Background task failed: worker',
        description: 'Build exited with code 1.',
      },
    })
    expect(thread.order).toEqual([])
  })

  it('skips session_info title updates for subagent sessions and machine-generated subagent names (#5856)', () => {
    const makeState = (origin: 'user' | 'subagent', title: string | null) =>
      threadFromSnapshot({
        session: {
          id: 's-title',
          agentId: 'pi',
          projectPath: CWD,
          acpSessionId: 'pi-s-title',
          title,
          status: 'ready',
          createdAt: 0,
          updatedAt: 0,
          config: [],
          commands: [],
          usage: null,
          error: null,
          turnStartedAt: null,
          turnStartUsed: null,
          parentId: origin === 'subagent' ? 'parent-1' : null,
          origin,
          subagent:
            origin === 'subagent'
              ? { description: null, canCancel: false, stateKnown: true, stopReason: null }
              : null,
          routine: null,
          queue: [],
          queuePaused: false,
        },
        entries: [],
        seq: 0,
      })

    const ctxFor = (thread: ReturnType<typeof makeState>): MapperContext => ({
      thread,
      replaying: true,
      cancelling: false,
      scope: newTurnScope(),
      now: 1000,
      nextId: () => 'e:1',
      sessionIdFor: () => null,
    })

    const machineName = 'subagent-delegate-7b945e68-ccd1-4fdb-ae0e-694966600001'
    expect(isMachineSubagentTitle(machineName)).toBe(true)

    // 1. Subagent origin ignores both session_info and session_info_changed (even with non-machine names).
    const defaultMapper = new SessionMapper(CWD)
    const subCtx = ctxFor(makeState('subagent', 'delegate'))
    expect(
      defaultMapper.entry(
        { type: 'session_info', id: 'si-1', parentId: null, name: 'Other' },
        subCtx,
      ),
    ).toBeNull()
    expect(defaultMapper.event({ type: 'session_info_changed', name: 'Other' }, subCtx)).toBeNull()

    // 2. Explicit ignoreSessionInfo option also suppresses session_info regardless of origin.
    const subagentMapper = new SessionMapper(CWD, undefined, { ignoreSessionInfo: true })
    const userCtx = ctxFor(makeState('user', 'delegate'))
    expect(
      subagentMapper.entry(
        { type: 'session_info', id: 'si-2', parentId: null, name: 'Internal' },
        userCtx,
      ),
    ).toBeNull()

    // 3. Machine-generated subagent-<agent>-<uuid> names are rejected even on a default mapper.
    expect(
      defaultMapper.entry(
        { type: 'session_info', id: 'si-3', parentId: null, name: machineName },
        userCtx,
      ),
    ).toBeNull()
    expect(
      defaultMapper.event({ type: 'session_info_changed', name: machineName }, userCtx),
    ).toBeNull()

    // 4. Normal user sessions still apply regular session_info titles and title clears.
    const normalOut = defaultMapper.entry(
      { type: 'session_info', id: 'si-4', parentId: null, name: 'Refactor cache' },
      userCtx,
    )
    expect(normalOut?.effects).toEqual([{ kind: 'title', title: 'Refactor cache' }])

    const clearedOut = defaultMapper.entry(
      { type: 'session_info', id: 'si-5', parentId: null, name: '' },
      userCtx,
    )
    expect(clearedOut?.effects).toEqual([{ kind: 'title', title: null }])
  })
})

describe('reports of background work (#10219)', () => {
  const report =
    '<background-task-notification><status>killed</status></background-task-notification>'
  const reply = (id: string, stopReason: string) => ({
    role: 'assistant',
    timestamp: Number(id),
    content: [{ type: 'text', text: `Reply ${id}` }],
    stopReason,
  })
  const resumed = (effects: readonly MapperEffect[]) =>
    effects.filter((effect) => effect.kind === 'roundResumed')

  it('opens a round, live and in history, without showing its own text', () => {
    const messages = [
      reply('1', 'stop'),
      { role: 'custom', customType: 'bg', content: report, display: true },
      { role: 'user', content: [{ type: 'text', text: report }] },
      reply('2', 'stop'),
    ]
    const live = run(messages.map((message) => ({ type: 'message_end', message })))
    const history = run(
      messages.map((message, i) => ({ type: 'message', id: `p${i}`, parentId: null, message })),
      { replaying: true },
    )
    for (const { entries, effects } of [live, history]) {
      expect(rows(entries)).toEqual([
        ['agent', 'Reply 1'],
        ['agent', 'Reply 2'],
      ])
      expect(resumed(effects)).toEqual([
        { kind: 'roundResumed', background: true },
        { kind: 'roundResumed', background: true },
      ])
    }
  })

  it('takes another message as a new round only after a reply', () => {
    const note = { role: 'custom', customType: 'note', content: 'Go on', display: false }
    const of = (stopReason: string) =>
      resumed(
        run([reply('1', stopReason), note].map((message) => ({ type: 'message_end', message })))
          .effects,
      )
    expect(of('stop')).toEqual([{ kind: 'roundResumed', background: false }])
    expect(of('toolUse')).toEqual([])
  })
})

describe('Pi auto-compact reserve window', () => {
  it('derives autoCompactWindow from reserveTokens (per-model override) and clears it when disabled', () => {
    const mapper = new SessionMapper('/p')
    mapper.setContextWindow(1_048_576)
    const policy = {
      unit: 'reserve' as const,
      all: 16_384,
      models: new Map([['magpie/gemini-4-neon', { value: 150_000 }]]),
    }
    mapper.setAutoCompact(policy, 'magpie/gemini-4-neon', true)

    const thread = fresh()
    const ctx: MapperContext = {
      thread,
      replaying: false,
      cancelling: false,
      now: 1000,
      nextId: () => 'e1',
      scope: newTurnScope(),
      sessionIdFor: () => null,
    }

    const withOverride = mapper.stats(
      { contextUsage: { tokens: 293_800, contextWindow: 1_048_576, percent: 28 } },
      ctx,
    )
    const updated1 = applyPatches(thread, withOverride!.patches)
    expect(updated1.session.usage?.size).toBe(1_048_576)
    expect(updated1.session.usage?.autoCompactWindow).toBe(898_576)

    mapper.setAutoCompact(policy, 'magpie/gemini-4-neon', false)
    const disabled = mapper.stats(
      { contextUsage: { tokens: 293_800, contextWindow: 1_048_576, percent: 28 } },
      ctx,
    )
    const updated2 = applyPatches(thread, disabled!.patches)
    expect(updated2.session.usage?.size).toBe(1_048_576)
    expect(updated2.session.usage?.autoCompactWindow).toBeUndefined()
  })
})
