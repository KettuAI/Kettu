// What the Claude Code mapper makes of the SDK's messages, against the same thread model ACP fills.

import os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LastRequest } from '@shared/model-requests'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import { newTurnScope, type MapperContext, type MapperEffect } from '../session-updates'
import { ClaudeMapper } from './mapper'
import type { SdkMessage, StoredMessage } from './sdk'

function run(
  messages: Record<string, unknown>[],
  usage: ThreadState['session']['usage'] = null,
  initialEntries: ThreadEntry[] = [],
  windowOf?: ConstructorParameters<typeof ClaudeMapper>[2],
) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'claude-code',
      projectPath: os.tmpdir(),
      acpSessionId: 'claude-1',
      status: 'running',
      title: null,
      config: [],
      commands: [],
      usage,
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
    entries: initialEntries,
    seq: initialEntries.length,
  })
  const mapper = new ClaudeMapper('claude-1', os.tmpdir(), windowOf)
  const scope = newTurnScope()
  let n = 0
  const patches: unknown[] = []
  const effects: MapperEffect[] = []
  for (const message of messages) {
    for (const delivery of mapper.live(message as unknown as SdkMessage) ?? []) {
      const ctx: MapperContext = {
        thread,
        replaying: false,
        cancelling: false,
        scope,
        now: 1_000,
        nextId: () => `e:${++n}`,
        sessionIdFor: () => null,
      }
      const out = delivery.map(ctx)
      patches.push(...out.patches)
      effects.push(...out.effects)
      thread = applyPatches(thread, out.patches)
    }
  }
  return { thread, entries: threadEntries(thread), patches, effects }
}

const status = (uuid: string, extra: Record<string, unknown> = {}) => ({
  type: 'system',
  subtype: 'status',
  uuid,
  status: null,
  ...extra,
})
const compacting = (uuid: string) => status(uuid, { status: 'compacting' })
const settled = (uuid: string, result: 'success' | 'failed' = 'success', error?: string) =>
  status(uuid, { compact_result: result, ...(error ? { compact_error: error } : {}) })
const boundary = (uuid: string) => ({
  type: 'system',
  subtype: 'compact_boundary',
  uuid,
  compact_metadata: { trigger: 'manual', pre_tokens: 1_000 },
})

describe('a compaction', () => {
  it('is one entry when the result comes before the boundary', () => {
    const { entries } = run([compacting('a'), settled('b'), boundary('c')])
    expect(entries).toMatchObject([{ kind: 'compaction', id: 'c:a', status: 'completed' }])
  })

  it('is one entry when the boundary comes before the result', () => {
    const { entries } = run([compacting('a'), boundary('c'), settled('b')])
    expect(entries).toMatchObject([{ kind: 'compaction', id: 'c:a', status: 'completed' }])
  })

  it('is one entry from a boundary alone, as older Claude Code sends it', () => {
    const { entries } = run([boundary('c')])
    expect(entries).toMatchObject([{ kind: 'compaction', id: 'c:c', status: 'completed' }])
  })

  it('stays one entry when the status repeats', () => {
    const { entries } = run([compacting('a'), compacting('a2'), settled('b'), boundary('c')])
    expect(entries).toHaveLength(1)
  })

  it('completes once, so a count of completed compactions is not raised twice', () => {
    const { patches } = run([compacting('a'), settled('b'), boundary('c')])
    expect(patches.filter((patch) => JSON.stringify(patch).includes('completed'))).toHaveLength(1)
  })

  it('keeps each of two in a row as its own entry', () => {
    const { entries } = run([
      compacting('a'),
      settled('b'),
      boundary('c'),
      compacting('d'),
      settled('e'),
      boundary('f'),
    ])
    expect(entries).toMatchObject([
      { kind: 'compaction', id: 'c:a', status: 'completed' },
      { kind: 'compaction', id: 'c:d', status: 'completed' },
    ])
  })

  it('does not let a boundary alone after one that ended join it', () => {
    const { entries } = run([compacting('a'), settled('b'), boundary('c'), boundary('d')])
    expect(entries).toMatchObject([
      { kind: 'compaction', id: 'c:a', status: 'completed' },
      { kind: 'compaction', id: 'c:d', status: 'completed' },
    ])
  })

  it('ends as failed, with the error, and adds nothing else', () => {
    const { entries } = run([compacting('a'), settled('b', 'failed', 'too long')])
    expect(entries).toMatchObject([
      { kind: 'compaction', id: 'c:a', status: 'failed', summary: 'too long' },
    ])
  })

  it('keeps pending post-compaction usage across zero-token and missing-usage events until a real request', () => {
    const { thread, effects } = run(
      [
        {
          type: 'stream_event',
          uuid: 's1',
          event: {
            type: 'message_start',
            message: {
              id: 'm1',
              usage: {
                input_tokens: 0,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
              },
            },
          },
        },
        {
          type: 'stream_event',
          uuid: 's2',
          event: {
            type: 'message_start',
            message: { id: 'm2' },
          },
        },
        {
          type: 'assistant',
          uuid: 'a1',
          message: {
            id: 'm2',
            model: 'claude-opus-5',
            content: [{ type: 'text', text: 'ok' }],
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        },
      ],
      { used: 0, size: 200_000, cost: null, tokens: null, pending: true },
    )
    expect(thread.session.usage).toEqual({
      used: 0,
      size: 200_000,
      cost: null,
      tokens: null,
      pending: true,
    })
    expect(thread.session.lastRequest).toBeUndefined()
    expect(effects).toEqual([])

    const next = run(
      [
        {
          type: 'stream_event',
          uuid: 's3',
          event: {
            type: 'message_start',
            message: {
              id: 'm3',
              usage: {
                input_tokens: 400,
                cache_read_input_tokens: 1_200,
                cache_creation_input_tokens: 50,
              },
            },
          },
        },
      ],
      thread.session.usage,
    )
    expect(next.thread.session.usage).toMatchObject({ used: 1_650, size: 200_000 })
    expect(next.thread.session.usage?.pending).toBeUndefined()
  })
})

describe('interruptible wait tools', () => {
  it('emits interruptibleWait effects for Sleep and MCP sleep tool calls, not Bash', () => {
    const { effects } = run([
      {
        type: 'assistant',
        uuid: 'a1',
        message: {
          id: 'm1',
          content: [
            { type: 'tool_use', id: 'tu-sleep', name: 'Sleep', input: { seconds: 60 } },
            { type: 'tool_use', id: 'tu-mcp', name: 'mcp__clock__sleep', input: { ms: 5_000 } },
            { type: 'tool_use', id: 'tu-bash', name: 'Bash', input: { command: 'sleep 30' } },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u1',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tu-sleep', content: 'done' },
            { type: 'tool_result', tool_use_id: 'tu-mcp', content: 'done' },
            { type: 'tool_result', tool_use_id: 'tu-bash', content: 'done' },
          ],
        },
      },
    ])
    expect(effects.filter((e) => e.kind === 'interruptibleWait')).toEqual([
      { kind: 'interruptibleWait', id: 't:tu-sleep', active: true },
      { kind: 'interruptibleWait', id: 't:tu-mcp', active: true },
      { kind: 'interruptibleWait', id: 't:tu-sleep', active: false },
      { kind: 'interruptibleWait', id: 't:tu-mcp', active: false },
    ])
  })
})

