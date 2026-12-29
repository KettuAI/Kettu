import { describe, expect, it } from 'vitest'
import {
  effectiveToolLoopAbortCap,
  isToolLoopAbortCap,
  isToolLoopAbortCapOrNull,
  TOOL_LOOP_ABORT_CAPS,
  TOOL_LOOP_NUDGE_THRESHOLD,
} from '@shared/tool-loop-guard'
import { stableToolFingerprint, ToolCallLoopGuard } from './tool-loop-guard'
import { codexToolCallFingerprint, CodexToolLoopController } from './codex/tool-loop'
import type { ThreadItem } from './codex/protocol'
import { PiToolLoopController } from './pi/tool-loop'

describe('tool-loop-guard shared validation (#11738)', () => {
  it('validates opt-in hard abort cap options and defaults to off (null)', () => {
    for (const cap of TOOL_LOOP_ABORT_CAPS) {
      expect(isToolLoopAbortCap(cap)).toBe(true)
      expect(isToolLoopAbortCapOrNull(cap)).toBe(true)
      expect(effectiveToolLoopAbortCap(cap)).toBe(cap)
    }
    expect(isToolLoopAbortCapOrNull(null)).toBe(true)
    expect(effectiveToolLoopAbortCap(null)).toBeNull()
    expect(effectiveToolLoopAbortCap(undefined)).toBeNull()
    for (const invalid of [0, -1, 3, 5, 99, '8', false, {}]) {
      expect(isToolLoopAbortCap(invalid)).toBe(false)
      expect(isToolLoopAbortCapOrNull(invalid)).toBe(false)
      expect(effectiveToolLoopAbortCap(invalid)).toBeNull()
    }
  })
})

