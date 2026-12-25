// Tests for deferred final idle completion reports after a sub-session ends a turn not idle.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import { type AgentConnection, type PromptBlock, type SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function blocksText(blocks: readonly PromptBlock[]): string {
  return blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n')
    .trim()
}

function createFakeConnection(reportsBack = true) {
  let seq = 0
  const targets = new Map<string, SessionTarget>()
  const prompts: {
    acpSessionId: string
    text: string
    done: Deferred<{ stopReason: StopReason }>
  }[] = []
  const cancels: string[] = []

  const connection = {
    reportsBack,
    register(acpSessionId: string, target: SessionTarget) {
      targets.set(acpSessionId, target)
    },
    unregister(acpSessionId: string) {
      targets.delete(acpSessionId)
    },
    async newSession() {
      seq += 1
      return {
        sessionId: `acp-${seq}`,
        config: [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            value: 'default',
            choices: [{ value: 'default', name: 'Default' }],
          },
        ],
      }
    },
    async resumeSession(acpSessionId: string) {
      return {
        sessionId: acpSessionId,
        config: [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            value: 'default',
            choices: [{ value: 'default', name: 'Default' }],
          },
        ],
      }
    },
    prompt(acpSessionId: string, blocks: readonly PromptBlock[]) {
      const done = deferred<{ stopReason: StopReason }>()
      prompts.push({ acpSessionId, text: blocksText(blocks), done })
      return done.promise
    },
    async cancel(acpSessionId: string) {
      cancels.push(acpSessionId)
      const active = [...prompts].reverse().find((entry) => entry.acpSessionId === acpSessionId)
      active?.done.resolve({ stopReason: 'cancelled' })
    },
    async setConfigOption() {
      return []
    },
  } as unknown as AgentConnection

  return {
    connection,
    targets,
    prompts,
    cancels,
    capabilities: {
      steering: false,
      stepSteering: false,
      listSessions: false,
      loadSession: false,
      resumeSession: true,
    },
  }
}

let dir = ''
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-idle-reports-'))
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const mgr of created) mgr.shutdown()
  await Promise.all(created.map((mgr) => mgr.flush()))
  await rm(dir, { recursive: true, force: true })
})

function setup(options?: { now?: () => number; reportsBack?: boolean }) {
  const fake = createFakeConnection(options?.reportsBack ?? true)
  const runtime = {
    agentId: 'claude-code' as const,
    kettu: false,
    init: { capabilities: fake.capabilities },
    connection: fake.connection,
  }
  const agents = {
    hooks: null as {
      agentExited(
        agentId: 'claude-code',
        info?: { code: number | null; signal: string | null },
      ): void
    } | null,
    has: () => true,
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'Claude Code',
    runningConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_agentId: string, config: unknown[]) => config,
    status: () => ({
      id: 'claude-code',
      name: 'Claude Code',
      capabilities: fake.capabilities,
      limits: [],
    }),
    whileOpening: (_agentId: string, start: Promise<unknown>) => start,
    runtime: () => runtime,
    ensureReady: async () => runtime,
    signedIn: () => {},
    authRequired: () => {},
    offersFullAccess: () => true,
    hasContext: () => false,
    refreshLimits: async () => {},
  } as unknown as AgentManager

  const summaries: SessionSummary[] = []
  const events = new Proxy(
    {
      summary(summary: SessionSummary) {
        summaries.push(summary)
      },
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop as keyof typeof target]
        return () => {}
      },
    },
  ) as unknown as SessionEvents

  const file = sessionsFile(dir, () => {})
  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file,
    returned: returnedFile(dir, () => {}),
    portOpen: () => false,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events,
    settings: () =>
      ({
        startModes: {},
        startedSessions: { working: null, reports: null, unarchived: null },
      }) as never,
    ...(options?.now ? { now: options.now } : {}),
  })
  managers.push(sessions)
  return {
    sessions,
    fake,
    summaries,
    triggerExit: () =>
      (
        agents as unknown as { hooks?: { agentExited(id: string, info?: unknown): void } }
      ).hooks?.agentExited('claude-code', { code: 1, signal: null }),
  }
}

async function createParentAndChild(fx: ReturnType<typeof setup>, options?: { report?: boolean }) {
  await fx.sessions.load()
  const parent = await fx.sessions.create({
    agentId: 'claude-code',
    projectPath: '/repo',
    title: 'Coordinator',
    prompt: [{ type: 'text', text: 'Coordinate child work' }],
  })
  await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(1))
  fx.fake.prompts[0]!.done.resolve({ stopReason: 'end_turn' })
  await vi.waitFor(async () =>
    expect((await fx.sessions.open(parent.id)).session.status).toBe('ready'),
  )

  const childId = await fx.sessions.startFromTool(parent.id, {
    agentId: 'claude-code',
    projectPath: '/repo',
    title: 'Worker',
    prompt: 'Run a background command and finish',
    options: {},
    report: options?.report ?? true,
  })
  await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(2))
  const childPrompt = fx.fake.prompts[1]!
  const childTarget = fx.fake.targets.get(childPrompt.acpSessionId)!
  return { parentId: parent.id, childId, childPrompt, childTarget }
}

