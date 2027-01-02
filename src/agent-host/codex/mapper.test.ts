// What the Codex mapper makes of app-server items, against the same thread model ACP fills.

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type Patch,
  type ThreadState,
} from '@shared/thread'
import { newTurnScope, type MapperContext, type MapperEffect } from '../session-updates'
import { ThreadDb } from '../threads/db'
import { INLINE_MEDIA_LIMIT } from '../threads/model'
import { commandApproval } from './approvals'
import { extractConfiguredAutoCompactTokenLimit } from './config-read'
import {
  childThreads,
  commandFacts,
  diffHunks,
  fenced,
  IMAGE_GENERATION_MAX_BYTES,
  isReservedCodexTitle,
  normalizeSubagentTitle,
  parseImageGenerationResult,
  stripShellPrefix,
  subagentPathTitle,
  ThreadMapper,
} from './mapper'

/** Each notification with its time and whether the turn is being stopped then. */
function run(
  notifications: [string, unknown, number?, boolean?][],
  options: {
    replaying?: boolean
    title?: string
    codexHome?: string
    cwd?: string
    usage?: ThreadState['session']['usage']
    turnStartedAt?: number | null
  } = {},
) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'codex',
      projectPath: os.tmpdir(),
      acpSessionId: 'thread-1',
      status: 'running',
      title: options.title ?? null,
      config: [],
      commands: [],
      usage: options.usage ?? null,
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
  const mapper = new ThreadMapper({
    ...(options.codexHome ? { codexHome: options.codexHome } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
  })
  const scope = newTurnScope()
  const effects: MapperEffect[] = []
  const patches: Patch[] = []
  let n = 0
  let now = 1_000
  const unknown: string[] = []
  for (const [method, params, time, cancelling = false] of notifications) {
    if (time !== undefined) now = time
    const ctx: MapperContext = {
      thread,
      replaying: options.replaying ?? false,
      cancelling,
      scope,
      now,
      nextId: () => `e:${++n}`,
      sessionIdFor: () => null,
    }
    const out = mapper.notification(method, params, ctx)
    if (!out) unknown.push(method)
    else {
      patches.push(...out.patches)
      thread = applyPatches(thread, out.patches)
      effects.push(...out.effects)
    }
    now += 100
  }
  return { thread, entries: threadEntries(thread), effects, unknown, patches }
}

const at = { threadId: 'thread-1', turnId: 'turn-1' }
const started = (item: unknown): [string, unknown] => ['item/started', { ...at, item }]
const completed = (item: unknown): [string, unknown] => ['item/completed', { ...at, item }]

