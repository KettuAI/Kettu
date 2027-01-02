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

function createFakeConnection(options?: { reportsBack?: boolean; steering?: boolean }) {
  const reportsBack = options?.reportsBack ?? true
  const steering = options?.steering ?? false
  let seq = 0
  const targets = new Map<string, SessionTarget>()
  const prompts: {
    acpSessionId: string
    text: string
    done: Deferred<{ stopReason: StopReason }>
  }[] = []
  const steers: { acpSessionId: string; text: string }[] = []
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
    async steer(acpSessionId: string, blocks: readonly PromptBlock[]) {
      if (!steering) return 'promptRequired' as const
      steers.push({ acpSessionId, text: blocksText(blocks) })
      return 'injected' as const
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
    steers,
    cancels,
    capabilities: {
      steering,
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
  vi.useRealTimers()
  const created = managers.splice(0)
  for (const mgr of created) mgr.shutdown()
  await Promise.all(created.map((mgr) => mgr.flush()))
  await rm(dir, { recursive: true, force: true })
})

function setup(options?: {
  now?: () => number
  reportsBack?: boolean
  steering?: boolean
  reportsLimit?: number | null
  routine?: { current: { childWorkSettled?(sessionId: string): void } | null }
  botWorkReportsTo?: (workSessionId: string, callerSessionId: string) => boolean
}) {
  const fake = createFakeConnection({
    reportsBack: options?.reportsBack,
    steering: options?.steering,
  })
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
        startedSessions: {
          working: null,
          reports: options?.reportsLimit !== undefined ? options.reportsLimit : null,
          unarchived: null,
        },
      }) as never,
    ...(options?.routine ? { routine: options.routine as never } : {}),
    ...(options?.now ? { now: options.now } : {}),
    ...(options?.botWorkReportsTo ? { botWorkReportsTo: options.botWorkReportsTo } : {}),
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

function emitAgentReply(target: SessionTarget, id: string, markdown: string) {
  target.apply({
    patches: [
      {
        op: 'entry.add',
        entry: {
          kind: 'agent',
          id,
          markdown,
          attachments: [],
          streaming: false,
        },
      },
    ],
    effects: [],
  })
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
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

  it('tells the caller how a turn ended that failed after a wait and was carried on', async () => {
    const fx = setup({ steering: true })
    const { childId, childPrompt, childTarget } = await createParentAndChild(fx)
    const wait = (waiting: boolean) =>
      childTarget.apply({ patches: [], effects: [{ kind: 'waitingBackground', waiting }] })

    // Its first reply ends as it waits for a build, and it fails in the one after.
    emitAgentReply(childTarget, 'a-1', 'The build runs.')
    wait(true)
    wait(false)
    emitAgentReply(childTarget, 'a-2', 'The build is done.')
    childPrompt.done.reject(new Error('upstream stream error'))
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(3))
    expect(fx.fake.prompts[2]!.text).toContain(`session ${childId} for failed`)
    fx.fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })

    await fx.sessions.retry(childId)
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(4))
    expect(fx.fake.prompts[3]!.text).toContain('Continue the work from where you left off')

    // A message joins the carried-on turn while it waits.
    emitAgentReply(childTarget, 'a-3', 'The tests run.')
    wait(true)
    await fx.sessions.queue(childId, [{ type: 'text', text: 'Add a title too' }])
    await vi.waitFor(() => expect(fx.fake.steers).toHaveLength(1))
    fx.fake.prompts[3]!.done.resolve({ stopReason: 'end_turn' })

    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(5))
    expect(fx.fake.prompts[4]!.text).toContain(
      `the turn (round 1) you asked the Claude Code session ${childId} for has ended.`,
    )
  })

  it('tells a caller whose message joined a failed turn how it ended once it is sent again', async () => {
    const fx = setup({ steering: true })
    const { parentId, childId, childPrompt } = await createParentAndChild(fx, { report: false })
    childPrompt.done.resolve({ stopReason: 'end_turn' })
    await flushMicrotasks()

    // The user writes in the child, and the parent's message joins that turn.
    await fx.sessions.prompt(childId, [{ type: 'text', text: 'Check the links' }])
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(3))
    const from = { sessionId: parentId, title: 'Coordinator' }
    await fx.sessions.sendFromTool(childId, 'Check the pictures too', from, true)
    await vi.waitFor(() => expect(fx.fake.steers).toHaveLength(1))
    fx.fake.prompts[2]!.done.reject(new Error('upstream stream error'))
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(4))
    expect(fx.fake.prompts[3]!.text).toContain(`session ${childId} for failed`)
    fx.fake.prompts[3]!.done.resolve({ stopReason: 'end_turn' })

    await fx.sessions.retry(childId)
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(5))
    expect(fx.fake.prompts[4]!.text).toContain('Check the links')
    fx.fake.prompts[4]!.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(6))
    expect(fx.fake.prompts[5]!.text).toContain(`session ${childId} for has ended.`)
  })

  it.each(['archive', 'delete', 'close'] as const)(
    'sends one final cancelled report on %s with pending background work (#14841)',
    async (action) => {
      const fx = setup()
      const { parentId, childId, childPrompt, childTarget } = await createParentAndChild(fx)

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

      await fx.sessions[action](childId)

      await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(4))
      expect(fx.fake.prompts[3]!.text).toContain(`session ${childId} for was stopped (cancelled`)
      expect(fx.fake.prompts[3]!.text).not.toContain('not idle')
      const { entries } = await fx.sessions.snapshot(parentId)
      expect(
        entries.filter((e) => e.kind === 'user' && e.from?.ended?.stopReason === 'cancelled'),
      ).toHaveLength(1)
    },
  )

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

