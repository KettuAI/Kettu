import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildDecisionFallbackMarkdown, type DecisionOption } from '@shared/decision'
import { needsYou } from '@shared/session-groups'
import type { DecisionEntry, GenUiEntry, ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { GenUiCreateRequest } from '../genui/tools'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import { ThreadDb } from '../threads/db'
import type { ThreadStore } from '../threads/store'
import type { DecisionCreateRequest } from './tools'

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)
const PNG_HASH = createHash('sha256').update(TINY_PNG).digest('hex')

let dir: string
const managers: SessionManager[] = []
const dbs: ThreadDb[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-session-decision-'))
})

afterEach(async () => {
  const created = managers.splice(0)
  for (const s of created) s.shutdown()
  await Promise.all(created.map((s) => s.flush()))
  for (const db of dbs.splice(0)) db.close()
  await rm(dir, { recursive: true, force: true })
})

const log = () => {}

function sampleDecisionRequest(
  blocking = false,
  title = 'Which header density?',
): DecisionCreateRequest {
  const options: DecisionOption[] = [
    {
      id: 'curr',
      label: 'Current header',
      summary: 'Keep current layout',
      then: 'Leave header unchanged',
      role: 'current',
      preview: { kind: 'image', blob: PNG_HASH, mimeType: 'image/png', width: 1, height: 1 },
    },
    {
      id: 'compact',
      label: 'Compact header',
      summary: 'Reclaims 24px height',
      then: 'Switch header to compact spacing',
      recommended: true,
      preview: { kind: 'image', blob: PNG_HASH, mimeType: 'image/png', width: 1, height: 1 },
    },
  ]
  return {
    title,
    context: 'Compare before we update the rest of the toolbar.',
    options,
    compare: 'swipe',
    blocking,
    fallbackMarkdown: buildDecisionFallbackMarkdown(
      title,
      'Compare before we update the rest of the toolbar.',
      options,
      null,
    ),
    fallbackImages: [
      {
        optionId: 'curr',
        label: 'Current header',
        image: { kind: 'image', mimeType: 'image/png', blob: PNG_HASH },
      },
      {
        optionId: 'compact',
        label: 'Compact header',
        image: { kind: 'image', mimeType: 'image/png', blob: PNG_HASH },
      },
    ],
    blobs: [{ hash: PNG_HASH, mime: 'image/png', data: new Uint8Array(TINY_PNG) }],
  }
}

function sampleBlockingGenUiRequest(): GenUiCreateRequest {
  return {
    mode: 'html',
    title: 'Confirm deployment parameters',
    interaction: 'blocking',
    html: '<div>Confirm</div>',
    state: {},
    fallbackMarkdown: 'Confirm deployment parameters',
  }
}

function storeFromDb(db: ThreadDb): ThreadStore {
  return {
    load: async (id: string) => db.load(id),
    page: async (id: string, before: number | null, limit: number) => db.page(id, before, limit),
    tail: async (id: string, limit: number) => db.tail(id, limit),
    head: async (id: string) => db.head(id),
    write: async (id: string, change: Parameters<ThreadDb['write']>[1]) => {
      db.write(id, change)
    },
    blob: async (id: string, hash: string) => db.blob(id, hash),
    remove: async (ids: readonly string[]) => {
      db.remove(ids)
    },
    origins: async (id: string) => db.origins(id),
    putOrigin: async (id: string, origin: Parameters<ThreadDb['putOrigin']>[1]) => {
      db.putOrigin(id, origin)
    },
    flush: async () => {},
    close: async () => {},
  } as unknown as ThreadStore
}