describe('output speed', () => {
  const usage = (output: number, reasoning = 0, time?: number): [string, unknown, number?] => {
    const last = {
      totalTokens: 1_000 + output,
      inputTokens: output === 0 ? 0 : 1_000,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: output,
      reasoningOutputTokens: reasoning,
    }
    const tokenUsage = { total: last, last, modelContextWindow: 200_000 }
    return ['thread/tokenUsage/updated', { ...at, tokenUsage }, time]
  }
  const command = {
    type: 'commandExecution',
    id: 'x',
    command: 'ls',
    cwd: '/p',
    status: 'completed',
    commandActions: [],
    aggregatedOutput: '',
    exitCode: 0,
  }

  it('times each request from when it went out to its token usage, hidden reasoning included', () => {
    const user = { type: 'userMessage', id: 'u', content: [] }
    const { thread } = run(
      [
        [...completed(user), 1_000],
        ['item/agentMessage/delta', { ...at, itemId: 'm', delta: 'Hi' }, 4_000],
        usage(300, 0, 6_000),
        [...completed(command), 8_000],
        ['item/agentMessage/delta', { ...at, itemId: 'm2', delta: 'Done' }, 15_000],
        usage(1_000, 700, 18_000),
        // A compaction counts nothing.
        usage(0, 0, 19_000),
      ],
      { turnStartedAt: 1_000 },
    )
    expect(thread.session.speed).toEqual({
      basis: 'overall',
      // The 700 reasoning tokens never showed, so they came before the first output.
      last: {
        tokens: 1_000,
        ms: 10_000,
        approx: false,
        firstTokenMs: 7_000,
        streamedTokens: 300,
      },
      recent: [
        { rate: 60, approx: false, tokens: 300 },
        { rate: 100, approx: false, tokens: 1_000 },
      ],
      turn: { since: 1_000, tokens: 1_300, ms: 15_000, requests: 2, approx: 0 },
      session: { tokens: 1_300, ms: 15_000, requests: 2, approx: 0 },
      firstToken: { ms: 10_000, requests: 2 },
    })
  })

  it('keeps a request its start when its own tools complete before its token usage (#6489)', () => {
    const user = { type: 'userMessage', id: 'u', content: [] }
    const reasoning = { type: 'reasoning', id: 'r', summary: [], content: [] }
    const second = { ...command, id: 'y' }
    const { thread } = run(
      [
        [...completed(user), 1_000],
        // Hidden reasoning shows no delta; the item it starts is its first output.
        [...started(reasoning), 3_000],
        [...started(command), 20_000],
        // Codex ran the call while the request was still streaming.
        [...completed(command), 25_000],
        usage(900, 600, 25_800),
        // A slower call of the same request ends after its usage: the next request goes out then.
        [...completed(second), 30_000],
        [...started({ ...reasoning, id: 'r2' }), 31_000],
        usage(400, 300, 34_000),
      ],
      { turnStartedAt: 1_000 },
    )
    expect(thread.session.speed).toMatchObject({
      last: { tokens: 400, ms: 4_000, firstTokenMs: 1_000, streamedTokens: 400 },
      recent: [
        { rate: 36.3, tokens: 900 },
        { rate: 100, tokens: 400 },
      ],
      turn: { tokens: 1_300, ms: 28_800, requests: 2 },
    })
  })

  it('times each request as before when the one before it is reported again (#14667)', () => {
    type Sent = Parameters<typeof run>[0]
    const user = { type: 'userMessage', id: 'u', content: [] }
    const reasoning = { type: 'reasoning', id: 'r', summary: [], content: [] }
    const sent: Sent = [
      [...completed(user), 1_000],
      ['item/agentMessage/delta', { ...at, itemId: 'm', delta: 'Hi' }, 4_000],
      usage(300, 0, 6_000),
    ]
    /** The latest request once the last report comes at 30,000, and its speed. */
    const latest = (...then: Sent) => {
      const { lastRequest, speed } = run([...sent, ...then, usage(1_000, 700, 30_000)]).thread
        .session
      return { at: lastRequest?.at, ms: lastRequest?.ms, first: speed?.last.firstTokenMs }
    }
    const next: Sent = [[...started(reasoning), 9_000]]
    expect(latest(...next)).toEqual({ at: 6_000, ms: 24_000, first: 3_000 })
    // It has written nothing yet.
    expect(latest(usage(300, 0, 8_000), ...next)).toEqual(latest(...next))

    // It was cut off after its call, so the next one goes out only now.
    const cut: Sent = [
      ...next,
      [...completed(reasoning), 10_000],
      [...started(command), 11_000],
      [...completed(command), 14_000],
      usage(300, 0, 14_100),
    ]
    const over = latest(...cut, [
      'item/agentMessage/delta',
      { ...at, itemId: 'n', delta: 'Ho' },
      17_100,
    ])
    expect(over).toEqual({ at: 14_100, ms: 15_900, first: 3_000 })
    // Until then the one before it stays the latest, and is timed once.
    const { lastRequest, speed } = run([...sent, ...cut]).thread.session
    expect({ lastRequest, speed }).toEqual({
      lastRequest: run(sent).thread.session.lastRequest,
      speed: run(sent).thread.session.speed,
    })
    // It was stopped, and the next one goes out with a message.
    const later = { ...at, turnId: 'turn-2' }
    const message: Sent = [
      ['item/completed', { ...later, item: { ...user, id: 'v' } }, 20_000],
      ['item/agentMessage/delta', { ...later, itemId: 'n', delta: 'Ho' }, 23_000],
    ]
    const [method, params] = usage(300)
    const stopped = latest(...next, [method, params, 12_000, true], ...message)
    expect(stopped).toEqual({ at: 20_000, ms: 10_000, first: 3_000 })
    // The same in a subagent, where Kettu does not know of the stop.
    expect(latest(...next, [method, params, 12_000], ...message)).toEqual(stopped)
    // The same when it is told of only in the next turn.
    const told = latest(...next, [method, { ...(params as object), ...later }, 20_000], ...message)
    expect(told).toEqual(stopped)
  })

  it('times a request after a compaction from its end, whatever that reports as the sum', () => {
    const user = { type: 'userMessage', id: 'u', content: [] }
    const [method, first] = usage(300)
    const { tokenUsage } = first as { tokenUsage: { total: object; last: object } }
    const none = { ...tokenUsage.last, totalTokens: 90, inputTokens: 0, outputTokens: 0 }
    for (const total of [tokenUsage.total, none]) {
      const { lastRequest } = run([
        [...completed(user), 1_000],
        [method, first, 6_000],
        [method, { ...at, tokenUsage: { ...tokenUsage, total, last: none } }, 10_000],
        // The request before the compaction once more, which it does not hide.
        [method, first, 11_000],
        usage(1_000, 0, 18_000),
      ]).thread.session
      expect(lastRequest).toMatchObject({ at: 10_000, ms: 8_000, output: 1_000 })
    }
  })

  it('keeps the latest request with its input split from what came from the cache', () => {
    const last = {
      totalTokens: 41_210,
      inputTokens: 40_600,
      cachedInputTokens: 36_000,
      cacheWriteInputTokens: 2_000,
      outputTokens: 610,
      reasoningOutputTokens: 200,
    }
    const report = (total: typeof last, now: number): [string, unknown, number] => [
      'thread/tokenUsage/updated',
      { ...at, tokenUsage: { total, last, modelContextWindow: 272_000 } },
      now,
    ]
    const sent: Parameters<typeof run>[0] = [
      [...completed({ type: 'userMessage', id: 'u', content: [] }), 1_000],
      report(last, 7_000),
    ]
    const { thread } = run(sent)
    expect(thread.session.lastRequest).toEqual({
      id: 41_210,
      at: 1_000,
      input: 2_600,
      cacheRead: 36_000,
      cacheWrite: 2_000,
      output: 610,
      ms: 6_000,
    })
    // Some providers leave out the sum of a request, and so of the thread.
    const next = { ...last, inputTokens: 81_200, outputTokens: 1_220, totalTokens: 0 }
    const none = { ...last, inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    const ids = [next, none].map(
      (total) => run([...sent, report(total, 9_000)]).thread.session.lastRequest?.id,
    )
    expect(ids).toEqual([82_420, undefined])

    // Codex may report a request again: at once, after a compaction, or in the next turn when the
    // first report came as the turn before was being stopped.
    const first = thread.session.lastRequest
    const compacted = { ...none, totalTokens: 9_000 }
    const again = run([
      ...sent,
      report(last, 7_100),
      [
        'thread/tokenUsage/updated',
        { ...at, tokenUsage: { total: last, last: compacted, modelContextWindow: 272_000 } },
        8_000,
      ],
      report(last, 8_100),
      [...report(next, 9_000), true],
      report(next, 9_500),
    ])
    expect(again.thread.session.lastRequest).toEqual(first)
    expect(again.thread.session.speed).toEqual(thread.session.speed)
  })

  it('ignores compaction tokenUsage reports without wiping pending usage or forging cache hits', () => {
    const compactionReport = {
      totalTokens: 1_000,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    }
    const zeroReport = {
      totalTokens: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    }

    // Before compaction ends: an earlier request's usage and cache must not be overwritten.
    const real = {
      totalTokens: 41_210,
      inputTokens: 40_600,
      cachedInputTokens: 36_000,
      cacheWriteInputTokens: 2_000,
      outputTokens: 610,
      reasoningOutputTokens: 200,
    }
    const before = run([
      [...completed({ type: 'userMessage', id: 'u', content: [] }), 1_000],
      [
        'thread/tokenUsage/updated',
        { ...at, tokenUsage: { total: real, last: real, modelContextWindow: 272_000 } },
        7_000,
      ],
      [
        'thread/tokenUsage/updated',
        {
          ...at,
          tokenUsage: {
            total: compactionReport,
            last: compactionReport,
            modelContextWindow: 272_000,
          },
        },
        9_000,
      ],
    ])
    expect(before.thread.session.usage).toMatchObject({
      used: 41_210,
      size: 272_000,
      cache: { lastRequestAt: 7_000, ttl: null },
    })
    expect(before.effects.filter((effect) => effect.kind === 'request')).toHaveLength(1)

    // After compaction set pending: true, neither compaction totals nor zeros wipe pending,
    // and only a real subsequent turn clears pending.
    const after = run(
      [
        [
          'thread/tokenUsage/updated',
          {
            ...at,
            tokenUsage: { total: zeroReport, last: zeroReport, modelContextWindow: 272_000 },
          },
          10_000,
        ],
        [
          'thread/tokenUsage/updated',
          {
            ...at,
            tokenUsage: {
              total: compactionReport,
              last: compactionReport,
              modelContextWindow: 272_000,
            },
          },
          11_000,
        ],
      ],
      { usage: { used: 0, size: 272_000, cost: null, tokens: null, pending: true } },
    )
    expect(after.thread.session.usage).toMatchObject({
      used: 0,
      size: 272_000,
      pending: true,
    })
    expect(after.thread.session.usage?.cache).toBeUndefined()
    expect(after.effects.filter((effect) => effect.kind === 'request')).toEqual([])

    const resumed = run(
      [
        [...completed({ type: 'userMessage', id: 'u2', content: [] }), 12_000],
        [
          'thread/tokenUsage/updated',
          {
            ...at,
            tokenUsage: {
              total: {
                ...compactionReport,
                totalTokens: 1_250,
                inputTokens: 1_200,
                outputTokens: 50,
              },
              last: {
                ...compactionReport,
                totalTokens: 1_250,
                inputTokens: 1_200,
                outputTokens: 50,
              },
              modelContextWindow: 272_000,
            },
          },
          13_000,
        ],
      ],
      { usage: after.thread.session.usage },
    )
    expect(resumed.thread.session.usage).toMatchObject({
      used: 1_250,
      size: 272_000,
      cache: { lastRequestAt: 13_000, ttl: null },
    })
    expect(resumed.thread.session.usage?.pending).toBeUndefined()
  })

  it('times nothing in a replay', () => {
    const { thread } = run([usage(300, 0, 6_000)], { replaying: true })
    expect(thread.session.speed).toBeUndefined()
    expect(thread.session.lastRequest).toBeUndefined()
  })
})

describe('commands', () => {
  it('strips the shell Codex runs a command in', () => {
    expect(stripShellPrefix("/bin/zsh -lc 'touch a'")).toBe('touch a')
    expect(stripShellPrefix('bash -c ls')).toBe('ls')
    expect(stripShellPrefix('git status')).toBe('git status')
  })

  it('reads a file, a search and a listing as codex-acp showed them', () => {
    expect(
      commandFacts('cat a.ts', '/p', [
        { type: 'read', command: 'cat a.ts', name: 'a.ts', path: 'a.ts' },
      ]),
    ).toEqual({
      title: "Read file 'a.ts'",
      toolKind: 'read',
      locations: [{ path: path.resolve('/p', 'a.ts') }],
    })
    expect(
      commandFacts('rg x', '/p', [{ type: 'search', command: 'rg x', query: 'x', path: 'src' }]),
    ).toEqual({
      title: "Search for 'x' in src",
      toolKind: 'search',
      locations: [],
    })
    expect(
      commandFacts('ls', '/p', [{ type: 'listFiles', command: 'ls', path: null }]),
    ).toMatchObject({
      title: 'List files',
      toolKind: 'read',
    })
    // Several actions run as one command.
    expect(
      commandFacts("/bin/zsh -lc 'cat a && cat b'", '/p', [
        { type: 'read', command: 'cat a', name: 'a', path: 'a' },
        { type: 'read', command: 'cat b', name: 'b', path: 'b' },
      ]),
    ).toEqual({
      title: 'cat a && cat b',
      toolKind: 'execute',
      locations: [],
      rawInput: 'cat a && cat b',
    })
  })

  it('fences output with a fence longer than any inside, and shows the output of a read file not at all', () => {
    expect(fenced('a\n```\nb\n')).toBe('````\na\n```\nb\n````')
    const read = {
      type: 'commandExecution',
      id: 'x',
      command: 'cat a',
      cwd: '/p',
      status: 'completed',
      commandActions: [{ type: 'read', command: 'cat a', name: 'a', path: 'a' }],
      aggregatedOutput: 'secret file text',
      exitCode: 0,
    }
    const { entries } = run([completed(read)])
    expect(entries[0]).toMatchObject({ kind: 'tool', toolKind: 'read', content: [] })
  })

  it('keeps the end of a long output, and marks a declined command failed', () => {
    const item = {
      type: 'commandExecution',
      id: 'x',
      command: 'yes',
      cwd: '/p',
      status: 'inProgress',
      commandActions: [{ type: 'unknown', command: 'yes' }],
      aggregatedOutput: null,
      exitCode: null,
    }
    const { entries } = run([
      started(item),
      ['item/commandExecution/outputDelta', { ...at, itemId: 'x', delta: 'y\n'.repeat(40_000) }],
      completed({ ...item, status: 'declined' }),
    ])
    const tool = entries[0]
    expect(tool).toMatchObject({ status: 'failed' })
    const markdown =
      tool?.kind === 'tool' && tool.content[0]?.type === 'markdown' ? tool.content[0].markdown : ''
    expect(markdown.startsWith('```\n…\n')).toBe(true)
    expect(markdown.length).toBeLessThan(70 * 1024)
  })

  it('emits incremental entry.appendOutput patches for streaming command output deltas', () => {
    const item = {
      type: 'commandExecution',
      id: 'cmd1',
      command: 'npm test',
      cwd: '/p',
      status: 'inProgress',
      commandActions: [{ type: 'unknown', command: 'npm test' }],
      aggregatedOutput: null,
      exitCode: null,
    }
    const { entries, patches } = run([
      started(item),
      ['item/commandExecution/outputDelta', { ...at, itemId: 'cmd1', delta: 'first\r\n' }],
      ['item/commandExecution/outputDelta', { ...at, itemId: 'cmd1', delta: 'second\n' }],
    ])
    expect(patches.filter((p) => p.op === 'entry.appendOutput')).toEqual([
      { op: 'entry.appendOutput', id: 't:cmd1', text: 'first\n' },
      { op: 'entry.appendOutput', id: 't:cmd1', text: 'second\n' },
    ])
    expect(entries[0]).toMatchObject({
      kind: 'tool',
      content: [{ type: 'markdown', markdown: '```\nfirst\nsecond\n```' }],
    })
  })
})

describe('diffs', () => {
  it('reads each hunk of a unified diff as its old and new text with 1-based line starts', () => {
    expect(
      diffHunks('@@ -1,2 +1,2 @@\n a\n-b\n+c\n@@ -9 +9 @@\n-x\n+y\n\\ No newline at end of file\n'),
    ).toEqual([
      { oldStart: 1, newStart: 1, oldText: 'a\nb', newText: 'a\nc' },
      { oldStart: 9, newStart: 9, oldText: 'x', newText: 'y' },
    ])
    // Zero-count insertion/deletion headers map to 1-based anchor positions and trailing blank lines stay intact.
    expect(diffHunks('@@ -0,0 +1,2 @@\n+first\n+\n@@ -10,2 +12,0 @@\n-gone1\n-gone2\n')).toEqual([
      { oldStart: 1, newStart: 1, oldText: '', newText: 'first\n\n' },
      { oldStart: 10, newStart: 13, oldText: 'gone1\ngone2', newText: '' },
    ])
    // Malformed @@ headers fall back to plain oldText/newText without invalid line starts.
    expect(diffHunks('@@ custom @@\n-a\n+b\n')).toEqual([{ oldText: 'a', newText: 'b' }])
    expect(diffHunks('not a diff')).toBeNull()
  })

  it('shows a moved file at its new path and a deleted one as all old text', () => {
    const { entries } = run([
      completed({
        type: 'fileChange',
        id: 'p',
        status: 'completed',
        changes: [
          {
            path: '/p/a',
            kind: { type: 'update', move_path: '/p/b' },
            diff: '@@ -1 +1 @@\n-1\n+2\n',
          },
          { path: '/p/c', kind: { type: 'delete' }, diff: 'gone\n' },
        ],
      }),
    ])
    expect(entries[0]).toMatchObject({
      locations: [{ path: '/p/a' }, { path: '/p/b' }, { path: '/p/c' }],
      content: [
        { type: 'diff', path: '/p/b', oldStart: 1, newStart: 1, oldText: '1', newText: '2' },
        { type: 'diff', path: '/p/c', oldText: 'gone\n', newText: '' },
      ],
    })
  })
})

describe('the plan tool', () => {
  const call = (id: string, server: string, tool: string) => ({
    type: 'mcpToolCall',
    id,
    server,
    tool,
    status: 'completed',
    arguments: {},
    result: null,
    error: null,
    durationMs: 1,
  })

  it('shows no row for its call, and one for another server with a tool of that name', () => {
    const { entries } = run([
      started({ ...call('a', 'kettu', 'set_plan'), status: 'inProgress' }),
      completed(call('a', 'kettu', 'set_plan')),
      completed(call('b', 'other', 'set_plan')),
    ])
    expect(entries.map((entry) => entry.id)).toEqual(['t:b'])
  })

  it('keeps the file a result links to', () => {
    const link = { type: 'resource_link', uri: 'file:///out/fox.png', name: 'fox.png' }
    const { entries } = run([
      completed({ ...call('a', 'pics', 'generate_image'), result: { content: [link] } }),
    ])
    expect(entries[0]).toMatchObject({
      content: [{ type: 'ref', ref: { kind: 'link', uri: link.uri, name: link.name } }],
    })
  })

  it('shows no row for a memory write, unless it failed and so wrote nothing', () => {
    const refused = { message: 'This looks like a secret' }
    const { entries } = run([
      completed(call('a', 'kettu', 'remember')),
      completed({ ...call('b', 'kettu', 'update_memory'), status: 'failed', error: refused }),
      completed({ ...call('c', 'kettu', 'set_plan'), status: 'failed', error: refused }),
    ])
    expect(entries.map((entry) => entry.id)).toEqual(['t:b'])
    expect(entries[0]).toMatchObject({ status: 'failed' })
  })

  it("keeps what a workflow tool returned for its card, and nothing from another server's", () => {
    const structuredContent = {
      accepted: false,
      checks: [{ check: 'outcome', ok: false, detail: 'Report one of its outcomes.' }],
      next: { kind: 'retry' },
      facts: null,
    }
    const result = { content: [{ type: 'text', text: 'Refused' }], structuredContent }
    const { entries } = run([
      completed({ ...call('a', 'kettu', 'report_step'), status: 'failed', result }),
      completed({ ...call('b', 'other', 'report_step'), result }),
    ])
    expect(entries[0]).toMatchObject({
      structured: {
        accepted: false,
        checks: structuredContent.checks,
        next: { kind: 'retry' },
      },
    })
    expect(entries[0]).not.toHaveProperty('structured.facts')
    expect(entries[1]).not.toHaveProperty('structured')
  })
})

describe('a question asked without waiting', () => {
  const asked = {
    type: 'agentMessage',
    id: 'call_1',
    text: 'Keep the vault?',
    phase: 'final_answer',
    delivery: 'async',
    questions: [{ title: 'Keep the vault?', options: ['Keep it', 'Delete it'] }],
  }
  const reply = (answer: string) => ({
    type: 'userMessage',
    id: 'u1',
    content: [
      {
        type: 'text',
        text:
          '<send_user_message_question_reply>\n' +
          JSON.stringify([
            {
              questionItemId: JSON.stringify(['request_user_input_async', 'call_1', 0]),
              question: 'Keep the vault?',
              answer,
            },
          ]) +
          '\n</send_user_message_question_reply>',
        text_elements: [],
      },
    ],
  })

  it('is a completed step that names the question, not an agent message', () => {
    const { entries } = run([completed(asked)])
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      kind: 'tool',
      id: 't:call_1',
      status: 'completed',
      question: 'Keep the vault?',
      permission: null,
      permissionResult: null,
    })
  })

  it('lists every question with its choices in the step', () => {
    const { entries } = run([
      completed({
        ...asked,
        questions: [
          { title: 'Keep the vault?', options: ['Keep it', 'Delete it'] },
          { title: 'Why?', options: null },
        ],
      }),
    ])
    const entry = entries[0]
    expect(entry?.kind === 'tool' && entry.content).toEqual([
      {
        type: 'markdown',
        markdown: '1. Keep the vault?\n   - Keep it\n   - Delete it\n2. Why?',
      },
    ])
  })

  it('marks the question answered on a replay and draws no message for the reply', () => {
    const { entries } = run([completed(asked), completed(reply('Keep it'))], { replaying: true })
    expect(entries.map((entry) => entry.kind)).toEqual(['tool'])
    expect(entries[0]).toMatchObject({
      permissionResult: {
        kind: 'allow_once',
        questions: [{ question: 'Keep the vault?', answered: true, answer: 'Keep it' }],
      },
    })
  })

  it('keeps a message that only looks like a reply', () => {
    const lookalike = {
      type: 'userMessage',
      id: 'u2',
      content: [
        { type: 'text', text: '<send_user_message_question_reply>not json', text_elements: [] },
      ],
    }
    expect(run([completed(lookalike)], { replaying: true }).entries.map((e) => e.kind)).toEqual([
      'user',
    ])
  })

  it('marks the question withdrawn on replay for an undelivered notice and draws no user bubble', () => {
    const notice = {
      type: 'userMessage',
      id: 'u3',
      content: [
        {
          type: 'text',
          text:
            '<kettu_question_card_undelivered>\n' +
            JSON.stringify({
              questionItemId: JSON.stringify(['request_user_input_async', 'call_1']),
              delivered: false,
              questions: ['Keep the vault?'],
              reason: 'Interactive question cards are unavailable during unattended Bot turns.',
            }) +
            '\n</kettu_question_card_undelivered>\n' +
            'The interactive question card was not delivered to the user.',
          text_elements: [],
        },
      ],
    }
    const { entries } = run([completed(asked), completed(notice)], { replaying: true })
    expect(entries.map((entry) => entry.kind)).toEqual(['tool'])
    expect(entries[0]).toMatchObject({
      id: 't:call_1',
      permissionResult: 'withdrawn',
    })
  })
})

