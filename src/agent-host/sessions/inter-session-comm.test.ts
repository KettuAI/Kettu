import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StopReason, ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptBlock, PromptOptions, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { Projects } from '../projects'
import { combineReportTexts } from '../session-tools'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { ScratchFolders } from '../scratch'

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

function createFakeConnection(steering: boolean) {
  let seq = 0
  const targets = new Map<string, SessionTarget>()
  const prompts: {
    acpSessionId: string
    text: string
    interSession: boolean | undefined
    done: Deferred<{ stopReason: StopReason }>
  }[] = []
  const steers: { acpSessionId: string; text: string; interSession: boolean | undefined }[] = []
  const cancels: string[] = []
  let steerOutcome: 'injected' | 'promptRequired' = 'injected'

  const connection = {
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
            value: 'read-only',
            options: [{ value: 'read-only', name: 'Read-only' }],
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
            value: 'read-only',
            options: [{ value: 'read-only', name: 'Read-only' }],
          },
        ],
      }
    },
    prompt(
      acpSessionId: string,
      blocks: readonly PromptBlock[],
      _sent?: (ref: string) => void,
      options?: PromptOptions,
    ) {
      const done = deferred<{ stopReason: StopReason }>()
      prompts.push({
        acpSessionId,
        text: blocksText(blocks),
        interSession: options?.interSession,
        done,
      })
      return done.promise
    },
    async steer(acpSessionId: string, blocks: readonly PromptBlock[], options?: PromptOptions) {
      steers.push({
        acpSessionId,
        text: blocksText(blocks),
        interSession: options?.interSession,
      })
      return steerOutcome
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
    setSteerOutcome(outcome: 'injected' | 'promptRequired') {
      steerOutcome = outcome
    },
    capabilities: { steering, listSessions: false, loadSession: false, resumeSession: true },
  }
}

let dir = ''
const managers: SessionManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-inter-session-comm-'))
})

afterEach(async () => {
  for (const mgr of managers.splice(0)) mgr.shutdown()
  await rm(dir, { recursive: true, force: true })
})

function setup(
  steering: boolean,
  limits: { working: number | null; reports: number | null; unarchived: number | null } = {
    working: null,
    reports: null,
    unarchived: null,
  },
) {
  const startedSessions = { ...limits }
  const fake = createFakeConnection(steering)
  const runtime = {
    agentId: 'codex' as const,
    kettu: false,
    init: { capabilities: fake.capabilities },
    connection: fake.connection,
  }
  const agents = {
    has: () => true,
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'Codex',
    runningConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_agentId: string, config: unknown[]) => config,
    status: () => ({ capabilities: fake.capabilities, limits: [] }),
    whileOpening: (_agentId: string, start: Promise<unknown>) => start,
    runtime: () => runtime,
    ensureReady: async () => runtime,
    signedIn: () => {},
    offersFullAccess: () => true,
    hasContext: () => false,
    refreshLimits: async () => {},
  } as unknown as AgentManager

  const sessions = new SessionManager({
    platform: 'darwin',
    agents,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => false,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () =>
      ({
        startModes: {},
        startedSessions,
      }) as never,
  })
  managers.push(sessions)
  return { sessions, fake, startedSessions }
}

const isReport = (entry: ThreadEntry) => entry.kind === 'user' && entry.from?.ended !== undefined

describe('combineReportTexts', () => {
  it('keeps a single report text unchanged and numbers multiple coalesced reports', () => {
    expect(combineReportTexts(['Only one'])).toBe('Only one')
    const combined = combineReportTexts(['Report A', 'Report B'])
    expect(combined).toContain('2 sessions you started have finished')
    expect(combined).toContain('1. Report A')
    expect(combined).toContain('2. Report B')
  })
})