function createHarness(
  opts: { decisionUndoGraceMs?: number; threads?: ThreadDb; steering?: boolean } = {},
) {
  let seq = 0
  const prompts: { sessionId: string; blocks: unknown[] }[] = []
  const steers: { sessionId: string; blocks: unknown[] }[] = []
  const targets = new Map<string, SessionTarget>()
  let promptGate: { resolve: () => void } | null = null
  const prompt = vi.fn(async (sessionId: string, blocks: unknown[]) => {
    prompts.push({ sessionId, blocks })
    if (promptGate) {
      await new Promise<void>((resolve) => {
        promptGate!.resolve = resolve
      })
    }
    return { stopReason: 'end_turn' as const, tokens: null, models: [] }
  })
  const steer = vi.fn(async (sessionId: string, blocks: unknown[]) => {
    steers.push({ sessionId, blocks })
    return 'steered' as const
  })
  const cancel = vi.fn(async () => {
    promptGate?.resolve()
    promptGate = null
  })
  const connection = {
    newSession: async () => ({ sessionId: `acp-${++seq}`, config: [] }),
    prompt,
    steer,
    cancel,
    deleteSession: async () => {},
    register: (acpId: string, target: SessionTarget) => {
      targets.set(acpId, target)
    },
    unregister: (acpId: string) => {
      targets.delete(acpId)
    },
    isClosed: false,
  }
  const runtime = {
    agentId: 'claude-code' as const,
    init: { capabilities: { deleteSession: true } },
    connection,
  }
  const threads = opts.threads ?? ThreadDb.open(path.join(dir, 'threads.sqlite'), log)
  if (!opts.threads) dbs.push(threads)
  const threadStore = storeFromDb(threads)

  const waitingSnapshots: Record<string, string[]>[] = []
  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: () => true,
      isDisabled: () => false,
      assertEnabled: () => {},
      name: () => 'Claude Code',
      signedIn: () => {},
      authRequired: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({
        capabilities: {
          steering: opts.steering ?? false,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        limits: [],
      }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(dir, log),
    returned: returnedFile(dir, log),
    portOpen: () => false,
    threads: threadStore,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy(
      {
        waiting: (map: Record<string, string[]>) => {
          waitingSnapshots.push(structuredClone(map))
        },
      },
      { get: (target, prop) => Reflect.get(target, prop) ?? (() => {}) },
    ) as unknown as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
    timings: {
      decisionUndoGraceMs: opts.decisionUndoGraceMs ?? 25,
      checkpointMs: 5,
    },
  })
  managers.push(sessions)

  return {
    sessions,
    threads,
    prompts,
    steers,
    targets,
    waitingSnapshots,
    holdPrompts() {
      promptGate = { resolve: () => {} }
    },
    releasePrompt() {
      const gate = promptGate
      promptGate = null
      gate?.resolve()
    },
  }
}

