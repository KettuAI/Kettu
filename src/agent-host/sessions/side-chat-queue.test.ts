import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentId, PatchBatch, SideChatView, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import {
  SideQuestionUnsupported,
  type PromptBlock,
  type PromptImageBlock,
  type SideAnswer,
  type SideAnswerEvents,
  type SideQuestion,
  type SideTurnSteerHandle,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

interface DeferredSideCall {
  sessionId: string
  ask: SideQuestion
  events: SideAnswerEvents
  signal: AbortSignal
  resolve: (answer: SideAnswer) => void
  reject: (error: unknown) => void
}

async function until(check: () => boolean, timeoutMs = 10_000): Promise<void> {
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

  it('records the actual answeredModel on completed follow-session side entries without mutating entry.model (#11481)', async () => {
    const h = createHarness('codex')
    const created = await h.sessions.create({ agentId: 'codex', projectPath: projectDir })
    await h.sessions.watch(created.id, 'p1')

    await h.sessions.sideAsk(created.id, 'Which model answered this?', null, null)
    await until(() => h.calls.length === 1)
    h.calls[0]!.resolve({ text: 'Answered by Model A.', synthetic: false, model: 'gpt-5' })
    await until(() => h.patchedSide()?.entries[0]?.status === 'answered')

    const entry = (await h.side(created.id))?.entries[0]
    expect(entry?.model).toBeUndefined()
    expect(entry?.answeredModel).toBe('gpt-5')
  })
})

// Minimal valid 1x1 PNG bytes (with real PNG header signature for magic-byte verification).
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
const TINY_PNG_THUMB = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA='

