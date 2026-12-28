// Unit tests for Kimi Code native Goal ACP/wire protocol adapter.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeGoalBudget, type SessionGoal } from '@shared/session-goal'
import type { SessionTarget } from '../connection'
import type { MapperEffect } from '../session-updates'
import {
  appendKimiWireGoalRecord,
  encodeKimiWorkDirKey,
  findKimiWireFile,
  foldKimiWireLines,
  identifyKimiGoalTool,
  KimiGoalTracker,
  parseKimiGoalNotification,
  parseKimiGoalPayload,
  readKimiWireGoal,
  type KimiWireGoalSnapshot,
} from './kimi-goal'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function sampleGoal(overrides: Partial<SessionGoal> = {}): SessionGoal {
  const turnsUsed = overrides.turnsUsed ?? 1
  const tokensUsed = overrides.tokensUsed ?? 1_000
  const wallClockMs = overrides.wallClockMs ?? 2_000
  return {
    goalId: 'g-1',
    objective: 'Ship fix',
    completionCriterion: 'All checks pass',
    status: 'active',
    turnsUsed,
    tokensUsed,
    wallClockMs,
    wallClockResumedAt: 10_000,
    budget: computeGoalBudget(
      { tokenBudget: 50_000, turnBudget: 10, wallClockBudgetMs: null },
      { tokensUsed, turnsUsed, wallClockMs },
    ),
    terminalReason: null,
    actor: 'model',
    updatedAt: 10_000,
    ...overrides,
  }
}

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('Kimi wire path and folding', () => {
  it('encodes workspace directory keys with slug and 12-char sha256 suffix', () => {
    const key = encodeKimiWorkDirKey('/workspace/My App/')
    expect(key).toMatch(/^wd_my-app_[0-9a-f]{12}$/)
    expect(encodeKimiWorkDirKey('/workspace/My App')).toBe(key)
    expect(encodeKimiWorkDirKey('/')).toMatch(/^wd_workspace_[0-9a-f]{12}$/)
  })

  it('folds goal lifecycle records including usage, continuations, pause, and clear', () => {
    const { goal, turnActive } = foldKimiWireLines([
      JSON.stringify({ type: 'turn.prompt', time: 1_000 }),
      JSON.stringify({
        type: 'goal.create',
        goalId: 'g-1',
        objective: 'Migrate storage layer to SQLite',
        completionCriterion: '- [x] Add schema\n- [ ] Migrate readers',
        status: 'active',
        budgetLimits: { tokenBudget: 100_000, turnBudget: 12 },
        actor: 'model',
        time: 1_100,
      }),
      JSON.stringify({
        type: 'goal.account_usage',
        tokensUsed: 25_000,
        wallClockMs: 14_000,
        time: 1_200,
      }),
      JSON.stringify({ type: 'goal.continuation', turnsUsed: 3, time: 1_300 }),
      JSON.stringify({
        type: 'goal.update',
        status: 'paused',
        reason: 'Paused after interruption',
        actor: 'user',
        wallClockMs: 22_000,
        time: 1_400,
      }),
      JSON.stringify({ type: 'turn.ended', time: 1_450 }),
    ])

    expect(turnActive).toBe(false)
    expect(goal).toMatchObject({
      goalId: 'g-1',
      objective: 'Migrate storage layer to SQLite',
      status: 'paused',
      turnsUsed: 3,
      tokensUsed: 25_000,
      wallClockMs: 22_000,
      terminalReason: 'Paused after interruption',
      actor: 'user',
      budget: {
        tokenBudget: 100_000,
        turnBudget: 12,
        wallClockBudgetMs: null,
        overBudget: false,
      },
    })
    expect(goal?.criteria).toEqual([
      { text: 'Add schema', completed: true },
      { text: 'Migrate readers', completed: false },
    ])

    const cleared = foldKimiWireLines([
      JSON.stringify({ type: 'goal.create', objective: 'Ship fix', status: 'active', time: 1_000 }),
      JSON.stringify({ type: 'goal.clear', time: 1_100 }),
    ])
    expect(cleared.goal).toBeNull()

    const forked = foldKimiWireLines([
      JSON.stringify({ type: 'goal.create', objective: 'Ship fix', status: 'active', time: 1_000 }),
      JSON.stringify({ type: 'forked', time: 1_100 }),
    ])
    expect(forked.goal).toBeNull()
  })

  it('finds, reads, and appends durable wire.jsonl goal records cleanly', async () => {
    const home = await makeTempDir('kettu-kimi-goal-home-')
    const cwd = '/workspace/demo-repo'
    const acpSessionId = 'kimi-sess-42'
    const wireDir = path.join(
      home,
      '.kimi-code',
      'sessions',
      encodeKimiWorkDirKey(cwd),
      acpSessionId,
      'agents',
      'main',
    )
    await mkdir(wireDir, { recursive: true })
    const wirePath = path.join(wireDir, 'wire.jsonl')
    // Omit trailing newline deliberately to verify append adds one.
    await writeFile(
      wirePath,
      JSON.stringify({
        type: 'goal.create',
        goalId: 'goal-42',
        objective: 'Fix failing type checks',
        status: 'active',
        budgetLimits: { tokenBudget: 50_000 },
        time: 5_000,
      }),
      'utf8',
    )

    const found = await findKimiWireFile({ acpSessionId, cwd, home, env: {}, platform: 'darwin' })
    expect(found).toBe(wirePath)

    const before = await readKimiWireGoal(wirePath)
    expect(before?.goal?.status).toBe('active')

    await appendKimiWireGoalRecord(wirePath, {
      type: 'goal.update',
      agentId: 'main',
      status: 'paused',
      reason: 'Paused by user',
      wallClockMs: 9_000,
      actor: 'user',
      time: 14_000,
    })

    const raw = await readFile(wirePath, 'utf8')
    expect(raw.trim().split('\n')).toHaveLength(2)

    const after = await readKimiWireGoal(wirePath)
    expect(after?.goal?.status).toBe('paused')
    expect(after?.goal?.terminalReason).toBe('Paused by user')
    expect(after?.goal?.actor).toBe('user')
  })
})