describe('replayed user messages with Kettu preambles', () => {
  function runReplay(messages: StoredMessage[]) {
    let thread: ThreadState = threadFromSnapshot({
      session: {
        id: 's',
        agentId: 'claude-code',
        projectPath: os.tmpdir(),
        acpSessionId: 'claude-1',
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
        origin: 'bot_main',
        subagent: null,
        routine: null,
        queue: [],
        queuePaused: false,
      },
      entries: [],
      seq: 0,
    })
    const mapper = new ClaudeMapper('claude-1', os.tmpdir())
    const scope = newTurnScope()
    let n = 0
    for (const delivery of mapper.replay(messages)) {
      const ctx: MapperContext = {
        thread,
        replaying: true,
        cancelling: false,
        scope,
        now: 1_000,
        nextId: () => `e:${++n}`,
        sessionIdFor: () => null,
      }
      thread = applyPatches(thread, delivery.map(ctx).patches)
    }
    return threadEntries(thread)
  }

  it('strips wire-only Bot context and internal preambles from replayed user blocks', () => {
    const botContext =
      '<kettu-bot-context>\nYou are Kettu Bot "Dev Manager" (@dev).\n## Role instructions (ROLE.md)\nLead.\n</kettu-bot-context>'
    const role = '<kettu-role name="Reviewer">\nReview carefully.\n</kettu-role>'
    const workspace = '<kettu-workspace>\n- kettu (primary cwd): /repo\n</kettu-workspace>'

    const entries = runReplay([
      {
        type: 'user',
        uuid: 'u1',
        session_id: 'claude-1',
        parent_tool_use_id: null,
        message: {
          content: [
            { type: 'text', text: `${botContext}\n\n` },
            { type: 'text', text: 'Check PR #3154' },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u2',
        session_id: 'claude-1',
        parent_tool_use_id: null,
        message: {
          content: `<kettu-guide>\nUse Kettu.\n</kettu-guide>\n\n${role}\n\n${workspace}\n\n${botContext}\n\nRun checks`,
        },
      },
      {
        type: 'user',
        uuid: 'u3',
        session_id: 'claude-1',
        parent_tool_use_id: null,
        message: {
          content: [{ type: 'text', text: `${botContext}\n\n` }],
        },
      },
      {
        type: 'user',
        uuid: 'u4',
        session_id: 'claude-1',
        parent_tool_use_id: null,
        message: {
          content: `Keep inline ${botContext}`,
        },
      },
    ])

    expect(entries).toEqual([
      {
        kind: 'user',
        id: 'm:u1',
        agentRef: 'u1',
        content: [{ type: 'text', text: 'Check PR #3154' }],
      },
      { kind: 'user', id: 'm:u2', agentRef: 'u2', content: [{ type: 'text', text: 'Run checks' }] },
      {
        kind: 'user',
        id: 'm:u4',
        agentRef: 'u4',
        content: [{ type: 'text', text: `Keep inline ${botContext}` }],
      },
    ])
  })
})

describe('holdsIdleBack and Monitor mapping', () => {
  it('treats running shell, Monitor, and non-shell background tasks as holding idle back, while excluding foreground and ambient tasks', () => {
    const mapper = new ClaudeMapper('claude-1', os.tmpdir())
    expect(mapper.holdsIdleBack()).toBe(false)

    // 前台阻塞命令与 ambient 任务不应阻断 idle。
    mapper.live({
      type: 'system',
      subtype: 'task_started',
      task_id: 'fg-1',
      task_type: 'local_bash',
      is_backgrounded: false,
      description: 'Foreground build',
    } as unknown as SdkMessage)
    mapper.live({
      type: 'system',
      subtype: 'task_started',
      task_id: 'amb-1',
      task_type: 'monitor_ws',
      ambient: true,
      description: 'Ambient watcher',
    } as unknown as SdkMessage)
    expect(mapper.holdsIdleBack()).toBe(false)

    // 后台 shell（run_in_background）运行中应返回 true，结束后回落为 false。
    mapper.live({
      type: 'system',
      subtype: 'task_started',
      task_id: 'sh-1',
      task_type: 'local_bash',
      is_backgrounded: true,
      description: 'Background build',
    } as unknown as SdkMessage)
    expect(mapper.holdsIdleBack()).toBe(true)

    mapper.live({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'sh-1',
      status: 'completed',
    } as unknown as SdkMessage)
    expect(mapper.holdsIdleBack()).toBe(false)

    // monitor_mcp 与 remote_agent 运行中同样返回 true，结束后回落为 false。
    mapper.live({
      type: 'system',
      subtype: 'task_started',
      task_id: 'mon-1',
      task_type: 'monitor_mcp',
      description: 'Watch logs',
    } as unknown as SdkMessage)
    expect(mapper.holdsIdleBack()).toBe(true)

    mapper.live({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'mon-1',
      status: 'completed',
    } as unknown as SdkMessage)
    expect(mapper.holdsIdleBack()).toBe(false)

    mapper.live({
      type: 'system',
      subtype: 'task_started',
      task_id: 'rem-1',
      task_type: 'remote_agent',
      description: 'Remote worker',
    } as unknown as SdkMessage)
    expect(mapper.holdsIdleBack()).toBe(true)
  })

  it('maps built-in Monitor local_bash tasks to kind monitor even when background_tasks_changed arrives before task_started', () => {
    const { effects } = run([
      {
        type: 'assistant',
        uuid: 'a-mon',
        message: {
          id: 'm-mon',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_mon',
              name: 'Monitor',
              input: {
                command: 'tail -f build.log',
                description: 'Watch build log',
                timeout_ms: 300_000,
              },
            },
          ],
        },
      },
      // 先到无 tool_use_id 的 background_tasks_changed（按 local_bash 暂记为 shell）。
      {
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [
          {
            task_id: 'b-mon',
            task_type: 'local_bash',
            description: 'Watch build log',
          },
        ],
      },
      // 后到带 tool_use_id 的 task_started，必须升级为 monitor 并附带命令。
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'b-mon',
        tool_use_id: 'toolu_mon',
        task_type: 'local_bash',
        is_backgrounded: true,
        description: 'Watch build log',
      },
    ])
    const taskSnapshots = effects.flatMap((effect) =>
      effect.kind === 'tasks' ? [effect.tasks] : [],
    )
    expect(taskSnapshots.at(-1)).toMatchObject([
      {
        id: 'b-mon',
        kind: 'monitor',
        title: 'Watch build log',
        command: 'tail -f build.log',
        status: 'running',
      },
    ])
  })

  it('clears backgroundRunning when a monitor_mcp task started without is_backgrounded completes', () => {
    const { effects } = run([
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'mon-mcp-1',
        task_type: 'monitor_mcp',
        description: 'Watch deployment',
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'mon-mcp-1',
        status: 'completed',
        summary: 'Deployment finished',
      },
    ])
    const runs = effects.filter((effect) => effect.kind === 'backgroundRunning')
    expect(runs).toEqual([
      { kind: 'backgroundRunning', running: true, listed: false },
      { kind: 'backgroundRunning', running: false, listed: false },
    ])
  })

  it('registers fallback background work when a streamed preview finishes with run_in_background', () => {
    const { entries, effects } = run([
      {
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'm-bg' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'tu-bg', name: 'Bash', input: {} },
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'm-bg',
          content: [
            {
              type: 'tool_use',
              id: 'tu-bg',
              name: 'Bash',
              input: { command: 'sleep 60', run_in_background: true },
            },
          ],
        },
      },
    ])
    expect(entries).toMatchObject([
      { kind: 'tool', id: 't:tu-bg', title: 'sleep 60', status: 'pending' },
    ])
    expect(effects.filter((effect) => effect.kind === 'background')).toHaveLength(1)
  })

  it('matches final task status for failed and stopped outcomes regardless of list-removal order', () => {
    for (const reported of ['failed', 'stopped'] as const) {
      for (const listFirst of [false, true]) {
        const listRemoval = {
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: [],
        }
        const terminal = {
          type: 'system',
          subtype: 'task_notification',
          task_id: 'b1',
          status: reported,
          summary: `${reported} summary`,
          usage: { duration_ms: 5_000 },
        }
        const { effects } = run([
          {
            type: 'system',
            subtype: 'background_tasks_changed',
            tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'Build' }],
          },
          ...(listFirst ? [listRemoval, terminal] : [terminal, listRemoval]),
        ])
        const snapshots = effects.flatMap((effect) =>
          effect.kind === 'tasks' ? [effect.tasks] : [],
        )
        expect(snapshots.at(-1)).toMatchObject([
          { id: 'b1', status: reported, summary: `${reported} summary` },
        ])
        expect(effects.filter((effect) => effect.kind === 'backgroundRunning')).toEqual([
          { kind: 'backgroundRunning', running: true, listed: true },
          { kind: 'backgroundRunning', running: false, listed: true },
        ])
      }
    }
  })

  it('allows explicit task_updated without summary to correct inferred status and timing, then locks it', () => {
    const { effects } = run([
      {
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'Build' }],
      },
      {
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [],
      },
      {
        type: 'system',
        subtype: 'task_updated',
        task_id: 'b1',
        patch: { status: 'failed', end_time: 123_456 },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'b1',
        status: 'completed',
        summary: 'Exit code 2',
      },
    ])
    const snapshots = effects.flatMap((effect) => (effect.kind === 'tasks' ? [effect.tasks] : []))
    expect(snapshots.at(-1)).toMatchObject([
      { id: 'b1', status: 'failed', endedAt: 123_456, summary: 'Exit code 2' },
    ])
  })
})

