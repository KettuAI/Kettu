import { describe, expect, it } from 'vitest'
import { applyPatches, threadFromSnapshot } from '@shared/thread'
import { newTurnScope, type MapperOutput } from '../session-updates'
import type { SessionTarget } from '../connection'
import { AcpMetrics } from './acp-metrics'

function makeHost(startAt = 10_000) {
  let clock = startAt
  let thread = threadFromSnapshot({
    session: {
      id: 's1',
      agentId: 'gemini',
      projectPath: '/tmp/p',
      acpSessionId: 'acp-1',
      status: 'running',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: clock,
      turnStartUsed: null,
      createdAt: clock,
      updatedAt: clock,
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
  const target: Pick<SessionTarget, 'context' | 'apply'> = {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      now: clock,
      nextId: () => 'id',
      sessionIdFor: () => null,
      scope: newTurnScope(),
    }),
    apply: (out: MapperOutput) => {
      if (out.patches.length > 0) thread = applyPatches(thread, out.patches)
    },
  }
  return {
    host: {
      target: (id: string) => (id === 'acp-1' ? target : undefined),
      now: () => clock,
    },
    advance(ms: number) {
      clock += ms
    },
    session: () => thread.session,
  }
}

describe('AcpMetrics', () => {
  it('records per-step speed and lastRequest for chunk/goose usage while excluding tool time', () => {
    const { host, advance, session } = makeHost(1_000)
    const metrics = new AcpMetrics(host)

    metrics.onPromptStart('acp-1')
    advance(1_000) // TTFT = 1s
    metrics.onOutput('acp-1')
    advance(2_000) // 2s streaming
    metrics.onToolState('acp-1', 't1', false)
    advance(5_000) // 5s tool execution must not inflate model duration
    metrics.onStepTokens('acp-1', {
      total: 10_400,
      input: 1_000,
      output: 400,
      thought: null,
      cacheRead: 9_000,
      cacheWrite: null,
    })

    // Streamed 400 tokens over 2s -> 200 tok/s, approx false, TTFT 1s.
    expect(session().speed?.last).toEqual({
      tokens: 400,
      ms: 2_000,
      approx: false,
      firstTokenMs: 1_000,
    })
    expect(session().lastRequest).toMatchObject({
      input: 1_000,
      cacheRead: 9_000,
      output: 400,
    })

    // Turn-end summary does not overwrite per-step metrics already recorded.
    const speedAfterStep = session().speed
    metrics.onPromptEnd('acp-1', 'end_turn', {
      total: 10_400,
      input: 1_000,
      output: 400,
      thought: null,
      cacheRead: 9_000,
      cacheWrite: null,
    })
    expect(session().speed).toEqual(speedAfterStep)
  })

  it('falls back to turn-end PromptResult.tokens for agents without per-step updates and degrades gracefully without cache', () => {
    const { host, advance, session } = makeHost(5_000)
    const metrics = new AcpMetrics(host)

    metrics.onPromptStart('acp-1')
    advance(1_000)
    metrics.onOutput('acp-1')
    advance(3_000)
    metrics.onPromptEnd('acp-1', 'end_turn', {
      total: 4_300,
      input: 4_000,
      output: 300,
      thought: null,
      cacheRead: null,
      cacheWrite: null,
    })

    // Pure streamed reply without tools -> 300 tokens / 3s = 100 tok/s; cacheRead stays null.
    expect(session().speed?.last).toEqual({
      tokens: 300,
      ms: 3_000,
      approx: false,
      firstTokenMs: 1_000,
    })
    expect(session().lastRequest).toMatchObject({
      input: 4_000,
      cacheRead: null,
      output: 300,
    })
  })

  it('uses approximate end-to-end timing for turn-end summaries when tools ran mid-turn', () => {
    const { host, advance, session } = makeHost(1_000)
    const metrics = new AcpMetrics(host)

    metrics.onPromptStart('acp-1')
    advance(500)
    metrics.onOutput('acp-1')
    advance(1_000)
    metrics.onToolState('acp-1', 't1', false)
    advance(2_500)
    metrics.onToolState('acp-1', 't1', true)
    advance(1_000)
    metrics.onPromptEnd('acp-1', 'end_turn', {
      total: 10_500,
      input: 2_000,
      output: 500,
      thought: null,
      cacheRead: 8_000,
      cacheWrite: null,
    })

    // Total turn time 5s, marked approx: true because tool execution was included.
    expect(session().speed?.last).toEqual({
      tokens: 500,
      ms: 5_000,
      approx: true,
      firstTokenMs: null,
    })
  })
})