describe('other items', () => {
  it('maps plans, searches, MCP calls, compaction and a reroute', () => {
    const { entries } = run([
      [
        'turn/plan/updated',
        {
          ...at,
          explanation: null,
          plan: [
            { step: 'Read', status: 'completed' },
            { step: 'Fix', status: 'inProgress' },
          ],
        },
      ],
      [
        'turn/plan/updated',
        {
          ...at,
          explanation: null,
          plan: [
            { step: 'Read', status: 'completed' },
            { step: 'Fix', status: 'completed' },
          ],
        },
      ],
      completed({
        type: 'webSearch',
        id: 'w',
        query: 'vitest',
        action: { type: 'search', query: 'vitest', queries: null },
      }),
      completed({
        type: 'webSearch',
        id: 'o',
        query: '',
        action: { type: 'openPage', url: 'https://example.com' },
      }),
      completed({
        type: 'mcpToolCall',
        id: 'mcp',
        server: 'kettu',
        tool: 'create_artifact',
        status: 'completed',
        arguments: { title: 'Notes' },
        result: { content: [{ type: 'text', text: 'Created' }] },
        error: null,
      }),
      started({ type: 'contextCompaction', id: 'c' }),
      completed({ type: 'contextCompaction', id: 'c' }),
      ['model/rerouted', { ...at, fromModel: 'a', toModel: 'b', reason: 'x' }],
    ])
    expect(entries.map((e) => e.kind)).toEqual([
      'plan',
      'tool',
      'tool',
      'tool',
      'compaction',
      'notice',
    ])
    expect(entries[0]).toMatchObject({
      items: [
        { content: 'Read', status: 'completed', priority: 'medium' },
        { content: 'Fix', status: 'completed', priority: 'medium' },
      ],
    })
    expect(entries[1]).toMatchObject({ toolKind: 'search', title: 'Web search: vitest' })
    expect(entries[2]).toMatchObject({ toolKind: 'fetch', title: 'Open https://example.com' })
    expect(entries[3]).toMatchObject({
      toolKind: 'other',
      title: 'kettu: create_artifact',
      content: [{ type: 'markdown', markdown: 'Created' }],
    })
    expect(entries[4]).toMatchObject({ kind: 'compaction', status: 'completed' })
    expect(entries[5]).toMatchObject({ kind: 'notice', title: 'Codex switched from a to b' })
  })

  it('shows raw reasoning only while the thought has no summary', () => {
    const { entries } = run([
      started({ type: 'reasoning', id: 'r', summary: [], content: [] }),
      ['item/reasoning/textDelta', { ...at, itemId: 'r', contentIndex: 0, delta: 'raw' }],
      [
        'item/reasoning/summaryTextDelta',
        { ...at, itemId: 'r', summaryIndex: 0, delta: ' summary' },
      ],
      ['item/reasoning/textDelta', { ...at, itemId: 'r', contentIndex: 0, delta: ' more raw' }],
    ])
    expect(entries).toMatchObject([
      { kind: 'thought', markdown: 'raw' },
      { kind: 'thought', markdown: ' summary' },
    ])
  })

  it('keeps each reasoning summary part as a thought of its own', () => {
    const part = (index: number): [string, unknown] => [
      'item/reasoning/summaryPartAdded',
      { ...at, itemId: 'r', summaryIndex: index },
    ]
    const delta = (index: number, text: string): [string, unknown] => [
      'item/reasoning/summaryTextDelta',
      { ...at, itemId: 'r', summaryIndex: index, delta: text },
    ]
    const summary = ['**Verifying shared top bar**', '**Locating artifact import contract**']
    const { entries } = run([
      started({ type: 'reasoning', id: 'r', summary: [], content: [] }),
      part(0),
      delta(0, summary[0]!),
      part(1),
      delta(1, summary[1]!),
      completed({ type: 'reasoning', id: 'r', summary, content: [] }),
    ])
    expect(entries).toMatchObject([
      { kind: 'thought', id: 'm:r', markdown: summary[0], streaming: false },
      { kind: 'thought', id: 'm:r#part1', markdown: summary[1], streaming: false },
    ])
  })

  it('starts a new thought at each part Codex announces, even under one index', () => {
    const part: [string, unknown] = [
      'item/reasoning/summaryPartAdded',
      { ...at, itemId: 'r', summaryIndex: 0 },
    ]
    const delta = (text: string): [string, unknown] => [
      'item/reasoning/summaryTextDelta',
      { ...at, itemId: 'r', summaryIndex: 0, delta: text },
    ]
    const { entries } = run([
      started({ type: 'reasoning', id: 'r', summary: [], content: [] }),
      part,
      delta('**One**'),
      part,
      delta('**Two**'),
    ])
    expect(entries).toMatchObject([
      { kind: 'thought', markdown: '**One**' },
      { kind: 'thought', markdown: '**Two**' },
    ])
  })

  it('replays a reasoning item as one thought per summary part', () => {
    const { entries } = run(
      [completed({ type: 'reasoning', id: 'r', summary: ['**One**', '', '**Two**'], content: [] })],
      { replaying: true },
    )
    expect(entries).toMatchObject([
      { kind: 'thought', id: 'm:r', markdown: '**One**', streaming: false },
      { kind: 'thought', id: 'm:r#part1', markdown: '**Two**', streaming: false },
    ])
  })

  it('shows no thought that stays empty', () => {
    const item = { type: 'reasoning', id: 'r', summary: [], content: [] }
    expect(run([started(item), completed(item)]).entries).toEqual([])
    const { entries } = run([
      started(item),
      ['item/reasoning/summaryTextDelta', { ...at, itemId: 'r', summaryIndex: 0, delta: 'Hm' }],
      completed({ ...item, summary: ['Hm'] }),
    ])
    expect(entries).toEqual([
      { kind: 'thought', id: 'm:r', markdown: 'Hm', streaming: false, durationMs: 100 },
    ])
  })

  it('takes no notification it does not know', () => {
    expect(run([['item/somethingNew', at]]).unknown).toEqual(['item/somethingNew'])
  })

  it('leaves the live user message to the host, and replays it', () => {
    const user = {
      type: 'userMessage',
      id: 'u',
      content: [{ type: 'text', text: 'hi', text_elements: [] }],
    }
    expect(run([completed(user)]).entries).toEqual([])
    expect(run([completed(user)], { replaying: true }).entries).toEqual([
      { kind: 'user', id: 'm:u', content: [{ type: 'text', text: 'hi' }] },
    ])
  })

  it('tracks interruptibleWait effects for native sleep, clock MCP sleep, and dynamic clock.sleep', () => {
    const nativeSleep = { type: 'sleep', id: 'sl-1', durationMs: 60_000 }
    const mcpSleep = {
      type: 'mcpToolCall',
      id: 'mcp-sleep',
      server: 'clock',
      tool: 'sleep',
      status: 'inProgress',
      arguments: { durationMs: 60_000 },
      result: null,
      error: null,
    }
    const dynamicSleep = {
      type: 'dynamicToolCall',
      id: 'dyn-sleep',
      tool: 'clock.sleep',
      arguments: { seconds: 30 },
      status: 'inProgress',
      contentItems: null,
    }
    const nonSleepMcp = {
      type: 'mcpToolCall',
      id: 'mcp-other',
      server: 'kettu',
      tool: 'report_step',
      status: 'inProgress',
      arguments: {},
      result: null,
      error: null,
    }

    const live = run([
      started(nativeSleep),
      completed(nativeSleep),
      started(mcpSleep),
      completed({ ...mcpSleep, status: 'completed' }),
      started(dynamicSleep),
      completed({ ...dynamicSleep, status: 'completed' }),
      started(nonSleepMcp),
      completed({ ...nonSleepMcp, status: 'completed' }),
    ])
    expect(live.effects.filter((e) => e.kind === 'ignored')).toEqual([])
    expect(live.effects.filter((e) => e.kind === 'interruptibleWait')).toEqual([
      { kind: 'interruptibleWait', id: 'sleep:sl-1', active: true },
      { kind: 'interruptibleWait', id: 'sleep:sl-1', active: false },
      { kind: 'interruptibleWait', id: 't:mcp-sleep', active: true },
      { kind: 'interruptibleWait', id: 't:mcp-sleep', active: false },
      { kind: 'interruptibleWait', id: 't:dyn-sleep', active: true },
      { kind: 'interruptibleWait', id: 't:dyn-sleep', active: false },
    ])

    // Replayed sleep items do not emit live interruptibleWait effects.
    const replayed = run(
      [completed(nativeSleep), completed({ ...mcpSleep, status: 'completed' })],
      {
        replaying: true,
      },
    )
    expect(replayed.effects.filter((e) => e.kind === 'interruptibleWait')).toEqual([])
  })

  it('maps configWarning with path, range, details, and inferred config layer', () => {
    const { entries } = run(
      [
        [
          'configWarning',
          {
            summary: 'Invalid configuration; using defaults.',
            details: '/Users/dev/.codex/config.toml:1:22: unclosed array, expected `]`',
            path: '/Users/dev/.codex/config.toml',
            range: { start: { line: 1, column: 22 }, end: { line: 1, column: 22 } },
          },
        ],
        [
          'configWarning',
          {
            summary: '`[features].multi_agent` is deprecated. It still controls the V1 fallback.',
            details: null,
            path: '/Users/dev/project/.codex/config.toml',
            range: { start: { line: 4, column: 1 }, end: { line: 4, column: 18 } },
          },
        ],
      ],
      { codexHome: '/Users/dev/.codex', cwd: '/Users/dev/project' },
    )

    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({
      kind: 'notice',
      severity: 'warning',
      title: 'Codex configuration warning',
      description:
        'Invalid configuration; using defaults.\n/Users/dev/.codex/config.toml:1:22: unclosed array, expected `]`',
      configWarning: {
        agent: 'codex',
        impact: 'invalid',
        sources: [{ layer: 'user', path: '/Users/dev/.codex/config.toml', line: 1, column: 22 }],
        details: '/Users/dev/.codex/config.toml:1:22: unclosed array, expected `]`',
        docsUrl: 'https://developers.openai.com/codex/config-reference',
      },
    })
    expect(entries[1]).toMatchObject({
      kind: 'notice',
      severity: 'warning',
      title: 'Codex configuration warning',
      description: '`[features].multi_agent` is deprecated. It still controls the V1 fallback.',
      configWarning: {
        agent: 'codex',
        impact: 'deprecated',
        sources: [
          { layer: 'project', path: '/Users/dev/project/.codex/config.toml', line: 4, column: 1 },
        ],
        docsUrl: 'https://developers.openai.com/codex/config-reference',
      },
    })
  })

  it('distinguishes deprecated vs ignored config warnings, extracts structured layer paths, and avoids guessing missing paths', () => {
    const deprecatedMsg =
      '`[features].multi_agent` is deprecated. It still controls the V1 fallback. ' +
      '`[agents].enabled = false` disables subagent tools.'
    const ignoredMsg =
      'Codex is ignoring 2 unrecognized configuration settings. Check for typos or deprecated settings.\n' +
      '  project (/Users/dev/repo/.codex/config.toml): `unknown_project_key` is ignored.\n' +
      '  user (/Users/dev/.codex/config.toml): `disable_response_storage` is ignored.'

    const { entries } = run([
      ['warning', { threadId: 'thread-1', message: deprecatedMsg }],
      ['warning', { threadId: 'thread-1', message: ignoredMsg }],
      // Duplicate of the same warning in one thread should be ignored.
      ['configWarning', { summary: deprecatedMsg, details: null }],
      // Regular non-config runtime warning keeps plain notice rendering.
      ['warning', { threadId: 'thread-1', message: 'Approaching rate limit.' }],
    ])

    expect(entries).toHaveLength(3)
    expect(entries[0]).toMatchObject({
      kind: 'notice',
      severity: 'warning',
      title: 'Codex configuration warning',
      description: deprecatedMsg,
      configWarning: {
        agent: 'codex',
        impact: 'deprecated',
        docsUrl: 'https://developers.openai.com/codex/config-reference',
      },
    })
    expect(
      entries[0]?.kind === 'notice' ? entries[0].configWarning?.sources : undefined,
    ).toBeUndefined()

    expect(entries[1]).toMatchObject({
      kind: 'notice',
      severity: 'warning',
      title: 'Codex configuration warning',
      description: ignoredMsg,
      configWarning: {
        agent: 'codex',
        impact: 'ignored',
        sources: [
          { layer: 'project', path: '/Users/dev/repo/.codex/config.toml' },
          { layer: 'user', path: '/Users/dev/.codex/config.toml' },
        ],
        docsUrl: 'https://developers.openai.com/codex/config-reference',
      },
    })

    expect(entries[2]).toEqual({
      kind: 'notice',
      id: 'e:3',
      severity: 'warning',
      title: 'Approaching rate limit.',
    })
  })

  it('ignores omitted service_tier warnings for custom models while keeping other warnings', () => {
    const omittedPriority =
      'Configured service tier `priority` is not advertised as supported for model `group/pro` and will be omitted from requests.'
    const omittedEmpty =
      'Configured service tier `` is not advertised as supported for model `group/pro` and will be omitted from requests.'

    const { entries } = run([
      ['warning', { threadId: 'thread-1', message: omittedPriority }],
      ['warning', { threadId: 'thread-1', message: omittedEmpty }],
      ['warning', { threadId: 'thread-1', message: 'Approaching rate limit.' }],
    ])

    expect(entries).toEqual([
      {
        kind: 'notice',
        id: 'e:1',
        severity: 'warning',
        title: 'Approaching rate limit.',
      },
    ])
  })
})