describe('an artifact write whose arguments stream', () => {
  const stream = (event: Record<string, unknown>) => ({ type: 'stream_event', event })
  const start = [
    stream({ type: 'message_start', message: { id: 'm1' } }),
    stream({
      type: 'content_block_start',
      index: 1,
      content_block: {
        type: 'tool_use',
        id: 'tu1',
        name: 'mcp__kettu__update_artifact',
        input: {},
      },
    }),
    stream({
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: '{"id":"art_1",' },
    }),
    stream({
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: '"edits":[{"old_text":"a"' },
    }),
    stream({ type: 'content_block_stop', index: 1 }),
  ]
  const writes = (effects: MapperEffect[]) => effects.filter((e) => e.kind === 'artifactWrite')

  it('hands on all of its arguments so far as they arrive, then once whole', () => {
    expect(writes(run(start).effects)).toEqual([
      {
        kind: 'artifactWrite',
        call: 'tu1',
        tool: 'update_artifact',
        json: '{"id":"art_1",',
        phase: 'delta',
      },
      {
        kind: 'artifactWrite',
        call: 'tu1',
        tool: 'update_artifact',
        json: '{"id":"art_1","edits":[{"old_text":"a"',
        phase: 'delta',
      },
      {
        kind: 'artifactWrite',
        call: 'tu1',
        tool: 'update_artifact',
        json: '{"id":"art_1","edits":[{"old_text":"a"',
        phase: 'done',
      },
    ])
  })

  it('says it failed when its result is an error, and leaves other tools alone', () => {
    const { effects } = run([
      ...start,
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true, content: 'no' }],
        },
        parent_tool_use_id: null,
      },
      stream({
        type: 'content_block_start',
        index: 2,
        content_block: {
          type: 'tool_use',
          id: 'tu2',
          name: 'mcp__kettu__read_artifact',
          input: {},
        },
      }),
      stream({
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '{"id":"art_1"}' },
      }),
    ])
    expect(writes(effects).at(-1)).toMatchObject({ call: 'tu1', phase: 'failed' })
    expect(writes(effects).some((e) => 'call' in e && e.call === 'tu2')).toBe(false)
  })
})