describe('sub-session completion reports while stuck in waitingBackground (#11832)', () => {
  it('reports end_turn to parent after 30s when waitingBackground has output and no active background work, and does not duplicate when prompt finally returns', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const fx = setup({ steering: true })
    const { childId, childPrompt, childTarget } = await createParentAndChild(fx)

    emitAgentReply(childTarget, 'a-1', 'All done.')
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: true }],
    })

    // Before 30s, no completion report is delivered yet.
    await vi.advanceTimersByTimeAsync(29_999)
    await flushMicrotasks()
    expect(fx.fake.prompts).toHaveLength(2)

    // At 30s, the waiting-background check delivers one end_turn report (plus 25ms inter-session batch delay).
    await vi.advanceTimersByTimeAsync(1)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(3))
    expect(fx.fake.prompts[2]!.text).toContain(
      `the turn (round 1) you asked the Claude Code session ${childId} for has ended.`,
    )
    expect(fx.fake.prompts[2]!.text).not.toContain('not idle')
    fx.fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })
    await flushMicrotasks()

    // When the stalled session/prompt eventually returns with no new output, must NOT report again.
    childPrompt.done.resolve({ stopReason: 'end_turn' })
    await vi.advanceTimersByTimeAsync(30_000)
    await flushMicrotasks()
    expect(fx.fake.prompts).toHaveLength(3)
  })

  it('does not send a spurious cancelled report when archiving a child already reported from waitingBackground', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const fx = setup({ steering: true })
    const { childId, childTarget } = await createParentAndChild(fx)

    emitAgentReply(childTarget, 'a-1', 'All done.')
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: true }],
    })

    await vi.advanceTimersByTimeAsync(30_000)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(3))
    fx.fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })
    await flushMicrotasks()

    await fx.sessions.archive(childId)
    await vi.advanceTimersByTimeAsync(100)
    await flushMicrotasks()
    expect(fx.fake.prompts).toHaveLength(3)
  })

  it('cancels the 30s waiting report when the child wakes up within 30s and resets the timer for the next wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const fx = setup({ steering: true })
    const { childId, childTarget } = await createParentAndChild(fx)

    emitAgentReply(childTarget, 'a-1', 'Working on part 1.')
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: true }],
    })

    await vi.advanceTimersByTimeAsync(15_000)
    await flushMicrotasks()
    expect(fx.fake.prompts).toHaveLength(2)

    // Child wakes up before 30s and produces more output.
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: false }],
    })
    emitAgentReply(childTarget, 'a-2', 'Finished part 2.')

    // Passing the original 30s deadline must NOT fire the cancelled timer.
    await vi.advanceTimersByTimeAsync(20_000)
    await flushMicrotasks()
    expect(fx.fake.prompts).toHaveLength(2)

    // Re-entering waitingBackground starts a fresh 30s window.
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: true }],
    })
    await vi.advanceTimersByTimeAsync(29_999)
    await flushMicrotasks()
    expect(fx.fake.prompts).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(1)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(3))
    expect(fx.fake.prompts[2]!.text).toContain(`session ${childId} for has ended.`)
  })

  it('reports again when the parent sends a follow-up after a waiting report and respects report: false', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const fx = setup({ steering: true })
    const { parentId, childId, childPrompt, childTarget } = await createParentAndChild(fx)

    // Round 1 settles into waitingBackground and reports at 30s.
    emitAgentReply(childTarget, 'a-1', 'Round 1 reply.')
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: true }],
    })
    await vi.advanceTimersByTimeAsync(30_000)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(3))
    expect(fx.fake.prompts[2]!.text).toContain(
      `the turn (round 1) you asked the Claude Code session ${childId} for has ended.`,
    )
    fx.fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(async () =>
      expect((await fx.sessions.open(parentId)).session.status).toBe('ready'),
    )

    // Parent sends a round-2 follow-up (default report enabled, steered into the open prompt).
    await fx.sessions.sendFromTool(
      childId,
      'Do step 2',
      { sessionId: parentId, title: 'Coordinator' },
      false,
    )
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(fx.fake.steers).toHaveLength(1))

    emitAgentReply(childTarget, 'a-2', 'Round 2 reply.')
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: true }],
    })

    // Round 2 reports again at 30s (as round 2).
    await vi.advanceTimersByTimeAsync(30_000)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(4))
    expect(fx.fake.prompts[3]!.text).toContain(
      `the turn (round 2) you asked the Claude Code session ${childId} for has ended.`,
    )
    fx.fake.prompts[3]!.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(async () =>
      expect((await fx.sessions.open(parentId)).session.status).toBe('ready'),
    )

    // A follow-up with report: false must NOT trigger another report at 30s or when prompt returns.
    await fx.sessions.sendFromTool(
      childId,
      'Silent note',
      { sessionId: parentId, title: 'Coordinator', report: false },
      false,
    )
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(fx.fake.steers).toHaveLength(2))

    emitAgentReply(childTarget, 'a-3', 'Acknowledged.')
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: true }],
    })
    await vi.advanceTimersByTimeAsync(30_000)
    await flushMicrotasks()
    expect(fx.fake.prompts).toHaveLength(4)

    childPrompt.done.resolve({ stopReason: 'end_turn' })
    await vi.advanceTimersByTimeAsync(30_000)
    await flushMicrotasks()
    expect(fx.fake.prompts).toHaveLength(4)
  })

  it('does not report from waitingBackground when active background tasks exist or report is false', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const fx = setup({ steering: true })
    const { childTarget } = await createParentAndChild(fx)

    emitAgentReply(childTarget, 'a-1', 'Started build.')
    childTarget.apply({
      patches: [],
      effects: [
        { kind: 'tasks', tasks: [runningBgTask('bg-1', 'pnpm build')] },
        { kind: 'waitingBackground', waiting: true },
      ],
    })

    await vi.advanceTimersByTimeAsync(60_000)
    await flushMicrotasks()
    expect(fx.fake.prompts).toHaveLength(2)

    // Also verify report: false child never reports from waitingBackground.
    const fxNoReport = setup({ steering: true })
    const noReport = await createParentAndChild(fxNoReport, { report: false })
    emitAgentReply(noReport.childTarget, 'a-nr', 'Done silently.')
    noReport.childTarget.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: true }],
    })
    await vi.advanceTimersByTimeAsync(60_000)
    await flushMicrotasks()
    expect(fxNoReport.fake.prompts).toHaveLength(2)
  })

  it('cancels the 30s waiting report when the child session is stopped via stopFromTool', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const fx = setup({ steering: true })
    const { childId, childTarget } = await createParentAndChild(fx)

    emitAgentReply(childTarget, 'a-1', 'Almost done.')
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: true }],
    })

    await vi.advanceTimersByTimeAsync(10_000)
    await fx.sessions.stopFromTool(childId, true)

    await vi.advanceTimersByTimeAsync(60_000)
    await flushMicrotasks()
    expect(fx.fake.prompts).toHaveLength(2)
  })

  it('does not send a duplicate generic completion report to the owning Bot for bot_work waitingBackground', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let workSessionId = ''
    let botMainId = ''
    const fx = setup({
      steering: true,
      botWorkReportsTo: (workId, callerId) => workId === workSessionId && callerId === botMainId,
    })
    await fx.sessions.load()
    const main = await fx.sessions.create({
      agentId: 'claude-code',
      projectPath: '/repo',
      title: 'Bot Main',
      prompt: [{ type: 'text', text: 'Main' }],
    })
    botMainId = main.id
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(1))
    fx.fake.prompts[0]!.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(async () =>
      expect((await fx.sessions.open(main.id)).session.status).toBe('ready'),
    )

    const work = await fx.sessions.createBotWorkSession({
      projectPath: '/repo',
      agentId: 'claude-code',
      model: null,
      prompt: 'Do bot work',
      title: 'Bot work',
      level: 'full',
      worktree: false,
      bot: {
        botId: 'bot-1',
        botName: 'Ops',
        botHandle: 'ops',
        role: 'work',
        requestId: 'req-wait-bg',
      },
      from: {
        sessionId: botMainId,
        title: 'Bot Main',
        bot: { id: 'bot-1', name: 'Ops', level: 'full' },
      },
    })
    workSessionId = work.sessionId
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(2))
    const workTarget = fx.fake.targets.get(fx.fake.prompts[1]!.acpSessionId)!
    emitAgentReply(workTarget, 'a-bot', 'Finished bot work.')
    workTarget.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: true }],
    })

    await vi.advanceTimersByTimeAsync(60_000)
    await flushMicrotasks()
    expect(fx.fake.prompts).toHaveLength(2)
  })

  it('uses not-idle wording when pending work remains at 30s and delivers one final report once idle', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const fx = setup({ steering: true })
    const { parentId, childId, childPrompt, childTarget } = await createParentAndChild(fx)

    emitAgentReply(childTarget, 'a-1', 'Dev server started.')
    childTarget.apply({
      patches: [],
      effects: [
        {
          kind: 'tasks',
          tasks: [{ ...runningBgTask('bg-daemon', 'pnpm dev'), daemon: true }],
        },
        { kind: 'waitingBackground', waiting: true },
      ],
    })

    // At 30s, hasActiveBackgroundWorkForWait is false (daemon), while pendingWork still reports
    // the running command -> parent gets a single "not idle" report.
    await vi.advanceTimersByTimeAsync(30_000)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(3))
    expect(fx.fake.prompts[2]!.text).toContain(
      `session ${childId} for has ended, but it is not idle`,
    )
    expect(fx.fake.prompts[2]!.text).toContain('1 background command')
    fx.fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(async () =>
      expect((await fx.sessions.open(parentId)).session.status).toBe('ready'),
    )

    // Once the daemon finishes, child becomes truly idle and delivers one final normal report.
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'tasks', tasks: [] }],
    })
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(4))
    expect(fx.fake.prompts[3]!.text).toContain(
      `the turn (round 1) you asked the Claude Code session ${childId} for has ended.`,
    )
    expect(fx.fake.prompts[3]!.text).not.toContain('not idle')
    fx.fake.prompts[3]!.done.resolve({ stopReason: 'end_turn' })
    await flushMicrotasks()

    // Resolving the child prompt later with no new output must NOT duplicate.
    childPrompt.done.resolve({ stopReason: 'end_turn' })
    await vi.advanceTimersByTimeAsync(100)
    await flushMicrotasks()
    expect(fx.fake.prompts).toHaveLength(4)
  })

  it('reports again after a spontaneous wakeup that produces new output, but not without output', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const fx = setup({ steering: true })
    const { parentId, childId, childPrompt, childTarget } = await createParentAndChild(fx)

    emitAgentReply(childTarget, 'a-1', 'Initial reply.')
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: true }],
    })
    await vi.advanceTimersByTimeAsync(30_000)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(3))
    fx.fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(async () =>
      expect((await fx.sessions.open(parentId)).session.status).toBe('ready'),
    )

    // Leaving waitingBackground spontaneously with NO new output does NOT re-enable reporting.
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: false }],
    })
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: true }],
    })
    await vi.advanceTimersByTimeAsync(30_000)
    await flushMicrotasks()
    expect(fx.fake.prompts).toHaveLength(3)

    // Leaving waitingBackground spontaneously WITH new output reports the new completion.
    childTarget.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: false }],
    })
    emitAgentReply(childTarget, 'a-2', 'Updated final summary.')
    childPrompt.done.resolve({ stopReason: 'end_turn' })
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(100)
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(4))
    expect(fx.fake.prompts[3]!.text).toContain(`session ${childId} for has ended.`)
  })

  it('releases oweReport before calling childWorkSettled when a child report to a routine is dropped (#13216)', async () => {
    const settledChecks: Array<{ sessionId: string; openChildren: boolean }> = []
    const ref: { sessions?: SessionManager } = {}
    const fx = setup({
      reportsLimit: 0,
      routine: {
        current: {
          sessionCreated() {},
          turnStarted() {},
          waiting() {},
          turnEnded() {},
          sessionGone() {},
          childWorkSettled(sessionId: string) {
            settledChecks.push({
              sessionId,
              openChildren: ref.sessions!.hasOpenRoutineChildSessions(sessionId),
            })
          },
        } as never,
      },
    })
    ref.sessions = fx.sessions
    await fx.sessions.load()

    const routine = await fx.sessions.createRun({
      agentId: 'claude-code',
      projectPath: '/repo',
      options: {},
      prompt: 'Coordinate child work',
      title: 'Waiting Routine',
      routine: { routineId: 'r-1', runId: 'run-1', trigger: 'manual', scheduledFor: null },
      scope: { level: 'commands', web: false },
      mode: null,
      allowSubsessions: true,
    })
    // Finish Turn 1 of the routine so it sits idle waiting for its child report.
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(1))
    fx.fake.prompts[0]!.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(async () =>
      expect((await fx.sessions.open(routine.id)).session.status).toBe('ready'),
    )

    // 1. First child finishes and hits reportsLimit (0) inside putReport -> dropped.
    const child1Id = await fx.sessions.startFromTool(routine.id, {
      agentId: 'claude-code',
      projectPath: '/repo',
      title: 'Child 1',
      prompt: 'Child 1 work',
      options: {},
      report: true,
    })
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(2))
    fx.fake.prompts[1]!.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(settledChecks).toHaveLength(1))
    expect(settledChecks[0]).toEqual({ sessionId: routine.id, openChildren: false })
    expect(fx.sessions.hasOpenRoutineChildSessions(routine.id)).toBe(false)

    // 2. Second child finishes while reports are already PAUSED (synchronous pausedBefore() drop).
    const child2Id = await fx.sessions.startFromTool(routine.id, {
      agentId: 'claude-code',
      projectPath: '/repo',
      title: 'Child 2',
      prompt: 'Child 2 work',
      options: {},
      report: true,
    })
    await vi.waitFor(() => expect(fx.fake.prompts).toHaveLength(3))
    fx.fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(settledChecks).toHaveLength(2))
    expect(settledChecks[1]).toEqual({ sessionId: routine.id, openChildren: false })
    expect(fx.sessions.hasOpenRoutineChildSessions(routine.id)).toBe(false)
    expect(child1Id).not.toBe(child2Id)
  })
})