describe('ToolCallLoopGuard state machine (#11738)', () => {
  const obs = (toolLabel: string, args: unknown, result: unknown) => ({
    toolLabel,
    signature: stableToolFingerprint({ toolLabel, args, result }),
  })

  it('injects a one-time corrective nudge by default and never hard-aborts when abortCap is null', () => {
    const guard = new ToolCallLoopGuard()
    const repeated = obs(
      'collaboration.list_agents',
      { path_prefix: '/root' },
      { agents: ['/root'] },
    )

    for (let i = 1; i < TOOL_LOOP_NUDGE_THRESHOLD; i++) {
      expect(guard.observe(repeated, null)).toEqual({ kind: 'none' })
    }
    const nudge = guard.observe(repeated, null)
    expect(nudge.kind).toBe('nudge')
    if (nudge.kind === 'nudge') {
      expect(nudge.toolLabel).toBe('collaboration.list_agents')
      expect(nudge.count).toBe(TOOL_LOOP_NUDGE_THRESHOLD)
      expect(nudge.message).toContain('collaboration.list_agents')
    }

    // Subsequent repeats with abortCap = null neither re-nudge nor abort.
    for (let i = 0; i < 25; i++) {
      expect(guard.observe(repeated, null)).toEqual({ kind: 'none' })
    }
  })

  it('aborts once when opt-in abortCap is reached after the one-time nudge, and resets on different calls', () => {
    const guard = new ToolCallLoopGuard()
    const repeated = obs('clock.sleep', { duration_ms: 300 }, { ok: true })
    const different = obs('functions.exec', { code: 'ls' }, { stdout: 'a.ts' })

    expect(guard.observe(repeated, 6)).toEqual({ kind: 'none' })
    expect(guard.observe(repeated, 6)).toEqual({ kind: 'none' })
    expect(guard.observe(repeated, 6)).toEqual({ kind: 'none' })
    expect(guard.observe(repeated, 6)).toMatchObject({ kind: 'nudge', count: 4 })

    // If the model switches to a different tool after the nudge, the streak resets and never aborts.
    expect(guard.observe(different, 6)).toEqual({ kind: 'none' })
    expect(guard.observe(repeated, 6)).toEqual({ kind: 'none' })
    expect(guard.observe(repeated, 6)).toEqual({ kind: 'none' })
    expect(guard.observe(repeated, 6)).toEqual({ kind: 'none' })
    expect(guard.observe(repeated, 6)).toEqual({ kind: 'none' })
    expect(guard.observe(repeated, 6)).toEqual({ kind: 'none' })
    // 6th consecutive repeat after recovery hits the opt-in abort cap (one-time).
    expect(guard.observe(repeated, 6)).toEqual({
      kind: 'abort',
      toolLabel: 'clock.sleep',
      count: 6,
      cap: 6,
    })
    expect(guard.observe(repeated, 6)).toEqual({ kind: 'none' })

    // Resetting for a new turn allows a fresh nudge and abort cycle.
    guard.reset()
    for (let i = 1; i < 4; i++) expect(guard.observe(repeated, 6)).toEqual({ kind: 'none' })
    expect(guard.observe(repeated, 6)).toMatchObject({ kind: 'nudge', count: 4 })
  })

  it('resets streak when the same tool returns different output', () => {
    const guard = new ToolCallLoopGuard()
    for (let i = 0; i < 10; i++) {
      expect(
        guard.observe(obs('commandExecution', { cmd: 'gh pr checks' }, { pass: i }), 6),
      ).toEqual({
        kind: 'none',
      })
    }
  })

  it('fingerprints Codex tool items while ignoring volatile IDs and non-tool reasoning items', () => {
    const collab1: ThreadItem = {
      type: 'collabAgentToolCall',
      id: 'item-1',
      startedAtMs: 100,
      completedAtMs: 120,
      tool: 'list_agents',
      status: 'completed',
      senderThreadId: 'thr-1',
      receiverThreadIds: [],
      prompt: null,
      agentsStates: { '/root': { status: 'running', message: null } },
    }
    const collab2: ThreadItem = {
      ...collab1,
      id: 'item-2',
      startedAtMs: 200,
      completedAtMs: 250,
    }
    const fp1 = codexToolCallFingerprint(collab1)
    const fp2 = codexToolCallFingerprint(collab2)
    expect(fp1).not.toBeNull()
    expect(fp1).toEqual(fp2)
    expect(fp1?.toolLabel).toBe('list_agents')

    const sleep1: ThreadItem = { type: 'sleep', id: 's-1', durationMs: 300 }
    const sleep2: ThreadItem = { type: 'sleep', id: 's-2', durationMs: 300 }
    expect(codexToolCallFingerprint(sleep1)).toEqual(codexToolCallFingerprint(sleep2))
    expect(codexToolCallFingerprint(sleep1)?.toolLabel).toBe('clock.sleep')

    // Non-tool items (reasoning, agentMessage) return null so interleaved thinking never breaks loop detection.
    expect(
      codexToolCallFingerprint({ type: 'reasoning', id: 'r-1', summary: ['loop'], content: [] }),
    ).toBeNull()
    expect(
      codexToolCallFingerprint({
        type: 'agentMessage',
        id: 'a-1',
        text: 'trying again',
        phase: null,
      }),
    ).toBeNull()
  })

  it('drives PiToolLoopController nudge-first by default and opt-in abort when cap is set', () => {
    const controller = new PiToolLoopController()
    const steered: string[] = []
    const aborted: unknown[] = []
    let noticeN = 0
    const actions = {
      canSteer: true,
      steer: async (msg: string) => {
        steered.push(msg)
      },
      abort: async (notice: unknown) => {
        aborted.push(notice)
      },
      nextNoticeId: () => `n-${++noticeN}`,
      log: () => {},
    }

    for (let i = 1; i <= 8; i++) {
      controller.noteStart('s1', `c-${i}`, { query: 'same' })
      controller.noteEnd(
        's1',
        `c-${i}`,
        'mcp__kettu__list_sessions',
        { content: [{ type: 'text', text: '[]' }] },
        false,
        null,
        actions,
      )
    }
    expect(steered).toHaveLength(1)
    expect(steered[0]).toContain('mcp__kettu__list_sessions')
    expect(aborted).toHaveLength(0)

    // With opt-in cap = 6 on a new turn, nudges on 4 and aborts on 6.
    controller.reset('s1')
    for (let i = 1; i <= 6; i++) {
      controller.noteStart('s1', `d-${i}`, { query: 'same' })
      controller.noteEnd(
        's1',
        `d-${i}`,
        'mcp__kettu__list_sessions',
        { content: [{ type: 'text', text: '[]' }] },
        false,
        6,
        actions,
      )
    }
    expect(steered).toHaveLength(2)
    expect(aborted).toHaveLength(1)
  })

  it('preserves flat and nested business id/timestamp/callId keys while stripping top-level envelope metadata (#13213)', () => {
    // Top-level volatile envelope fields are ignored when payloads match.
    const env1 = stableToolFingerprint({
      id: 'env-1',
      callId: 'c-1',
      call_id: 'c_1',
      toolCallId: 'tc-1',
      startedAtMs: 100,
      completedAtMs: 120,
      timestamp: 1000,
      name: 'get_order',
      args: { id: 'ord_1001', timestamp: 1700000001 },
      result: { ok: true, id: 'res-1', timestamp: 1700000002 },
    })
    const env2 = stableToolFingerprint({
      id: 'env-2',
      callId: 'c-2',
      call_id: 'c_2',
      toolCallId: 'tc-2',
      startedAtMs: 200,
      completedAtMs: 250,
      timestamp: 2000,
      name: 'get_order',
      args: { id: 'ord_1001', timestamp: 1700000001 },
      result: { ok: true, id: 'res-1', timestamp: 1700000002 },
    })
    expect(env1).toBe(env2)

    // Flat business `id` and `timestamp` in args/results produce distinct fingerprints.
    const order1 = stableToolFingerprint({
      name: 'get_order',
      args: { id: 'ord_1001' },
      result: { ok: true },
    })
    const order2 = stableToolFingerprint({
      name: 'get_order',
      args: { id: 'ord_1002' },
      result: { ok: true },
    })
    expect(order1).not.toBe(order2)

    const ts1 = stableToolFingerprint({
      name: 'list_events',
      args: { timestamp: 100 },
      result: { ok: true },
    })
    const ts2 = stableToolFingerprint({
      name: 'list_events',
      args: { timestamp: 200 },
      result: { ok: true },
    })
    expect(ts1).not.toBe(ts2)

    // Nested business `id`, `timestamp`, `callId`, `toolCallId`, `startedAtMs`, `completedAtMs` are preserved.
    const nested1 = stableToolFingerprint({
      args: { filter: { id: 1, callId: 'a', toolCallId: 't1' }, timestamp: 100 },
      result: { items: [{ id: 10, startedAtMs: 1, completedAtMs: 2 }] },
    })
    const nested2 = stableToolFingerprint({
      args: { filter: { id: 999, callId: 'a', toolCallId: 't1' }, timestamp: 200 },
      result: { items: [{ id: 10, startedAtMs: 1, completedAtMs: 2 }] },
    })
    const nested3 = stableToolFingerprint({
      args: { filter: { id: 1, callId: 'b', toolCallId: 't1' }, timestamp: 100 },
      result: { items: [{ id: 10, startedAtMs: 1, completedAtMs: 2 }] },
    })
    const nested4 = stableToolFingerprint({
      args: { filter: { id: 1, callId: 'a', toolCallId: 't1' }, timestamp: 100 },
      result: { items: [{ id: 11, startedAtMs: 1, completedAtMs: 2 }] },
    })
    expect(new Set([nested1, nested2, nested3, nested4]).size).toBe(4)

    // Deep nesting beyond depth 8 does not collapse distinct leaf values into a single placeholder.
    const wrapDeep = (leaf: unknown, depth: number): unknown => {
      let cur: unknown = leaf
      for (let i = 0; i < depth; i++) cur = { nested: cur }
      return cur
    }
    expect(stableToolFingerprint({ args: wrapDeep({ id: 1 }, 12) })).not.toBe(
      stableToolFingerprint({ args: wrapDeep({ id: 2 }, 12) }),
    )

    // Circular references terminate cleanly without throwing.
    const cycA: Record<string, unknown> = { label: 'a' }
    cycA.self = cycA
    const cycB: Record<string, unknown> = { label: 'b' }
    cycB.self = cycB
    expect(stableToolFingerprint({ args: cycA })).not.toBe(stableToolFingerprint({ args: cycB }))
  })

  it('does not false-positive loop abort on Codex and Pi controllers for batch calls with distinct business IDs (#13213)', () => {
    // 1. Codex controller: MCP, dynamicToolCall, and functionCallOutput across distinct business IDs.
    const codex = new CodexToolLoopController()
    const codexSteered: string[] = []
    const codexAborted: unknown[] = []
    let noticeN = 0
    const codexActions = {
      steer: async (msg: string) => {
        codexSteered.push(msg)
      },
      abort: async (notice: unknown) => {
        codexAborted.push(notice)
      },
      nextNoticeId: () => `cn-${++noticeN}`,
      log: () => {},
    }

    for (let i = 1; i <= 6; i++) {
      codex.observeItem(
        'thr-1',
        {
          type: 'mcpToolCall',
          id: `mcp-${i}`,
          startedAtMs: i * 100,
          completedAtMs: i * 100 + 10,
          server: 'crm',
          tool: 'delete_record',
          status: 'completed',
          arguments: { id: i },
          result: { content: [{ type: 'text', text: 'ok' }] },
          error: null,
        },
        6,
        codexActions,
      )
    }
    expect(codexSteered).toEqual([])
    expect(codexAborted).toEqual([])

    for (let i = 1; i <= 6; i++) {
      codex.observeItem(
        'thr-1',
        {
          type: 'dynamicToolCall',
          id: `dyn-${i}`,
          tool: 'crm.query',
          arguments: { filter: { id: i }, timestamp: i * 1_000 },
          status: 'completed',
          contentItems: [{ type: 'inputText', text: 'ok' }],
        },
        6,
        codexActions,
      )
    }
    expect(codexSteered).toEqual([])
    expect(codexAborted).toEqual([])

    for (let i = 1; i <= 6; i++) {
      codex.observeItem(
        'thr-1',
        {
          type: 'functionCallOutput',
          id: `fc-${i}`,
          call_id: `call-${i}`,
          timestamp: i * 10,
          tool: 'crm.delete_record',
          arguments: { id: i },
          output: { ok: true },
        } as unknown as ThreadItem,
        6,
        codexActions,
      )
    }
    expect(codexSteered).toEqual([])
    expect(codexAborted).toEqual([])

    // Truly repeated calls with identical business `{ id: 42 }` still nudge and abort on Codex.
    codex.reset('thr-1')
    for (let i = 1; i <= 6; i++) {
      codex.observeItem(
        'thr-1',
        {
          type: 'functionCallOutput',
          id: `dup-${i}`,
          call_id: `dup-call-${i}`,
          startedAtMs: i * 100,
          completedAtMs: i * 100 + 5,
          tool: 'crm.delete_record',
          arguments: { id: 42 },
          output: { ok: true },
        } as unknown as ThreadItem,
        6,
        codexActions,
      )
    }
    expect(codexSteered).toHaveLength(1)
    expect(codexAborted).toHaveLength(1)

    // 2. Pi controller: flat and nested business IDs/timestamps never trigger false loop aborts.
    const pi = new PiToolLoopController()
    const piSteered: string[] = []
    const piAborted: unknown[] = []
    const piActions = {
      canSteer: true,
      steer: async (msg: string) => {
        piSteered.push(msg)
      },
      abort: async (notice: unknown) => {
        piAborted.push(notice)
      },
      nextNoticeId: () => `pn-${++noticeN}`,
      log: () => {},
    }

    for (let i = 1; i <= 6; i++) {
      pi.noteStart('s-batch', `c-${i}`, { id: i })
      pi.noteEnd(
        's-batch',
        `c-${i}`,
        'crm.delete_record',
        { content: [{ type: 'text', text: 'ok' }] },
        false,
        6,
        piActions,
      )
    }
    for (let i = 1; i <= 6; i++) {
      pi.noteStart('s-batch', `n-${i}`, { filter: { id: i }, timestamp: i * 100 })
      pi.noteEnd(
        's-batch',
        `n-${i}`,
        'crm.fetch',
        { content: [{ type: 'text', text: 'ok' }] },
        false,
        6,
        piActions,
      )
    }
    expect(piSteered).toEqual([])
    expect(piAborted).toEqual([])

    // Truly repeated `{ id: 42 }` calls still nudge at 4 and abort at 6 on Pi.
    pi.reset('s-batch')
    for (let i = 1; i <= 6; i++) {
      pi.noteStart('s-batch', `r-${i}`, { id: 42 })
      pi.noteEnd(
        's-batch',
        `r-${i}`,
        'crm.delete_record',
        { content: [{ type: 'text', text: 'ok' }] },
        false,
        6,
        piActions,
      )
    }
    expect(piSteered).toHaveLength(1)
    expect(piAborted).toHaveLength(1)
  })
})