describe('system/session_title_changed', () => {
  it('marks a title the user gave with /rename, and no other (#9025)', () => {
    const changed = (title: string) => ({
      type: 'system' as const,
      subtype: 'session_title_changed',
      title,
      session_id: 'claude-1',
    })
    const { effects } = run([changed('Automatic title'), changed('My own title')], null, [
      {
        kind: 'user',
        id: 'e:0',
        content: [{ type: 'text', text: '/rename  My own title' }],
        at: 1,
      },
    ])
    expect(effects.filter((effect) => effect.kind === 'title')).toEqual([
      { kind: 'title', title: 'Automatic title' },
      { kind: 'title', title: 'My own title', byUser: true },
    ])
  })

  it('maps session_title_changed updates, cleans preambles and whitespace, and ignores empty or duplicate titles', () => {
    const mapper = new ClaudeMapper('claude-1', os.tmpdir())
    expect(
      mapper.live({
        type: 'system',
        subtype: 'session_title_changed',
        title: '   ',
        session_id: 'claude-1',
      } as SdkMessage),
    ).toEqual([])
    expect(
      mapper.live({
        type: 'system',
        subtype: 'session_title_changed',
        title: null,
        session_id: 'claude-1',
      } as SdkMessage),
    ).toEqual([])

    const { thread, effects } = run(
      [
        // Exact repeat of the first user message is skipped.
        {
          type: 'system',
          subtype: 'session_title_changed',
          title: 'Investigate auth timeout on custom gateway',
          session_id: 'claude-1',
        },
        // Pure summary of Kettu's injected preamble is skipped.
        {
          type: 'system',
          subtype: 'session_title_changed',
          title: 'Kettu Memory Guide',
          session_id: 'claude-1',
        },
        // Valid title with leading Kettu preamble and irregular whitespace is normalized and emitted.
        {
          type: 'system',
          subtype: 'session_title_changed',
          title: '<kettu-guide>Use tools.</kettu-guide>\n\n  Auth   Gateway\nTimeout  ',
          session_id: 'claude-1',
        },
        // Identical repeat emits no duplicate effect.
        {
          type: 'system',
          subtype: 'session_title_changed',
          title: 'Auth Gateway Timeout',
          session_id: 'claude-1',
        },
        // Subsequent rename updates the title again (including legacy session_title field fallback).
        {
          type: 'system',
          subtype: 'session_title_changed',
          session_title: 'Renamed By Hook',
          session_id: 'claude-1',
        },
      ],
      null,
      [
        {
          kind: 'user',
          id: 'e:0',
          content: [{ type: 'text', text: 'Investigate auth timeout on custom gateway' }],
          at: 1,
        },
      ],
    )

    expect(thread.session.title).toBe('Renamed By Hook')
    expect(effects.filter((effect) => effect.kind === 'title')).toEqual([
      { kind: 'title', title: 'Auth Gateway Timeout' },
      { kind: 'title', title: 'Renamed By Hook' },
    ])
  })

  it('classifies MultiEdit as edit with target locations and diffs (#8118)', () => {
    const target = `${os.tmpdir()}/docs/guide.md`
    const { entries } = run([
      {
        type: 'assistant',
        message: {
          id: 'msg-multi-edit',
          content: [
            {
              type: 'tool_use',
              id: 'tu-multi-1',
              name: 'MultiEdit',
              input: {
                file_path: target,
                edits: [{ old_string: 'before', new_string: 'after' }],
              },
            },
          ],
        },
      },
    ])
    expect(entries).toMatchObject([
      {
        kind: 'tool',
        toolKind: 'edit',
        locations: [{ path: target }],
        content: [{ type: 'diff', path: target, oldText: 'before', newText: 'after' }],
      },
    ])
  })
})