describe('independent inter-session communication channel', () => {
  it('steers coalesced child completion reports directly into an actively running steering caller without touching the user queue', async () => {
    const { sessions, fake } = setup(true)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(caller.id, [{ type: 'text', text: 'Coordinate three workers' }])
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))
    const callerPrompt = fake.prompts[0]!

    // Start 3 child sessions while caller is actively running (waitingBackground = false).
    const c1 = await sessions.startFromTool(caller.id, {
      prompt: 'Work 1',
      options: {},
      report: true,
    })
    const c2 = await sessions.startFromTool(caller.id, {
      prompt: 'Work 2',
      options: {},
      report: true,
    })
    const c3 = await sessions.startFromTool(caller.id, {
      prompt: 'Work 3',
      options: {},
      report: true,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(4))

    // All 3 children finish together.
    fake.prompts[1]!.done.resolve({ stopReason: 'end_turn' })
    fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })
    fake.prompts[3]!.done.resolve({ stopReason: 'end_turn' })

    // Coalesced into a single live steer into the caller's running turn.
    await vi.waitFor(() => expect(fake.steers).toHaveLength(1))
    expect(fake.prompts[0]!.interSession).toBeUndefined()
    expect(fake.prompts[1]!.interSession).toBeUndefined()
    expect(fake.steers[0]!.acpSessionId).toBe(callerPrompt.acpSessionId)
    expect(fake.steers[0]!.interSession).toBe(true)
    expect(fake.steers[0]!.text).toContain('3 sessions you started have finished')
    expect(fake.steers[0]!.text).toContain(c1)
    expect(fake.steers[0]!.text).toContain(c2)
    expect(fake.steers[0]!.text).toContain(c3)

    const snap = await sessions.open(caller.id)
    expect(snap.session.queue).toEqual([])
    const reports = snap.entries.filter(isReport)
    expect(reports).toHaveLength(3)
    expect(reports.every((entry) => entry.kind === 'user' && entry.steered === true)).toBe(true)
    expect(sessions.pendingInterSessionOf(caller.id)).toEqual([])

    callerPrompt.done.resolve({ stopReason: 'end_turn' })
  })

  it('never steers over or skips a pending blocking question, and delivers immediately once answered', async () => {
    const { sessions, fake } = setup(true)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(caller.id, [{ type: 'text', text: 'Ask user then run child' }])
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))
    const callerAcpId = fake.prompts[0]!.acpSessionId
    const callerTarget = fake.targets.get(callerAcpId)!

    // Raise a blocking user question on the caller turn.
    let answered = false
    const questionPromise = callerTarget
      .requestPermission(
        {
          toolCallId: 'q-1',
          toolEntryId: 'tool-q-1',
          output: {
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'tool',
                  id: 'tool-q-1',
                  title: 'Need confirmation',
                  toolKind: 'other',
                  status: 'in_progress',
                  content: [],
                  locations: [],
                  permission: null,
                  permissionResult: null,
                },
              },
            ],
            effects: [],
          },
          options: [{ id: 'opt-1', name: 'Proceed', kind: 'allow_once' }],
          questions: [
            {
              header: 'Confirm',
              question: 'Continue?',
              multiSelect: false,
              allowsText: false,
              secret: false,
              options: [{ label: 'Yes', description: 'Continue' }],
            },
          ],
        },
        new AbortController().signal,
      )
      .then((res) => {
        answered = true
        return res
      })

    const childId = await sessions.startFromTool(caller.id, {
      prompt: 'Finish while caller asks user',
      options: {},
      report: true,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(2))
    fake.prompts[1]!.done.resolve({ stopReason: 'end_turn' })

    await vi.waitFor(() => expect(sessions.pendingInterSessionOf(caller.id)).toHaveLength(1))
    // Give the coalescing window time to fire and verify it does NOT steer or skip the question.
    await new Promise((resolve) => setTimeout(resolve, 140))
    expect(fake.steers).toHaveLength(0)
    expect(answered).toBe(false)
    expect((await sessions.open(caller.id)).session.queue).toEqual([])

    // Answer the question: the pending report should steer into the resumed turn immediately.
    const snap = await sessions.open(caller.id)
    const toolEntry = snap.entries.find(
      (entry) => entry.kind === 'tool' && entry.permission !== null,
    )
    expect(toolEntry?.kind).toBe('tool')
    const requestId = toolEntry?.kind === 'tool' ? toolEntry.permission!.requestId : ''
    sessions.respond(caller.id, requestId, { answers: [{ question: 0, choices: [0] }] })
    await questionPromise

    await vi.waitFor(() => expect(fake.steers).toHaveLength(1))
    expect(fake.steers[0]!.text).toContain(childId)
    expect(sessions.pendingInterSessionOf(caller.id)).toEqual([])
    fake.prompts[0]!.done.resolve({ stopReason: 'end_turn' })
  })

  it('defers steering during active context compaction and delivers immediately once compaction completes', async () => {
    const { sessions, fake } = setup(true)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(caller.id, [{ type: 'text', text: 'Run turn with compaction' }])
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))
    const callerTarget = fake.targets.get(fake.prompts[0]!.acpSessionId)!

    // Mark an active context compaction entry on the running caller turn.
    callerTarget.apply({
      patches: [
        {
          op: 'entry.add',
          entry: { kind: 'compaction', id: 'cmp-1', status: 'in_progress', summary: '' },
        },
      ],
      effects: [],
    })

    const childId = await sessions.startFromTool(caller.id, {
      prompt: 'Finish during caller compaction',
      options: {},
      report: true,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(2))
    fake.prompts[1]!.done.resolve({ stopReason: 'end_turn' })

    await vi.waitFor(() => expect(sessions.pendingInterSessionOf(caller.id)).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 140))
    expect(fake.steers).toHaveLength(0)

    // Completing compaction should wake and steer the deferred report right away.
    callerTarget.apply({
      patches: [
        {
          op: 'entry.update',
          id: 'cmp-1',
          changes: { status: 'completed', summary: 'Compacted' },
        },
      ],
      effects: [],
    })

    await vi.waitFor(() => expect(fake.steers).toHaveLength(1))
    expect(fake.steers[0]!.text).toContain(childId)
    expect(sessions.pendingInterSessionOf(caller.id)).toEqual([])
    fake.prompts[0]!.done.resolve({ stopReason: 'end_turn' })
  })

  it('steers caller sendFromTool messages directly into a running child without polluting user queue or blocking on queuePaused, and still reports back', async () => {
    const { sessions, fake } = setup(true)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    const childId = await sessions.startFromTool(caller.id, {
      prompt: 'Initial silent task',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))

    // Put a user-queued message on the child session and cancel to pause its user queue.
    await sessions.queue(childId, [{ type: 'text', text: 'User draft in child' }])
    await sessions.cancel(childId)
    await vi.waitFor(async () => {
      const paused = await sessions.open(childId)
      expect(paused.session.queuePaused).toBe(true)
      expect(paused.session.queue).toHaveLength(1)
    })

    // Caller starts a second turn on the child despite queuePaused === true.
    const started = await sessions.sendFromTool(
      childId,
      'Start phase 2 silently',
      { sessionId: caller.id, title: 'Caller', report: false },
      false,
    )
    expect(started).toEqual({ delivered: 'sent' })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(2))
    const phase2Prompt = fake.prompts[1]!
    expect(phase2Prompt.interSession).toBe(true)

    // Caller sends an ordinary follow-up (`now: false`, `report` omitted => true) while child runs.
    const delivery = await sessions.sendFromTool(
      childId,
      'Check edge case B and report back',
      { sessionId: caller.id, title: 'Caller' },
      false,
    )
    expect(delivery).toEqual({ delivered: 'steered' })
    expect(fake.steers).toHaveLength(1)
    expect(fake.steers[0]!.acpSessionId).toBe(phase2Prompt.acpSessionId)
    expect(fake.steers[0]!.interSession).toBe(true)
    expect(fake.steers[0]!.text).toContain('Check edge case B')

    // User queue on child remains untouched and paused.
    const midSnap = await sessions.open(childId)
    expect(midSnap.session.queuePaused).toBe(true)
    expect(midSnap.session.queue).toHaveLength(1)

    // Finishing the child turn reports back to the caller (because the steered message asked for a
    // report) without draining the child's paused user queue.
    phase2Prompt.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(3))
    expect(fake.prompts[2]!.interSession).toBe(true)
    expect(fake.prompts[2]!.text).toContain(childId)
    const afterSnap = await sessions.open(childId)
    expect(afterSnap.session.queuePaused).toBe(true)
    expect(afterSnap.session.queue).toHaveLength(1)
    fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })
  })

  it('retains reports if steer returns promptRequired without polling, and delivers them on turn end', async () => {
    const { sessions, fake } = setup(true)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(caller.id, [{ type: 'text', text: 'Run turn' }])
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))
    const callerPrompt = fake.prompts[0]!

    fake.setSteerOutcome('promptRequired')
    const childId = await sessions.startFromTool(caller.id, {
      prompt: 'Quick child',
      options: {},
      report: true,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(2))
    fake.prompts[1]!.done.resolve({ stopReason: 'end_turn' })

    // Steer is attempted once and rejected with promptRequired; report stays in pendingInterSession
    // without tight retry loops while the turn keeps running.
    await vi.waitFor(() => expect(fake.steers).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 160))
    expect(fake.steers).toHaveLength(1)
    expect(sessions.pendingInterSessionOf(caller.id)).toHaveLength(1)
    expect((await sessions.open(caller.id)).session.queue).toEqual([])

    // When the caller's turn ends, the retained report starts the next turn automatically.
    callerPrompt.done.resolve({ stopReason: 'end_turn' })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(3))
    expect(fake.prompts[2]!.text).toContain(childId)
    expect(sessions.pendingInterSessionOf(caller.id)).toEqual([])
    fake.prompts[2]!.done.resolve({ stopReason: 'end_turn' })
  })

  it('for non-steering agents, buffers sendFromTool outside user queue and lets now:true interrupt ahead of user queue', async () => {
    const { sessions, fake } = setup(false)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    const childId = await sessions.startFromTool(caller.id, {
      prompt: 'Long non-steering turn',
      options: {},
      report: false,
    })
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))

    // User queues a message on child while running.
    await sessions.queue(childId, [{ type: 'text', text: 'User queued message' }])
    expect((await sessions.open(childId)).session.queue).toHaveLength(1)

    // Urgent caller message with now: true interrupts and goes before the user's queued message.
    const delivery = await sessions.sendFromTool(
      childId,
      'Urgent course correction',
      { sessionId: caller.id, title: 'Caller' },
      true,
    )
    expect(delivery).toEqual({ delivered: 'interrupted' })
    expect(fake.cancels).toHaveLength(1)
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(2))
    expect(fake.prompts[1]!.interSession).toBe(true)
    expect(fake.prompts[1]!.text).toBe('Urgent course correction')
    // User's queued message stays safely in session.queue without being lost or overwritten.
    expect((await sessions.open(childId)).session.queue).toHaveLength(1)
    fake.prompts[1]!.done.resolve({ stopReason: 'end_turn' })
  })

  it('never marks human user prompts or user steers as interSession', async () => {
    const { sessions, fake } = setup(true)
    await sessions.load()

    const session = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(session.id, [{ type: 'text', text: 'First human turn' }])
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))
    expect(fake.prompts[0]!.interSession).toBeUndefined()

    // Simulate waiting on background work so human follow-up auto-steers.
    const target = fake.targets.get(fake.prompts[0]!.acpSessionId)!
    target.apply({
      patches: [],
      effects: [{ kind: 'waitingBackground', waiting: true }],
    })
    await sessions.queue(session.id, [{ type: 'text', text: 'Human auto-steer' }])
    await vi.waitFor(() => expect(fake.steers).toHaveLength(1))
    expect(fake.steers[0]!.interSession).toBeUndefined()

    // Explicit human queued steer ("Send now") also stays unmarked.
    const { itemId } = await sessions.queue(session.id, [{ type: 'text', text: 'Human send-now' }])
    expect(itemId).toBeTruthy()
    await sessions.steer(session.id, itemId!)
    await vi.waitFor(() => expect(fake.steers).toHaveLength(2))
    expect(fake.steers[1]!.interSession).toBeUndefined()

    fake.prompts[0]!.done.resolve({ stopReason: 'end_turn' })
  })

  it('delivers unlimited completion reports by default, pauses when a finite cap is configured, and resumes when cleared', async () => {
    const { sessions, fake, startedSessions } = setup(false)
    await sessions.load()

    const caller = await sessions.create({ agentId: 'codex', projectPath: '/repo' })
    await sessions.prompt(caller.id, [{ type: 'text', text: 'Coordinate many reports' }])
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(1))
    fake.prompts[0]!.done.resolve({ stopReason: 'end_turn' })

    // Default reports: null delivers > 10 consecutive reports without pausing.
    for (let i = 1; i <= 12; i++) {
      const ok = await sessions.deliverBotReport(caller.id, `Report ${i}`, {
        sessionId: `child-${i}`,
        title: `Child ${i}`,
        ended: { agent: 'Codex', stopReason: 'end_turn', completedAt: i },
      })
      expect(ok).toBe(true)
      await vi.waitFor(() => expect(fake.prompts).toHaveLength(1 + i))
      fake.prompts[i]!.done.resolve({ stopReason: 'end_turn' })
    }
    const openDefault = await sessions.open(caller.id)
    expect(
      openDefault.entries.filter((e) => e.kind === 'notice' && e.cause === 'reports_paused'),
    ).toHaveLength(0)

    // Configuring an explicit finite cap pauses the next report with one notice and drops later ones.
    startedSessions.reports = 12
    const pausedFirst = await sessions.deliverBotReport(caller.id, 'Report 13', {
      sessionId: 'child-13',
      title: 'Child 13',
      ended: { agent: 'Codex', stopReason: 'end_turn', completedAt: 13 },
    })
    expect(pausedFirst).toBe(false)
    const pausedSecond = await sessions.deliverBotReport(caller.id, 'Report 14', {
      sessionId: 'child-14',
      title: 'Child 14',
      ended: { agent: 'Codex', stopReason: 'end_turn', completedAt: 14 },
    })
    expect(pausedSecond).toBe(false)
    const openPaused = await sessions.open(caller.id)
    expect(
      openPaused.entries.filter((e) => e.kind === 'notice' && e.cause === 'reports_paused'),
    ).toHaveLength(1)

    // Clearing the cap back to null lifts the pause immediately so subsequent reports flow again.
    startedSessions.reports = null
    const resumed = await sessions.deliverBotReport(caller.id, 'Report 15', {
      sessionId: 'child-15',
      title: 'Child 15',
      ended: { agent: 'Codex', stopReason: 'end_turn', completedAt: 15 },
    })
    expect(resumed).toBe(true)
    await vi.waitFor(() => expect(fake.prompts).toHaveLength(14))
    fake.prompts[13]!.done.resolve({ stopReason: 'end_turn' })
  })
})