describe('Kimi ACP goal parsing and tracker', () => {
  it('identifies Kimi goal tools and parses JSON outputs and direct notifications', () => {
    expect(identifyKimiGoalTool('Creating a goal', {})).toBe('CreateGoal')
    expect(identifyKimiGoalTool('Reading the current goal', {})).toBe('GetGoal')
    expect(identifyKimiGoalTool('Setting goal status: paused', {})).toBe('UpdateGoal')
    expect(identifyKimiGoalTool('Setting goal budget: 100k tokens', {})).toBe('SetGoalBudget')
    expect(identifyKimiGoalTool('ReadFile', {})).toBeNull()

    const parsed = parseKimiGoalPayload(
      JSON.stringify({
        goal: {
          objective: 'Refactor parser',
          completionCriterion: 'All parser tests pass',
          status: 'active',
          turnsUsed: 2,
          tokensUsed: 12_500,
          wallClockMs: 8_000,
          budget: { tokenBudget: 80_000, turnBudget: 10, wallClockBudgetMs: null },
        },
      }),
      20_000,
    )
    expect(parsed.matched).toBe(true)
    if (parsed.matched) {
      expect(parsed.goal?.objective).toBe('Refactor parser')
      expect(parsed.goal?.budget.tokenBudget).toBe(80_000)
    }

    const notif = parseKimiGoalNotification({
      sessionUpdate: 'goal.update',
      status: 'blocked',
      reason: 'Waiting for API credentials',
      actor: 'model',
      turnsUsed: 4,
      tokensUsed: 30_000,
    })
    expect(notif).toEqual({
      kind: 'update',
      patch: {
        status: 'blocked',
        reason: 'Waiting for API credentials',
        actor: 'model',
        turnsUsed: 4,
        tokensUsed: 30_000,
        updatedAt: expect.any(Number),
      },
    })
  })

  it('tracks CreateGoal / SetGoalBudget / UpdateGoal tool calls and autonomous continuation turns', () => {
    const effects: MapperEffect[] = []
    const target = {
      apply: (result: { effects?: MapperEffect[] }) => {
        if (result.effects) effects.push(...result.effects)
      },
    } as unknown as SessionTarget
    let clock = 10_000
    const tracker = new KimiGoalTracker({
      env: {},
      home: '/nonexistent-home',
      platform: 'darwin',
      now: () => clock,
      targetOf: () => target,
    })

    // 1. CreateGoal tool call + completed update
    tracker.onUpdate(
      's1',
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'Creating a goal',
        status: 'in_progress',
        rawInput: { objective: 'Harden auth middleware', completionCriterion: 'Tests green' },
      } as never,
      target,
      false,
      true,
    )
    tracker.onUpdate(
      's1',
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        status: 'completed',
        rawOutput: JSON.stringify({
          goal: {
            goalId: 'g-auth',
            objective: 'Harden auth middleware',
            completionCriterion: 'Tests green',
            status: 'active',
            turnsUsed: 1,
            tokensUsed: 4_000,
            wallClockMs: 2_000,
            budget: { tokenBudget: 50_000, turnBudget: 8, wallClockBudgetMs: null },
          },
        }),
      } as never,
      target,
      false,
      true,
    )

    const goalEffects = effects.filter(
      (e): e is Extract<MapperEffect, { kind: 'goal' }> => e.kind === 'goal',
    )
    expect(goalEffects).toHaveLength(1)
    expect(goalEffects[0].goal?.objective).toBe('Harden auth middleware')
    expect(goalEffects[0].goal?.status).toBe('active')

    // 2. Autonomous continuation turn streamed while prompting === false
    clock = 15_000
    tracker.onUpdate(
      's1',
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Continuing autonomously...' },
      } as never,
      target,
      false,
      false,
    )
    tracker.onUpdate(
      's1',
      {
        sessionUpdate: 'usage_update',
        used: 9_000,
        size: 128_000,
      } as never,
      target,
      false,
      false,
    )

    const turnEffects = effects.filter(
      (e): e is Extract<MapperEffect, { kind: 'agentTurn' }> => e.kind === 'agentTurn',
    )
    expect(turnEffects).toEqual([
      { kind: 'agentTurn', phase: 'started' },
      {
        kind: 'agentTurn',
        phase: 'ended',
        result: { stopReason: 'end_turn', tokens: null, models: [] },
      },
    ])

    // 3. Direct goal.update notification patches active goal
    clock = 20_000
    tracker.onNotification('s1', {
      kind: 'update',
      patch: { status: 'paused', reason: 'Paused by user', actor: 'user' },
    })
    const latestGoal = effects.filter(
      (e): e is Extract<MapperEffect, { kind: 'goal' }> => e.kind === 'goal',
    )
    expect(latestGoal.at(-1)?.goal).toMatchObject({
      status: 'paused',
      terminalReason: 'Paused by user',
      actor: 'user',
    })

    tracker.forget('s1')
  })

  it('discards stale in-flight wire reads after a newer Goal is published and runs queued follow-up refresh (#13224)', async () => {
    vi.useFakeTimers()
    try {
      const effects: MapperEffect[] = []
      const target = {
        apply: (result: { effects?: MapperEffect[] }) => {
          if (result.effects) effects.push(...result.effects)
        },
      } as unknown as SessionTarget
      const read1 = deferred<KimiWireGoalSnapshot | null>()
      const read2 = deferred<KimiWireGoalSnapshot | null>()
      const read3 = deferred<KimiWireGoalSnapshot | null>()
      const reads = [read1, read2, read3]
      let readCalls = 0
      const wirePath = '/tmp/fake/wire.jsonl'

      const tracker = new KimiGoalTracker({
        now: () => 20_000,
        targetOf: () => target,
        findWireFile: async () => wirePath,
        readWireGoal: async () => {
          const next = reads[readCalls++]
          return next ? next.promise : { goal: null, wirePath, turnActive: false }
        },
      })

      // 1. Session opens and starts wire read #1, which will return a stale `goal: null`.
      tracker.onSessionOpened('s1', '/workspace/app')
      await Promise.resolve()
      await Promise.resolve()
      expect(readCalls).toBe(1)

      // 2. Before read #1 returns, CreateGoal publishes a new active Goal and triggers a concurrent sync.
      tracker.onUpdate(
        's1',
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-create',
          title: 'Creating a goal',
          status: 'in_progress',
          rawInput: { objective: 'New active goal', completionCriterion: 'Green CI' },
        } as never,
        target,
        false,
        true,
      )
      tracker.onUpdate(
        's1',
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-create',
          status: 'completed',
          rawOutput: JSON.stringify({
            goal: {
              goalId: 'g-new',
              objective: 'New active goal',
              completionCriterion: 'Green CI',
              status: 'active',
              turnsUsed: 1,
              tokensUsed: 500,
              wallClockMs: 1_000,
              budget: { tokenBudget: 50_000, turnBudget: 8, wallClockBudgetMs: null },
            },
          }),
        } as never,
        target,
        false,
        true,
      )

      // 3. Stale read #1 resolves with `goal: null` — must be discarded, never overwriting the new Goal.
      read1.resolve({ goal: null, wirePath, turnActive: false })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()

      const goalEffectsAfterStale = effects.filter(
        (e): e is Extract<MapperEffect, { kind: 'goal' }> => e.kind === 'goal',
      )
      expect(goalEffectsAfterStale).toHaveLength(1)
      expect(goalEffectsAfterStale[0]?.goal?.objective).toBe('New active goal')
      // Concurrent refresh triggered while syncing was NOT dropped: read #2 started automatically.
      expect(readCalls).toBe(2)

      // 4. Read #2 returns the persisted new Goal with updated usage from disk.
      const diskGoal = sampleGoal({
        goalId: 'g-new',
        objective: 'New active goal',
        turnsUsed: 2,
        tokensUsed: 3_500,
      })
      read2.resolve({ goal: diskGoal, wirePath, turnActive: false })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()

      const goalEffectsAfterFresh = effects.filter(
        (e): e is Extract<MapperEffect, { kind: 'goal' }> => e.kind === 'goal',
      )
      expect(goalEffectsAfterFresh).toHaveLength(2)
      expect(goalEffectsAfterFresh[1]?.goal).toMatchObject({
        goalId: 'g-new',
        objective: 'New active goal',
        status: 'active',
        turnsUsed: 2,
        tokensUsed: 3_500,
      })

      // 5. Polling remained alive because the stale null read never stopped it.
      await vi.advanceTimersByTimeAsync(2_000)
      expect(readCalls).toBe(3)
      read3.resolve({ goal: diskGoal, wirePath, turnActive: false })
      await Promise.resolve()

      tracker.forget('s1')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not resurrect a cleared Goal when an older wire read settles late (#13224)', async () => {
    const effects: MapperEffect[] = []
    const target = {
      apply: (result: { effects?: MapperEffect[] }) => {
        if (result.effects) effects.push(...result.effects)
      },
    } as unknown as SessionTarget
    const staleRead = deferred<KimiWireGoalSnapshot | null>()
    const wirePath = '/tmp/fake/wire.jsonl'

    const tracker = new KimiGoalTracker({
      now: () => 30_000,
      targetOf: () => target,
      findWireFile: async () => wirePath,
      readWireGoal: async () => staleRead.promise,
    })

    tracker.onSessionOpened('s1', '/workspace/app')
    await Promise.resolve()
    await Promise.resolve()

    tracker.onNotification('s1', { kind: 'clear' })
    staleRead.resolve({
      goal: sampleGoal({ objective: 'Stale active goal' }),
      wirePath,
      turnActive: false,
    })
    await Promise.resolve()
    await Promise.resolve()

    const goalEffects = effects.filter(
      (e): e is Extract<MapperEffect, { kind: 'goal' }> => e.kind === 'goal',
    )
    expect(goalEffects).toHaveLength(1)
    expect(goalEffects[0]?.goal).toBeNull()

    tracker.forget('s1')
  })

  it('retries wire discovery when a concurrent refresh arrives while initial findWireFile returns null (#13224)', async () => {
    const effects: MapperEffect[] = []
    const target = {
      apply: (result: { effects?: MapperEffect[] }) => {
        if (result.effects) effects.push(...result.effects)
      },
    } as unknown as SessionTarget
    const find1 = deferred<string | null>()
    const find2 = deferred<string | null>()
    let findCalls = 0
    const wirePath = '/tmp/fake/created-later-wire.jsonl'
    const goal = sampleGoal({ goalId: 'g-late', objective: 'Created after open' })

    const tracker = new KimiGoalTracker({
      now: () => 40_000,
      targetOf: () => target,
      findWireFile: async () => {
        findCalls += 1
        return findCalls === 1 ? find1.promise : find2.promise
      },
      readWireGoal: async () => ({ goal, wirePath, turnActive: false }),
    })

    tracker.onSessionOpened('s1', '/workspace/app')
    const concurrent = tracker.syncFromWire('s1', 'event')
    find1.resolve(null)
    await vi.waitFor(() => expect(findCalls).toBe(2))

    find2.resolve(wirePath)
    await concurrent

    const goalEffects = effects.filter(
      (e): e is Extract<MapperEffect, { kind: 'goal' }> => e.kind === 'goal',
    )
    expect(goalEffects).toHaveLength(1)
    expect(goalEffects[0]).toEqual({
      kind: 'goal',
      goal: expect.objectContaining({ goalId: 'g-late', objective: 'Created after open' }),
      source: 'event',
    })

    tracker.forget('s1')
  })
})
