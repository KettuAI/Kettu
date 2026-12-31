import type * as acp from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SwarmMemberInfo, SwarmSnapshot } from '@shared/swarm'
import { threadFromSnapshot, type ThreadState } from '@shared/thread'
import type { SessionTarget } from '../connection'
import { newTurnScope, type MapperEffect, type MapperOutput } from '../session-updates'
import * as agySqlite from './agy-sqlite'
import {
  agyStore,
  AgySubagents,
  CHILD_ACTIVITY_GRACE_MS,
  FIRST_READ_MS,
  IDLE_BACKOFF_MS,
  NON_RUNNING_CONFIRM_POLLS,
  READ_MS,
  type AgyChild,
  type SubagentHost,
} from './agy-subagents'

type SubagentEffect = Extract<MapperEffect, { kind: 'subagent' }>

function makeTarget(sessionId: string, status: 'ready' | 'running' = 'ready') {
  const thread: ThreadState = threadFromSnapshot({
    session: {
      id: sessionId,
      agentId: 'antigravity',
      projectPath: '/repo',
      acpSessionId: sessionId,
      status,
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
  const effects: SubagentEffect[] = []
  let seq = 0
  const scope = newTurnScope()
  const target: SessionTarget = {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: 1_000,
      nextId: () => `e:${++seq}`,
      sessionIdFor: (id) => id,
    }),
    apply: (output: MapperOutput) => {
      for (const effect of output.effects) {
        if (effect.kind === 'subagent') effects.push(effect)
      }
    },
    requestPermission: async () => ({ optionId: 'allow' }),
    send: () => {},
    startMode: () => null,
  }
  return { target, effects }
}

function swarmToolUpdate(
  toolCallId: string,
  rawInput: Record<string, unknown>,
  status: 'pending' | 'in_progress' | 'completed' | 'failed' = 'completed',
): acp.SessionUpdate {
  return {
    sessionUpdate: 'tool_call',
    toolCallId,
    name: 'swarm',
    title: 'Run swarm',
    kind: 'other',
    rawInput,
    status,
  } as unknown as acp.SessionUpdate
}

function sendMessageUpdate(toolCallId: string, recipient: string): acp.SessionUpdate {
  return {
    sessionUpdate: 'tool_call',
    toolCallId,
    name: 'send_message',
    title: 'Run send_message',
    kind: 'other',
    rawInput: { Recipient: recipient, Message: 'resume' },
    status: 'completed',
  } as unknown as acp.SessionUpdate
}

function makeSwarmSnapshot(
  coordinatorId: string,
  workers: Array<{
    name: string
    conversationId: string
    state: 'working' | 'waiting' | 'stopped' | 'killed'
    workspaceMode?: 'inherit' | 'share' | 'branch'
  }>,
): SwarmSnapshot {
  return {
    swarmId: coordinatorId,
    title: 'Test Swarm',
    status: workers.some((w) => w.state === 'working') ? 'active' : 'done',
    createdAt: '2026-12-13T04:00:00Z',
    source: 'disk',
    members: [
      {
        name: 'coordinator',
        conversationId: coordinatorId,
        role: 'coordinator',
        state: 'waiting',
        model: 'gemini-4-neon',
        workspaceMode: 'inherit',
        channels: ['general'],
        lastReadSeq: 0,
        lastPostSeq: 0,
      },
      ...workers.map((w) => ({
        name: w.name,
        conversationId: w.conversationId,
        role: 'worker' as const,
        state: w.state,
        model: 'gemini-4-neon',
        workspaceMode: w.workspaceMode ?? ('share' as const),
        channels: ['general'],
        lastReadSeq: 0,
        lastPostSeq: 0,
      })),
    ],
    posts: [],
    channels: ['general'],
    overview: {
      doneCount: workers.filter((w) => w.state === 'killed').length,
      totalCount: workers.length,
      streams: [],
    },
  }
}

describe('AgySubagents swarm kill and restart convergence (#5490)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function setup(options?: {
    rows?: () => AgyChild[]
    swarmMemberFor?: SubagentHost['swarmMemberFor']
  }) {
    const coordId = 'coord-1'
    const coord = makeTarget(coordId)
    const targets = new Map<string, SessionTarget>([[coordId, coord.target]])
    const prompting = new Set<string>([coordId])
    const ended: Array<{ parentId: string; childId: string }> = []
    const stateChanges: Array<{ parentId: string; childId: string }> = []
    const settled: string[] = []
    let currentRows: AgyChild[] = []
    const rowsFn = options?.rows ?? (() => currentRows)
    const host: SubagentHost = {
      target: (id) => targets.get(id),
      prompting: (id) => prompting.has(id),
      load: async () => {},
      settled: (id) => settled.push(id),
      childEnded: (parentId, childId) => ended.push({ parentId, childId }),
      childStateChanged: (parentId, childId) => stateChanges.push({ parentId, childId }),
      swarmMemberFor: options?.swarmMemberFor,
      log: () => {},
    }
    const subagents = new AgySubagents(async (parentIds) => {
      const set = new Set(parentIds)
      return rowsFn().filter((row) => set.has(row.parentId))
    }, host)
    return {
      coordId,
      coord,
      targets,
      prompting,
      ended,
      stateChanges,
      settled,
      subagents,
      setRows: (next: AgyChild[]) => {
        currentRows = next
      },
    }
  }

  it('stops running worker on swarm kill and never resurrects from stale SQLite RUNNING rows', async () => {
    vi.useFakeTimers()
    const fx = setup()
    try {
      fx.setRows([
        {
          id: 'worker-share-1',
          parentId: fx.coordId,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'audit-core',
          title: 'Audit core',
        },
      ])

      fx.subagents.noted(
        fx.coordId,
        swarmToolUpdate('tc-add-1', {
          action: 'add',
          name: 'audit-core',
          workspace: 'share',
          brief: 'Audit core modules',
        }),
        false,
      )
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)

      expect(fx.subagents.running(fx.coordId)).toBe(true)
      expect(fx.subagents.memberState('worker-share-1')).toEqual({ running: true, killed: false })
      expect(fx.coord.effects.at(-1)?.state).toEqual({ kind: 'running' })

      // Coordinator kills the worker; agy leaves SQLite stuck at CASCADE_RUN_STATUS_RUNNING.
      fx.subagents.noted(
        fx.coordId,
        swarmToolUpdate('tc-kill-1', { action: 'kill', name: 'audit-core' }),
        false,
      )

      expect(fx.subagents.running(fx.coordId)).toBe(false)
      expect(fx.subagents.memberState('worker-share-1')).toEqual({ running: false, killed: true })
      expect(fx.coord.effects.at(-1)).toMatchObject({
        kind: 'subagent',
        sessionId: 'worker-share-1',
        state: { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null },
        swarmMember: { name: 'audit-core', killed: true, directPromptable: false },
      })
      expect(fx.ended).toEqual([{ parentId: fx.coordId, childId: 'worker-share-1' }])
      expect(fx.settled).toEqual([fx.coordId])

      const effectCountAfterKill = fx.coord.effects.length

      // Subsequent SQLite polls still reporting CASCADE_RUN_STATUS_RUNNING must not resurrect it.
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS + READ_MS * 2)
      expect(fx.subagents.running(fx.coordId)).toBe(false)
      expect(fx.subagents.memberState('worker-share-1')).toEqual({ running: false, killed: true })
      expect(fx.coord.effects).toHaveLength(effectCountAfterKill)
    } finally {
      fx.subagents.stop()
    }
  })

  it('converges running worker on swarm kill by member name even without an earlier add call', async () => {
    vi.useFakeTimers()
    const fx = setup({
      swarmMemberFor: (childId) =>
        childId === 'worker-ui'
          ? {
              name: 'audit-ui',
              role: 'worker',
              model: 'gemini-4-neon',
              workspaceMode: 'share',
              killed: false,
            }
          : null,
    })
    try {
      fx.setRows([
        {
          id: 'worker-ui',
          parentId: fx.coordId,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'audit-ui',
          title: 'Audit UI',
        },
      ])

      fx.subagents.noted(fx.coordId, swarmToolUpdate('tc-status', { action: 'status' }), false)
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(fx.subagents.running(fx.coordId)).toBe(true)

      fx.subagents.noted(
        fx.coordId,
        swarmToolUpdate('tc-kill-ui', { action: 'kill', name: 'audit-ui' }),
        false,
      )
      expect(fx.subagents.running(fx.coordId)).toBe(false)
      expect(fx.subagents.memberState('worker-ui')).toEqual({ running: false, killed: true })
      expect(fx.coord.effects.at(-1)).toMatchObject({
        sessionId: 'worker-ui',
        state: { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null },
        swarmMember: { name: 'audit-ui', killed: true, directPromptable: false },
      })
      expect(fx.settled).toEqual([fx.coordId])
    } finally {
      fx.subagents.stop()
    }
  })

  it('converges all running workers when syncSwarmSnapshot reports killed: true from members.json', async () => {
    vi.useFakeTimers()
    const workers = ['fast-enable', 'audit-core', 'audit-radio', 'audit-ui', 'audit-cli-setup']
    const fx = setup()
    try {
      fx.setRows(
        workers.map((name, index) => ({
          id: `w-${index + 1}`,
          parentId: fx.coordId,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: name,
          title: name,
        })),
      )

      for (const [index, name] of workers.entries()) {
        fx.subagents.noted(
          fx.coordId,
          swarmToolUpdate(`tc-add-${index}`, { action: 'add', name, workspace: 'share' }),
          false,
        )
      }
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(fx.subagents.running(fx.coordId)).toBe(true)
      for (let i = 1; i <= workers.length; i++) {
        expect(fx.subagents.memberState(`w-${i}`)).toEqual({ running: true, killed: false })
      }

      fx.coord.effects.length = 0
      fx.subagents.syncSwarmSnapshot(
        fx.coordId,
        makeSwarmSnapshot(
          fx.coordId,
          workers.map((name, index) => ({
            name,
            conversationId: `w-${index + 1}`,
            state: 'killed',
            workspaceMode: 'share',
          })),
        ),
      )

      expect(fx.subagents.running(fx.coordId)).toBe(false)
      expect(fx.coord.effects).toHaveLength(workers.length)
      for (const [index, name] of workers.entries()) {
        const id = `w-${index + 1}`
        expect(fx.subagents.memberState(id)).toEqual({ running: false, killed: true })
        expect(fx.coord.effects[index]).toMatchObject({
          sessionId: id,
          state: { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null },
          swarmMember: { name, killed: true, directPromptable: false },
        })
      }
      expect(fx.ended).toHaveLength(workers.length)
      expect(fx.settled).toEqual([fx.coordId])

      // Stale SQLite RUNNING rows must not revive any of the 5 killed workers.
      fx.subagents.noted(
        fx.coordId,
        swarmToolUpdate('tc-status-after', { action: 'status' }),
        false,
      )
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS + READ_MS)
      expect(fx.subagents.running(fx.coordId)).toBe(false)
      expect(fx.coord.effects).toHaveLength(workers.length)
    } finally {
      fx.subagents.stop()
    }
  })

  it('never starts a newly discovered worker as running when swarmMemberFor already marks it killed', async () => {
    vi.useFakeTimers()
    const memberInfo: Omit<SwarmMemberInfo, 'coordinatorSessionId' | 'directPromptable'> = {
      name: 'audit-radio',
      role: 'worker',
      model: 'gemini-4-neon',
      workspaceMode: 'share',
      killed: true,
    }
    const fx = setup({
      swarmMemberFor: (childId) => (childId === 'w-killed-disk' ? memberInfo : null),
    })
    try {
      fx.setRows([
        {
          id: 'w-killed-disk',
          parentId: fx.coordId,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'audit-radio',
          title: 'Audit radio',
        },
      ])

      fx.subagents.noted(fx.coordId, swarmToolUpdate('tc-status', { action: 'status' }), false)
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)

      expect(fx.subagents.running(fx.coordId)).toBe(false)
      expect(fx.subagents.memberState('w-killed-disk')).toEqual({ running: false, killed: true })
      expect(fx.coord.effects).toHaveLength(1)
      expect(fx.coord.effects[0]).toMatchObject({
        sessionId: 'w-killed-disk',
        state: { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null },
        swarmMember: { name: 'audit-radio', killed: true, directPromptable: false },
      })
    } finally {
      fx.subagents.stop()
    }
  })

  it('converges running children on restarted(), blocks stale pre-restart RUNNING, and allows genuine revival', async () => {
    vi.useFakeTimers()
    const fx = setup()
    try {
      fx.setRows([
        {
          id: 'sub-1',
          parentId: fx.coordId,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'research',
          title: 'Sub 1',
        },
        {
          id: 'sub-2',
          parentId: fx.coordId,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'research',
          title: 'Sub 2',
        },
      ])

      fx.subagents.noted(fx.coordId, swarmToolUpdate('tc-watch', { action: 'status' }), false)
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(fx.subagents.running(fx.coordId)).toBe(true)

      fx.coord.effects.length = 0
      fx.ended.length = 0
      fx.settled.length = 0

      // agy server restarts while SQLite still holds stale CASCADE_RUN_STATUS_RUNNING rows.
      fx.subagents.restarted(fx.coordId)

      expect(fx.subagents.running(fx.coordId)).toBe(false)
      expect(fx.subagents.memberState('sub-1')).toEqual({ running: false, killed: false })
      expect(fx.subagents.memberState('sub-2')).toEqual({ running: false, killed: false })
      expect(fx.coord.effects).toEqual([
        {
          kind: 'subagent',
          sessionId: 'sub-1',
          state: { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null },
        },
        {
          kind: 'subagent',
          sessionId: 'sub-2',
          state: { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null },
        },
      ])
      expect(fx.ended).toEqual([
        { parentId: fx.coordId, childId: 'sub-1' },
        { parentId: fx.coordId, childId: 'sub-2' },
      ])
      expect(fx.settled).toEqual([fx.coordId])

      // Poll while SQLite still holds stale pre-restart RUNNING: neither child resurrects.
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS + READ_MS)
      expect(fx.subagents.running(fx.coordId)).toBe(false)
      expect(fx.coord.effects).toHaveLength(2)

      // Path A: sub-1 settles to IDLE in SQLite, then genuinely starts running again later.
      fx.setRows([
        {
          id: 'sub-1',
          parentId: fx.coordId,
          status: 'CASCADE_RUN_STATUS_IDLE',
          killed: false,
          agent: 'research',
          title: 'Sub 1',
        },
        {
          id: 'sub-2',
          parentId: fx.coordId,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'research',
          title: 'Sub 2',
        },
      ])
      fx.subagents.noted(fx.coordId, swarmToolUpdate('tc-poll-idle', { action: 'status' }), false)
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(fx.subagents.running(fx.coordId)).toBe(false)

      fx.setRows([
        {
          id: 'sub-1',
          parentId: fx.coordId,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'research',
          title: 'Sub 1',
        },
        {
          id: 'sub-2',
          parentId: fx.coordId,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'research',
          title: 'Sub 2',
        },
      ])
      fx.subagents.noted(
        fx.coordId,
        swarmToolUpdate('tc-poll-revived', { action: 'status' }),
        false,
      )
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(fx.subagents.memberState('sub-1')).toEqual({ running: true, killed: false })
      expect(fx.subagents.memberState('sub-2')).toEqual({ running: false, killed: false })

      // Path B: explicitly messaging sub-2 clears its stale-running guard so it can run again.
      fx.subagents.noted(fx.coordId, sendMessageUpdate('tc-msg-sub2', 'sub-2'), false)
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(fx.subagents.memberState('sub-2')).toEqual({ running: true, killed: false })
    } finally {
      fx.subagents.stop()
    }
  })

  it('prevents stale RUNNING rows observed during replay() from resurrecting on live polls', async () => {
    vi.useFakeTimers()
    const fx = setup()
    try {
      fx.setRows([
        {
          id: 'old-worker',
          parentId: fx.coordId,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'fast-enable',
          title: 'Old worker',
        },
      ])

      await fx.subagents.replay(fx.coordId)
      expect(fx.subagents.running(fx.coordId)).toBe(false)
      expect(fx.coord.effects.at(-1)).toMatchObject({
        sessionId: 'old-worker',
        state: { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null },
      })

      const beforeLivePoll = fx.coord.effects.length
      fx.subagents.noted(fx.coordId, swarmToolUpdate('tc-live-status', { action: 'status' }), false)
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS + READ_MS)

      expect(fx.subagents.running(fx.coordId)).toBe(false)
      expect(fx.coord.effects).toHaveLength(beforeLivePoll)
    } finally {
      fx.subagents.stop()
    }
  })

  it('converges worker out of running when swarm_wait completes, blocks stale SQLite RUNNING, and wakes on board mention or new activity (#5773)', async () => {
    vi.useFakeTimers()
    const fx = setup()
    try {
      fx.setRows([
        {
          id: 'worker-verifier',
          parentId: fx.coordId,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'verifier',
          title: 'Verifier',
        },
      ])

      fx.subagents.noted(
        fx.coordId,
        swarmToolUpdate('tc-add-verifier', {
          action: 'add',
          name: 'verifier',
          workspace: 'inherit',
          brief: 'Verify changes',
        }),
        false,
      )
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(fx.subagents.running(fx.coordId)).toBe(true)
      expect(fx.subagents.memberState('worker-verifier')).toEqual({ running: true, killed: false })

      fx.coord.effects.length = 0
      fx.ended.length = 0
      fx.settled.length = 0

      // Worker posts its report and invokes swarm_wait in the same step, then SQLite stays RUNNING.
      fx.subagents.noted(
        'worker-verifier',
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-post-1',
          name: 'post_message',
          title: 'Run post_message',
          kind: 'other',
          rawInput: { text: '@coordinator [done] Verified' },
          status: 'in_progress',
        } as unknown as acp.SessionUpdate,
        false,
      )
      fx.subagents.noted(
        'worker-verifier',
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-wait-1',
          name: 'swarm_wait',
          title: 'Run swarm_wait',
          kind: 'other',
          rawInput: { since: 41 },
          status: 'completed',
        } as unknown as acp.SessionUpdate,
        false,
      )
      // Trailing completion update for the sibling post_message must not wake swarmWaiting.
      fx.subagents.noted(
        'worker-verifier',
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-post-1',
          name: 'post_message',
          status: 'completed',
        } as unknown as acp.SessionUpdate,
        false,
      )

      expect(fx.subagents.running(fx.coordId)).toBe(false)
      expect(fx.subagents.memberState('worker-verifier')).toEqual({ running: false, killed: false })
      expect(fx.coord.effects).toEqual([
        {
          kind: 'subagent',
          sessionId: 'worker-verifier',
          state: { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null },
        },
      ])
      expect(fx.ended).toEqual([{ parentId: fx.coordId, childId: 'worker-verifier' }])
      expect(fx.settled).toEqual([fx.coordId])

      // Stale SQLite CASCADE_RUN_STATUS_RUNNING polls must not resurrect verifier as running.
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS + READ_MS * 2)
      expect(fx.subagents.running(fx.coordId)).toBe(false)
      expect(fx.coord.effects).toHaveLength(1)

      // Waking via @verifier mention clears swarmWaiting so the next poll observes it running again.
      fx.subagents.noted(
        fx.coordId,
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-wake-post',
          name: 'post_message',
          title: 'Run post_message',
          kind: 'other',
          rawInput: { text: '@verifier please re-check the updated patch' },
          status: 'completed',
        } as unknown as acp.SessionUpdate,
        false,
      )
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(fx.subagents.running(fx.coordId)).toBe(true)
      expect(fx.subagents.memberState('worker-verifier')).toEqual({ running: true, killed: false })
      expect(fx.coord.effects.at(-1)).toMatchObject({
        sessionId: 'worker-verifier',
        state: { kind: 'running' },
      })

      // Going back into waiting via syncSwarmSnapshot converges to idle without killing.
      fx.subagents.syncSwarmSnapshot(
        fx.coordId,
        makeSwarmSnapshot(fx.coordId, [
          {
            name: 'verifier',
            conversationId: 'worker-verifier',
            state: 'waiting',
            workspaceMode: 'inherit',
          },
        ]),
      )
      expect(fx.subagents.running(fx.coordId)).toBe(false)
      expect(fx.subagents.memberState('worker-verifier')).toEqual({ running: false, killed: false })
      expect(fx.coord.effects.at(-1)).toMatchObject({
        sessionId: 'worker-verifier',
        state: { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null },
      })

      // Direct streamed agent activity on the worker wakes it immediately too.
      fx.subagents.noted(
        'worker-verifier',
        {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Re-checking tests...' },
        } as unknown as acp.SessionUpdate,
        false,
      )
      expect(fx.subagents.running(fx.coordId)).toBe(true)
      expect(fx.subagents.memberState('worker-verifier')).toEqual({ running: true, killed: false })
    } finally {
      fx.subagents.stop()
    }
  })

  it('never starts a newly discovered worker as running when swarmMemberFor already marks it waiting (#5773)', async () => {
    vi.useFakeTimers()
    const fx = setup({
      swarmMemberFor: (childId) =>
        childId === 'w-waiting-disk'
          ? {
              name: 'verifier',
              role: 'verifier',
              model: 'gemini-4-neon',
              workspaceMode: 'inherit',
              killed: false,
              state: 'waiting',
            }
          : null,
    })
    try {
      fx.setRows([
        {
          id: 'w-waiting-disk',
          parentId: fx.coordId,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'verifier',
          title: 'Verifier',
        },
      ])

      fx.subagents.noted(fx.coordId, swarmToolUpdate('tc-status', { action: 'status' }), false)
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)

      expect(fx.subagents.running(fx.coordId)).toBe(false)
      expect(fx.subagents.memberState('w-waiting-disk')).toEqual({ running: false, killed: false })
      expect(fx.coord.effects).toHaveLength(1)
      expect(fx.coord.effects[0]).toMatchObject({
        sessionId: 'w-waiting-disk',
        state: { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null },
        swarmMember: { name: 'verifier', killed: false, directPromptable: true },
      })
    } finally {
      fx.subagents.stop()
    }
  })

  it('converges running subagents (including nested children) when stop({ converge: true }) runs on ACP exit (#6122)', async () => {
    vi.useFakeTimers()
    const fx = setup()
    try {
      const childTarget = makeTarget('sub-parent', 'running')
      const grandChildTarget = makeTarget('sub-nested', 'running')
      const origTarget = fx.targets.get(fx.coordId)!
      fx.targets.set('sub-parent', childTarget.target)
      fx.targets.set('sub-nested', grandChildTarget.target)

      fx.setRows([
        {
          id: 'sub-parent',
          parentId: fx.coordId,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'research',
          title: 'Parent subagent',
        },
        {
          id: 'sub-nested',
          parentId: 'sub-parent',
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'research',
          title: 'Nested subagent',
        },
      ])

      fx.subagents.noted(fx.coordId, swarmToolUpdate('tc-start', { action: 'status' }), false)
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS + READ_MS)
      expect(fx.subagents.running(fx.coordId)).toBe(true)
      expect(fx.subagents.memberState('sub-parent')).toEqual({ running: true, killed: false })
      expect(fx.subagents.memberState('sub-nested')).toEqual({ running: true, killed: false })
      expect(origTarget).toBeDefined()

      fx.coord.effects.length = 0
      childTarget.effects.length = 0
      fx.ended.length = 0
      fx.settled.length = 0

      fx.subagents.stop({ converge: true })

      expect(fx.subagents.running(fx.coordId)).toBe(false)
      expect(fx.subagents.memberState('sub-parent')).toEqual({ running: false, killed: false })
      expect(fx.subagents.memberState('sub-nested')).toEqual({ running: false, killed: false })
      expect(fx.coord.effects).toEqual([
        {
          kind: 'subagent',
          sessionId: 'sub-parent',
          state: { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null },
        },
      ])
      expect(childTarget.effects).toEqual([
        {
          kind: 'subagent',
          sessionId: 'sub-nested',
          state: { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null },
        },
      ])
      expect(fx.ended).toEqual([
        { parentId: fx.coordId, childId: 'sub-parent' },
        { parentId: 'sub-parent', childId: 'sub-nested' },
      ])
      expect(fx.settled).toEqual([fx.coordId])
    } finally {
      fx.subagents.stop()
    }
  })

  it('reconciles orphaned RUNNING rows across a fresh AgySubagents instance on reconcileRestarted() without resurrecting them (#6122)', async () => {
    vi.useFakeTimers()
    const coord = makeTarget('coord-fresh')
    const orphanChild = makeTarget('sub-crashed', 'running')
    const targets = new Map<string, SessionTarget>([
      ['coord-fresh', coord.target],
      ['sub-crashed', orphanChild.target],
    ])
    const ended: Array<{ parentId: string; childId: string }> = []
    const settled: string[] = []
    const storedIds = new Set<string>(['sub-crashed'])
    let rows: AgyChild[] = [
      {
        id: 'sub-crashed',
        parentId: 'coord-fresh',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        killed: false,
        agent: 'research',
        title: 'Crashed child',
      },
    ]
    const subagents = new AgySubagents(
      async (parentIds) => rows.filter((row) => parentIds.includes(row.parentId)),
      {
        target: (id) => targets.get(id),
        prompting: (id) => id === 'coord-fresh',
        hasStored: (childId) => storedIds.has(childId),
        load: async () => {},
        settled: (id) => settled.push(id),
        childEnded: (parentId, childId) => ended.push({ parentId, childId }),
        log: () => {},
      },
    )
    try {
      // Fresh AgySubagents instance (empty `known`) reconciles after process crash + resume.
      await subagents.reconcileRestarted('coord-fresh')

      expect(subagents.running('coord-fresh')).toBe(false)
      expect(subagents.memberState('sub-crashed')).toEqual({ running: false, killed: false })
      expect(coord.effects).toEqual([
        {
          kind: 'subagent',
          sessionId: 'sub-crashed',
          state: { kind: 'idle', stopReason: 'cancelled', error: null, tokens: null },
        },
      ])
      expect(ended).toEqual([{ parentId: 'coord-fresh', childId: 'sub-crashed' }])
      expect(settled).toEqual(['coord-fresh'])

      // New prompt spawns a fresh subagent while crashed child remains CASCADE_RUN_STATUS_RUNNING in SQLite.
      coord.effects.length = 0
      rows = [
        ...rows,
        {
          id: 'sub-new',
          parentId: 'coord-fresh',
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'research',
          title: 'New child',
        },
      ]
      subagents.noted(
        'coord-fresh',
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-invoke-new',
          name: 'invoke_subagent',
          title: 'Run invoke_subagent',
          kind: 'other',
          rawInput: { TypeName: 'research', Role: 'Fresh Worker', Prompt: 'Continue work' },
          status: 'completed',
        } as unknown as acp.SessionUpdate,
        false,
      )
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)

      expect(subagents.memberState('sub-crashed')).toEqual({ running: false, killed: false })
      expect(subagents.memberState('sub-new')).toEqual({ running: true, killed: false })
      expect(coord.effects).toHaveLength(1)
      expect(coord.effects[0]).toMatchObject({
        sessionId: 'sub-new',
        title: 'Fresh Worker',
        state: { kind: 'running' },
      })

      // Explicit send_message to the old subagent still clears staleRunning and revives it.
      subagents.noted('coord-fresh', sendMessageUpdate('tc-revive-old', 'sub-crashed'), false)
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(subagents.memberState('sub-crashed')).toEqual({ running: true, killed: false })
    } finally {
      subagents.stop()
    }
  })

  it('guards against resurrecting pre-existing stored children when SQLITE_BUSY interrupts reconcileRestarted() (#6122)', async () => {
    vi.useFakeTimers()
    const coord = makeTarget('coord-busy')
    const targets = new Map<string, SessionTarget>([['coord-busy', coord.target]])
    const storedIds = new Set<string>(['sub-old-stored'])
    let failRead = true
    const rows: AgyChild[] = [
      {
        id: 'sub-old-stored',
        parentId: 'coord-busy',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        killed: false,
        agent: 'research',
        title: 'Old stored child',
      },
      {
        id: 'sub-brand-new',
        parentId: 'coord-busy',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        killed: false,
        agent: 'research',
        title: 'Brand new child',
      },
    ]
    const subagents = new AgySubagents(
      async (parentIds) => {
        if (failRead) throw new Error('SQLITE_BUSY')
        return rows.filter((row) => parentIds.includes(row.parentId))
      },
      {
        target: (id) => targets.get(id),
        prompting: (id) => id === 'coord-busy',
        hasStored: (childId) => storedIds.has(childId),
        load: async () => {},
        settled: () => {},
        log: () => {},
      },
    )
    try {
      await subagents.reconcileRestarted('coord-busy')
      failRead = false

      subagents.noted(
        'coord-busy',
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-invoke-fresh',
          name: 'invoke_subagent',
          title: 'Run invoke_subagent',
          kind: 'other',
          rawInput: { TypeName: 'research', Role: 'Brand New', Prompt: 'Do new work' },
          status: 'completed',
        } as unknown as acp.SessionUpdate,
        false,
      )
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)

      expect(subagents.memberState('sub-old-stored')).toEqual({ running: false, killed: false })
      expect(subagents.memberState('sub-brand-new')).toEqual({ running: true, killed: false })
      expect(coord.effects).toEqual([
        expect.objectContaining({
          sessionId: 'sub-brand-new',
          title: 'Brand New',
          state: { kind: 'running' },
        }),
      ])
    } finally {
      subagents.stop()
    }
  })

  it('ignores a single-poll transient non-RUNNING SQLite glitch and only ends after consecutive confirmation (#6392)', async () => {
    vi.useFakeTimers()
    const parent = makeTarget('parent-1')
    const child = makeTarget('child-1')
    const targets = new Map<string, SessionTarget>([
      ['parent-1', parent.target],
      ['child-1', child.target],
    ])
    let promptingParent = true
    let childStatus = 'CASCADE_RUN_STATUS_RUNNING'
    const ended: string[] = []
    const settled: string[] = []
    const subagents = new AgySubagents(
      async (parentIds) =>
        parentIds.includes('parent-1')
          ? [
              {
                id: 'child-1',
                parentId: 'parent-1',
                status: childStatus,
                killed: false,
                agent: 'research',
                title: 'Researcher',
              },
            ]
          : [],
      {
        target: (id) => targets.get(id),
        prompting: (id) => id === 'parent-1' && promptingParent,
        load: async () => {},
        childEnded: (_p, childId) => ended.push(childId),
        settled: (id) => settled.push(id),
        log: () => {},
      },
    )
    try {
      subagents.noted(
        'parent-1',
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-start-1',
          name: 'invoke_subagent',
          title: 'Run invoke_subagent',
          kind: 'other',
          rawInput: { TypeName: 'research', Role: 'Researcher', Prompt: 'Inspect code' },
          status: 'completed',
        } as unknown as acp.SessionUpdate,
        false,
      )
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(subagents.running('parent-1')).toBe(true)
      promptingParent = false
      parent.effects.length = 0

      // 1. Single-poll SQLite clobber reports IDLE, then recovers back to RUNNING on the next poll.
      childStatus = 'CASCADE_RUN_STATUS_IDLE'
      await vi.advanceTimersByTimeAsync(IDLE_BACKOFF_MS[0])
      expect(subagents.running('parent-1')).toBe(true)
      expect(ended).toEqual([])
      expect(settled).toEqual([])
      expect(parent.effects).toEqual([])

      childStatus = 'CASCADE_RUN_STATUS_RUNNING'
      await vi.advanceTimersByTimeAsync(IDLE_BACKOFF_MS[0])
      expect(subagents.running('parent-1')).toBe(true)
      expect(ended).toEqual([])

      // 2. Live ACP activity resets the grace timer and defers IDLE while streaming continues.
      subagents.noted(
        'child-1',
        {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Analyzing module...' },
        } as unknown as acp.SessionUpdate,
        false,
      )
      childStatus = 'CASCADE_RUN_STATUS_IDLE'
      await vi.advanceTimersByTimeAsync(IDLE_BACKOFF_MS[0])
      expect(subagents.running('parent-1')).toBe(true)
      expect(ended).toEqual([])

      // 3. Once live activity stops and consecutive polls report IDLE, it settles cleanly.
      await vi.advanceTimersByTimeAsync(
        CHILD_ACTIVITY_GRACE_MS + IDLE_BACKOFF_MS[0] * (NON_RUNNING_CONFIRM_POLLS + 1),
      )
      expect(subagents.running('parent-1')).toBe(false)
      expect(ended).toEqual(['child-1'])
      expect(settled).toEqual(['parent-1'])
      expect(parent.effects.at(-1)).toMatchObject({
        sessionId: 'child-1',
        state: { kind: 'idle', stopReason: 'end_turn' },
      })

      // 4. Subsequent live ACP activity on a loaded non-killed child revives it to running and resumes polling.
      parent.effects.length = 0
      subagents.noted(
        'child-1',
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Still working on step 140' },
        } as unknown as acp.SessionUpdate,
        false,
      )
      expect(subagents.running('parent-1')).toBe(true)
      expect(parent.effects).toEqual([
        expect.objectContaining({
          sessionId: 'child-1',
          state: { kind: 'running' },
        }),
      ])
    } finally {
      subagents.stop()
    }
  })

  it('keeps polling tracked children while parent is waitingBackground and revives via reviveFromLiveUpdate (#6392)', async () => {
    vi.useFakeTimers()
    const parent = makeTarget('parent-bg')
    const child = makeTarget('child-bg')
    const targets = new Map<string, SessionTarget>([
      ['parent-bg', parent.target],
      ['child-bg', child.target],
    ])
    let childStatus = 'CASCADE_RUN_STATUS_RUNNING'
    let waitingBg = true
    let reads = 0
    const subagents = new AgySubagents(
      async (parentIds) => {
        reads += 1
        return parentIds.includes('parent-bg')
          ? [
              {
                id: 'child-bg',
                parentId: 'parent-bg',
                status: childStatus,
                killed: false,
                agent: 'research',
                title: 'Background worker',
              },
            ]
          : []
      },
      {
        target: (id) => targets.get(id),
        prompting: () => false,
        waitingBackground: (id) => id === 'parent-bg' && waitingBg,
        load: async () => {},
        settled: () => {},
        log: () => {},
      },
    )
    try {
      // Seed child via reviveFromLiveUpdate (simulating re-attachment after unload).
      subagents.reviveFromLiveUpdate('child-bg', 'parent-bg')
      expect(subagents.running('parent-bg')).toBe(true)
      expect(parent.effects.at(-1)).toMatchObject({
        sessionId: 'child-bg',
        state: { kind: 'running' },
      })

      // Even after consecutive IDLE polls mark known.running = false, waitingBackground keeps
      // polling so a later recovery to RUNNING in SQLite restores it automatically.
      childStatus = 'CASCADE_RUN_STATUS_IDLE'
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS + IDLE_BACKOFF_MS[0] * 3)
      expect(subagents.running('parent-bg')).toBe(false)

      const readsBeforeRecovery = reads
      childStatus = 'CASCADE_RUN_STATUS_RUNNING'
      await vi.advanceTimersByTimeAsync(IDLE_BACKOFF_MS[IDLE_BACKOFF_MS.length - 1] + 500)
      expect(reads).toBeGreaterThan(readsBeforeRecovery)
      expect(subagents.running('parent-bg')).toBe(true)

      // Once waitingBackground ends and child genuinely finishes, polling stops cleanly.
      waitingBg = false
      childStatus = 'CASCADE_RUN_STATUS_IDLE'
      await vi.advanceTimersByTimeAsync(IDLE_BACKOFF_MS[0] * 4)
      expect(subagents.running('parent-bg')).toBe(false)
      const settledReads = reads
      await vi.advanceTimersByTimeAsync(IDLE_BACKOFF_MS[IDLE_BACKOFF_MS.length - 1] * 2)
      expect(reads).toBe(settledReads)
    } finally {
      subagents.stop()
    }
  })

  it('prevents 300ms ping-pong between live ACP tool_call and stale waiting swarmMemberFor, then converges after grace or swarm_wait (#6671)', async () => {
    vi.useFakeTimers()
    let swarmState: 'working' | 'waiting' = 'waiting'
    const fx = setup({
      swarmMemberFor: (childId) =>
        childId === 'w-active-6671'
          ? {
              name: 'worker-a',
              role: 'worker',
              model: 'gemini-4-neon',
              workspaceMode: 'inherit',
              killed: false,
              state: swarmState,
            }
          : null,
    })
    try {
      fx.setRows([
        {
          id: 'w-active-6671',
          parentId: fx.coordId,
          status: 'CASCADE_RUN_STATUS_RUNNING',
          killed: false,
          agent: 'worker-a',
          title: 'Worker A',
        },
      ])

      // Discover worker while disk snapshot still transiently reports waiting.
      fx.subagents.noted(fx.coordId, swarmToolUpdate('tc-status-6671', { action: 'status' }), false)
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(fx.subagents.running(fx.coordId)).toBe(false)
      fx.subagents.markLoaded('w-active-6671', fx.coordId)
      fx.coord.effects.length = 0
      fx.ended.length = 0

      // Live ACP tool_call wakes the worker; the 300ms fast probe and stale syncSwarmSnapshot must
      // NOT immediately flip it back to idle during CHILD_ACTIVITY_GRACE_MS.
      fx.subagents.noted(
        'w-active-6671',
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-live-work-1',
          name: 'read_file',
          title: 'Read file',
          kind: 'read',
          status: 'in_progress',
        } as unknown as acp.SessionUpdate,
        false,
      )
      expect(fx.subagents.running(fx.coordId)).toBe(true)
      expect(fx.coord.effects).toEqual([
        expect.objectContaining({ sessionId: 'w-active-6671', state: { kind: 'running' } }),
      ])

      // 300ms fast probe sees stale swarmState='waiting' but defers during grace window.
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(fx.subagents.running(fx.coordId)).toBe(true)
      expect(fx.ended).toEqual([])
      expect(fx.coord.effects).toHaveLength(1)

      // Stale disk snapshot pushed during grace window also does not flip it back to idle.
      fx.subagents.syncSwarmSnapshot(
        fx.coordId,
        makeSwarmSnapshot(fx.coordId, [
          {
            name: 'worker-a',
            conversationId: 'w-active-6671',
            state: 'waiting',
            workspaceMode: 'inherit',
          },
        ]),
        new Map([['w-active-6671', 'waiting']]),
      )
      expect(fx.subagents.running(fx.coordId)).toBe(true)
      expect(fx.ended).toEqual([])

      // Once disk catches up to wake_mode="working", worker stays running indefinitely past grace.
      swarmState = 'working'
      await vi.advanceTimersByTimeAsync(CHILD_ACTIVITY_GRACE_MS + READ_MS * 2)
      expect(fx.subagents.running(fx.coordId)).toBe(true)
      expect(fx.ended).toEqual([])

      // Explicit swarm_wait (completed) immediately clears live-activity grace and converges to idle,
      // and a stale diskStates='working' snapshot does not undo swarmWaiting.
      fx.subagents.noted(
        'w-active-6671',
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-live-work-2',
          name: 'post_message',
          title: 'Run post_message',
          kind: 'other',
          rawInput: { text: '@coordinator [done] finished' },
          status: 'in_progress',
        } as unknown as acp.SessionUpdate,
        false,
      )
      fx.subagents.noted(
        'w-active-6671',
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-wait-6671',
          name: 'swarm_wait',
          title: 'Run swarm_wait',
          kind: 'other',
          status: 'completed',
        } as unknown as acp.SessionUpdate,
        false,
      )
      expect(fx.subagents.running(fx.coordId)).toBe(false)
      fx.subagents.syncSwarmSnapshot(
        fx.coordId,
        makeSwarmSnapshot(fx.coordId, [
          {
            name: 'worker-a',
            conversationId: 'w-active-6671',
            state: 'waiting',
            workspaceMode: 'inherit',
          },
        ]),
        new Map([['w-active-6671', 'working']]),
      )
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(fx.subagents.running(fx.coordId)).toBe(false)

      // Disk transition waiting->working wakes via noteSwarmMemberDiskWake and resumes running.
      fx.subagents.noteSwarmMemberDiskWake('w-active-6671')
      await vi.advanceTimersByTimeAsync(FIRST_READ_MS)
      expect(fx.subagents.running(fx.coordId)).toBe(true)

      // If disk says waiting and no live ACP activity arrives past CHILD_ACTIVITY_GRACE_MS, it settles.
      swarmState = 'waiting'
      await vi.advanceTimersByTimeAsync(CHILD_ACTIVITY_GRACE_MS + IDLE_BACKOFF_MS[0] * 2)
      expect(fx.subagents.running(fx.coordId)).toBe(false)
    } finally {
      fx.subagents.stop()
    }
  })

  it('reads children with BACKGROUND_AGY_SQLITE_OPTIONS', async () => {
    const file = `agy-store-bg-opts-${Date.now()}-${Math.random().toString(36).slice(2)}.db`
    try {
      const statSpy = vi
        .spyOn(agySqlite, 'statSqliteWithWal')
        .mockResolvedValueOnce({ size: 1, mtimeNs: 1n, bytes: 1 })
      const readSpy = vi.spyOn(agySqlite, 'withAgySqliteReadOnly').mockResolvedValueOnce(null)
      const rows = await agyStore(file)(['p-1'])
      expect(rows).toEqual([])
      expect(statSpy).toHaveBeenCalledWith(file)
      expect(readSpy).toHaveBeenCalledTimes(1)
      expect(readSpy.mock.calls[0]?.[2]).toBe(agySqlite.BACKGROUND_AGY_SQLITE_OPTIONS)
    } finally {
      vi.restoreAllMocks()
    }
  })
})