describe('SessionManager decision waiting & queue settlement', () => {
  it('withdraws non-blocking waiting decision cards when the user manually sends a message and keeps permissionCount zero across cold reload', async () => {
    const h = createHarness()
    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'Propose options' }])
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    const first = h.sessions.decisionCreated(created.id, sampleDecisionRequest(false, 'First'))!
    const second = h.sessions.decisionCreated(created.id, sampleDecisionRequest(false, 'Second'))!
    expect(h.sessions.summary(created.id).permissionCount).toBe(2)
    expect(needsYou(h.sessions.summary(created.id))).toBe(true)

    // User manually types and sends through the composer (`queue`) instead of clicking the cards.
    h.holdPrompts()
    await h.sessions.queue(created.id, [{ type: 'text', text: 'Pick option 1 and implement' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))

    // Immediately while running, the waiting badge and pending requests are cleared.
    const runningSummary = h.sessions.summary(created.id)
    expect(runningSummary.status).toBe('running')
    expect(runningSummary.permissionCount).toBe(0)
    expect(runningSummary.attention).not.toBe('permission')
    expect(needsYou(runningSummary)).toBe(false)
    expect((await h.sessions.requests(created.id)).entries).toEqual([])
    expect(h.waitingSnapshots.at(-1)?.[created.id]).toBeUndefined()

    h.releasePrompt()
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    const opened = await h.sessions.open(created.id)
    const entry1 = opened.entries.find((e) => e.id === first.entryId) as DecisionEntry
    const entry2 = opened.entries.find((e) => e.id === second.entryId) as DecisionEntry
    expect(entry1.status).toBe('withdrawn')
    expect(entry2.status).toBe('withdrawn')

    // Cold reload preserves permissionCount === 0 and no lingering pending decision requests.
    h.sessions.shutdown()
    await h.sessions.flush()
    const cold = createHarness({ threads: h.threads })
    await cold.sessions.load()
    expect(cold.sessions.summary(created.id).permissionCount).toBe(0)
    expect(needsYou(cold.sessions.summary(created.id))).toBe(false)
    expect((await cold.sessions.requests(created.id)).entries).toEqual([])
  })

  it('keeps unrelated waiting decisions intact when another decision answer or undo wakes the session', async () => {
    const h = createHarness({ decisionUndoGraceMs: 20 })
    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'Ask two decisions' }])
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    const d1 = h.sessions.decisionCreated(created.id, sampleDecisionRequest(false, 'Card 1'))!
    const d2 = h.sessions.decisionCreated(created.id, sampleDecisionRequest(false, 'Card 2'))!
    expect(h.sessions.summary(created.id).permissionCount).toBe(2)

    await h.sessions.answerDecision({
      sessionId: created.id,
      entryId: d1.entryId,
      kind: 'pick',
      optionId: 'compact',
    })
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    // Answering d1 runs a Kettu turn (not a manual user turn) so d2 remains waiting.
    expect(h.sessions.summary(created.id).permissionCount).toBe(1)
    const afterAnswer = await h.sessions.open(created.id)
    expect((afterAnswer.entries.find((e) => e.id === d2.entryId) as DecisionEntry).status).toBe(
      'waiting',
    )

    // Undoing d1 after dispatch reopens d1 and runs a Kettu undo turn without clearing d1 or d2.
    await h.sessions.undoDecision(created.id, d1.entryId)
    await vi.waitFor(() => expect(h.prompts).toHaveLength(3))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    expect(h.sessions.summary(created.id).permissionCount).toBe(2)
    const afterUndo = await h.sessions.open(created.id)
    expect((afterUndo.entries.find((e) => e.id === d1.entryId) as DecisionEntry).status).toBe(
      'waiting',
    )
    expect((afterUndo.entries.find((e) => e.id === d2.entryId) as DecisionEntry).status).toBe(
      'waiting',
    )
  })

  it('drops stale queued decision answers when a decision is updated to v2 or withdrawn', async () => {
    const h = createHarness({ decisionUndoGraceMs: 15 })
    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo' })

    // Hold turn 1 open, create d1 (v1), answer d1 so its decision_answer queues behind turn 1.
    h.holdPrompts()
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'Turn 1' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))

    const d1 = h.sessions.decisionCreated(created.id, sampleDecisionRequest(false, 'Card v1'))!
    const d2 = h.sessions.decisionCreated(created.id, sampleDecisionRequest(false, 'Card 2'))!

    await h.sessions.answerDecision({
      sessionId: created.id,
      entryId: d1.entryId,
      kind: 'none',
    })
    await h.sessions.answerDecision({
      sessionId: created.id,
      entryId: d2.entryId,
      kind: 'pick',
      optionId: 'compact',
    })
    // Also queue a normal user message so we verify unrelated queue items stay untouched.
    await h.sessions.queue(created.id, [{ type: 'text', text: 'Follow-up after turn 1' }])

    await vi.waitFor(async () => {
      const opened = await h.sessions.open(created.id)
      const events = opened.session.queue.map((q) => q.from?.event?.kind ?? 'user')
      expect(events).toContain('decision_answer')
      expect(opened.session.queue).toHaveLength(3)
    })

    // Updating d1 to v2 drops d1's stale v1 answer; withdrawing d2 drops d2's queued answer.
    const v2 = h.sessions.decisionUpdated(
      created.id,
      d1.entryId,
      sampleDecisionRequest(false, 'Card v2'),
    )
    expect(v2?.version).toBe(2)
    h.sessions.decisionWithdrawn(created.id, d2.entryId)

    const beforeRelease = await h.sessions.open(created.id)
    expect(beforeRelease.session.queue).toHaveLength(1)
    expect(beforeRelease.session.queue[0]?.from).toBeUndefined()

    // Releasing turn 1 runs ONLY the user follow-up (no ghost v1 answer turn), which also
    // supersedes d1 (v2) because it is a manual user turn.
    h.releasePrompt()
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    expect((h.prompts[1]!.blocks[0] as { text: string }).text).toBe('Follow-up after turn 1')
    expect(h.sessions.summary(created.id).permissionCount).toBe(0)
  })

  it('withdraws non-blocking waiting decision cards when auto-steering a user follow-up during background wait', async () => {
    const h = createHarness({ steering: true })
    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo' })

    h.holdPrompts()
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'Start background task' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))

    // Put the running turn into idle background wait (`waitingBackground: true`).
    const target = [...h.targets.values()][0]!
    target.apply({ patches: [], effects: [{ kind: 'waitingBackground', waiting: true }] })
    const dec = h.sessions.decisionCreated(created.id, sampleDecisionRequest(false, 'Bg card'))!
    expect(h.sessions.summary(created.id).permissionCount).toBe(1)

    // User sends a follow-up while waiting on background work -> tryAutoSteer runs.
    const queued = await h.sessions.queue(created.id, [{ type: 'text', text: 'Go with compact' }])
    expect(queued.itemId).toBeNull()
    expect(h.steers).toHaveLength(1)
    expect(h.sessions.summary(created.id).permissionCount).toBe(0)
    expect(needsYou(h.sessions.summary(created.id))).toBe(false)

    const opened = await h.sessions.open(created.id)
    expect((opened.entries.find((e) => e.id === dec.entryId) as DecisionEntry).status).toBe(
      'withdrawn',
    )

    h.releasePrompt()
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
  })

  it('settles blocking & non-blocking decisions and blocking GenUI on user steer, while non-user steer preserves non-blocking decisions', async () => {
    const h = createHarness({ steering: true })
    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo' })

    h.holdPrompts()
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'Run turn' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))

    // 1. Non-user (kettu) steer settles blocking decision & blocking GenUI, keeping non-blocking decision.
    const block1 = h.sessions.decisionCreated(created.id, sampleDecisionRequest(true, 'Block 1'))!
    const async1 = h.sessions.decisionCreated(created.id, sampleDecisionRequest(false, 'Async 1'))!
    const genui1 = h.sessions.genuiCreated(created.id, sampleBlockingGenUiRequest(), 60_000)!
    expect(h.sessions.summary(created.id).status).toBe('awaiting_permission')
    expect(h.sessions.summary(created.id).permissionCount).toBe(3)

    const kettuQueued = await h.sessions.queue(
      created.id,
      [{ type: 'text', text: 'System notice' }],
      undefined,
      undefined,
      undefined,
      { kettu: true },
    )
    expect(kettuQueued.itemId).not.toBeNull()
    await h.sessions.steer(created.id, kettuQueued.itemId!)

    expect(await block1.answer).toEqual({ kind: 'withdrawn' })
    expect(await genui1.answer).toEqual({ kind: 'dismissed' })
    expect(h.sessions.summary(created.id).status).toBe('running')
    expect(h.sessions.summary(created.id).permissionCount).toBe(1)

    // 2. Manual user steer settles blocking decision, blocking GenUI, AND the remaining non-blocking decision.
    const block2 = h.sessions.decisionCreated(created.id, sampleDecisionRequest(true, 'Block 2'))!
    const genui2 = h.sessions.genuiCreated(created.id, sampleBlockingGenUiRequest(), 60_000)!
    expect(h.sessions.summary(created.id).status).toBe('awaiting_permission')
    expect(h.sessions.summary(created.id).permissionCount).toBe(3)

    const userQueued = await h.sessions.queue(created.id, [
      { type: 'text', text: 'Skip all cards and proceed' },
    ])
    expect(userQueued.itemId).not.toBeNull()
    await h.sessions.steer(created.id, userQueued.itemId!)

    expect(await block2.answer).toEqual({ kind: 'withdrawn' })
    expect(await genui2.answer).toEqual({ kind: 'dismissed' })
    expect(h.sessions.summary(created.id).status).toBe('running')
    expect(h.sessions.summary(created.id).permissionCount).toBe(0)
    expect(needsYou(h.sessions.summary(created.id))).toBe(false)

    const opened = await h.sessions.open(created.id)
    const findEntry = (id: string): ThreadEntry | undefined =>
      opened.entries.find((e) => e.id === id)
    expect((findEntry(async1.entryId) as DecisionEntry).status).toBe('withdrawn')
    expect((findEntry(block2.entryId) as DecisionEntry).status).toBe('withdrawn')
    expect((findEntry(genui2.entryId) as GenUiEntry).status).toBe('dismissed')

    h.releasePrompt()
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
  })

  it('drops a queued decision_undo prompt when the user manually steers past the reopened card', async () => {
    const h = createHarness({ decisionUndoGraceMs: 15, steering: true })
    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo' })

    await h.sessions.prompt(created.id, [{ type: 'text', text: 'Turn 1' }])
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    const dec = h.sessions.decisionCreated(created.id, sampleDecisionRequest(false, 'Card'))!
    h.holdPrompts()
    await h.sessions.answerDecision({
      sessionId: created.id,
      entryId: dec.entryId,
      kind: 'pick',
      optionId: 'compact',
    })
    // Wait until the dispatched answer starts Turn 2 (held open).
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))

    // Undo after dispatch reopens the card and queues a `decision_undo` behind Turn 2.
    const undone = await h.sessions.undoDecision(created.id, dec.entryId)
    expect(undone).toEqual({ dispatched: true })
    expect(h.sessions.summary(created.id).permissionCount).toBe(1)

    // User manually queues and steers a direct override while Turn 2 is still running.
    const userQueued = await h.sessions.queue(created.id, [
      { type: 'text', text: 'Actually keep compact and move on' },
    ])
    expect(userQueued.itemId).not.toBeNull()
    await h.sessions.steer(created.id, userQueued.itemId!)

    expect(h.sessions.summary(created.id).permissionCount).toBe(0)
    const afterSteer = await h.sessions.open(created.id)
    expect(afterSteer.session.queue).toEqual([])
    expect((afterSteer.entries.find((e) => e.id === dec.entryId) as DecisionEntry).status).toBe(
      'withdrawn',
    )

    // Releasing Turn 2 must NOT run the dropped `decision_undo` turn.
    h.releasePrompt()
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect(h.prompts).toHaveLength(2)
    expect(h.sessions.summary(created.id).error).toBeUndefined()
  })
})
