import { mkdir, mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SpeedSample } from '@shared/output-speed'
import { applyPatches, threadFromSnapshot, type TokenTotals } from '@shared/thread'
import { OmpRequestLog } from '../omp/request-log'
import { folderName } from '../pi/session-files'
import { newTurnScope, type MapperOutput } from '../session-updates'
import { AcpMetrics, type RequestLog } from './acp-metrics'

/** A session whose clock the test moves, and what its metrics make of it. */
function session(log?: RequestLog) {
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
  const update = (changes: Partial<typeof thread.session>) => {
    thread = applyPatches(thread, [{ op: 'session.update', changes }])
  }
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
  const metrics = new AcpMetrics({ target: () => target, now: () => now, ...(log ? { log } : {}) })
  return {
    metrics,
    view: () => thread.session,
    at: (next: number) => {
      now = next
    },
    start: (next: number) => {
      now = next
      update({ turnStartedAt: next })
      metrics.onPromptStart('s')
    },
    /** Ends the turn as a session does, which forgets when it started. */
    end: (next: number, stopReason: string, total: TokenTotals | null) => {
      now = next
      metrics.onPromptEnd('s', stopReason, total)
      update({ turnStartedAt: null })
    },
  }
}

/** The latest reading after `steps` ran in a turn whose clock they move. */
function measure(
  steps: (metrics: AcpMetrics, at: (now: number) => void) => void,
): SpeedSample | undefined {
  const run = session()
  run.start(1_000)
  steps(run.metrics, run.at)
  return run.view().speed?.last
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

describe('a turn that ran tools', () => {
  const textTurn = (run: ReturnType<typeof session>, from: number) => {
    run.start(from)
    run.at(from + 1_000)
    run.metrics.onOutput('s', false)
    run.end(from + 4_000, 'end_turn', tokens(0))
  }
  const useTool = (run: ReturnType<typeof session>, from: number) => {
    run.start(from)
    run.at(from + 1_000)
    run.metrics.onToolState('s', 'call-1', false)
    run.at(from + 9_000)
    run.metrics.onToolState('s', 'call-1', true)
  }

  it('shows no speed when only its total is known, and keeps the averages for the next', () => {
    const run = session()
    textTurn(run, 1_000)
    expect(run.view().speed?.last.ms).toBe(4_000)
    useTool(run, 10_000)
    run.end(20_000, 'end_turn', tokens(0))
    expect(run.view().speed).toBeNull()
    expect(run.view().lastRequest).toMatchObject({ output: 400 })
    textTurn(run, 30_000)
    expect(run.view().speed).toMatchObject({
      last: { ms: 4_000 },
      turn: { requests: 1 },
      session: { requests: 2, tokens: 800 },
    })
  })

  it('shows none after it was stopped either', () => {
    const run = session()
    textTurn(run, 1_000)
    useTool(run, 10_000)
    run.end(20_000, 'cancelled', null)
    expect(run.view().speed).toBeNull()
  })

  it('keeps the readings of an agent that counts or times each request', () => {
    const counted = session()
    counted.start(1_000)
    counted.at(5_000)
    counted.metrics.onToolState('s', 'call-1', false)
    counted.metrics.onStepTokens('s', tokens(0))
    counted.at(9_000)
    counted.metrics.onToolState('s', 'call-1', true)
    counted.end(20_000, 'end_turn', tokens(0))
    expect(counted.view().speed?.last.ms).toBe(4_000)
    // Stopped before its first count: the agent is timed, so its latest reading stays.
    useTool(counted, 30_000)
    counted.end(40_000, 'cancelled', null)
    expect(counted.view().speed?.last.ms).toBe(4_000)

    const timed = session()
    timed.start(1_000)
    timed.metrics.onToolState('s', 'call-1', false)
    timed.metrics.onTimedCall('s', { tokens: 90, ms: 3_000, approx: false, firstTokenMs: 1_000 })
    timed.end(20_000, 'end_turn', tokens(0))
    expect(timed.view().speed?.last).toMatchObject({ tokens: 90, ms: 3_000 })
  })
})

describe('the requests OMP records', () => {
  const homes: string[] = []
  afterEach(async () => {
    await Promise.all(homes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  const line = (id: string, at: number, message: Record<string, unknown> = {}) =>
    `${JSON.stringify({
      type: 'message',
      id,
      parentId: null,
      timestamp: new Date(at).toISOString(),
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Done.' }],
        usage: { input: 10, output: 200, cacheRead: 30, cacheWrite: 0, reasoningTokens: 40 },
        stopReason: 'stop',
        ttft: 500,
        duration: 2_000,
        ...message,
      },
    })}\n`

  async function omp(content: string | null) {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-omp-log-'))
    homes.push(home)
    const dir = path.join(home, '.omp', 'agent', 'sessions', folderName('/repo'))
    const file = path.join(dir, '2026-12-23T00-00-00-000Z_s.jsonl')
    await mkdir(dir, { recursive: true })
    const header = `${JSON.stringify({ type: 'session', version: 3, id: 's', cwd: '/repo' })}\n`
    if (content !== null) await writeFile(file, header + content)
    const platform = process.platform as 'darwin' | 'linux' | 'win32'
    const log = new OmpRequestLog({ env: {}, home, platform })
    return { run: session(log), file, header }
  }

  const useTool = (run: ReturnType<typeof session>, from: number) => {
    run.start(from)
    run.at(from + 1_000)
    run.metrics.onToolState('s', 'call-1', false)
    run.at(from + 9_000)
    run.metrics.onToolState('s', 'call-1', true)
  }

  it('times each request of a turn with tools, and only the new ones', async () => {
    const { run, file } = await omp(line('old', 5_000))
    useTool(run, 10_000)
    await appendFile(file, line('a', 12_000, { stopReason: 'toolUse' }))
    // Read while the turn runs, once a tool ends.
    run.metrics.onToolState('s', 'call-1', true)
    await vi.waitFor(() => expect(run.view().speed?.turn.requests).toBe(1))
    expect(run.view().speed?.last).toEqual({
      tokens: 200,
      ms: 2_000,
      approx: false,
      firstTokenMs: 500,
      streamedTokens: 160,
    })
    const second = line('b', 25_000, {
      usage: { input: 5, output: 300, cacheRead: 40, cacheWrite: 0 },
      duration: 3_000,
    })
    // Half written when the turn ends, whole soon after.
    await appendFile(file, second.slice(0, 60))
    run.end(26_000, 'end_turn', tokens(0))
    await appendFile(file, second.slice(60))
    await vi.waitFor(() => expect(run.view().speed?.turn.requests).toBe(2))
    expect(run.view().speed).toMatchObject({
      last: { tokens: 300, ms: 3_000 },
      turn: { since: 10_000, tokens: 500, ms: 5_000 },
    })
    // The latest request's own counts, not the turn's total.
    expect(run.view().lastRequest).toEqual({
      at: 22_000,
      input: 5,
      cacheRead: 40,
      cacheWrite: 0,
      output: 300,
      ms: 3_000,
    })
    // Counted in the turn it ran in, which the session has ended by now.
    expect(run.view().turnCache).toMatchObject({ since: 10_000, cacheRead: 40 })
  })

  it('does not count a request again after the file was written anew', async () => {
    const { run, file, header } = await omp('')
    useTool(run, 10_000)
    await appendFile(file, line('a', 12_000))
    run.metrics.onToolState('s', 'call-1', true)
    await vi.waitFor(() => expect(run.view().speed?.turn.requests).toBe(1))
    await rm(file)
    await writeFile(file, header + line('a', 12_000) + line('b', 25_000))
    run.end(26_000, 'end_turn', tokens(0))
    await vi.waitFor(() => expect(run.view().speed?.turn.requests).toBe(2))
  })

  it.each([
    ['no file', null],
    ['lines it does not know', 'not json\n{"assistant":1}\n["assistant"]\n'],
    ['requests without a duration', line('a', 12_000, { duration: undefined })],
    ['failed requests', line('a', 12_000, { stopReason: 'error' })],
  ])('shows no speed after tools with %s', async (_name, content) => {
    const { run } = await omp(content)
    run.start(1_000)
    run.end(5_000, 'end_turn', tokens(0))
    // A turn of text alone is timed as any other agent's.
    await vi.waitFor(() => expect(run.view().speed?.last.ms).toBe(4_000))
    useTool(run, 10_000)
    run.end(20_000, 'end_turn', tokens(0))
    await vi.waitFor(() => expect(run.view().speed).toBeNull())
    expect(run.view().lastRequest).toMatchObject({ output: 400 })
  })
})