describe('SessionManager side-chat image attachments', () => {
  let tmpDir: string
  let projectDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-side-images-'))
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

  function createImageHarness(options: {
    agentId: AgentId
    imageCap: boolean
    cachedPromptNull?: boolean
    forkSession?: boolean
    sideQuestionUnsupported?: boolean
    useAnswerQuestion?: boolean
  }) {
    const {
      agentId,
      imageCap,
      cachedPromptNull = false,
      forkSession = false,
      sideQuestionUnsupported = false,
      useAnswerQuestion = false,
    } = options
    const sideCalls: DeferredSideCall[] = []
    const collectCalls: (string | readonly PromptBlock[])[] = []
    const answerQuestionCalls: (readonly PromptBlock[])[] = []
    let latestSide: SideChatView | undefined

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      hiddenSessions: true,
      unpromptedSessions: true,
      register: () => {},
      unregister: () => {},
      newSession: async () => ({ sessionId: `acp-${agentId}`, config: [] }),
      loadSession: async () => ({ config: [] }),
      forkSession: async () => ({ sessionId: `fork-${agentId}`, config: [] }),
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
      collect: async (_id: string, prompt: string | readonly PromptBlock[]) => {
        collectCalls.push(prompt)
        return ['Collected image answer']
      },
      cancel: async () => {},
      closeSession: async () => {},
      removeHidden: async () => {},
      setConfigOption: async () => [],
      ...(useAnswerQuestion
        ? {
            answerQuestion: async (
              _dir: string,
              blocks: readonly PromptBlock[],
              onText: (delta: string) => void,
            ) => {
              answerQuestionCalls.push(blocks)
              onText('Hidden streamed image answer')
              return 'Hidden streamed image answer'
            },
          }
        : {}),
      ...(agentId === 'codex' || agentId === 'claude-code'
        ? {
            sideQuestion: (
              acpSessionId: string,
              ask: SideQuestion,
              events: SideAnswerEvents,
              signal: AbortSignal,
            ) => {
              if (sideQuestionUnsupported) {
                return Promise.reject(
                  new SideQuestionUnsupported('Native side question does not support images'),
                )
              }
              return new Promise<SideAnswer>((resolve, reject) => {
                sideCalls.push({ sessionId: acpSessionId, ask, events, signal, resolve, reject })
              })
            },
          }
        : {}),
    }

    const runtime = {
      agentId,
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          forkSession,
          steering: agentId === 'codex',
          prompt: { image: imageCap, audio: false, embeddedContext: false },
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
          capabilities: {
            ...runtime.init.capabilities,
            prompt: cachedPromptNull ? null : runtime.init.capabilities.prompt,
          },
          limits: [],
        }),
        whileOpening: (_id: AgentId, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () =>
          agentId === 'codex' ? 'Codex' : agentId === 'claude-code' ? 'Claude Code' : 'Antigravity',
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
      now: () => 20_000,
    })
    managers.push(sessions)
    return {
      sessions,
      sideCalls,
      collectCalls,
      answerQuestionCalls,
      side: async (sessionId: string) => (await sessions.snapshot(sessionId)).session.sideChat,
      patchedSide: () => latestSide,
    }
  }

  it('stores blobs, forwards image blocks on Codex side chat, supports image-only, queueing, steering, and blob retry', async () => {
    const h = createImageHarness({ agentId: 'codex', imageCap: true })
    const created = await h.sessions.create({ agentId: 'codex', projectPath: projectDir })
    await h.sessions.watch(created.id, 'p1')

    // 1. Image-only question (blank text allowed when images are attached).
    const r1 = await h.sessions.sideAsk(created.id, '', null, null, 'queue', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64, name: 'bug.png', thumb: TINY_PNG_THUMB },
    ])
    expect(r1).toEqual({ outcome: 'started' })
    await until(() => h.sideCalls.length === 1)

    expect(h.sideCalls[0]!.ask.question).toBe('')
    expect(h.sideCalls[0]!.ask.images).toEqual([
      { type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ])

    const entry1 = (await h.side(created.id))?.entries[0]
    expect(entry1?.images).toHaveLength(1)
    const blobHash = entry1!.images![0]!.blob
    expect(blobHash).toMatch(/^[0-9a-f]{64}$/)
    expect(entry1!.images![0]!.name).toBe('bug.png')
    // Stored blob is readable through sessions.blob for media viewer & retries.
    const fetched = await h.sessions.blob(created.id, blobHash)
    expect(fetched.mimeType).toBe('image/png')
    expect(Buffer.from(fetched.bytes).toString('base64')).toBe(TINY_PNG_BASE64)

    // 2. Live steer with an image forwards PromptImageBlock[] to steerHandle.steer.
    const steered: { text: string; images?: readonly PromptImageBlock[] }[] = []
    h.sideCalls[0]!.events.steerHandle?.({
      steer: async (text, images) => {
        steered.push({ text, images })
        return 'injected'
      },
    })
    const steerRes = await h.sessions.sideAsk(
      created.id,
      'Look at this corner too',
      null,
      null,
      'steer',
      [{ blob: blobHash, mimeType: 'image/png', name: 'corner.png', thumb: TINY_PNG_THUMB }],
    )
    expect(steerRes).toEqual({ outcome: 'steered' })
    expect(steered).toEqual([
      {
        text: 'Look at this corner too',
        images: [{ type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 }],
      },
    ])
    expect((await h.side(created.id))?.entries[0]?.steers?.[0]?.images?.[0]?.blob).toBe(blobHash)

    // 3. Queued side question with blob reference drains and forwards image blocks cleanly.
    const qRes = await h.sessions.sideAsk(created.id, 'Follow-up with image', null, null, 'queue', [
      { blob: blobHash, mimeType: 'image/png', name: 'retry.png', thumb: TINY_PNG_THUMB },
    ])
    expect(qRes.outcome).toBe('queued')
    expect((await h.side(created.id))?.queue?.[0]?.images?.[0]?.blob).toBe(blobHash)

    h.sideCalls[0]!.resolve({ text: 'Fixed the layout.', synthetic: false })
    await until(() => h.sideCalls.length === 2)
    expect(h.sideCalls[1]!.ask.images).toEqual([
      { type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ])
    h.sideCalls[1]!.resolve({ text: 'Looks good now.', synthetic: false })
    await until(
      () => h.patchedSide()?.entries.every((entry) => entry.status === 'answered') === true,
    )
  })

  it('falls back from Claude native sideQuestion to fork and forwards image PromptBlocks', async () => {
    const h = createImageHarness({
      agentId: 'claude-code',
      imageCap: true,
      forkSession: true,
      sideQuestionUnsupported: true,
    })
    const created = await h.sessions.create({ agentId: 'claude-code', projectPath: projectDir })
    await h.sessions.watch(created.id, 'p1')

    const res = await h.sessions.sideAsk(created.id, 'What is this error?', null, null, 'queue', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64, name: 'err.png' },
    ])
    expect(res).toEqual({ outcome: 'started' })
    await until(() => h.patchedSide()?.entries[0]?.status === 'answered')

    expect(h.collectCalls).toHaveLength(1)
    const sent = h.collectCalls[0]
    expect(Array.isArray(sent)).toBe(true)
    const blocks = sent as readonly PromptBlock[]
    expect(blocks[0]?.type).toBe('text')
    expect(blocks[1]).toEqual({ type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 })
    expect((await h.side(created.id))?.entries[0]?.route).toBe('fork')
  })

  it('forwards image PromptBlocks through the hidden route (both answerQuestion and collect)', async () => {
    const hStream = createImageHarness({
      agentId: 'claude-code',
      imageCap: true,
      forkSession: false,
      sideQuestionUnsupported: true,
      useAnswerQuestion: true,
    })
    const s1 = await hStream.sessions.create({ agentId: 'claude-code', projectPath: projectDir })
    await hStream.sessions.watch(s1.id, 'p1')
    await hStream.sessions.sideAsk(s1.id, 'Inspect this', null, null, 'queue', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ])
    await until(() => hStream.patchedSide()?.entries[0]?.status === 'answered')
    expect(hStream.answerQuestionCalls).toHaveLength(1)
    expect(hStream.answerQuestionCalls[0]?.[1]).toEqual({
      type: 'image',
      mimeType: 'image/png',
      data: TINY_PNG_BASE64,
    })
    expect((await hStream.side(s1.id))?.entries[0]?.answer).toBe('Hidden streamed image answer')
  })

  it('rejects images clearly when the answering agent does not support image input (cached or cold)', async () => {
    // 1. Cached status already reports prompt.image === false -> immediate clear error, no entry added.
    const cached = createImageHarness({ agentId: 'codex', imageCap: false })
    const s1 = await cached.sessions.create({ agentId: 'codex', projectPath: projectDir })
    await cached.sessions.watch(s1.id, 'p1')
    await expect(
      cached.sessions.sideAsk(s1.id, 'See image', null, null, 'queue', [
        { mimeType: 'image/png', data: TINY_PNG_BASE64 },
      ]),
    ).rejects.toThrow(/image attachments/i)
    expect((await cached.side(s1.id))?.entries).toEqual([])

    // 2. Cold status (prompt: null) -> runtime init discovers prompt.image === false -> entry fails clearly.
    const cold = createImageHarness({ agentId: 'codex', imageCap: false, cachedPromptNull: true })
    const s2 = await cold.sessions.create({ agentId: 'codex', projectPath: projectDir })
    await cold.sessions.watch(s2.id, 'p2')
    await cold.sessions.sideAsk(s2.id, 'See image', null, null, 'queue', [
      { mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ])
    await until(() => cold.patchedSide()?.entries[0]?.status === 'failed')
    expect((await cold.side(s2.id))?.entries[0]?.error).toMatch(/image attachments/i)
  })

  it('rejects spoofed non-image bytes and missing blob references', async () => {
    const h = createImageHarness({ agentId: 'codex', imageCap: true })
    const created = await h.sessions.create({ agentId: 'codex', projectPath: projectDir })
    await h.sessions.watch(created.id, 'p1')

    await expect(
      h.sessions.sideAsk(created.id, 'Not really a PNG', null, null, 'queue', [
        { mimeType: 'image/png', data: Buffer.from('plain text').toString('base64') },
      ]),
    ).rejects.toThrow(/invalid image/i)

    await expect(
      h.sessions.sideAsk(created.id, 'Missing blob', null, null, 'queue', [
        { mimeType: 'image/png', blob: 'f'.repeat(64) },
      ]),
    ).rejects.toThrow(/no longer available/i)
  })
})

