import { describe, expect, it } from 'vitest'
import {
  effectiveToolLoopAbortCap,
  isToolLoopAbortCap,
  isToolLoopAbortCapOrNull,
  TOOL_LOOP_ABORT_CAPS,
  TOOL_LOOP_NUDGE_THRESHOLD,
} from '@shared/tool-loop-guard'
import { stableToolFingerprint, ToolCallLoopGuard } from './tool-loop-guard'
import { codexToolCallFingerprint } from './codex/tool-loop'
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
})
