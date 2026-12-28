import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  agent,
  methods,
  type AgentContext,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type AgentId,
  type ConfigOption,
  type PatchBatch,
  type StopReason,
  type ThreadState,
} from '@shared/thread'
import { AcpConnection, inProcessTransport } from '../acp/connection'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptBlock, PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { newTurnScope } from '../session-updates'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { SessionEvents } from './deps'
import { StreamedText } from './streamed-text'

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
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim()
}

const tempDirs: string[] = []
const managers: SessionManager[] = []

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createSteerFlushHarness(options?: {
  steerOutcome?: 'injected' | 'promptRequired'
  onSteer?: (target: SessionTarget, acpSessionId: string) => void
  streamFlushMs?: number
  flushMs?: number
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-steer-flush-'))
  tempDirs.push(dir)
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  let seq = 0
  let clock = 10_000
  const targets = new Map<string, SessionTarget>()
  const prompts: { acpSessionId: string; text: string; done: Deferred<PromptResult> }[] = []
  const steers: { acpSessionId: string; text: string }[] = []
  const cancels: string[] = []
  const batches: PatchBatch[] = []
  const summaries: SessionSummary[] = []

  const makeConfig = (): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [{ value: 'default', name: 'Default' }],
    },
  ]

  const connection: Partial<AgentConnection> = {
    isClosed: false,
    newSession: async () => ({ sessionId: `acp-${++seq}`, config: makeConfig() }),
    resumeSession: async (acpSessionId) => ({ sessionId: acpSessionId, config: makeConfig() }),
    setConfigOption: async () => makeConfig(),
    prompt: async (acpSessionId, blocks: readonly PromptBlock[]) => {
      const done = deferred<PromptResult>()
      prompts.push({ acpSessionId, text: blocksText(blocks), done })
      return done.promise
    },
    steer: async (acpSessionId, blocks: readonly PromptBlock[]) => {
      steers.push({ acpSessionId, text: blocksText(blocks) })
      const target = targets.get(acpSessionId)
      if (target) options?.onSteer?.(target, acpSessionId)
      return options?.steerOutcome ?? 'injected'
    },
    cancel: async (acpSessionId) => {
      cancels.push(acpSessionId)
      const active = prompts.findLast((item) => item.acpSessionId === acpSessionId)
      active?.done.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
    },
    register: (acpId, target) => {
      targets.set(acpId, target)
    },
    unregister: (acpId) => {
      targets.delete(acpId)
    },
    reopen: () => {},
    closeSession: async () => {},
  }

  const runtime = {
    init: {
      capabilities: {
        steering: true,
        resumeSession: true,
        closeSession: true,
        prompt: { image: false, audio: false, embeddedContext: false },
      },
    },
    connection,
  }

  const events = new Proxy(
    {
      patches: (batch: PatchBatch) => {
        batches.push(batch)
      },
      summary: (summary: SessionSummary) => {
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

  const sessions = new SessionManager({
    platform: 'darwin',
    now: () => clock,
    timings: {
      flushMs: options?.flushMs ?? 50,
      streamFlushMs: options?.streamFlushMs ?? 250,
    },
    agents: {
      has: (id: AgentId) => id === 'antigravity',
      name: () => 'Google Antigravity',
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({
        capabilities: {
          steering: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        signIn: 'signed-in',
      }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      find: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false, create: async () => dir } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events,
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)
  await sessions.load()

  return {
    sessions,
    repoDir,
    targets,
    prompts,
    steers,
    cancels,
    batches,
    summaries,
    advance(ms: number) {
      clock += ms
    },
  }
}

describe('mid-turn steer streaming text flush (#13477)', () => {
  it('flushes buffered streaming text and freezes open agent/thought entries before emitting the steered user entry', async () => {
    let emittedTail = false
    const h = await createSteerFlushHarness({
      onSteer: (target) => {
        if (emittedTail) return
        emittedTail = true
        // Simulate a tail chunk of the interrupted reply arriving during connection.steer().
        target.apply({
          patches: [{ op: 'entry.appendText', id: 'a:1', text: ' and tail.' }],
          effects: [],
        })
      },
    })

    const created = await h.sessions.create(
      {
        agentId: 'antigravity',
        projectPath: h.repoDir,
        prompt: [{ type: 'text', text: 'Explain the pipeline' }],
      },
      'win-1',
    )
    await h.sessions.open(created.id)
    h.sessions.watch(created.id, 'win-1')
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))

    const acpId = h.prompts[0]!.acpSessionId
    const target = h.targets.get(acpId)!

    const queued = await h.sessions.queue(
      created.id,
      [{ type: 'text', text: 'Actually focus on auth' }],
      'win-1',
    )
    expect(queued.itemId).not.toBeNull()
    h.batches.length = 0

    // Emit a streaming thought and partial assistant reply while streamFlushMs holds them buffered.
    const ctx = target.context()
    ctx.scope.thoughts.set('t:1', 10_000)
    ctx.scope.thoughtStarts.set('t:1', 10_000)
    target.apply({
      patches: [
        {
          op: 'entry.add',
          entry: { kind: 'thought', id: 't:1', markdown: 'Thinking...', streaming: true },
        },
        {
          op: 'entry.add',
          entry: {
            kind: 'agent',
            id: 'a:1',
            markdown: 'Partial reply',
            attachments: [],
            streaming: true,
            at: 10_050,
          },
        },
        { op: 'entry.appendText', id: 'a:1', text: ' before steer' },
      ],
      effects: [],
    })
    h.advance(300)

    await h.sessions.steer(created.id, queued.itemId!)

    // Watchers must receive the committed pre-steer text and streaming:false freeze BEFORE the steered user entry.
    const flatPatches = h.batches.flatMap((batch) => batch.patches)
    const preAgentAddIdx = flatPatches.findIndex(
      (patch) => patch.op === 'entry.add' && patch.entry.id === 'a:1',
    )
    const tailAppendIdx = flatPatches.findIndex(
      (patch) =>
        patch.op === 'entry.appendText' && patch.id === 'a:1' && patch.text === ' and tail.',
    )
    const freezeAgentIdx = flatPatches.findIndex(
      (patch) =>
        patch.op === 'entry.update' &&
        patch.id === 'a:1' &&
        'streaming' in patch.changes &&
        patch.changes.streaming === false,
    )
    const steeredAddIdx = flatPatches.findIndex(
      (patch) => patch.op === 'entry.add' && patch.entry.kind === 'user' && patch.entry.steered,
    )
    expect(preAgentAddIdx).toBeGreaterThanOrEqual(0)
    expect(tailAppendIdx).toBeGreaterThan(preAgentAddIdx)
    expect(freezeAgentIdx).toBeGreaterThan(tailAppendIdx)
    expect(steeredAddIdx).toBeGreaterThan(freezeAgentIdx)

    // Pre-steer entries are frozen with full buffered text and thought duration preserved.
    const snap = await h.sessions.open(created.id)
    const preThought = snap.entries.find((entry) => entry.id === 't:1')
    const preAgent = snap.entries.find((entry) => entry.id === 'a:1')
    const steeredEntry = snap.entries.find((entry) => entry.kind === 'user' && entry.steered)
    expect(preThought).toMatchObject({ kind: 'thought', streaming: false, durationMs: 300 })
    expect(preAgent).toMatchObject({
      kind: 'agent',
      markdown: 'Partial reply before steer and tail.',
      streaming: false,
    })
    expect(steeredEntry).toBeDefined()
    expect(snap.entries.indexOf(preAgent!)).toBeLessThan(snap.entries.indexOf(steeredEntry!))

    // Post-steer assistant chunks land after the steered user entry without mutating pre-steer text.
    target.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'agent',
            id: 'a:2',
            markdown: 'Focused on auth.',
            attachments: [],
            streaming: true,
            at: 10_400,
          },
        },
      ],
      effects: [],
    })
    h.prompts[0]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    const finalSnap = await h.sessions.open(created.id)
    const agentTexts = finalSnap.entries
      .filter((entry) => entry.kind === 'agent')
      .map((entry) => ({ id: entry.id, markdown: entry.markdown, streaming: entry.streaming }))
    expect(agentTexts).toEqual([
      { id: 'a:1', markdown: 'Partial reply before steer and tail.', streaming: false },
      { id: 'a:2', markdown: 'Focused on auth.', streaming: false },
    ])
  })

  it('keeps Bot workPending true across promptRequired fallback cancel until the follow-up turn starts', async () => {
    const h = await createSteerFlushHarness({ steerOutcome: 'promptRequired' })
    const created = await h.sessions.create(
      {
        agentId: 'antigravity',
        projectPath: h.repoDir,
        bot: { botId: 'bot-1', botName: 'Dev', botHandle: 'dev', role: 'main' },
        prompt: [{ type: 'text', text: 'First channel ask' }],
      },
      'win-1',
    )
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))

    h.summaries.length = 0
    const queued = await h.sessions.queue(
      created.id,
      [{ type: 'text', text: 'Steered follow-up' }],
      'win-1',
    )
    expect(queued.itemId).not.toBeNull()
    await h.sessions.steer(created.id, queued.itemId!)

    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    expect(h.cancels).toHaveLength(1)

    // The intermediate cancelled ready summary emitted during sendNext handoff must report workPending: true
    // so BotManager does not prematurely treat the handoff cancel as a finished cancelled turn.
    const intermediateCancelled = h.summaries.filter(
      (summary) => summary.status === 'ready' && summary.lastTurn?.reason === 'cancelled',
    )
    expect(intermediateCancelled.length).toBeGreaterThan(0)
    for (const summary of intermediateCancelled) {
      expect(summary.workPending).toBe(true)
    }

    // Once the follow-up turn finishes normally, workPending settles cleanly and lastTurn is end_turn.
    h.prompts[1]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    const finalSummary = h.sessions.summary(created.id)
    expect(finalSummary.lastTurn?.reason).toBe('end_turn')
    expect(finalSummary.workPending).toBeUndefined()
  })

  it('drops an orphan trailing high surrogate when a streaming entry freezes on steer', () => {
    const streamed = new StreamedText()
    const key = {}
    const highSurrogate = '\uD83D'
    const first = streamed.whole(key, {
      op: 'entry.add',
      entry: {
        kind: 'agent',
        id: 'a:1',
        markdown: `Hello${highSurrogate}`,
        attachments: [],
        streaming: true,
      },
    })
    expect(first.op === 'entry.add' && first.entry.kind === 'agent' && first.entry.markdown).toBe(
      'Hello',
    )
    // Freezing the entry clears the orphaned half-surrogate so later updates cannot prepend it.
    streamed.whole(key, { op: 'entry.update', id: 'a:1', changes: { streaming: false } })
    const later = streamed.whole(key, { op: 'entry.appendText', id: 'a:1', text: '!' })
    expect(later).toEqual({ op: 'entry.appendText', id: 'a:1', text: '!' })
  })

  it('flushes Antigravity stripper-buffered text emitted mid-steer before AcpConnection.steer resolves', async () => {
    const prompts: string[] = []
    let running: ((reason: StopReason) => void) | null = null
    const endRunning = (reason: StopReason): void => {
      running?.(reason)
      running = null
    }
    let client: AgentContext | null = null

    const app = agent({ name: 'agy-steer-flush' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.15' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: 's-1' }))
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const [block] = ctx.params.prompt
        prompts.push(block?.type === 'text' ? block.text : '')
        client = ctx.client
        if (running) {
          // Emit text held by AgySystemMessageStripper ("User") and AgySuggestionStripper (trailing space)
          // right before settling the first prompt during chain.steer().
          await client.notify(methods.client.session.update, {
            sessionId: 's-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'User' },
            } as SessionUpdate,
          })
          running('end_turn')
        }
        const stopReason = await new Promise<StopReason>((resolve) => {
          running = resolve
        })
        return { stopReason, usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })
    try {
      await connection.initialize('1.0.0')
      const { sessionId } = await connection.newSession('/repo')

      let state: ThreadState = threadFromSnapshot({
        seq: 0,
        session: {
          id: 'local-1',
          agentId: 'antigravity',
          projectPath: '/repo',
          title: null,
          origin: 'user',
          status: 'running',
          commands: [],
          config: [],
          turnStartedAt: 1,
          queue: [],
          queuePaused: false,
          error: null,
          usage: null,
        } as never,
        entries: [],
      })
      const scope = newTurnScope()
      let counter = 0
      const target: SessionTarget = {
        context: () => ({
          thread: state,
          replaying: false,
          cancelling: false,
          now: 1,
          nextId: () => `e:${++counter}`,
          scope,
          projectPath: '/repo',
          agentId: 'antigravity',
          sessionIdFor: () => null,
        }),
        apply: (out) => {
          state = applyPatches(state, out.patches)
        },
        requestPermission: async () => 'cancelled',
        send: () => {},
        startMode: () => null,
      }
      connection.register(sessionId, target)

      const turn = connection.prompt(sessionId, [{ type: 'text', text: 'first' }])
      await vi.waitFor(() => expect(prompts).toEqual(['first']))

      // Send an initial chunk whose trailing space is held by AgySuggestionStripper.
      await client!.notify(methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Checking ' },
        } as SessionUpdate,
      })

      await expect(connection.steer(sessionId, [{ type: 'text', text: 'second' }])).resolves.toBe(
        'injected',
      )

      // Both the pre-steer buffered space and the mid-steer "User" chunk held by the system-message
      // stripper must already be committed into the thread before steer() resolves.
      const committed = threadEntries(state)
        .filter((entry) => entry.kind === 'agent')
        .map((entry) => entry.markdown)
      expect(committed).toEqual(['Checking User'])

      endRunning('end_turn')
      await turn
    } finally {
      connection.close()
    }
  })
})