describe('SessionManager side-chat model, effort, fast and cross-agent overrides', () => {
  let tmpDir: string
  let projectDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-side-override-'))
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

  it('routes Claude side questions to sideFork when overrides differ and keeps native route when matching', async () => {
    const nativeAsks: SideQuestion[] = []
    const forkSets: Array<{ sessionId: string; optionId: string; value: string | boolean }> = []
    const codexHiddenSets: Array<{ sessionId: string; optionId: string; value: string | boolean }> =
      []
    let latestSide: SideChatView | undefined

    const claudeParentConfig = [
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        value: 'opus',
        choices: [
          { value: 'opus', name: 'Opus' },
          { value: 'sonnet', name: 'Sonnet' },
        ],
      },
      {
        id: 'effort',
        name: 'Effort',
        category: 'thought_level' as const,
        type: 'select' as const,
        value: 'high',
        choices: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        id: 'fast',
        name: 'Fast mode',
        category: 'model_config' as const,
        type: 'boolean' as const,
        value: false,
      },
    ]

    const claudeRuntime = {
      agentId: 'claude-code' as AgentId,
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          forkSession: true,
          steering: false,
          prompt: { image: true, audio: false, embeddedContext: false },
        },
      },
      connection: {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        hiddenSessions: true,
        unpromptedSessions: true,
        register: () => {},
        unregister: () => {},
        newSession: async () => ({
          sessionId: 'acp-claude',
          config: claudeParentConfig,
          commands: [],
        }),
        loadSession: async () => ({ config: claudeParentConfig, commands: [] }),
        forkSession: async () => ({ sessionId: 'fork-claude', config: claudeParentConfig }),
        setConfigOption: async (sessionId: string, optionId: string, value: string | boolean) => {
          forkSets.push({ sessionId, optionId, value })
          return claudeParentConfig
        },
        collect: async () => ['Forked Claude answer'],
        prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
        cancel: async () => {},
        closeSession: async () => {},
        removeHidden: async () => {},
        sideQuestion: async (_id: string, ask: SideQuestion) => {
          nativeAsks.push(ask)
          return { text: 'Native Claude answer', synthetic: false }
        },
      },
    }

    const codexHiddenConfig = [
      {
        id: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        value: 'gpt-5.3',
        choices: [
          { value: 'gpt-5.3', name: '5.3' },
          { value: 'gpt-5.4', name: '5.4' },
        ],
      },
      {
        id: 'reasoning_effort',
        name: 'Effort',
        category: 'thought_level' as const,
        type: 'select' as const,
        value: 'medium',
        choices: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
      {
        id: 'fast-mode',
        name: 'Fast',
        category: 'model_config' as const,
        type: 'boolean' as const,
        value: false,
      },
    ]

    const codexRuntime = {
      agentId: 'codex' as AgentId,
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          forkSession: true,
          steering: true,
          prompt: { image: true, audio: false, embeddedContext: false },
        },
      },
      connection: {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        hiddenSessions: true,
        unpromptedSessions: true,
        register: () => {},
        unregister: () => {},
        newSession: async () => ({
          sessionId: 'hidden-codex',
          config: codexHiddenConfig,
          commands: [],
        }),
        setConfigOption: async (sessionId: string, optionId: string, value: string | boolean) => {
          codexHiddenSets.push({ sessionId, optionId, value })
          return codexHiddenConfig
        },
        collect: async () => ['Hidden Codex answer'],
        prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
        cancel: async () => {},
        closeSession: async () => {},
        removeHidden: async () => {},
      },
    }

    const runtimes = { 'claude-code': claudeRuntime, codex: codexRuntime } as const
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
        has: (id: AgentId) => id === 'claude-code' || id === 'codex',
        ids: () => ['claude-code', 'codex'],
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_id: AgentId, config: unknown[]) => config,
        status: (id: AgentId) => ({
          state: 'ready',
          registered: true,
          capabilities: runtimes[id as keyof typeof runtimes].init.capabilities,
          limits: [],
        }),
        whileOpening: (_id: AgentId, start: Promise<unknown>) => start,
        runtime: (id: AgentId) => runtimes[id as keyof typeof runtimes],
        ensureReady: async (id: AgentId) => runtimes[id as keyof typeof runtimes],
        name: (id: AgentId) => (id === 'codex' ? 'Codex' : 'Claude Code'),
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

    const created = await sessions.create({ agentId: 'claude-code', projectPath: projectDir })
    await sessions.watch(created.id, 'p1')

    // 1. Matching override stays on Claude's native askSideQuestion path.
    await sessions.sideAsk(created.id, 'Matches parent', null, null, 'queue', undefined, {
      model: 'opus',
      effort: 'high',
      fast: false,
    })
    await until(() => latestSide?.entries[0]?.status === 'answered')
    expect(nativeAsks).toHaveLength(1)
    expect(forkSets).toEqual([])
    expect(latestSide?.entries[0]?.route).toBe('claude')

    // 2. Differing override automatically routes to sideFork and applies model, effort, fast.
    await sessions.sideAsk(created.id, 'Use Sonnet low fast', null, null, 'queue', undefined, {
      model: 'sonnet',
      effort: 'low',
      fast: true,
    })
    await until(() => latestSide?.entries[1]?.status === 'answered')
    expect(nativeAsks).toHaveLength(1)
    expect(latestSide?.entries[1]).toMatchObject({
      route: 'fork',
      model: 'sonnet',
      effort: 'low',
      fast: true,
      answer: 'Forked Claude answer',
    })
    expect(forkSets).toEqual([
      { sessionId: 'fork-claude', optionId: 'model', value: 'sonnet' },
      { sessionId: 'fork-claude', optionId: 'effort', value: 'low' },
      { sessionId: 'fork-claude', optionId: 'fast', value: true },
    ])

    // 3. Cross-agent override routes cleanly to hidden Codex session without persisting answerAgent.
    await sessions.sideAsk(created.id, 'Ask Codex instead', null, 'codex', 'queue', undefined, {
      model: 'gpt-5.4',
      effort: 'high',
      fast: true,
    })
    await until(() => latestSide?.entries[2]?.status === 'answered')
    expect(latestSide?.answerAgent).toBeNull()
    expect(latestSide?.entries[2]).toMatchObject({
      agentId: 'codex',
      route: 'hidden',
      model: 'gpt-5.4',
      effort: 'high',
      fast: true,
      answer: 'Hidden Codex answer',
    })
    expect(codexHiddenSets).toEqual([
      { sessionId: 'hidden-codex', optionId: 'model', value: 'gpt-5.4' },
      { sessionId: 'hidden-codex', optionId: 'reasoning_effort', value: 'high' },
      { sessionId: 'hidden-codex', optionId: 'fast-mode', value: true },
    ])
  })
})
