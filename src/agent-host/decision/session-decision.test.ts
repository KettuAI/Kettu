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
import { SessionManager } from '../sessions'
import type { SessionEvents } from '../sessions/deps'
import { returnedFile, sessionsFile } from '../storage'
import { ThreadDb } from '../threads/db'
import type { ThreadStore } from '../threads/store'
import {
  DecisionTools,
  REQUEST_DECISION_TOOL,
  type DecisionCreateRequest,
  type DecisionWaitOutcome,
} from './tools'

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

  it('settles blocking & non-blocking decisions and blocking GenUI on user steer, while a non-user steer waits behind them', async () => {
    const h = createHarness({ steering: true })
    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo' })

    h.holdPrompts()
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'Run turn' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))

    // 1. Kettu's own message waits behind every open card and settles none of them (#10151).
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
    expect(h.steers).toHaveLength(0)
    expect(h.sessions.summary(created.id).permissionCount).toBe(3)

    // With one card answered the other still holds it; with both, it goes in.
    await h.sessions.answerDecision({
      sessionId: created.id,
      entryId: block1.entryId,
      kind: 'pick',
      optionId: 'compact',
    })
    expect(await block1.answer).toMatchObject({ kind: 'answered' })
    await h.sessions.steer(created.id, kettuQueued.itemId!)
    expect(h.steers).toHaveLength(0)
    await h.sessions.dismissGenUi(created.id, genui1.entryId)
    expect(await genui1.answer).toEqual({ kind: 'dismissed' })
    await h.sessions.steer(created.id, kettuQueued.itemId!)
    expect(h.steers).toHaveLength(1)
    expect((await h.sessions.open(created.id)).session.queue).toEqual([])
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

  it('interrupts a turn held by a card for a message that must go now, instead of waiting', async () => {
    const h = createHarness({ steering: true })
    await h.sessions.load()
    const { id } = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    h.holdPrompts()
    await h.sessions.prompt(id, [{ type: 'text', text: 'Run turn' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))

    const first = h.sessions.decisionCreated(id, sampleDecisionRequest(true, 'Block 1'))!
    const from = { sessionId: 'other', title: 'Other session', report: false as const }
    const sent = await h.sessions.sendFromTool(id, 'Stop and do this', from, true)
    expect(sent.delivered).toBe('interrupted')
    h.releasePrompt()
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    // It starts a turn of its own and never joins the one being stopped.
    expect(h.steers).toHaveLength(0)
    expect(await first.answer).toMatchObject({ kind: 'ended' })
    await vi.waitFor(() => expect(h.sessions.summary(id).status).toBe('ready'))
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

function customDecisionRequest(
  firstThen: string,
  secondThen: string,
  blocking = true,
  title = 'Pick an option',
): DecisionCreateRequest {
  const options: DecisionOption[] = [
    {
      id: 'one',
      label: 'Option One',
      summary: 'First choice',
      then: firstThen,
      preview: { kind: 'html', htmlBlob: PNG_HASH, pngBlob: null },
    },
    {
      id: 'two',
      label: 'Option Two',
      summary: 'Second choice',
      then: secondThen,
      preview: { kind: 'html', htmlBlob: PNG_HASH, pngBlob: null },
    },
  ]
  return {
    title,
    context: 'Choose between the two options.',
    options,
    compare: 'swipe',
    blocking,
    fallbackMarkdown: buildDecisionFallbackMarkdown(
      title,
      'Choose between the two options.',
      options,
      null,
    ),
    fallbackImages: [],
    blobs: [],
  }
}

function decisionToolArgs(firstThen: string, secondThen: string, wait = true) {
  return {
    title: 'Pick a layout',
    context: 'Compare both options.',
    wait,
    options: [
      {
        id: 'one',
        label: 'Option One',
        summary: 'First option',
        then: firstThen,
        preview: { html: '<div>Option 1</div>' },
      },
      {
        id: 'two',
        label: 'Option Two',
        summary: 'Second option',
        then: secondThen,
        preview: { html: '<div>Option 2</div>' },
      },
    ],
  }
}

function createDecisionTools(
  sessions: SessionManager,
  opts: { cardWaitMs: number; callWaitMs: number },
): DecisionTools {
  return new DecisionTools({
    platform: 'darwin',
    resolveArtifactFrame: async () => ({ error: 'not used' }),
    create: (sessionId, req) => sessions.decisionCreated(sessionId, req, opts.cardWaitMs),
    update: (sessionId, entryId, req) =>
      sessions.decisionUpdated(sessionId, entryId, req, opts.cardWaitMs),
    withdraw: (sessionId, entryId) => sessions.decisionWithdrawn(sessionId, entryId),
    existingTitleAndContext: (sessionId, entryId) =>
      sessions.decisionTitleAndContext(sessionId, entryId),
    callWaitMs: opts.callWaitMs,
  })
}

describe('SessionManager cross-session entry-id waiter isolation (#7478)', () => {
  it('isolates two sessions with colliding e:1 blocking decision cards across answer and expiry', async () => {
    const h = createHarness({ decisionUndoGraceMs: 15 })
    await h.sessions.load()
    const sessionA = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo-a' })
    const sessionB = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo-b' })

    const tools = createDecisionTools(h.sessions, { cardWaitMs: 140, callWaitMs: 400 })
    const callerA = { sessionId: sessionA.id, project: '/repo-a', folder: '/repo-a' }
    const callerB = { sessionId: sessionB.id, project: '/repo-b', folder: '/repo-b' }

    const callA = tools.call(callerA, REQUEST_DECISION_TOOL, decisionToolArgs('A-one', 'A-two'))
    const callB = tools.call(callerB, REQUEST_DECISION_TOOL, decisionToolArgs('B-one', 'B-two'))

    // Wait until both cards exist in their respective threads with the same entry id `e:1`.
    await vi.waitFor(async () => {
      const [snapA, snapB] = await Promise.all([
        h.sessions.open(sessionA.id),
        h.sessions.open(sessionB.id),
      ])
      expect(snapA.entries.find((e) => e.id === 'e:1')?.kind).toBe('decision')
      expect(snapB.entries.find((e) => e.id === 'e:1')?.kind).toBe('decision')
    })

    let settledB: Awaited<typeof callB> | null = null
    void callB.then((res) => {
      settledB = res
    })

    // Answer ONLY session A's `e:1`.
    await h.sessions.answerDecision({
      sessionId: sessionA.id,
      entryId: 'e:1',
      kind: 'pick',
      optionId: 'one',
    })

    const resA = await callA
    expect(resA.structuredContent).toMatchObject({
      ok: true,
      id: 'e:1',
      status: 'answered',
      answer: 'pick',
      optionId: 'one',
      then: 'A-one',
    })

    // Session B must NOT have been woken by session A's answer and must remain waiting.
    expect(settledB).toBeNull()
    const midB = await h.sessions.open(sessionB.id)
    const midEntryB = midB.entries.find((e) => e.id === 'e:1') as DecisionEntry
    expect(midEntryB.status).toBe('waiting')
    expect(midEntryB.answer).toBeNull()
    expect(h.sessions.summary(sessionB.id).permissionCount).toBe(1)

    // Session B expires cleanly on its own deadline without hanging.
    const resB = await callB
    expect(resB.structuredContent).toMatchObject({
      ok: true,
      id: 'e:1',
      status: 'expired',
      reason: 'expired',
    })
    const afterB = await h.sessions.open(sessionB.id)
    const afterEntryB = afterB.entries.find((e) => e.id === 'e:1') as DecisionEntry
    expect(afterEntryB.status).toBe('expired')
    expect(afterEntryB.blocking).toBe(false)
    expect(h.sessions.summary(sessionB.id).permissionCount).toBe(0)
  })

  it('keeps retry-by-id queries isolated between colliding e:1 blocking decision cards', async () => {
    const h = createHarness({ decisionUndoGraceMs: 10 })
    await h.sessions.load()
    const sessionA = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo-a' })
    const sessionB = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo-b' })

    const tools = createDecisionTools(h.sessions, { cardWaitMs: 180, callWaitMs: 30 })
    const callerA = { sessionId: sessionA.id, project: '/repo-a', folder: '/repo-a' }
    const callerB = { sessionId: sessionB.id, project: '/repo-b', folder: '/repo-b' }

    const [initialA, initialB] = await Promise.all([
      tools.call(callerA, REQUEST_DECISION_TOOL, decisionToolArgs('A-one', 'A-two')),
      tools.call(callerB, REQUEST_DECISION_TOOL, decisionToolArgs('B-one', 'B-two')),
    ])
    expect(initialA.structuredContent).toMatchObject({
      id: 'e:1',
      status: 'waiting',
      waiting: true,
    })
    expect(initialB.structuredContent).toMatchObject({
      id: 'e:1',
      status: 'waiting',
      waiting: true,
    })

    // Answer only session A and wait for the undo grace window to commit.
    await h.sessions.answerDecision({
      sessionId: sessionA.id,
      entryId: 'e:1',
      kind: 'pick',
      optionId: 'one',
    })

    const retryA = await tools.call(callerA, REQUEST_DECISION_TOOL, { id: 'e:1' })
    expect(retryA.structuredContent).toMatchObject({
      ok: true,
      id: 'e:1',
      status: 'answered',
      optionId: 'one',
      then: 'A-one',
    })

    // Retrying session B before expiry still waits (never receives A's choice).
    const retryBEarly = await tools.call(callerB, REQUEST_DECISION_TOOL, { id: 'e:1' })
    expect(retryBEarly.structuredContent).toMatchObject({
      id: 'e:1',
      status: 'waiting',
      waiting: true,
    })

    // After session B expires, retrying session B returns expired cleanly.
    await vi.waitFor(async () => {
      const snapB = await h.sessions.open(sessionB.id)
      expect((snapB.entries.find((e) => e.id === 'e:1') as DecisionEntry).status).toBe('expired')
    })
    const retryBExpired = await tools.call(callerB, REQUEST_DECISION_TOOL, { id: 'e:1' })
    expect(retryBExpired.structuredContent).toMatchObject({
      ok: true,
      id: 'e:1',
      status: 'expired',
      reason: 'expired',
    })
  })

  it('isolates undo grace timers and blocking state across colliding e:1 decision cards', async () => {
    const h = createHarness({ decisionUndoGraceMs: 80 })
    await h.sessions.load()
    const sessionA = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo-a' })
    const sessionB = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo-b' })

    const decA = h.sessions.decisionCreated(
      sessionA.id,
      customDecisionRequest('A-one', 'A-two', true, 'Decision A'),
      5_000,
    )!
    const decB = h.sessions.decisionCreated(
      sessionB.id,
      customDecisionRequest('B-one', 'B-two', true, 'Decision B'),
      5_000,
    )!
    expect(decA.entryId).toBe('e:1')
    expect(decB.entryId).toBe('e:1')

    let outcomeA: DecisionWaitOutcome | null = null
    void decA.answer!.then((o) => {
      outcomeA = o
    })

    await h.sessions.answerDecision({
      sessionId: sessionA.id,
      entryId: 'e:1',
      kind: 'pick',
      optionId: 'one',
    })
    await h.sessions.answerDecision({
      sessionId: sessionB.id,
      entryId: 'e:1',
      kind: 'pick',
      optionId: 'one',
    })

    // Undo ONLY session A during the grace window.
    const undone = await h.sessions.undoDecision(sessionA.id, 'e:1')
    expect(undone).toEqual({ dispatched: false })
    const reopenedA = await h.sessions.open(sessionA.id)
    const entryA = reopenedA.entries.find((e) => e.id === 'e:1') as DecisionEntry
    expect(entryA.status).toBe('waiting')
    expect(entryA.blocking).toBe(true)
    expect(entryA.answer).toBeNull()

    // Session B commits independently and resolves ONLY session B's waiter.
    expect(await decB.answer).toMatchObject({
      kind: 'answered',
      optionThen: 'B-one',
      answer: { kind: 'pick', optionId: 'one' },
    })
    expect(outcomeA).toBeNull()

    // Re-answering session A with option two resolves session A cleanly.
    await h.sessions.answerDecision({
      sessionId: sessionA.id,
      entryId: 'e:1',
      kind: 'pick',
      optionId: 'two',
    })
    expect(await decA.answer).toMatchObject({
      kind: 'answered',
      optionThen: 'A-two',
      answer: { kind: 'pick', optionId: 'two' },
    })
  })

  it('isolates close, archive, delete, update, and withdraw on colliding e:1 decision cards', async () => {
    const h = createHarness({ decisionUndoGraceMs: 25 })
    await h.sessions.load()

    // 1. Closing session B settles ONLY session B's blocking e:1 waiter.
    const closeA = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo-a' })
    const closeB = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo-b' })
    const waitCloseA = h.sessions.decisionCreated(
      closeA.id,
      customDecisionRequest('A-close', 'A-two'),
      5_000,
    )!
    const waitCloseB = h.sessions.decisionCreated(
      closeB.id,
      customDecisionRequest('B-close', 'B-two'),
      5_000,
    )!
    expect(waitCloseA.entryId).toBe('e:1')
    expect(waitCloseB.entryId).toBe('e:1')

    await h.sessions.close(closeB.id)
    expect(await waitCloseB.answer).toEqual({ kind: 'ended' })
    await h.sessions.answerDecision({
      sessionId: closeA.id,
      entryId: 'e:1',
      kind: 'pick',
      optionId: 'one',
    })
    expect(await waitCloseA.answer).toMatchObject({ kind: 'answered', optionThen: 'A-close' })

    // 2. Archiving session B inside its undo grace window settles B immediately without disturbing A.
    const archH = createHarness({ decisionUndoGraceMs: 200 })
    await archH.sessions.load()
    const archA = await archH.sessions.create({ agentId: 'claude-code', projectPath: '/repo-a' })
    const archB = await archH.sessions.create({ agentId: 'claude-code', projectPath: '/repo-b' })
    const waitArchA = archH.sessions.decisionCreated(
      archA.id,
      customDecisionRequest('A-arch', 'A-two'),
      5_000,
    )!
    const waitArchB = archH.sessions.decisionCreated(
      archB.id,
      customDecisionRequest('B-arch', 'B-two'),
      5_000,
    )!
    expect(waitArchA.entryId).toBe('e:1')
    expect(waitArchB.entryId).toBe('e:1')

    await archH.sessions.answerDecision({
      sessionId: archB.id,
      entryId: 'e:1',
      kind: 'pick',
      optionId: 'one',
    })
    await archH.sessions.archive(archB.id)
    expect(await waitArchB.answer).toEqual({ kind: 'withdrawn' })
    await archH.sessions.answerDecision({
      sessionId: archA.id,
      entryId: 'e:1',
      kind: 'pick',
      optionId: 'one',
    })
    expect(await waitArchA.answer).toMatchObject({ kind: 'answered', optionThen: 'A-arch' })

    // 3. Deleting session B settles ONLY session B's blocking e:1 waiter.
    const delA = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo-a' })
    const delB = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo-b' })
    const waitDelA = h.sessions.decisionCreated(
      delA.id,
      customDecisionRequest('A-del', 'A-two'),
      5_000,
    )!
    const waitDelB = h.sessions.decisionCreated(
      delB.id,
      customDecisionRequest('B-del', 'B-two'),
      5_000,
    )!
    expect(waitDelA.entryId).toBe('e:1')
    expect(waitDelB.entryId).toBe('e:1')

    await h.sessions.delete(delB.id)
    expect(await waitDelB.answer).toEqual({ kind: 'withdrawn' })
    await h.sessions.answerDecision({
      sessionId: delA.id,
      entryId: 'e:1',
      kind: 'pick',
      optionId: 'one',
    })
    expect(await waitDelA.answer).toMatchObject({ kind: 'answered', optionThen: 'A-del' })

    // 4. Updating and withdrawing session B's e:1 settles ONLY session B's waiters.
    const updA = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo-a' })
    const updB = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo-b' })
    const waitUpdA = h.sessions.decisionCreated(
      updA.id,
      customDecisionRequest('A-upd', 'A-two'),
      5_000,
    )!
    const waitUpdB1 = h.sessions.decisionCreated(
      updB.id,
      customDecisionRequest('B-upd-v1', 'B-two'),
      5_000,
    )!
    expect(waitUpdA.entryId).toBe('e:1')
    expect(waitUpdB1.entryId).toBe('e:1')

    const waitUpdB2 = h.sessions.decisionUpdated(
      updB.id,
      'e:1',
      customDecisionRequest('B-upd-v2', 'B-two'),
      5_000,
    )!
    expect(await waitUpdB1.answer).toEqual({ kind: 'withdrawn' })
    h.sessions.decisionWithdrawn(updB.id, 'e:1')
    expect(await waitUpdB2.answer).toEqual({ kind: 'withdrawn' })

    await h.sessions.answerDecision({
      sessionId: updA.id,
      entryId: 'e:1',
      kind: 'pick',
      optionId: 'one',
    })
    expect(await waitUpdA.answer).toMatchObject({ kind: 'answered', optionThen: 'A-upd' })
  })

  it('isolates sibling per-session entry-id waiter maps across sessions with colliding entry ids', async () => {
    const h = createHarness()
    await h.sessions.load()
    const sessionA = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo-a' })
    const sessionB = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo-b' })

    // 1. genuiWaits (`e:1`)
    const genA = h.sessions.genuiCreated(sessionA.id, sampleBlockingGenUiRequest(), 5_000)!
    const genB = h.sessions.genuiCreated(sessionB.id, sampleBlockingGenUiRequest(), 5_000)!
    expect(genA.entryId).toBe('e:1')
    expect(genB.entryId).toBe('e:1')

    let genBSettled = false
    void genB.answer!.then(() => {
      genBSettled = true
    })
    await h.sessions.submitGenUi({
      sessionId: sessionA.id,
      entryId: 'e:1',
      action: 'confirm-a',
      state: { from: 'A' },
    })
    expect(await genA.answer).toMatchObject({
      kind: 'submitted',
      submission: { action: 'confirm-a', state: { from: 'A' } },
    })
    expect(genBSettled).toBe(false)
    await h.sessions.dismissGenUi(sessionB.id, 'e:1')
    expect(await genB.answer).toEqual({ kind: 'dismissed' })

    // 2. deviceWaits (`e:2`)
    const devA = h.sessions.deviceAccessAsked(sessionA.id, 'dev-1', 'Phone A', 5_000)
    const devB = h.sessions.deviceAccessAsked(sessionB.id, 'dev-1', 'Phone B', 5_000)
    let devBSettled = false
    void devB.then(() => {
      devBSettled = true
    })
    h.sessions.answerDeviceAccess(sessionA.id, 'e:2', 'session')
    expect(await devA).toBe('session')
    expect(devBSettled).toBe(false)
    h.sessions.answerDeviceAccess(sessionB.id, 'e:2', 'deny')
    expect(await devB).toBe('deny')

    // 3. surfaceWaits (`e:3`)
    const surfA = h.sessions.surfaceAccessAsked(
      sessionA.id,
      { surface: 'terminal', id: 't-1', name: 'zsh' },
      { readOnly: true },
      5_000,
    )
    const surfB = h.sessions.surfaceAccessAsked(
      sessionB.id,
      { surface: 'terminal', id: 't-1', name: 'zsh' },
      { readOnly: true },
      5_000,
    )
    let surfBSettled = false
    void surfB.then(() => {
      surfBSettled = true
    })
    h.sessions.answerSurfaceAccess(sessionA.id, 'e:3', 'allow')
    expect(await surfA).toBe('allow')
    expect(surfBSettled).toBe(false)
    h.sessions.answerSurfaceAccess(sessionB.id, 'e:3', 'deny')
    expect(await surfB).toBe('deny')

    // 4. settingsWaits (`e:4`)
    const settingsAsk = {
      items: [
        {
          id: 'appearance.color-mode',
          place: 'Appearance',
          name: 'Color mode',
          from: { value: 'light', text: 'Light' },
          to: { value: 'dark', text: 'Dark' },
          section: 'general' as const,
          item: null,
          row: 'appearance.color-mode',
        },
      ],
    }
    const setA = h.sessions.settingsAsked(sessionA.id, settingsAsk, 5_000)!
    const setB = h.sessions.settingsAsked(sessionB.id, settingsAsk, 5_000)!
    expect(setA.entryId).toBe('e:4')
    expect(setB.entryId).toBe('e:4')
    let setBSettled = false
    void setB.answer.then(() => {
      setBSettled = true
    })
    h.sessions.answerSettings(sessionA.id, 'e:4', 'change')
    expect(await setA.answer).toEqual({ decision: 'change' })
    expect(setBSettled).toBe(false)
    h.sessions.answerSettings(sessionB.id, 'e:4', 'keep')
    expect(await setB.answer).toEqual({ decision: 'keep' })

    // 5. mcpWaits (`e:5`)
    const mcpAsk = {
      action: 'switch' as const,
      server: null,
      items: [
        {
          serverId: 'srv-1',
          title: 'Server 1',
          target: { kind: 'server' as const },
          from: false,
          to: true,
        },
      ],
    }
    const mcpA = h.sessions.mcpAsked(sessionA.id, mcpAsk, 5_000)!
    const mcpB = h.sessions.mcpAsked(sessionB.id, mcpAsk, 5_000)!
    expect(mcpA.entryId).toBe('e:5')
    expect(mcpB.entryId).toBe('e:5')
    let mcpBSettled = false
    void mcpB.answer.then(() => {
      mcpBSettled = true
    })
    h.sessions.answerMcp(sessionA.id, 'e:5', 'confirm')
    expect(await mcpA.answer).toEqual({ decision: 'confirm' })
    expect(mcpBSettled).toBe(false)
    h.sessions.answerMcp(sessionB.id, 'e:5', 'decline')
    expect(await mcpB.answer).toEqual({ decision: 'decline' })

    // 6. extensionWaits (`e:6`)
    const extAsk = {
      action: 'switch' as const,
      install: null,
      items: [
        {
          id: 'ext-1',
          kind: 'skill' as const,
          title: 'Skill 1',
          field: 'enabled' as const,
          from: false,
          to: true,
        },
      ],
    }
    const extA = h.sessions.extensionAsked(sessionA.id, extAsk, 5_000)!
    const extB = h.sessions.extensionAsked(sessionB.id, extAsk, 5_000)!
    expect(extA.entryId).toBe('e:6')
    expect(extB.entryId).toBe('e:6')
    let extBSettled = false
    void extB.answer.then(() => {
      extBSettled = true
    })
    h.sessions.answerExtension(sessionA.id, 'e:6', 'confirm')
    expect(await extA.answer).toEqual({ decision: 'confirm' })
    expect(extBSettled).toBe(false)
    h.sessions.answerExtension(sessionB.id, 'e:6', 'decline')
    expect(await extB.answer).toEqual({ decision: 'decline' })

    // 7. routineWaits (`e:7`)
    const routineAsk = {
      action: 'run' as const,
      routineId: 'rtn-1',
      routine: {
        name: 'Daily check',
        prompt: 'Run checks',
        schedule: { kind: 'cron' as const, expression: '0 9 * * *' },
        projectPath: '/repo-a',
        agentId: 'claude-code' as const,
        model: null,
        effort: null,
        scope: { level: 'read' as const, web: false },
        timeLimitMinutes: 15 as const,
        enabled: true,
      },
      before: null,
      sessions: null,
    }
    const rtnA = h.sessions.routineAsked(sessionA.id, routineAsk, 5_000)!
    const rtnB = h.sessions.routineAsked(sessionB.id, routineAsk, 5_000)!
    expect(rtnA.entryId).toBe('e:7')
    expect(rtnB.entryId).toBe('e:7')
    let rtnBSettled = false
    void rtnB.answer.then(() => {
      rtnBSettled = true
    })
    h.sessions.answerRoutine(sessionA.id, 'e:7', 'confirm')
    expect(await rtnA.answer).toEqual({ decision: 'confirm' })
    expect(rtnBSettled).toBe(false)
    h.sessions.answerRoutine(sessionB.id, 'e:7', 'decline')
    expect(await rtnB.answer).toEqual({ decision: 'decline' })

    // 8. marketWaits & marketAnswering (`e:8`)
    const marketAsk = {
      action: 'publish' as const,
      item: {
        name: 'Sample skill',
        slug: 'sample-skill',
        kind: 'skill' as const,
        harness: null,
        description: 'Sample',
      },
      listingId: null,
      version: '1.0.0',
      previous: null,
      installs: 0,
      visibility: 'public' as const,
      notes: null,
      adds: [],
      runs: [],
      manifest: 'SKILL.md',
      folder: '/repo-a',
      files: [],
      bytes: 0,
      changes: null,
      publisher: { suggested: 'demo' },
    }
    const mktA = h.sessions.marketAsked(sessionA.id, marketAsk, 5_000)!
    const mktB = h.sessions.marketAsked(sessionB.id, marketAsk, 5_000)!
    expect(mktA.entryId).toBe('e:8')
    expect(mktB.entryId).toBe('e:8')
    let releasePublisherA!: () => void
    const answeringA = h.sessions.answerMarket(
      sessionA.id,
      'e:8',
      { decision: 'confirm', handle: 'demo' },
      () =>
        new Promise<void>((resolve) => {
          releasePublisherA = resolve
        }),
    )
    // While session A's `e:8` is in `marketAnswering`, session B's `e:8` must still be answerable.
    await h.sessions.answerMarket(sessionB.id, 'e:8', { decision: 'later' }, async () => {})
    expect(await mktB.answer).toEqual({ decision: 'later' })
    releasePublisherA()
    await answeringA
    expect(await mktA.answer).toEqual({ decision: 'confirm', visibility: null, notes: null })

    // 9. botWaits (`e:9`)
    const botAsk = {
      action: 'create' as const,
      botId: null,
      bot: {
        name: 'Helper',
        handle: 'helper',
        description: 'Bot',
        avatar: { kind: 'preset' as const, preset: 'fox' as const, palette: 'fox' as const },
        agentId: 'claude-code' as const,
        model: null,
        effort: null,
        targets: [],
        scope: { level: 'read' as const, web: false },
        limits: {
          maxConcurrent: 1,
          maxDaily: 10,
          timeLimitMinutes: 15 as const,
          maxUnattendedRounds: 3,
        },
      },
      before: null,
      sessions: null,
    }
    const botA = h.sessions.botAsked(sessionA.id, botAsk, 5_000)!
    const botB = h.sessions.botAsked(sessionB.id, botAsk, 5_000)!
    expect(botA.entryId).toBe('e:9')
    expect(botB.entryId).toBe('e:9')
    let botBSettled = false
    void botB.answer.then(() => {
      botBSettled = true
    })
    h.sessions.answerBotChange(sessionA.id, 'e:9', 'confirm')
    expect(await botA.answer).toMatchObject({ decision: 'confirm' })
    expect(botBSettled).toBe(false)
    h.sessions.answerBotChange(sessionB.id, 'e:9', 'decline')
    expect(await botB.answer).toEqual({ decision: 'decline' })

    // 10. botSshWaits (`e:10`)
    const botSshDraft = {
      botId: 'bot-1',
      botName: 'Helper',
      serverId: 'srv-1',
      alias: 'prod',
      endpoint: 'root@prod:22',
      production: true,
      current: 'none' as const,
      level: 'read' as const,
      reason: 'Inspect logs',
    }
    const sshA = h.sessions.botSshAccessAsked(sessionA.id, botSshDraft, 5_000)!
    const sshB = h.sessions.botSshAccessAsked(sessionB.id, botSshDraft, 5_000)!
    expect(sshA.entryId).toBe('e:10')
    expect(sshB.entryId).toBe('e:10')
    let sshBSettled = false
    void sshB.answer.then(() => {
      sshBSettled = true
    })
    h.sessions.answerBotSshAccess(sessionA.id, 'e:10', 'allow_once', 'read')
    expect(await sshA.answer).toEqual({ decision: 'allow_once', level: 'exec' })
    expect(sshBSettled).toBe(false)
    h.sessions.answerBotSshAccess(sessionB.id, 'e:10', 'decline')
    expect(await sshB.answer).toEqual({ decision: 'decline' })
  })
})