function runningBgTask(id: string, title: string) {
  return {
    id,
    kind: 'shell' as const,
    title,
    status: 'running' as const,
    startedAt: 1_000,
    endedAt: null,
    summary: null,
  }
}

describe('sub-session final idle reports after not-idle turn end', () => {
  it('sends one not-idle report, suppresses intermediate wakeups, and sends one final normal report when truly idle', async () => {
    const fx = setup()
    const { childId, childPrompt, childTarget } = await createParentAndChild(fx)

    // Turn 1 starts two background commands and finishes while both still run.
    childTarget.apply({
      patches: [],
      effects: [
        { kind: 'backgroundRunning', running: true, listed: true },
        {
          kind: 'tasks',
          tasks: [runningBgTask('bg-1', 'pnpm build'), runningBgTask('bg-2', 'pnpm test')],
        },
      ],
    })
    childPrompt.done.resolve({ stopReason: 'end_turn' })

    // Parent gets the single "not idle" report.
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(3))
    expect(fx.fake.prompts[2]!.text).toContain(
      `session ${childId} for has ended, but it is not idle`,
    )
    expect(fx.fake.prompts[2]!.text).toContain('2 background commands')
    fx.fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() =>
      expect(fx.sessions.summary(fx.fake.prompts[0] ? childId : childId).status).toBe('ready'),
    )

    // Intermediate wakeup: bg-1 finishes, agent wakes up and finishes an agentTurn while bg-2 still runs.
    childTarget.apply({
      patches: [],
      effects: [
        { kind: 'tasks', tasks: [runningBgTask('bg-2', 'pnpm test')] },
        { kind: 'agentTurn', phase: 'started' },
      ],
    })
    childTarget.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'ended',
          result: { stopReason: 'end_turn', tokens: null, models: [] },
        },
      ],
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    // Must NOT spam parent while bg-2 still runs.
    expect(fx.fake.prompts).toHaveLength(3)

    // Final wakeup: bg-2 finishes, agent wakes up, finishes agentTurn, and is now truly idle.
    childTarget.apply({
      patches: [],
      effects: [
        { kind: 'agentTurn', phase: 'started' },
        { kind: 'tasks', tasks: [] },
        { kind: 'backgroundRunning', running: false, listed: true },
      ],
    })
    childTarget.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'ended',
          result: { stopReason: 'end_turn', tokens: null, models: [] },
        },
      ],
    })

    // Parent MUST receive one final normal completion report (not "not idle").
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(4))
    const finalReport = fx.fake.prompts[3]!.text
    expect(finalReport).toContain(
      `the turn (round 1) you asked the Claude Code session ${childId} for has ended.`,
    )
    expect(finalReport).not.toContain('not idle')
    fx.fake.prompts[3]!.done.resolve({ stopReason: 'end_turn' })

    // Any later unrelated agentTurn does NOT duplicate the final report.
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'agentTurn', phase: 'started' }],
    })
    childTarget.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'ended',
          result: { stopReason: 'end_turn', tokens: null, models: [] },
        },
      ],
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(fx.fake.prompts).toHaveLength(4)
  })

  it('sends the final report when background work clears without a follow-up agentTurn', async () => {
    const fx = setup()
    const { childId, childPrompt, childTarget } = await createParentAndChild(fx)

    childTarget.apply({
      patches: [],
      effects: [
        { kind: 'backgroundRunning', running: true, listed: true },
        { kind: 'tasks', tasks: [runningBgTask('bg-1', 'sleep 5')] },
      ],
    })
    childPrompt.done.resolve({ stopReason: 'end_turn' })

    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(3))
    expect(fx.fake.prompts[2]!.text).toContain('not idle')
    fx.fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })

    // Background task finishes and backgroundRunning becomes false with no wakeup turn.
    childTarget.apply({
      patches: [],
      effects: [
        { kind: 'tasks', tasks: [] },
        { kind: 'backgroundRunning', running: false, listed: true },
      ],
    })

    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(4))
    expect(fx.fake.prompts[3]!.text).toContain(
      `the turn (round 1) you asked the Claude Code session ${childId} for has ended.`,
    )
    expect(fx.fake.prompts[3]!.text).not.toContain('not idle')
  })

  it('sends a final failure report when the wakeup agentTurn fails', async () => {
    const fx = setup()
    const { childId, childPrompt, childTarget } = await createParentAndChild(fx)

    childTarget.apply({
      patches: [],
      effects: [
        { kind: 'backgroundRunning', running: true, listed: true },
        { kind: 'tasks', tasks: [runningBgTask('bg-1', 'pnpm build')] },
      ],
    })
    childPrompt.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(3))
    fx.fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })

    childTarget.apply({
      patches: [],
      effects: [
        { kind: 'agentTurn', phase: 'started' },
        { kind: 'tasks', tasks: [] },
        { kind: 'backgroundRunning', running: false, listed: true },
      ],
    })
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'agentTurn', phase: 'failed', error: new Error('upstream stream error') }],
    })

    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(4))
    expect(fx.fake.prompts[3]!.text).toContain(`session ${childId} for failed`)
    expect(fx.fake.prompts[3]!.text).not.toContain('not idle')
  })

  it('sends a final cancelled report when a child waiting on background work is archived', async () => {
    const fx = setup()
    const { childId, childPrompt, childTarget } = await createParentAndChild(fx)

    childTarget.apply({
      patches: [],
      effects: [
        { kind: 'backgroundRunning', running: true, listed: true },
        { kind: 'tasks', tasks: [runningBgTask('bg-1', 'pnpm build')] },
      ],
    })
    childPrompt.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(3))
    fx.fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })

    await fx.sessions.archive(childId)

    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(4))
    expect(fx.fake.prompts[3]!.text).toContain(`session ${childId} for was stopped (cancelled`)
    expect(fx.fake.prompts[3]!.text).not.toContain('not idle')
  })

  it('sends one final report after a host restart and does not duplicate on a second restart', async () => {
    const fx1 = setup()
    const { childId, childPrompt, childTarget } = await createParentAndChild(fx1)

    childTarget.apply({
      patches: [],
      effects: [
        { kind: 'backgroundRunning', running: true, listed: true },
        { kind: 'tasks', tasks: [runningBgTask('bg-1', 'pnpm build')] },
      ],
    })
    childPrompt.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(fx1.fake.prompts).toHaveLength(3))
    fx1.fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(fx1.sessions.summary(childId).status).toBe('ready'))

    fx1.sessions.shutdown()
    await fx1.sessions.flush()
    managers.length = 0

    // Restart 1: recovers persisted pending idle report once.
    const fx2 = setup()
    await fx2.sessions.load()
    await fx2.sessions.reconcileInterruptedOnStartup(null)

    await vi.waitFor(() => expect(fx2.fake.prompts).toHaveLength(1))
    expect(fx2.fake.prompts[0]!.text).toContain(`session ${childId} for was stopped (cancelled`)
    expect(fx2.fake.prompts[0]!.text).not.toContain('not idle')
    fx2.fake.prompts[0]!.done.resolve({ stopReason: 'end_turn' })
    await fx2.sessions.flush()

    fx2.sessions.shutdown()
    await fx2.sessions.flush()
    managers.length = 0

    // Restart 2: must NOT send a duplicate report.
    const fx3 = setup()
    await fx3.sessions.load()
    await fx3.sessions.reconcileInterruptedOnStartup(null)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(fx3.fake.prompts).toHaveLength(0)
  })

  it('never sends any report when report is false', async () => {
    const fx = setup()
    const { childPrompt, childTarget } = await createParentAndChild(fx, { report: false })

    childTarget.apply({
      patches: [],
      effects: [
        { kind: 'backgroundRunning', running: true, listed: true },
        { kind: 'tasks', tasks: [runningBgTask('bg-1', 'pnpm build')] },
      ],
    })
    childPrompt.done.resolve({ stopReason: 'end_turn' })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(fx.fake.prompts).toHaveLength(2)

    childTarget.apply({
      patches: [],
      effects: [
        { kind: 'agentTurn', phase: 'started' },
        { kind: 'tasks', tasks: [] },
        { kind: 'backgroundRunning', running: false, listed: true },
      ],
    })
    childTarget.apply({
      patches: [],
      effects: [
        {
          kind: 'agentTurn',
          phase: 'ended',
          result: { stopReason: 'end_turn', tokens: null, models: [] },
        },
      ],
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(fx.fake.prompts).toHaveLength(2)
  })

  it('emits summary update clearing workPending when bot_work agent exits with unnamed background work', async () => {
    const fx = setup()
    await fx.sessions.load()
    const work = await fx.sessions.createBotWorkSession({
      projectPath: '/repo',
      agentId: 'claude-code',
      model: null,
      prompt: 'Run unnamed background task',
      title: 'Bot background',
      level: 'full',
      worktree: false,
      bot: {
        botId: 'bot-1',
        botName: 'Ops',
        botHandle: 'ops',
        role: 'work',
        requestId: 'req-bg-exit',
      },
    })
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(1))
    const target = fx.fake.targets.get(fx.fake.prompts[0]!.acpSessionId)!
    target.apply({
      patches: [],
      effects: [{ kind: 'backgroundRunning', running: true, listed: false }],
    })
    fx.fake.prompts[0]!.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(fx.sessions.summary(work.sessionId).status).toBe('ready'))
    expect(fx.sessions.summary(work.sessionId).workPending).toBe(true)

    fx.summaries.length = 0
    fx.triggerExit()

    await vi.waitFor(() =>
      expect(fx.summaries.some((s) => s.id === work.sessionId && s.workPending !== true)).toBe(
        true,
      ),
    )
  })
})
