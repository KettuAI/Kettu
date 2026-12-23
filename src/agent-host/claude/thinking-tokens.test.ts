// Claude Code's `system/thinking_tokens`: whose estimate it is, and when it stops showing.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MapperContext, MapperEffect } from '../session-updates'
import { ClaudeMapper } from './mapper'
import type { SdkMessage } from './sdk'

const MAIN = 'claude-1'

let mapper: ClaudeMapper

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 })
  mapper = new ClaudeMapper(MAIN, '/repo')
})
afterEach(() => vi.useRealTimers())

/** The thinking effects of messages a second apart, as `<session>:<tokens>` with `!` when heard. */
function shown(...messages: Record<string, unknown>[]): string[] {
  return messages.flatMap((message) => {
    vi.setSystemTime(Date.now() + 1_000)
    return deliver(message)
  })
}

function deliver(message: Record<string, unknown>): string[] {
  const deliveries = mapper.live(message as SdkMessage)
  expect(deliveries).not.toBeNull()
  return deliveries!.flatMap((delivery) => {
    const effects: MapperEffect[] = []
    try {
      const out = delivery.map({} as MapperContext)
      if (out.effects.some((effect) => effect.kind === 'thinking')) expect(out.patches).toEqual([])
      effects.push(...out.effects)
    } catch {
      // The other deliveries of a message need a thread, which these tests do not look at.
    }
    return effects.flatMap((effect) =>
      effect.kind === 'thinking'
        ? [`${delivery.sessionId}:${effect.tokens}${effect.heard ? '!' : ''}`]
        : [],
    )
  })
}

const estimate = (total: unknown, delta: unknown = 10, extra = {}) => ({
  type: 'system',
  subtype: 'thinking_tokens',
  estimated_tokens: total,
  estimated_tokens_delta: delta,
  uuid: 'u',
  session_id: MAIN,
  ...extra,
})
const stream = (type: string, extra = {}, of = {}) => ({
  type: 'stream_event',
  event: { type, ...extra },
  parent_tool_use_id: null,
  session_id: MAIN,
  ...of,
})
const starts = stream('message_start', { message: { id: 'm1', model: 'claude-opus-5-6' } })
const block = (type: string) =>
  stream('content_block_start', { index: 0, content_block: { type, thinking: '', text: '' } })
const stops = stream('content_block_stop', { index: 0 })
const subagent = (task: string, call: string) => ({
  type: 'system',
  subtype: 'task_started',
  task_id: task,
  tool_use_id: call,
  task_type: 'local_agent',
  description: 'Look around',
  session_id: MAIN,
})

describe('system/thinking_tokens', () => {
  it('shows the running total of the block being thought, each block from its own start', () => {
    expect(
      shown(
        starts,
        block('thinking'),
        estimate(40, 40),
        estimate(90, 50),
        stops,
        block('redacted_thinking'),
        estimate(20, 20),
        stops,
      ),
    ).toEqual([`${MAIN}:40!`, `${MAIN}:90!`, `${MAIN}:null`, `${MAIN}:20!`, `${MAIN}:null`])
  })

  it('counts an estimate that comes once the thought ended as activity only', () => {
    shown(starts, block('thinking'), estimate(40, 40), stops)
    expect(shown(estimate(50))).toEqual([`${MAIN}:null!`])
    expect(shown(block('text'), estimate(60))).toEqual([`${MAIN}:null!`])
    expect(shown(stream('message_stop'), estimate(70))).toEqual([`${MAIN}:null!`])
  })

  it('forgets a thought cut short once the next turn or a retry begins', () => {
    shown(starts, block('thinking'), estimate(40, 40))
    expect(shown({ type: 'system', subtype: 'init', session_id: MAIN })).toEqual([`${MAIN}:null`])
    expect(shown(estimate(50))).toEqual([`${MAIN}:null!`])
    shown(starts, estimate(40, 40))
    expect(shown({ type: 'system', subtype: 'api_retry', session_id: MAIN })).toContain(
      `${MAIN}:null`,
    )
  })

  it('moves the number a few times a second however many events come, and never back', () => {
    shown(starts, block('thinking'), estimate(10))
    const burst = Array.from({ length: 50 }, (_, i) => deliver(estimate(20 + i))).flat()
    expect(burst).toHaveLength(50)
    expect(new Set(burst)).toEqual(new Set([`${MAIN}:10!`]))
    expect(shown(estimate(80))).toEqual([`${MAIN}:80!`])
    expect(shown(estimate(30))).toEqual([`${MAIN}:80!`])
  })

  it('takes a count it cannot read as activity only', () => {
    shown(starts, block('thinking'))
    for (const bad of [undefined, null, 'many', Number.NaN, -1]) {
      expect(shown(estimate(bad))).toEqual([`${MAIN}:null!`])
    }
  })

  it("keeps a subagent's estimate to its own session while both think", () => {
    shown(subagent('task-1', 'call-1'), starts, block('thinking'), estimate(40, 40))
    expect(shown(estimate(15, 15, { agent_id: 'task-1' }))).toEqual(['task-1:15!'])
    expect(shown(estimate(25, 10, { parent_tool_use_id: 'call-1' }))).toEqual(['task-1:25!'])
    expect(shown(estimate(60, 20))).toEqual([`${MAIN}:60!`])

    // Its whole message ends its thought and leaves the main thread's alone.
    const said = {
      type: 'assistant',
      message: { id: 's1', model: 'claude-opus-5-6', content: [] },
      parent_tool_use_id: 'call-1',
      uuid: 'a',
      session_id: MAIN,
    }
    expect(shown(said)).toEqual(['task-1:null'])
    expect(shown(estimate(35, 10, { agent_id: 'task-1' }))).toEqual(['task-1:null!'])
    // The next one starts its count over.
    expect(shown(estimate(12, 12, { agent_id: 'task-1' }))).toEqual(['task-1:12!'])
  })

  it('drops an estimate of a subagent it does not know or that ended', () => {
    shown(starts, block('thinking'))
    expect(shown(estimate(15, 15, { agent_id: 'gone' }))).toEqual([])
    expect(shown(estimate(15, 15, { parent_tool_use_id: 'gone' }))).toEqual([])
    shown(subagent('task-1', 'call-1'), {
      type: 'system',
      subtype: 'task_notification',
      task_id: 'task-1',
      status: 'completed',
      session_id: MAIN,
    })
    expect(shown(estimate(15, 15, { agent_id: 'task-1' }))).toEqual([])
  })
})
