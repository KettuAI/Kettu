import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentId, PatchBatch, SideChatView, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { SideAnswer, SideAnswerEvents, SideQuestion, SideTurnSteerHandle } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'

interface DeferredSideCall {
  sessionId: string
  ask: SideQuestion
  events: SideAnswerEvents
  signal: AbortSignal
  resolve: (answer: SideAnswer) => void
  reject: (error: unknown) => void
}

async function until(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('SessionManager side-chat queue and steer', () => {
  let tmpDir: string
  let projectDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-side-queue-'))
    projectDir = path.join(tmpDir, 'project')
    await mkdir(projectDir, { recursive: true })
  })

  afterEach(async () => {
    for (const manager of managers.splice(0)) {
      manager.shutdown()
      await manager.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  function createHarness(agentId: AgentId = 'codex') {
    const calls: DeferredSideCall[] = []
    let latestSide: SideChatView | undefined
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      hiddenSessions: true,
      unpromptedSessions: true,
      register: () => {},
      unregister: () => {},
      newSession: async () => ({ sessionId: `acp-${agentId}`, config: [], commands: [] }),
      loadSession: async () => ({ config: [], commands: [] }),
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
      cancel: async () => {},
      closeSession: async () => {},
      sideQuestion: (
        acpSessionId: string,
        ask: SideQuestion,
        events: SideAnswerEvents,
        signal: AbortSignal,
      ) =>
        new Promise<SideAnswer>((resolve, reject) => {
          calls.push({ sessionId: acpSessionId, ask, events, signal, resolve, reject })
          signal.addEventListener(
            'abort',
            () => reject(signal.reason ?? new Error('Side question aborted')),
            { once: true },
          )
        }),
    }
    const runtime = {
      agentId,
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          forkSession: false,
          steering: agentId === 'codex',
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const events = new Proxy({} as SessionEvents, {
      get: (_target, name) => {
        if (name === 'patches') {
          return (batch: PatchBatch) => {
            for (const patch of batch.patches) {
              if (patch.op === 'session.update' && patch.changes.sideChat !== undefined) {
                latestSide = patch.changes.sideChat
              }
            }
          }
        }
        return () => {}
      },
    })
    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: (id: AgentId) => id === agentId,
        ids: () => [agentId],
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_id: AgentId, config: unknown[]) => config,
        status: () => ({
          state: 'ready',
          registered: true,
          capabilities: runtime.init.capabilities,
          limits: [],
        }),
        whileOpening: (_id: AgentId, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => (agentId === 'codex' ? 'Codex' : 'Claude Code'),
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [],
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(tmpDir, () => {}),
      returned: returnedFile(tmpDir, () => {}),
      portOpen: () => true,
      threads: null,
      git: () => null,
      settings: () => ({ startModes: {} }) as never,
      events,
      diagnostics: new Diagnostics(),
      reportsDir: path.join(tmpDir, 'reports'),
      now: () => 10_000,
    })
    managers.push(sessions)
    return {
      sessions,
      calls,
      side: async (sessionId: string) => (await sessions.snapshot(sessionId)).session.sideChat,
      patchedSide: () => latestSide,
    }
  }

  it('queues side questions while answering and drains them sequentially with prior history', async () => {
    const h = createHarness('codex')
    const created = await h.sessions.create({ agentId: 'codex', projectPath: projectDir })
    await h.sessions.watch(created.id, 'p1')

    const r1 = await h.sessions.sideAsk(created.id, 'First question', null, null)
    expect(r1).toEqual({ outcome: 'started' })
    await until(() => h.calls.length === 1)

    const r2 = await h.sessions.sideAsk(created.id, 'Second question', 'quoted line', null)
    const r3 = await h.sessions.sideAsk(created.id, 'Third question', null, null)
    expect(r2.outcome).toBe('queued')
    expect(r2.itemId).toBeTruthy()
    expect(r3.outcome).toBe('queued')
    expect((await h.side(created.id))?.queue?.map((item) => item.question)).toEqual([
      'Second question',
      'Third question',
    ])

    h.calls[0]!.resolve({ text: 'Answer 1', synthetic: false })
    await until(() => h.calls.length === 2)
    expect(h.calls[1]!.ask.question).toBe('> quoted line\n\nSecond question')
    expect(h.calls[1]!.ask.history).toEqual([{ question: 'First question', answer: 'Answer 1' }])
    expect((await h.side(created.id))?.queue?.map((item) => item.question)).toEqual([
      'Third question',
    ])

    h.calls[1]!.resolve({ text: 'Answer 2', synthetic: false })
    await until(() => h.calls.length === 3)
    expect(h.calls[2]!.ask.question).toBe('Third question')
    expect(h.calls[2]!.ask.history).toEqual([
      { question: 'First question', answer: 'Answer 1' },
      { question: '> quoted line\n\nSecond question', answer: 'Answer 2' },
    ])
    expect((await h.side(created.id))?.queue).toBeUndefined()

    h.calls[2]!.resolve({ text: 'Answer 3', synthetic: false })
    await until(
      () => h.patchedSide()?.entries.every((entry) => entry.status === 'answered') === true,
    )
    expect((await h.side(created.id))?.entries.map((entry) => entry.answer)).toEqual([
      'Answer 1',
      'Answer 2',
      'Answer 3',
    ])
  })

  it('removes queued side questions via sideUnqueue so removed items are never sent', async () => {
    const h = createHarness('codex')
    const created = await h.sessions.create({ agentId: 'codex', projectPath: projectDir })
    await h.sessions.watch(created.id, 'p1')

    await h.sessions.sideAsk(created.id, 'Q1', null, null)
    await until(() => h.calls.length === 1)
    const r2 = await h.sessions.sideAsk(created.id, 'Q2', null, null)
    await h.sessions.sideAsk(created.id, 'Q3', null, null)

    expect(await h.sessions.sideUnqueue(created.id, r2.itemId!)).toEqual({ removed: true })
    expect(await h.sessions.sideUnqueue(created.id, r2.itemId!)).toEqual({ removed: false })
    expect((await h.side(created.id))?.queue?.map((item) => item.question)).toEqual(['Q3'])

    h.calls[0]!.resolve({ text: 'A1', synthetic: false })
    await until(() => h.calls.length === 2)
    expect(h.calls[1]!.ask.question).toBe('Q3')

    h.calls[1]!.resolve({ text: 'A3', synthetic: false })
    await until(
      () => h.patchedSide()?.entries.every((entry) => entry.status === 'answered') === true,
    )
    expect(h.calls).toHaveLength(2)
  })

  it('clears queued side questions on sideStop, sideClear, and session close', async () => {
    const h = createHarness('codex')
    const created = await h.sessions.create({ agentId: 'codex', projectPath: projectDir })
    await h.sessions.watch(created.id, 'p1')

    // 1. sideStop aborts active question and clears queue without draining.
    await h.sessions.sideAsk(created.id, 'Run 1', null, null)
    await until(() => h.calls.length === 1)
    await h.sessions.sideAsk(created.id, 'Queued A', null, null)
    expect((await h.side(created.id))?.queue).toHaveLength(1)

    h.sessions.sideStop(created.id)
    expect(h.calls[0]!.signal.aborted).toBe(true)
    expect((await h.side(created.id))?.queue).toBeUndefined()
    await until(() => h.patchedSide()?.entries[0]?.status === 'stopped')
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(h.calls).toHaveLength(1)

    // 2. sideClear aborts active question and empties both entries and queue.
    await h.sessions.sideAsk(created.id, 'Run 2', null, null)
    await until(() => h.calls.length === 2)
    await h.sessions.sideAsk(created.id, 'Queued B', null, null)
    expect((await h.side(created.id))?.queue).toHaveLength(1)

    await h.sessions.sideClear(created.id, false)
    expect(h.calls[1]!.signal.aborted).toBe(true)
    expect((await h.side(created.id))?.entries).toEqual([])
    expect((await h.side(created.id))?.queue).toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(h.calls).toHaveLength(2)

    // 3. Session close aborts active question and drops pending queue items.
    await h.sessions.sideAsk(created.id, 'Run 3', null, null)
    await until(() => h.calls.length === 3)
    await h.sessions.sideAsk(created.id, 'Queued C', null, null)
    expect((await h.side(created.id))?.queue).toHaveLength(1)

    await h.sessions.close(created.id)
    expect(h.calls[2]!.signal.aborted).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(h.calls).toHaveLength(3)
  })

  it('steers an active Codex side-chat turn directly and supports steering queued items', async () => {
    const h = createHarness('codex')
    const created = await h.sessions.create({ agentId: 'codex', projectPath: projectDir })
    await h.sessions.watch(created.id, 'p1')

    await h.sessions.sideAsk(created.id, 'Why is auth failing?', null, null)
    await until(() => h.calls.length === 1)
    expect((await h.side(created.id))?.canSteer).toBeUndefined()

    const steeredTexts: string[] = []
    const handle: SideTurnSteerHandle = {
      steer: async (text) => {
        steeredTexts.push(text)
        return 'injected'
      },
    }
    h.calls[0]!.events.steerHandle?.(handle)
    expect((await h.side(created.id))?.canSteer).toBe(true)

    const direct = await h.sessions.sideAsk(
      created.id,
      'Check src/new-auth.ts instead',
      null,
      null,
      'steer',
    )
    expect(direct).toEqual({ outcome: 'steered' })
    expect(steeredTexts).toEqual(['Check src/new-auth.ts instead'])
    expect((await h.side(created.id))?.entries[0]?.steers?.map((s) => s.question)).toEqual([
      'Check src/new-auth.ts instead',
    ])

    const queued = await h.sessions.sideAsk(created.id, 'Also check token TTL', 'ttl()', null)
    expect(queued.outcome).toBe('queued')
    expect((await h.side(created.id))?.queue).toHaveLength(1)

    const promoted = await h.sessions.sideSteer(created.id, queued.itemId!)
    expect(promoted).toEqual({ outcome: 'steered' })
    expect(steeredTexts).toEqual([
      'Check src/new-auth.ts instead',
      '> ttl()\n\nAlso check token TTL',
    ])
    expect((await h.side(created.id))?.queue).toBeUndefined()
    expect((await h.side(created.id))?.entries[0]?.steers?.map((s) => s.question)).toEqual([
      'Check src/new-auth.ts instead',
      'Also check token TTL',
    ])

    h.calls[0]!.events.steerHandle?.(null)
    expect((await h.side(created.id))?.canSteer).toBeUndefined()
    h.calls[0]!.resolve({ text: 'Found it in new-auth.ts', synthetic: false })
    await until(() => h.patchedSide()?.entries[0]?.status === 'answered')
  })

  it('falls back safely to queue when steer fails, returns promptRequired, or agent has no steer handle', async () => {
    // 1. Codex steer handle fails or returns promptRequired -> falls back to queue cleanly.
    const codex = createHarness('codex')
    const codexSession = await codex.sessions.create({ agentId: 'codex', projectPath: projectDir })
    await codex.sessions.watch(codexSession.id, 'p1')

    await codex.sessions.sideAsk(codexSession.id, 'Q1', null, null)
    await until(() => codex.calls.length === 1)

    let attempt = 0
    codex.calls[0]!.events.steerHandle?.({
      steer: async () => {
        attempt += 1
        if (attempt === 1) throw new Error('RPC timeout')
        return 'promptRequired'
      },
    })

    const fallbackFromError = await codex.sessions.sideAsk(
      codexSession.id,
      'Retry after error',
      null,
      null,
      'steer',
    )
    expect(fallbackFromError.outcome).toBe('queued')
    expect((await codex.side(codexSession.id))?.queue?.map((item) => item.question)).toEqual([
      'Retry after error',
    ])

    const fallbackFromPromptRequired = await codex.sessions.sideSteer(
      codexSession.id,
      fallbackFromError.itemId!,
    )
    expect(fallbackFromPromptRequired).toEqual({ outcome: 'queued' })
    expect((await codex.side(codexSession.id))?.queue?.map((item) => item.question)).toEqual([
      'Retry after error',
    ])

    codex.calls[0]!.resolve({ text: 'A1', synthetic: false })
    await until(() => codex.calls.length === 2)
    expect(codex.calls[1]!.ask.question).toBe('Retry after error')
    codex.calls[1]!.resolve({ text: 'A2', synthetic: false })
    await until(
      () => codex.patchedSide()?.entries.every((entry) => entry.status === 'answered') === true,
    )

    // 2. Non-Codex agent (Claude Code without steerHandle) -> steer mode queues safely.
    const claude = createHarness('claude-code')
    const claudeSession = await claude.sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
    })
    await claude.sessions.watch(claudeSession.id, 'p2')

    await claude.sessions.sideAsk(claudeSession.id, 'Claude Q1', null, null)
    await until(() => claude.calls.length === 1)
    expect((await claude.side(claudeSession.id))?.canSteer).toBeUndefined()

    const claudeFallback = await claude.sessions.sideAsk(
      claudeSession.id,
      'Claude Q2',
      null,
      null,
      'steer',
    )
    expect(claudeFallback.outcome).toBe('queued')
    expect((await claude.side(claudeSession.id))?.queue?.map((item) => item.question)).toEqual([
      'Claude Q2',
    ])

    claude.calls[0]!.resolve({ text: 'Claude A1', synthetic: false })
    await until(() => claude.calls.length === 2)
    expect(claude.calls[1]!.ask.question).toBe('Claude Q2')
    claude.calls[1]!.resolve({ text: 'Claude A2', synthetic: false })
    await until(
      () => claude.patchedSide()?.entries.every((entry) => entry.status === 'answered') === true,
    )
  })
})
