import { describe, expect, it } from 'vitest'
import type { SpeedSample } from '@shared/output-speed'
import { applyPatches, threadFromSnapshot, type TokenTotals } from '@shared/thread'
import { newTurnScope, type MapperOutput } from '../session-updates'
import { AcpMetrics } from './acp-metrics'

/** The latest reading after `steps` ran in a turn whose clock they move. */
function measure(
  steps: (metrics: AcpMetrics, at: (now: number) => void) => void,
): SpeedSample | undefined {
  let now = 1_000
  let thread = threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'qwen',
      projectPath: '/repo',
      acpSessionId: 'acp-1',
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
    entries: [],
    seq: 0,
  })
  const target = {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      scope: newTurnScope(),
      now,
      nextId: () => 'e:1',
      sessionIdFor: () => null,
    }),
    apply: (out: MapperOutput) => {
      thread = applyPatches(thread, out.patches)
    },
  }
  const metrics = new AcpMetrics({ target: () => target, now: () => now })
  metrics.onPromptStart('s')
  steps(metrics, (next) => {
    now = next
  })
  return thread.session.speed?.last
}

const tokens = (thought: number | null): TokenTotals => ({
  total: 1_400,
  input: 1_000,
  output: 400,
  thought,
  cacheRead: null,
  cacheWrite: null,
})

describe('what an ACP step streamed', () => {
  const reply = (thought: number | null, shown = false) =>
    measure((metrics, at) => {
      at(3_000)
      metrics.onOutput('s', shown)
      at(5_000)
      metrics.onStepTokens('s', tokens(thought))
    })

  it('leaves out thinking the agent counted but did not show', () => {
    expect(reply(100)).toMatchObject({ tokens: 400, firstTokenMs: 2_000, streamedTokens: 300 })
    expect(reply(0)).toMatchObject({ streamedTokens: 400 })
  })

  it('is unknown without a count, after shown thinking, and when a tool ends the step', () => {
    expect(reply(null)).toEqual({ tokens: 400, ms: 4_000, approx: false, firstTokenMs: 2_000 })
    expect(reply(100, true)?.streamedTokens).toBeUndefined()
    const withTool = measure((metrics, at) => {
      at(3_000)
      metrics.onOutput('s', false)
      at(5_000)
      metrics.onToolState('s', 'call-1', false)
      at(9_000)
      metrics.onStepTokens('s', tokens(0))
    })
    expect(withTool).toEqual({ tokens: 400, ms: 4_000, approx: false, firstTokenMs: 2_000 })
  })
})