describe('hook lifecycle events (#7029)', () => {
  const fullPsCommand =
    'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\\Users\\alice\\.claude\\hooks\\check-workflow.ps1"'

  it('ignores passing and cancelled hook_response events', () => {
    const { entries } = run([
      {
        type: 'system',
        subtype: 'hook_started',
        hook_id: 'h-ok',
        hook_event: 'PreToolUse',
        hook_name: `PreToolUse:${fullPsCommand}`,
      },
      {
        type: 'system',
        subtype: 'hook_response',
        hook_id: 'h-ok',
        hook_event: 'PreToolUse',
        hook_name: `PreToolUse:${fullPsCommand}`,
        exit_code: 0,
        outcome: 'success',
        stdout: '{"continue":true}',
        stderr: '',
      },
      {
        type: 'system',
        subtype: 'hook_response',
        hook_id: 'h-cancel',
        hook_event: 'PreToolUse',
        hook_name: `PreToolUse:${fullPsCommand}`,
        outcome: 'cancelled',
      },
    ])
    expect(entries).toEqual([])
  })

  it('shows exit code 2 unless the thread already does (#13980)', () => {
    const failed = { type: 'system', subtype: 'hook_response', outcome: 'error', exit_code: 2 }
    const rows = (...on: string[]) => run(on.map((hook_name) => ({ ...failed, hook_name }))).entries
    expect(rows('PreToolUse:LS', 'PreToolUse:mcp__kettu__remember', 'UserPromptSubmit')).toEqual([])
    expect(rows('PreToolUse:TaskCreate', 'PreToolUse:mcp__kettu__set_plan')).toHaveLength(2)
    expect(rows('Stop', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest')).toHaveLength(4)
    expect(rows('PreToolUse:Task', 'PreToolUse:Write', 'PreToolUse:mcp__kettu__')).toHaveLength(3)
    const hook = (hook_name: string) => ({ ...failed, hook_event: 'PreToolUse', hook_name })
    const send = (...content: object[]) => ({ type: 'assistant', message: { content } })
    const bash = { type: 'tool_use', id: 'b', name: 'Bash' }
    const web = { type: 'server_tool_use', id: 'w', name: 'web_search' }
    const done = send({ type: 'web_search_tool_result', tool_use_id: 'w' })
    const star = { ...hook('PreToolUse:*'), stderr: 'denied' }
    expect(run([send({ ...bash, name: 'TaskCreate' }), star]).entries).toMatchObject([
      { status: 'failed', content: [{ markdown: expect.stringContaining(star.stderr) }] },
    ])
    expect(run([send(web, bash), star, hook('PreToolUse:web_search')]).entries).toHaveLength(4)
    expect(run([send(web, bash), done, star]).entries).toHaveLength(2)
    const inline = hook(`PreToolUse: ${fullPsCommand}`)
    expect(run([send(bash), inline, hook(fullPsCommand)]).entries).toHaveLength(3)
    const agent = { ...bash, id: 'a', name: 'Agent' }
    const task = { type: 'system', subtype: 'task_started', task_id: 's', task_type: 'local_agent' }
    expect(run([send(agent, bash), { ...task, tool_use_id: 'a' }, star]).entries).toHaveLength(1)
  })

  it('preserves full PowerShell command, exit code, stderr, and stdout on failed hook_response', () => {
    const stderr =
      '& : File C:\\Users\\alice\\.claude\\hooks\\check-workflow.ps1 cannot be loaded because running scripts is disabled on this system.'
    const { entries } = run([
      {
        type: 'system',
        subtype: 'hook_started',
        hook_id: 'h-1',
        hook_event: 'PreToolUse',
        hook_name: `PreToolUse:${fullPsCommand}`,
        source: 'user',
      },
      {
        type: 'system',
        subtype: 'hook_progress',
        hook_id: 'h-1',
        stderr,
      },
      {
        type: 'system',
        subtype: 'hook_response',
        hook_id: 'h-1',
        hook_event: 'PreToolUse',
        hook_name: `PreToolUse:${fullPsCommand}`,
        exit_code: 1,
        outcome: 'error',
        stdout: 'hook banner',
        stderr: '',
      },
    ])

    expect(entries).toHaveLength(1)
    const entry = entries[0]!
    expect(entry).toMatchObject({
      kind: 'tool',
      toolKind: 'other',
      status: 'failed',
      title: `Hook failed (PreToolUse): ${fullPsCommand}`,
      rawInput: fullPsCommand,
    })
    if (entry.kind === 'tool') {
      const markdown = entry.content[0]?.type === 'markdown' ? entry.content[0].markdown : ''
      expect(markdown).toContain('Hook: PreToolUse')
      expect(markdown).toContain('Source: user')
      expect(markdown).toContain('Exit code: 1')
      expect(markdown).toContain(stderr)
      expect(markdown).toContain('hook banner')
      expect(markdown.indexOf('stderr:')).toBeLessThan(markdown.indexOf('stdout:'))
    }
  })

  it('deduplicates repeated identical hook failures in the same turn and starts fresh on the next turn', () => {
    const stderr = 'The term "jq" is not recognized as the name of a cmdlet.'
    let thread: ThreadState = threadFromSnapshot({
      session: {
        id: 's',
        agentId: 'claude-code',
        projectPath: os.tmpdir(),
        acpSessionId: 'claude-1',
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
      entries: [
        {
          kind: 'user',
          id: 'e:0',
          content: [{ type: 'text', text: 'delete workflow' }],
          at: 1,
        },
      ],
      seq: 1,
    })
    const mapper = new ClaudeMapper('claude-1', os.tmpdir())
    const scope = newTurnScope()
    let n = 0
    const feed = (message: Record<string, unknown>) => {
      for (const delivery of mapper.live(message as unknown as SdkMessage) ?? []) {
        const out = delivery.map({
          thread,
          replaying: false,
          cancelling: false,
          scope,
          now: 1_000,
          nextId: () => `e:${++n}`,
          sessionIdFor: () => null,
        })
        thread = applyPatches(thread, out.patches)
      }
    }

    feed({
      type: 'system',
      subtype: 'hook_response',
      hook_id: 'h-1',
      hook_event: 'PreToolUse',
      hook_name: `PreToolUse:${fullPsCommand}`,
      exit_code: 1,
      outcome: 'error',
      stderr,
    })
    // Interleaved search tool call inside the same turn.
    feed({
      type: 'assistant',
      message: {
        id: 'msg-1',
        content: [
          { type: 'tool_use', id: 'tu-1', name: 'Glob', input: { pattern: '**/*workflow*' } },
        ],
      },
    })
    // Identical failure in the same turn coalesces into the existing entry with ×2.
    feed({
      type: 'system',
      subtype: 'hook_response',
      hook_id: 'h-2',
      hook_event: 'PreToolUse',
      hook_name: `PreToolUse:${fullPsCommand}`,
      exit_code: 1,
      outcome: 'error',
      stderr,
    })
    // Distinct stderr creates a separate entry within the same turn.
    feed({
      type: 'system',
      subtype: 'hook_response',
      hook_id: 'h-distinct',
      hook_event: 'PreToolUse',
      hook_name: `PreToolUse:${fullPsCommand}`,
      exit_code: 2,
      outcome: 'error',
      stderr: 'Blocked by workflow policy',
    })
    // Next turn starts when the host appends a new user message.
    thread = applyPatches(thread, [
      {
        op: 'entry.add',
        entry: {
          kind: 'user',
          id: 'u:2',
          content: [{ type: 'text', text: 'try again' }],
          at: 2,
        },
      },
    ])
    feed({
      type: 'system',
      subtype: 'hook_response',
      hook_id: 'h-3',
      hook_event: 'PreToolUse',
      hook_name: `PreToolUse:${fullPsCommand}`,
      exit_code: 1,
      outcome: 'error',
      stderr,
    })

    const hookEntries = threadEntries(thread).filter(
      (entry): entry is Extract<ThreadEntry, { kind: 'tool' }> =>
        entry.kind === 'tool' && entry.title.startsWith('Hook failed'),
    )
    expect(hookEntries).toHaveLength(3)
    expect(hookEntries[0]!.title).toBe(`Hook failed (PreToolUse): ${fullPsCommand} (×2)`)
    expect(
      hookEntries[0]!.content[0]?.type === 'markdown' ? hookEntries[0]!.content[0].markdown : '',
    ).toContain('Occurrences: 2 consecutive failures')
    expect(
      hookEntries[1]!.content[0]?.type === 'markdown' ? hookEntries[1]!.content[0].markdown : '',
    ).toContain('Blocked by workflow policy')
    expect(hookEntries[2]!.title).toBe(`Hook failed (PreToolUse): ${fullPsCommand}`)
  })
})

describe("a subagent's responses (#7447)", () => {
  const response = (id: string, model: string, cacheCreation?: Record<string, number>) => ({
    type: 'assistant',
    uuid: `u-${id}`,
    session_id: 'claude-1',
    parent_tool_use_id: 'toolu_1',
    agent_id: 'agent-1',
    message: {
      id,
      model,
      content: [{ type: 'text', text: 'Looking' }],
      usage: {
        input_tokens: 10,
        output_tokens: 2,
        cache_read_input_tokens: 100,
        ...(cacheCreation ? { cache_creation: cacheCreation } : {}),
      },
    },
  })

  it('tells when it last asked its model and how long what it cached lasts', () => {
    const { thread, effects } = run([
      response('msg_1', 'claude-haiku-5-5', { ephemeral_5m_input_tokens: 50 }),
      response('msg_2', 'claude-haiku-5-5'),
    ])
    expect(thread.session.usage?.cache).toEqual({ lastRequestAt: 1_000, ttl: 300_000 })
    expect(effects.filter((e) => e.kind === 'subagentRequest')).toHaveLength(2)
  })

  it("leaves the main thread's own requests to its stream", () => {
    const { thread, effects } = run([
      {
        ...response('msg_1', 'claude-haiku-5-5', { ephemeral_5m_input_tokens: 50 }),
        parent_tool_use_id: null,
        agent_id: undefined,
      },
    ])
    expect(thread.session.usage?.cache).toBeUndefined()
    expect(effects.filter((e) => e.kind === 'subagentRequest')).toEqual([])
  })
})

describe('missing or null message IDs from third-party models (#8539)', () => {
  it('assigns valid non-null entry IDs when assistant message.id is null, empty, or omitted', () => {
    const { thread, entries } = run([
      {
        type: 'assistant',
        uuid: 'uuid-turn-1',
        message: {
          id: null,
          model: 'custom-third-party-model',
          content: [
            { type: 'thinking', thinking: 'Checking the request' },
            { type: 'text', text: 'First answer' },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: null,
        message: {
          id: null,
          model: 'custom-third-party-model',
          content: [
            { type: 'thinking', thinking: 'Second step' },
            { type: 'text', text: 'Second answer' },
          ],
        },
      },
      {
        type: 'assistant',
        message: {
          id: '',
          model: 'custom-third-party-model',
          content: [{ type: 'text', text: 'Third answer' }],
        },
      },
    ])

    expect(entries).toHaveLength(5)
    for (const entry of entries) {
      expect(typeof entry.id).toBe('string')
      expect(entry.id.length).toBeGreaterThan(0)
    }
    expect(thread.order.every((id) => typeof id === 'string' && id.length > 0)).toBe(true)
    expect(entries[0]).toMatchObject({
      kind: 'thought',
      id: 'm:uuid-turn-1',
      markdown: 'Checking the request',
    })
    expect(entries[1]).toMatchObject({
      kind: 'agent',
      id: 'm:uuid-turn-1#agent',
      markdown: 'First answer',
    })
    expect(entries[2]).toMatchObject({ kind: 'thought', id: 'e:1', markdown: 'Second step' })
    expect(entries[3]).toMatchObject({ kind: 'agent', id: 'e:2', markdown: 'Second answer' })
    expect(entries[4]).toMatchObject({ kind: 'agent', id: 'e:3', markdown: 'Third answer' })
  })

  it('streams and deduplicates anonymous messages without leaking a prior turn id', () => {
    const { entries } = run([
      {
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg-named-1', model: 'custom-model' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Turn 1 reply' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      { type: 'stream_event', event: { type: 'message_stop' } },
      {
        type: 'assistant',
        uuid: 'u-named-1',
        message: {
          id: 'msg-named-1',
          model: 'custom-model',
          content: [{ type: 'text', text: 'Turn 1 reply' }],
        },
      },
      // Turn 2 arrives from a third-party proxy with message.id = null.
      {
        type: 'stream_event',
        event: { type: 'message_start', message: { id: null, model: 'custom-model' } },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'Working ' },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'through it' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'text_delta', text: 'Turn 2 ' },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'text_delta', text: 'reply' },
        },
      },
      { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
      { type: 'stream_event', event: { type: 'message_stop' } },
      {
        type: 'assistant',
        uuid: 'u-anon-2',
        message: {
          id: null,
          model: 'custom-model',
          content: [
            { type: 'thinking', thinking: 'Working through it' },
            { type: 'text', text: 'Turn 2 reply' },
          ],
        },
      },
    ])

    expect(entries).toMatchObject([
      { kind: 'agent', id: 'm:msg-named-1', markdown: 'Turn 1 reply', streaming: false },
      { kind: 'thought', id: 'e:1', markdown: 'Working through it', streaming: false },
      { kind: 'agent', id: 'e:2', markdown: 'Turn 2 reply', streaming: false },
    ])
  })

  it('replays stored assistant messages with null or missing message.id using valid IDs', () => {
    let thread: ThreadState = threadFromSnapshot({
      session: {
        id: 's',
        agentId: 'claude-code',
        projectPath: os.tmpdir(),
        acpSessionId: 'claude-1',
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
    const mapper = new ClaudeMapper('claude-1', os.tmpdir())
    const scope = newTurnScope()
    let n = 0
    const stored: StoredMessage[] = [
      {
        type: 'assistant',
        uuid: 'replay-u1',
        session_id: 'claude-1',
        parent_tool_use_id: null,
        message: { id: null, content: [{ type: 'text', text: 'Replayed with uuid' }] },
      },
      {
        type: 'assistant',
        uuid: '',
        session_id: 'claude-1',
        parent_tool_use_id: null,
        message: { id: null, content: [{ type: 'text', text: 'Replayed without ids' }] },
      },
    ]
    for (const delivery of mapper.replay(stored)) {
      const ctx: MapperContext = {
        thread,
        replaying: true,
        cancelling: false,
        scope,
        now: 1_000,
        nextId: () => `e:${++n}`,
        sessionIdFor: () => null,
      }
      thread = applyPatches(thread, delivery.map(ctx).patches)
    }

    expect(threadEntries(thread)).toMatchObject([
      { kind: 'agent', id: 'm:replay-u1', markdown: 'Replayed with uuid' },
      { kind: 'agent', id: 'e:1', markdown: 'Replayed without ids' },
    ])
  })

  it('does not resurrect dead scheduled tasks when replaying historical CronCreate tool calls', () => {
    let thread: ThreadState = threadFromSnapshot({
      session: {
        id: 's',
        agentId: 'claude-code',
        projectPath: os.tmpdir(),
        acpSessionId: 'claude-1',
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
    const mapper = new ClaudeMapper('claude-1', os.tmpdir())
    const scope = newTurnScope()
    let n = 0
    const effects: MapperEffect[] = []
    const stored: StoredMessage[] = [
      {
        type: 'assistant',
        uuid: 'u-a1',
        session_id: 'claude-1',
        parent_tool_use_id: null,
        message: {
          id: 'm-1',
          content: [
            {
              type: 'tool_use',
              id: 'tu-old-cron',
              name: 'CronCreate',
              input: { cron: '0 18 * * *', prompt: 'Old reminder', recurring: false },
            },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u-u1',
        session_id: 'claude-1',
        parent_tool_use_id: null,
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu-old-cron',
              content: 'Scheduled job old-1',
            },
          ],
        },
      },
    ]
    for (const delivery of mapper.replay(stored)) {
      const ctx: MapperContext = {
        thread,
        replaying: true,
        cancelling: false,
        scope,
        now: 1_000,
        nextId: () => `e:${++n}`,
        sessionIdFor: () => null,
      }
      const out = delivery.map(ctx)
      thread = applyPatches(thread, out.patches)
      effects.push(...out.effects)
    }
    expect(mapper.scheduled.count).toBe(0)
    expect(effects.filter((e) => e.kind === 'scheduled' || e.kind === 'tasks')).toEqual([])
  })
})

describe('thought closing on content_block_stop', () => {
  function stepper() {
    let thread: ThreadState = threadFromSnapshot({
      session: {
        id: 's',
        agentId: 'claude-code',
        projectPath: os.tmpdir(),
        acpSessionId: 'claude-1',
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
    const mapper = new ClaudeMapper('claude-1', os.tmpdir())
    const scope = newTurnScope()
    let n = 0
    const feed = (message: Record<string, unknown>, now: number) => {
      for (const delivery of mapper.live(message as unknown as SdkMessage) ?? []) {
        const out = delivery.map({
          thread,
          replaying: false,
          cancelling: false,
          scope,
          now,
          nextId: () => `e:${++n}`,
          sessionIdFor: () => null,
        })
        thread = applyPatches(thread, out.patches)
      }
    }
    return {
      mapper,
      scope,
      feed,
      entries: () => threadEntries(thread),
      thread: () => thread,
    }
  }

  it('closes a streamed thought at content_block_stop even when followed by a rowless tool', () => {
    const s = stepper()
    s.feed({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } }, 1_000)
    s.feed(
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'Planning the steps' },
        },
      },
      1_000,
    )
    expect(s.entries()).toMatchObject([
      { kind: 'thought', id: 'm:m1', markdown: 'Planning the steps', streaming: true },
    ])
    expect(s.scope.thoughts.get('m:m1')).toBe(1_000)

    s.feed({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }, 1_250)
    expect(s.entries()).toMatchObject([
      {
        kind: 'thought',
        id: 'm:m1',
        markdown: 'Planning the steps',
        streaming: false,
        durationMs: 250,
      },
    ])
    expect(s.scope.thoughts.size).toBe(0)

    // A rowless Kettu tool call afterwards keeps the thought settled with its recorded duration.
    s.feed(
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 1,
          content_block: {
            type: 'tool_use',
            id: 'tu-plan',
            name: 'mcp__kettu__set_plan',
            input: {},
          },
        },
      },
      1_400,
    )
    s.feed(
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'thinking', thinking: 'Planning the steps' },
            {
              type: 'tool_use',
              id: 'tu-plan',
              name: 'mcp__kettu__set_plan',
              input: { steps: [] },
            },
          ],
        },
      },
      1_500,
    )
    expect(s.entries()).toMatchObject([
      {
        kind: 'thought',
        id: 'm:m1',
        markdown: 'Planning the steps',
        streaming: false,
        durationMs: 250,
      },
    ])
  })

  it('resumes a consecutive thinking block, accumulates durationMs, and deduplicates the final assistant message', () => {
    const s = stepper()
    s.feed({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } }, 1_000)
    s.feed(
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'First part. ' },
        },
      },
      1_000,
    )
    s.feed({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }, 1_200)
    expect(s.entries()).toMatchObject([
      { kind: 'thought', id: 'm:m1', markdown: 'First part. ', streaming: false, durationMs: 200 },
    ])

    // Second thinking block in the same message resumes after a 500 ms gap and streams for 300 ms.
    s.feed(
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'thinking_delta', thinking: 'Second part.' },
        },
      },
      1_700,
    )
    expect(s.entries()).toMatchObject([
      { kind: 'thought', id: 'm:m1', markdown: 'First part. Second part.', streaming: true },
    ])
    expect(s.scope.thoughts.get('m:m1')).toBe(1_500)

    s.feed({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } }, 2_000)
    expect(s.entries()).toMatchObject([
      {
        kind: 'thought',
        id: 'm:m1',
        markdown: 'First part. Second part.',
        streaming: false,
        durationMs: 500,
      },
    ])
    expect(s.scope.thoughts.size).toBe(0)

    // Combined assistant message carrying both thinking blocks neither duplicates text nor reopens streaming.
    s.feed(
      {
        type: 'assistant',
        message: {
          id: 'm1',
          content: [
            { type: 'thinking', thinking: 'First part. ' },
            { type: 'thinking', thinking: 'Second part.' },
          ],
        },
      },
      2_100,
    )
    expect(s.entries()).toMatchObject([
      {
        kind: 'thought',
        id: 'm:m1',
        markdown: 'First part. Second part.',
        streaming: false,
        durationMs: 500,
      },
    ])
  })

  it('keeps replayed consecutive thinking blocks non-streaming without populating scope.thoughts', () => {
    let thread: ThreadState = threadFromSnapshot({
      session: {
        id: 's',
        agentId: 'claude-code',
        projectPath: os.tmpdir(),
        acpSessionId: 'claude-1',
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
    const mapper = new ClaudeMapper('claude-1', os.tmpdir())
    const scope = newTurnScope()
    let n = 0
    const stored: StoredMessage[] = [
      {
        type: 'assistant',
        uuid: 'u-r1',
        session_id: 'claude-1',
        parent_tool_use_id: null,
        message: {
          id: 'm-replay',
          content: [
            { type: 'thinking', thinking: 'Step 1. ' },
            { type: 'thinking', thinking: 'Step 2.' },
          ],
        },
      },
    ]
    for (const delivery of mapper.replay(stored)) {
      const out = delivery.map({
        thread,
        replaying: true,
        cancelling: false,
        scope,
        now: 1_000,
        nextId: () => `e:${++n}`,
        sessionIdFor: () => null,
      })
      thread = applyPatches(thread, out.patches)
    }
    expect(threadEntries(thread)).toMatchObject([
      { kind: 'thought', id: 'm:m-replay', markdown: 'Step 1. Step 2.', streaming: false },
    ])
    expect(scope.thoughts.size).toBe(0)
  })
})

describe('system/quick_reply mapping', () => {
  it('attaches quick_reply text to the matching steered user entry by message_uuid', () => {
    let thread = threadFromSnapshot({
      session: {
        id: 's',
        agentId: 'claude-code',
        projectPath: os.tmpdir(),
        acpSessionId: 'claude-1',
        status: 'running',
        title: null,
        config: [],
        commands: [],
        usage: null,
        error: null,
        turnStartedAt: 1_000,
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
      entries: [
        {
          kind: 'user',
          id: 'e:1',
          content: [{ type: 'text', text: 'Check tests too' }],
          steered: true,
          agentRef: 'steer-uuid-1',
          quickReply: { pendingRead: true, pendingReply: true },
        },
      ],
      seq: 0,
    })
    const mapper = new ClaudeMapper('claude-1', os.tmpdir())
    const scope = newTurnScope()
    let n = 1
    const apply = (message: SdkMessage) => {
      for (const delivery of mapper.live(message) ?? []) {
        const out = delivery.map({
          thread,
          replaying: false,
          cancelling: false,
          scope,
          now: 1_000,
          nextId: () => `e:${++n}`,
          sessionIdFor: () => null,
        })
        thread = applyPatches(thread, out.patches)
      }
    }

    apply({
      type: 'system',
      subtype: 'quick_reply',
      message_uuid: 'steer-uuid-1',
      text: 'Got it — will run tests right after this step.\r\n',
      session_id: 'claude-1',
    } as SdkMessage)

    expect(thread.byId['e:1']).toMatchObject({
      kind: 'user',
      agentRef: 'steer-uuid-1',
      quickReply: {
        pendingRead: true,
        text: 'Got it — will run tests right after this step.',
      },
    })

    // Unknown uuid is safely ignored.
    apply({
      type: 'system',
      subtype: 'quick_reply',
      message_uuid: 'missing-uuid',
      text: 'Ignored',
      session_id: 'claude-1',
    } as SdkMessage)

    // Once settled to null (main turn read/cancelled before reply), a late quick_reply does not pop in.
    thread = applyPatches(thread, [
      { op: 'entry.update', id: 'e:1', changes: { quickReply: null } },
    ])
    apply({
      type: 'system',
      subtype: 'quick_reply',
      message_uuid: 'steer-uuid-1',
      text: 'Too late',
      session_id: 'claude-1',
    } as SdkMessage)
    expect(thread.byId['e:1']).toMatchObject({ quickReply: null })
  })
})

describe('streaming context usage', () => {
  const estimate = {
    id: 'msg',
    model: 'gateway-model',
    usage: { input_tokens: 400_000, output_tokens: 0 },
  }
  const startEstimate = {
    type: 'stream_event',
    uuid: 'start',
    event: { type: 'message_start', message: estimate },
  }
  const intermediate = {
    type: 'assistant',
    uuid: 'intermediate',
    message: {
      ...estimate,
      stop_reason: null,
      content: [{ type: 'thinking', thinking: 'Checking...' }],
    },
  }

  it('uses the compact limit before the model window is known', () => {
    const windowOf = () => ({ size: null, autoCompactWindow: 400_000 })
    const { thread } = run([startEstimate, intermediate], null, [], windowOf)
    expect(thread.session.usage).toMatchObject({ used: 0, size: 0 })
    expect(thread.session.lastRequest?.input).toBeNull()
  })

  it('does not confirm a matching intermediate assistant count at the compact limit', () => {
    const windowOf = () => ({ size: 1_000_000, autoCompactWindow: 400_000 })
    const previous = { used: 400_000, size: 1_000_000, cost: null, tokens: null }
    const { thread } = run([startEstimate, intermediate], previous, [], windowOf)
    expect(thread.session.lastRequest?.input).toBeNull()
  })

  it('records a request after compaction without settling usage on its estimate', () => {
    const windowOf = () => ({ size: 1_000_000, autoCompactWindow: 400_000 })
    const previous = { used: 0, size: 1_000_000, cost: null, tokens: null, pending: true }
    const { thread, effects } = run([startEstimate, intermediate], previous, [], windowOf)
    expect(thread.session.usage).toMatchObject(previous)
    expect(thread.session.lastRequest).toMatchObject({ input: null, cacheRead: null })
    expect(effects.filter((effect) => effect.kind === 'request')).toHaveLength(1)

    const final = {
      type: 'assistant',
      uuid: 'final',
      message: {
        ...estimate,
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Done.' }],
        usage: { input_tokens: 120, cache_read_input_tokens: 300, output_tokens: 12 },
      },
    }
    const result = run([startEstimate, intermediate, final], previous, [], windowOf)
    expect(result.thread.session.usage?.pending).toBeUndefined()
    expect(result.thread.session.usage?.used).toBe(432)
    expect(result.thread.session.lastRequest).toMatchObject({ input: 120, cacheRead: 300 })
    expect(result.effects.filter((effect) => effect.kind === 'request')).toHaveLength(1)
  })

  afterEach(() => vi.useRealTimers())

  it('numbers each request, and a later count of one keeps its number', () => {
    vi.useFakeTimers({ now: 7_000 })
    const event = (fields: object) => ({ type: 'stream_event', uuid: 'event', event: fields })
    const start = (usage?: object) =>
      event({ type: 'message_start', message: { id: 'msg', ...(usage ? { usage } : {}) } })
    const end = (output: number) => [
      event({ type: 'message_delta', delta: {}, usage: { output_tokens: output } }),
      event({ type: 'message_stop' }),
    ]
    const whole = (input: number) => ({
      type: 'assistant',
      uuid: `whole-${input}`,
      message: {
        id: 'msg',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Done.' }],
        usage: { input_tokens: input, output_tokens: 12 },
      },
    })
    // Every state of the latest request, with its number counted from the first one's.
    const states = (...messages: Record<string, unknown>[]) => {
      const all = run(messages).patches.flatMap((patch) => {
        const { changes } = patch as { changes?: { lastRequest?: LastRequest } }
        return changes?.lastRequest ? [changes.lastRequest] : []
      })
      return { ids: all.map((state) => state.id! - all[0]!.id!), last: all.at(-1)! }
    }
    const first = [start({ input_tokens: 5_000, output_tokens: 1 }), ...end(200)]
    expect(states(...first).last).toMatchObject({ at: 1_000, output: 200 })
    const counted = [...first, whole(5_100)]
    expect(states(...counted).last).toMatchObject({ input: 5_100, output: 200 })
    const second = [start({ input_tokens: 5_300, output_tokens: 1 }), ...end(30), whole(5_400)]
    const both = states(...counted, ...second)
    expect(both.last).toMatchObject({ input: 5_400, output: 30 })
    expect(both.ids).toEqual([0, 0, 0, 1, 1, 1])
    // One whose start names no counts has them from its whole message, and a time and output of its own.
    const unnamed = [...first, start(), ...end(30)]
    expect(states(...unnamed).last).toMatchObject({ at: 7_000, input: null, output: 30 })
    const late = states(...unnamed, whole(5_400))
    expect(late.last).toMatchObject({ at: 7_000, input: 5_400, output: 30 })
    expect(late.ids).toEqual([0, 0, 1, 1, 1])
    // The next connection goes on from there, whatever the clock says.
    vi.setSystemTime(0)
    expect(states(...first).last.id).toBe(late.last.id! + 1)
  })

  it.each([
    [400_000, 255_000],
    [450_000, 450_000],
  ])('defers an estimate of %i until the provider confirms %i tokens', (input, confirmed) => {
    const previous = {
      used: 250_000,
      size: 1_000_000,
      autoCompactWindow: 400_000,
      cost: null,
      tokens: null,
    }
    const start = {
      type: 'stream_event',
      uuid: 'start',
      event: {
        type: 'message_start',
        message: { id: 'msg', usage: { input_tokens: input, output_tokens: 0 } },
      },
    }
    const { thread } = run([start], previous)
    expect(thread.session.usage).toMatchObject(previous)
    expect(thread.session.lastRequest?.input).toBeNull()

    const final = {
      type: 'assistant',
      uuid: 'final',
      message: {
        id: 'msg',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Done.' }],
        usage: { input_tokens: confirmed, output_tokens: 12 },
      },
    }
    const { session } = run([start, final], previous).thread
    expect(session.usage?.used).toBe(confirmed + 12)
    expect(session.lastRequest?.input).toBe(confirmed)
  })

  it('filters initial streaming placeholder usage records until real token usage arrives (#12887)', () => {
    const initialUsage = {
      used: 340_000,
      size: 1_000_000,
      cost: null,
      tokens: null,
    }
    // Streaming placeholder on message_start and intermediate assistant record exceeds 1M window.
    const midStream = run(
      [
        {
          type: 'stream_event',
          uuid: 's-placeholder',
          event: {
            type: 'message_start',
            message: {
              id: 'msg-1m',
              model: 'claude-opus-5',
              usage: {
                input_tokens: 1_570_000,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                output_tokens: 0,
              },
            },
          },
        },
        {
          type: 'assistant',
          uuid: 'a-placeholder-1',
          message: {
            id: 'msg-1m',
            model: 'claude-opus-5',
            stop_reason: null,
            content: [{ type: 'thinking', thinking: 'Checking...' }],
            usage: {
              input_tokens: 1_570_000,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: 0,
            },
          },
        },
        {
          type: 'assistant',
          uuid: 'a-placeholder-2',
          message: {
            id: 'msg-1m',
            model: 'claude-opus-5',
            stop_reason: null,
            content: [{ type: 'text', text: 'Working' }],
            usage: {
              input_tokens: 720_000,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: 0,
            },
          },
        },
      ],
      initialUsage,
    )
    expect(midStream.thread.session.usage?.used).toBe(340_000)
    expect(midStream.thread.session.lastRequest?.input).toBeNull()

    // Once real token usage arrives on the final assistant message, usage and lastRequest update.
    const settled = run(
      [
        {
          type: 'assistant',
          uuid: 'a-final',
          message: {
            id: 'msg-1m',
            model: 'claude-opus-5',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'Done.' }],
            usage: {
              input_tokens: 120,
              cache_read_input_tokens: 345_000,
              cache_creation_input_tokens: 1_200,
              output_tokens: 480,
            },
          },
        },
      ],
      midStream.thread.session.usage,
    )
    expect(settled.thread.session.usage).toMatchObject({
      used: 346_800,
      size: 1_000_000,
    })
  })
})