describe('replayed user messages and titles with Kettu preambles', () => {
  const guide = '<kettu-guide>\nUse Kettu tools.\n</kettu-guide>'
  const role = '<kettu-role name="Reviewer">\nReview carefully.\n</kettu-role>'
  const workspace = '<kettu-workspace>\n- kettu (primary cwd): /repo\n</kettu-workspace>'
  const botContext =
    '<kettu-bot-context>\nYou are Kettu Bot "Dev Manager" (@dev).\n## Role instructions (ROLE.md)\nLead.\n</kettu-bot-context>'

  it('strips wire-only Bot context and internal preambles from replayed user messages', () => {
    const splitWireUser = {
      type: 'userMessage',
      id: 'u-split',
      content: [
        { type: 'text', text: `${botContext}\n\n`, text_elements: [] },
        { type: 'text', text: 'Check release status', text_elements: [] },
      ],
    }
    const combinedUser = {
      type: 'userMessage',
      id: 'u-combined',
      content: [
        {
          type: 'text',
          text: `${guide}\n\n${role}\n\n${workspace}\n\n${botContext}\n\nShip v0.1.37`,
          text_elements: [],
        },
      ],
    }
    const preambleOnly = {
      type: 'userMessage',
      id: 'u-empty',
      content: [{ type: 'text', text: `${botContext}\n\n`, text_elements: [] }],
    }
    const inlineMention = {
      type: 'userMessage',
      id: 'u-inline',
      content: [{ type: 'text', text: `Inspect ${botContext}`, text_elements: [] }],
    }

    const { entries } = run(
      [
        completed(splitWireUser),
        completed(combinedUser),
        completed(preambleOnly),
        completed(inlineMention),
      ],
      { replaying: true },
    )
    expect(entries).toEqual([
      {
        kind: 'user',
        id: 'm:u-split',
        content: [{ type: 'text', text: 'Check release status' }],
      },
      {
        kind: 'user',
        id: 'm:u-combined',
        content: [{ type: 'text', text: 'Ship v0.1.37' }],
      },
      {
        kind: 'user',
        id: 'm:u-inline',
        content: [{ type: 'text', text: `Inspect ${botContext}` }],
      },
    ])
  })

  it('strips internal preambles from thread/name/updated titles and drops preamble-only titles', () => {
    const dropped = run(
      [['thread/name/updated', { threadId: 't1', threadName: '<kettu-bot-context> You are…' }]],
      { replaying: true },
    )
    expect(dropped.thread.session.title).toBeNull()
    expect(dropped.effects).toEqual([])

    const cleaned = run(
      [
        [
          'thread/name/updated',
          { threadId: 't1', threadName: `${botContext}\n\nRelease checklist` },
        ],
      ],
      { replaying: true },
    )
    expect(cleaned.thread.session.title).toBe('Release checklist')
    expect(cleaned.effects).toEqual([{ kind: 'title', title: 'Release checklist' }])
  })

  it('unwraps subagent_notification envelopes on replay without leaking tags or losing inner closing tags', () => {
    const wrappedReport = {
      type: 'userMessage',
      id: 'u-report',
      content: [
        {
          type: 'text',
          text: '<subagent_notification>\nKettu: the turn ended.\n</subagent_notification>',
          text_elements: [],
        },
      ],
    }
    const wrappedWithInnerClose = {
      type: 'userMessage',
      id: 'u-inner',
      content: [
        {
          type: 'text',
          text: '<subagent_notification>\nInspect </subagent_notification> tag handling\n</subagent_notification>',
          text_elements: [],
        },
      ],
    }
    const wrappedPreambleOnly = {
      type: 'userMessage',
      id: 'u-wrapped-preamble',
      content: [
        {
          type: 'text',
          text: `<subagent_notification>\n${guide}\n</subagent_notification>`,
          text_elements: [],
        },
      ],
    }

    // Live notifications never emit duplicate user entries for wrapped notifications.
    expect(run([completed(wrappedReport)]).entries).toEqual([])

    const { entries } = run(
      [completed(wrappedReport), completed(wrappedWithInnerClose), completed(wrappedPreambleOnly)],
      { replaying: true },
    )
    expect(entries).toEqual([
      {
        kind: 'user',
        id: 'm:u-report',
        content: [{ type: 'text', text: 'Kettu: the turn ended.' }],
      },
      {
        kind: 'user',
        id: 'm:u-inner',
        content: [{ type: 'text', text: 'Inspect </subagent_notification> tag handling' }],
      },
    ])

    const renamed = run(
      [
        [
          'thread/name/updated',
          {
            threadId: 't1',
            threadName: '<subagent_notification>\nKettu: worker finished\n</subagent_notification>',
          },
        ],
      ],
      { replaying: true },
    )
    expect(renamed.thread.session.title).toBe('Kettu: worker finished')
  })
})

describe('imageGeneration', () => {
  const PNG_HEAD = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  ])
  const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
  const WEBP_HEAD = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1')

  it('maps raw Base64 PNG, JPEG, and WebP results into image refs with sniffed MIME types', () => {
    const pngBase64 = PNG_HEAD.toString('base64')
    const jpegUnpadded = JPEG_HEAD.toString('base64').replace(/=+$/, '')
    const webpWrapped = `${WEBP_HEAD.toString('base64').slice(0, 8)}\r\n${WEBP_HEAD.toString('base64').slice(8)}`
    const savedPath = '/Users/dev/.codex/generated_images/thread-1/exec-1.png'

    const { entries } = run([
      started({
        type: 'imageGeneration',
        id: 'ig-png',
        status: 'inProgress',
        revisedPrompt: null,
      }),
      completed({
        type: 'imageGeneration',
        id: 'ig-png',
        status: 'completed',
        revisedPrompt: 'Natural light\nportrait',
        failure: null,
        result: pngBase64,
        savedPath,
      }),
      completed({
        type: 'imageGeneration',
        id: 'ig-jpeg',
        status: 'completed',
        revisedPrompt: null,
        result: jpegUnpadded,
      }),
      completed({
        type: 'imageGeneration',
        id: 'ig-webp',
        status: 'completed',
        revisedPrompt: null,
        result: webpWrapped,
      }),
    ])

    expect(entries).toEqual([
      {
        kind: 'tool',
        id: 't:ig-png',
        title: 'Generate image',
        toolKind: 'other',
        status: 'completed',
        description: 'Natural light portrait',
        content: [{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: pngBase64 } }],
        locations: [{ path: savedPath }],
        permission: null,
        permissionResult: null,
      },
      {
        kind: 'tool',
        id: 't:ig-jpeg',
        title: 'Generate image',
        toolKind: 'other',
        status: 'completed',
        content: [
          {
            type: 'ref',
            ref: { kind: 'image', mimeType: 'image/jpeg', data: JPEG_HEAD.toString('base64') },
          },
        ],
        locations: [],
        permission: null,
        permissionResult: null,
      },
      {
        kind: 'tool',
        id: 't:ig-webp',
        title: 'Generate image',
        toolKind: 'other',
        status: 'completed',
        content: [
          {
            type: 'ref',
            ref: { kind: 'image', mimeType: 'image/webp', data: WEBP_HEAD.toString('base64') },
          },
        ],
        locations: [],
        permission: null,
        permissionResult: null,
      },
    ])
  })

  it('accepts data:image/*;base64 URLs, trusts sniffed bytes over declared MIME, and rejects SVG or non-image URLs', () => {
    const pngBase64 = PNG_HEAD.toString('base64')
    const svgBase64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString(
      'base64',
    )

    const { entries } = run([
      completed({
        type: 'imageGeneration',
        id: 'ig-data-url',
        status: 'completed',
        revisedPrompt: null,
        // Claimed JPEG header with actual PNG magic bytes -> sniffed MIME wins.
        result: `data:image/jpeg;base64,${pngBase64}`,
      }),
      completed({
        type: 'imageGeneration',
        id: 'ig-svg',
        status: 'completed',
        revisedPrompt: null,
        result: `data:image/svg+xml;base64,${svgBase64}`,
      }),
      completed({
        type: 'imageGeneration',
        id: 'ig-text-url',
        status: 'completed',
        revisedPrompt: null,
        result: `data:text/plain;base64,${pngBase64}`,
      }),
    ])

    expect(entries[0]).toMatchObject({
      status: 'completed',
      content: [{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: pngBase64 } }],
    })
    expect(entries[1]).toMatchObject({
      status: 'completed',
      content: [
        { type: 'ref', ref: { kind: 'unsupported', label: 'Generated image data is invalid' } },
      ],
    })
    expect(entries[2]).toMatchObject({
      status: 'completed',
      content: [
        { type: 'ref', ref: { kind: 'unsupported', label: 'Generated image data is invalid' } },
      ],
    })
  })

  it('rejects stray padding and characters outside the Base64 alphabet', () => {
    const png = Buffer.concat([PNG_HEAD, Buffer.alloc(16)]).toString('base64')
    for (const bad of ['=', '==', `${png}===`, `${png.slice(0, 8)}=${png.slice(8)}`, `${png}-`]) {
      expect(parseImageGenerationResult(bad)).toEqual({ ok: false, reason: 'invalid' })
    }
    expect(parseImageGenerationResult(`${png.slice(0, 30)}==`)).toMatchObject({
      ok: true,
      mimeType: 'image/png',
    })
  })

  it('surfaces non-silent notices for malformed, non-image, oversized, or missing results', () => {
    const oversized = Buffer.concat([
      PNG_HEAD,
      Buffer.alloc(IMAGE_GENERATION_MAX_BYTES - PNG_HEAD.length + 1),
    ]).toString('base64')
    const atBoundary = Buffer.concat([
      PNG_HEAD,
      Buffer.alloc(IMAGE_GENERATION_MAX_BYTES - PNG_HEAD.length),
    ]).toString('base64')

    expect(parseImageGenerationResult(atBoundary)).toEqual({
      ok: true,
      mimeType: 'image/png',
      data: atBoundary,
    })

    const { entries } = run([
      completed({
        type: 'imageGeneration',
        id: 'ig-bad-b64',
        status: 'completed',
        revisedPrompt: null,
        result: 'not-valid-base64!!!',
      }),
      completed({
        type: 'imageGeneration',
        id: 'ig-not-image',
        status: 'completed',
        revisedPrompt: null,
        result: Buffer.from('plain text payload').toString('base64'),
      }),
      completed({
        type: 'imageGeneration',
        id: 'ig-too-large',
        status: 'completed',
        revisedPrompt: null,
        result: oversized,
      }),
      completed({
        type: 'imageGeneration',
        id: 'ig-fileid-only',
        status: 'completed',
        revisedPrompt: null,
        fileId: 'file_123',
        savedPath: '/Users/dev/.codex/generated_images/thread-1/exec-2.png',
      }),
    ])

    expect(entries[0]).toMatchObject({
      status: 'completed',
      content: [
        { type: 'ref', ref: { kind: 'unsupported', label: 'Generated image data is invalid' } },
      ],
    })
    expect(entries[1]).toMatchObject({
      status: 'completed',
      content: [
        { type: 'ref', ref: { kind: 'unsupported', label: 'Generated image data is invalid' } },
      ],
    })
    expect(entries[2]).toMatchObject({
      status: 'completed',
      content: [
        { type: 'ref', ref: { kind: 'unsupported', label: 'Image, 21 MB, too large to show' } },
      ],
    })
    expect(entries[3]).toMatchObject({
      status: 'completed',
      locations: [{ path: '/Users/dev/.codex/generated_images/thread-1/exec-2.png' }],
      content: [
        { type: 'ref', ref: { kind: 'unsupported', label: 'Generated image is unavailable' } },
      ],
    })
  })

  it('preserves failure details as readable markdown and leaves cancelled items empty', () => {
    const { entries } = run([
      completed({
        type: 'imageGeneration',
        id: 'ig-limit-reset',
        status: 'failed',
        revisedPrompt: null,
        failure: { type: 'usageLimitExceeded', limitId: 'image_gen', resetsAt: 1_800_000_000 },
      }),
      completed({
        type: 'imageGeneration',
        id: 'ig-limit-plain',
        status: 'failed',
        revisedPrompt: null,
        failure: { type: 'usageLimitExceeded', limitId: 'image_gen', resetsAt: null },
      }),
      completed({
        type: 'imageGeneration',
        id: 'ig-message',
        status: 'failed',
        revisedPrompt: null,
        failure: { message: 'Safety system rejected the prompt' },
      }),
      completed({
        type: 'imageGeneration',
        id: 'ig-string-failure',
        status: 'completed',
        revisedPrompt: null,
        failure: 'Upstream image backend timed out',
      }),
      completed({
        type: 'imageGeneration',
        id: 'ig-cancelled',
        status: 'interrupted',
        revisedPrompt: null,
        failure: null,
      }),
    ])

    expect(entries[0]).toMatchObject({ status: 'failed' })
    const resetMd =
      entries[0]?.kind === 'tool' && entries[0].content[0]?.type === 'markdown'
        ? entries[0].content[0].markdown
        : ''
    expect(resetMd).toMatch(/^Image generation usage limit reached · resets .+/)

    expect(entries[1]).toMatchObject({
      status: 'failed',
      content: [{ type: 'markdown', markdown: 'Image generation usage limit reached' }],
    })
    expect(entries[2]).toMatchObject({
      status: 'failed',
      content: [{ type: 'markdown', markdown: 'Safety system rejected the prompt' }],
    })
    expect(entries[3]).toMatchObject({
      status: 'failed',
      content: [{ type: 'markdown', markdown: 'Upstream image backend timed out' }],
    })
    expect(entries[4]).toMatchObject({
      status: 'cancelled',
      content: [],
    })
  })

  it('splits large generated images over INLINE_MEDIA_LIMIT into session blobs and reloads cleanly', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-codex-img-'))
    try {
      const pngBytes = Buffer.concat([PNG_HEAD, Buffer.alloc(INLINE_MEDIA_LIMIT + 1_024, 0x42)])
      const base64 = pngBytes.toString('base64')
      const hash = createHash('sha256').update(pngBytes).digest('hex')
      const savedPath = '/Users/dev/.codex/generated_images/thread-1/exec-large.png'

      const { entries } = run([
        completed({
          type: 'imageGeneration',
          id: 'ig-large',
          status: 'completed',
          revisedPrompt: 'Large generated PNG',
          failure: null,
          result: base64,
          savedPath,
        }),
      ])
      const entry = entries[0]!
      expect(entry).toMatchObject({
        kind: 'tool',
        status: 'completed',
        content: [{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: base64 } }],
      })

      const dbFile = path.join(dir, 'threads.db')
      const head = { agentId: 'codex' as const, acpSessionId: 'thread-1' }
      const db = ThreadDb.open(
        dbFile,
        () => {},
        () => 0,
      )
      db.write('s-img', { head, entries: [{ pos: 0, entry }] })
      db.close()

      // The bytes are kept apart, named in blob_refs, instead of inlined as base64 in entries.json.
      const raw = new DatabaseSync(dbFile)
      expect(raw.prepare('SELECT COUNT(*) AS n FROM blob_refs').get()!.n).toBe(1)
      const storedJson = String(
        raw.prepare("SELECT json FROM entries WHERE entry_id = 't:ig-large'").get()!.json,
      )
      raw.close()
      expect(storedJson).not.toContain(base64.slice(0, 64))
      expect(storedJson).toContain(`"blob":"${hash}"`)

      // Reopen and verify refs mode, inline mode, blob bytes, and intact mentions boundary.
      const reopened = ThreadDb.open(
        dbFile,
        () => {},
        () => 0,
      )
      expect(reopened.page('s-img', null)!.entries[0]).toMatchObject({
        id: 't:ig-large',
        content: [{ type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: hash } }],
      })
      expect(reopened.page('s-img', null, null, 'inline')!.entries[0]).toEqual(entry)
      expect(reopened.blob('s-img', hash)).toEqual({
        hash,
        mime: 'image/png',
        data: new Uint8Array(pngBytes),
      })
      expect(reopened.mentions('s-img', savedPath)).toBe(false)
      reopened.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('subagent titles', () => {
  it('normalizes prompt snippets and extracts readable leaf labels from agent paths', () => {
    expect(
      normalizeSubagentTitle(
        '<kettu-guide>internal</kettu-guide>\n<subagent_notification>\n  Inspect   auth\n  refresh flow  \n</subagent_notification>',
      ),
    ).toBe('Inspect auth refresh flow')
    expect(normalizeSubagentTitle('   \n\t  ')).toBeNull()
    const longPrompt = `${'a'.repeat(90)} tail`
    const normalized = normalizeSubagentTitle(longPrompt)
    expect(normalized).toBe(`${'a'.repeat(80)}…`)
    expect(subagentPathTitle('/root/worker/scout')).toBe('scout')
    expect(subagentPathTitle('root\\nested\\reviewer_1\\')).toBe('reviewer_1')
    expect(subagentPathTitle('/root')).toBeNull()
    expect(subagentPathTitle('root')).toBeNull()
    expect(subagentPathTitle('/ROOT/')).toBeNull()
    expect(subagentPathTitle('///')).toBeNull()
    expect(isReservedCodexTitle('root')).toBe(true)
    expect(isReservedCodexTitle('/root')).toBe(true)
    expect(isReservedCodexTitle('  /ROOT/  ')).toBe(true)
    expect(
      isReservedCodexTitle(
        '<kettu-guide>internal</kettu-guide>\n<subagent_notification>\n/root\n</subagent_notification>',
      ),
    ).toBe(true)
    expect(
      isReservedCodexTitle(
        '<subagent_notification>\n<kettu-guide>internal</kettu-guide>\nroot\n</subagent_notification>',
      ),
    ).toBe(true)
    expect(isReservedCodexTitle('Root cause analysis')).toBe(false)
    expect(normalizeSubagentTitle('root')).toBeNull()
    expect(normalizeSubagentTitle('/root')).toBeNull()
  })

  it('ignores reserved Codex root titles on thread/name/updated and root/self subAgentActivity (#5710, #6238)', () => {
    for (const threadName of [
      'root',
      '/root',
      '/root/',
      '  /ROOT  ',
      '<subagent_notification>\nroot\n</subagent_notification>',
      '<kettu-guide>internal</kettu-guide>\n<subagent_notification>\n/root\n</subagent_notification>',
    ]) {
      const res = run([['thread/name/updated', { threadId: 't1', threadName }]], {
        title: 'Explicit Session Title',
      })
      expect(res.thread.session.title).toBe('Explicit Session Title')
      expect(res.effects).toEqual([])
    }

    // Omitted or null threadName notifications must never wipe an already-titled parent session.
    const omitted = run([['thread/name/updated', { threadId: 't1' }]], {
      title: 'Existing Parent Title',
    })
    expect(omitted.thread.session.title).toBe('Existing Parent Title')
    expect(omitted.effects).toEqual([])

    const cleared = run([['thread/name/updated', { threadId: 't1', threadName: null }]], {
      title: 'Existing Parent Title',
    })
    expect(cleared.thread.session.title).toBe('Existing Parent Title')
    expect(cleared.effects).toEqual([])

    const legitimate = run(
      [['thread/name/updated', { threadId: 't1', threadName: 'Root cause analysis' }]],
      { title: 'Initial' },
    )
    expect(legitimate.thread.session.title).toBe('Root cause analysis')
    expect(legitimate.effects).toEqual([{ kind: 'title', title: 'Root cause analysis' }])

    const rootActivity = {
      type: 'subAgentActivity' as const,
      id: 'sa-root',
      kind: 'started' as const,
      agentThreadId: 't1',
      agentPath: '/root',
    }
    const selfActivity = {
      type: 'subAgentActivity' as const,
      id: 'sa-self',
      kind: 'interacted' as const,
      agentThreadId: 't1',
      agentPath: '/root/worker',
    }
    expect(childThreads(rootActivity, 't1')).toEqual([])
    expect(childThreads(selfActivity, 't1')).toEqual([])

    const ignored = run([
      ['item/started', { threadId: 't1', turnId: 'turn-1', item: rootActivity }],
      ['item/completed', { threadId: 't1', turnId: 'turn-1', item: selfActivity }],
    ])
    expect(ignored.effects).toEqual([])
    expect(ignored.thread.session.title).toBeNull()

    const selfCollab = {
      type: 'collabAgentToolCall' as const,
      id: 'call-self',
      tool: 'spawnAgent' as const,
      status: 'completed' as const,
      senderThreadId: 't1',
      receiverThreadIds: ['t1', 'child-real'],
      prompt: 'Inspect parser',
      agentsStates: {},
    }
    expect(childThreads(selfCollab, 't1')).toEqual(['child-real'])
    const collabRes = run([
      ['item/completed', { threadId: 't1', turnId: 'turn-1', item: selfCollab }],
    ])
    expect(collabRes.effects.filter((e) => e.kind === 'subagent')).toEqual([
      {
        kind: 'subagent',
        sessionId: 'child-real',
        canCancel: true,
        title: 'Inspect parser',
        description: 'Inspect parser',
      },
    ])
  })

  it('backfills a concise fallback title once on collabAgentToolCall without overwriting later formal titles', () => {
    const longPrompt = `Investigate ${'very long '.repeat(12)}race condition`
    const { effects } = run([
      started({
        type: 'collabAgentToolCall',
        id: 'call-1',
        tool: 'spawnAgent',
        status: 'inProgress',
        senderThreadId: 'thread-1',
        receiverThreadIds: ['child-1'],
        prompt: longPrompt,
        agentsStates: {},
      }),
      completed({
        type: 'collabAgentToolCall',
        id: 'call-1',
        tool: 'spawnAgent',
        status: 'completed',
        senderThreadId: 'thread-1',
        receiverThreadIds: ['child-1'],
        prompt: longPrompt,
        agentsStates: {},
      }),
      completed({
        type: 'collabAgentToolCall',
        id: 'call-2',
        tool: 'sendInput',
        status: 'completed',
        senderThreadId: 'thread-1',
        receiverThreadIds: ['child-1'],
        prompt: 'Follow-up instruction',
        agentsStates: {},
      }),
    ])

    const subagentEffects = effects.filter((e) => e.kind === 'subagent')
    expect(subagentEffects).toHaveLength(3)
    expect(subagentEffects[0]).toMatchObject({
      kind: 'subagent',
      sessionId: 'child-1',
      canCancel: true,
      title: normalizeSubagentTitle(longPrompt),
      description: longPrompt,
    })
    expect(subagentEffects[1]).toEqual({
      kind: 'subagent',
      sessionId: 'child-1',
      canCancel: true,
      description: longPrompt,
    })
    expect(subagentEffects[2]).toEqual({
      kind: 'subagent',
      sessionId: 'child-1',
      canCancel: true,
    })
  })

  it('derives a fallback title from subAgentActivity.agentPath and respects already-titled subagents', () => {
    const { effects } = run([
      started({
        type: 'subAgentActivity',
        id: 'sa-1',
        kind: 'started',
        agentThreadId: 'child-path',
        agentPath: '/root/worker/explorer_1',
      }),
      completed({
        type: 'subAgentActivity',
        id: 'sa-2',
        kind: 'completed',
        agentThreadId: 'child-path',
        agentPath: '/root/worker/explorer_1',
      }),
    ])

    expect(effects).toEqual([
      { kind: 'subagent', sessionId: 'child-path', canCancel: true, title: 'explorer_1' },
      { kind: 'subagent', sessionId: 'child-path', canCancel: true },
    ])

    const mapper = new ThreadMapper({}, (id) => id === 'child-formal')
    const ctx: MapperContext = {
      thread: threadFromSnapshot({
        session: {
          id: 's',
          agentId: 'codex',
          projectPath: os.tmpdir(),
          acpSessionId: 'thread-1',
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
      replaying: false,
      cancelling: false,
      scope: newTurnScope(),
      now: 1_000,
      nextId: () => 'e:1',
      sessionIdFor: () => null,
    }
    const callOut = mapper.notification(
      'item/started',
      {
        ...at,
        item: {
          type: 'collabAgentToolCall',
          id: 'call-formal',
          tool: 'spawnAgent',
          status: 'inProgress',
          senderThreadId: 'thread-1',
          receiverThreadIds: ['child-formal'],
          prompt: 'Prompt fallback must not overwrite formal title',
          agentsStates: {},
        },
      },
      ctx,
    )
    expect(callOut?.effects.filter((e) => e.kind === 'subagent')).toEqual([
      {
        kind: 'subagent',
        sessionId: 'child-formal',
        canCancel: true,
        description: 'Prompt fallback must not overwrite formal title',
      },
    ])
  })
})

describe('leading <thinking> extraction in Codex agentMessage (#10978)', () => {
  const delta = (itemId: string, text: string): [string, unknown] => [
    'item/agentMessage/delta',
    { ...at, itemId, delta: text },
  ]
  const startMsg = (id: string, text = '') =>
    started({ type: 'agentMessage', id, text, phase: 'commentary' })
  const endMsg = (id: string, text: string) =>
    completed({ type: 'agentMessage', id, text, phase: 'commentary' })

  it('routes a split leading <thinking>...</thinking> into a thought entry without flashing body text', () => {
    const { entries, patches } = run([
      startMsg('m1'),
      delta('m1', '<thin'),
      delta('m1', 'king>**Checking '),
      delta('m1', 'files**</thin'),
      delta('m1', 'king>\n\nNow editing.'),
      endMsg('m1', '<thinking>**Checking files**</thinking>\n\nNow editing.'),
    ])

    expect(
      entries.map((e) => ({ kind: e.kind, markdown: 'markdown' in e ? e.markdown : null })),
    ).toEqual([
      { kind: 'thought', markdown: '**Checking files**' },
      { kind: 'agent', markdown: 'Now editing.' },
    ])
    // Ensure no agent patch ever contained a partial or full leading <thinking> tag.
    for (const patch of patches) {
      if (patch.op === 'entry.add' && patch.entry.kind === 'agent') {
        expect(patch.entry.markdown).not.toContain('<thin')
        expect(patch.entry.markdown).not.toContain('</thin')
      }
      if (patch.op === 'entry.appendText' && !patch.id.includes('#thought')) {
        expect(patch.text).not.toContain('<thin')
        expect(patch.text).not.toContain('</thin')
      }
    }
  })

  it('drops leading <thinking>[reasoning unavailable]</thinking> without creating thought or agent entries', () => {
    const { entries } = run([
      startMsg('m2'),
      delta('m2', '<thin'),
      delta('m2', 'king>[reasoning '),
      delta('m2', 'unavailable]</thinking>'),
      endMsg('m2', '<thinking>[reasoning unavailable]</thinking>'),
    ])
    expect(entries).toEqual([])
  })

  it('restores false-alarm prefixes verbatim without losing characters', () => {
    const { entries } = run([
      startMsg('m3'),
      delta('m3', '<thin'),
      delta('m3', 'k>keep every char'),
      endMsg('m3', '<think>keep every char'),
    ])
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ kind: 'agent', markdown: '<think>keep every char' })
  })

  it('preserves <thinking> in mid-body text, inline code, and fenced code blocks verbatim', () => {
    const mid = 'Discuss <thinking>tag</thinking> here.'
    const inline = '`<thinking>inline</thinking>` is code.'
    const fencedText = '```xml\n<thinking>code block</thinking>\n```'
    const { entries } = run([endMsg('m4', mid), endMsg('m5', inline), endMsg('m6', fencedText)])
    expect(entries.map((e) => (e.kind === 'agent' ? e.markdown : null))).toEqual([
      mid,
      inline,
      fencedText,
    ])
  })

  it('splits replayed agentMessage items with the exact same rule', () => {
    const { entries } = run(
      [
        endMsg('r1', '<thinking>**Inspecting**</thinking>'),
        endMsg('r2', '<thinking>[reasoning unavailable]</thinking>\n\nVisible reply.'),
      ],
      { replaying: true },
    )
    expect(
      entries.map((e) => ({ kind: e.kind, markdown: 'markdown' in e ? e.markdown : null })),
    ).toEqual([
      { kind: 'thought', markdown: '**Inspecting**' },
      { kind: 'agent', markdown: 'Visible reply.' },
    ])
  })
})

describe('round boundary for live steered userMessage', () => {
  const userMsg = (id: string, text: string) =>
    completed({ type: 'userMessage', id, content: [{ type: 'text', text, text_elements: [] }] })

  it('emits roundResumed after a completed final_answer, but not after commentary', () => {
    const afterFinal = run([
      completed({
        type: 'agentMessage',
        id: 'm1',
        text: 'Finished answer.',
        phase: 'final_answer',
      }),
      started({ type: 'userMessage', id: 'u2', content: [] }),
      userMsg('u2', 'Steered report'),
    ])
    expect(afterFinal.effects.filter((effect) => effect.kind === 'roundResumed')).toEqual([
      { kind: 'roundResumed', background: false },
    ])

    const afterCommentary = run([
      completed({ type: 'agentMessage', id: 'm2', text: 'Checking files...', phase: 'commentary' }),
      userMsg('u3', 'Steered note'),
    ])
    expect(afterCommentary.effects.filter((effect) => effect.kind === 'roundResumed')).toEqual([])
  })
})

describe('commandApproval shell detection', () => {
  it('tags powershell on Windows unless the command uses a POSIX shell wrapper', () => {
    const mapper = new ThreadMapper()
    const makeCtx = (platform: 'win32' | 'darwin'): MapperContext => ({
      thread: threadFromSnapshot({
        session: {
          id: 's1',
          agentId: 'codex',
          projectPath: 'C:\\project',
          acpSessionId: 't1',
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
      replaying: false,
      cancelling: false,
      scope: newTurnScope(),
      now: 1,
      nextId: () => 'e:1',
      sessionIdFor: () => null,
      platform,
    })

    const ps = commandApproval(
      {
        threadId: 't1',
        turnId: 'turn-1',
        itemId: 'cmd-1',
        command: 'Get-ChildItem src',
        cwd: 'C:\\project',
      },
      mapper,
      makeCtx('win32'),
    )
    expect(ps.request.shell).toBe('powershell')

    const posix = commandApproval(
      {
        threadId: 't1',
        turnId: 'turn-1',
        itemId: 'cmd-2',
        command: "/bin/bash -lc 'ls -la'",
        cwd: 'C:\\project',
      },
      mapper,
      makeCtx('win32'),
    )
    expect(posix.request.shell).toBeUndefined()

    const mac = commandApproval(
      {
        threadId: 't1',
        turnId: 'turn-1',
        itemId: 'cmd-3',
        command: 'ls -la',
        cwd: '/project',
      },
      mapper,
      makeCtx('darwin'),
    )
    expect(mac.request.shell).toBeUndefined()
  })
})

describe('Codex auto-compact token limit', () => {
  it('extracts layered model_auto_compact_token_limit while ignoring untrusted project layers', () => {
    const response = {
      config: { model_auto_compact_token_limit: 90_000 },
      layers: [
        { name: { type: 'project' as const }, config: { model_auto_compact_token_limit: 90_000 } },
        { name: { type: 'user' as const }, config: { model_auto_compact_token_limit: 150_000 } },
      ],
    } as unknown as Parameters<typeof extractConfiguredAutoCompactTokenLimit>[0]
    expect(extractConfiguredAutoCompactTokenLimit(response, false)).toBe(150_000)
    expect(extractConfiguredAutoCompactTokenLimit(response, true)).toBe(90_000)
  })

  it('attaches autoCompactWindow on thread/tokenUsage/updated only when strictly below modelContextWindow', () => {
    const mapper = new ThreadMapper()
    mapper.setAutoCompactLimit(150_000)
    let thread: ThreadState = threadFromSnapshot({
      session: {
        id: 's1',
        agentId: 'codex',
        projectPath: '/p',
        acpSessionId: 'thread-1',
        status: 'ready',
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
    const ctx = (): MapperContext => ({
      thread,
      replaying: false,
      cancelling: false,
      now: 1000,
      nextId: () => 'e1',
      scope: newTurnScope(),
      sessionIdFor: () => null,
    })
    const out1 = mapper.notification(
      'thread/tokenUsage/updated',
      {
        tokenUsage: {
          modelContextWindow: 258_400,
          last: {
            inputTokens: 120_000,
            cachedInputTokens: 0,
            outputTokens: 500,
            totalTokens: 120_500,
          },
        },
      },
      ctx(),
    )
    thread = applyPatches(thread, out1!.patches)
    expect(thread.session.usage?.size).toBe(258_400)
    expect(thread.session.usage?.autoCompactWindow).toBe(150_000)

    mapper.setAutoCompactLimit(300_000)
    const out2 = mapper.notification(
      'thread/tokenUsage/updated',
      {
        tokenUsage: {
          modelContextWindow: 258_400,
          last: {
            inputTokens: 125_000,
            cachedInputTokens: 0,
            outputTokens: 500,
            totalTokens: 125_500,
          },
        },
      },
      ctx(),
    )
    thread = applyPatches(thread, out2!.patches)
    expect(thread.session.usage?.size).toBe(258_400)
    expect(thread.session.usage?.autoCompactWindow).toBeUndefined()
  })
})
