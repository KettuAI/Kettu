import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ALREADY_ANSWERED } from '@shared/agent-host'
import { buildDecisionFallbackMarkdown, type DecisionOption } from '@shared/decision'
import { pendingRequest } from '@shared/pending-requests'
import { needsYou } from '@shared/session-groups'
import type { DecisionEntry, ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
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

function sampleDecisionRequest(blocking = false): DecisionCreateRequest {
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
    title: 'Which header density?',
    context: 'Compare before we update the rest of the toolbar.',
    options,
    compare: 'swipe',
    blocking,
    fallbackMarkdown: buildDecisionFallbackMarkdown(
      'Which header density?',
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

function createHarness(opts: { decisionUndoGraceMs?: number; threads?: ThreadDb } = {}) {
  let seq = 0
  const prompts: { sessionId: string; blocks: unknown[] }[] = []
  let promptGate: { resolve: () => void } | null = null
  const prompt = vi.fn(async (sessionId: string, blocks: unknown[]) => {
    prompts.push({ sessionId, blocks })
    if (promptGate) {
      await new Promise<void>((resolve) => {
        promptGate!.resolve = resolve
      })
    }
    return { stopReason: 'end_turn', tokens: null, models: null }
  })
  const cancel = vi.fn(async () => {
    promptGate?.resolve()
    promptGate = null
  })
  const connection = {
    newSession: async () => ({ sessionId: `acp-${++seq}`, config: [] }),
    prompt,
    cancel,
    deleteSession: async () => {},
    register: () => {},
    unregister: () => {},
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

  const attention: unknown[] = []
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
        capabilities: { prompt: { image: false, audio: false, embeddedContext: false } },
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
        attention: (...args: unknown[]) => {
          attention.push(args)
        },
      },
      { get: (target, prop) => Reflect.get(target, prop) ?? (() => {}) },
    ) as unknown as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
    timings: {
      decisionUndoGraceMs: opts.decisionUndoGraceMs ?? 40,
      checkpointMs: 5,
    },
  })
  managers.push(sessions)

  return {
    sessions,
    threads,
    prompts,
    prompt,
    cancel,
    attention,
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

describe('SessionManager decision lifecycle', () => {
  it('tracks non-blocking decisions in permissionCount, sessions.requests (with PNG bytes), and cold reload', async () => {
    const h = createHarness()
    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'Propose header options' }])

    const dec = h.sessions.decisionCreated(created.id, sampleDecisionRequest(false))
    expect(dec).not.toBeNull()
    expect(dec!.version).toBe(1)

    const summary = h.sessions.summary(created.id)
    expect(summary.permissionCount).toBe(1)
    expect(needsYou(summary)).toBe(true)

    const reqs = await h.sessions.requests(created.id, 'inline')
    expect(reqs.entries).toHaveLength(1)
    const entry = reqs.entries[0] as DecisionEntry
    expect(pendingRequest(entry)).toEqual({
      kind: 'decision',
      entryId: dec!.entryId,
      title: 'Which header density?',
      optionCount: 2,
    })
    const firstImg = entry.fallbackImages?.[0]?.image
    expect(firstImg && firstImg.kind === 'image' && 'data' in firstImg ? firstImg.data : null).toBe(
      TINY_PNG.toString('base64'),
    )

    // Shutdown and flush, then reload into a fresh SessionManager (cold record, not live).
    h.sessions.shutdown()
    await h.sessions.flush()
    const cold = createHarness({ threads: h.threads })
    await cold.sessions.load()
    expect(cold.sessions.summary(created.id).permissionCount).toBe(1)
    const coldReqs = await cold.sessions.requests(created.id)
    expect(coldReqs.entries).toHaveLength(1)
    expect(pendingRequest(coldReqs.entries[0]!)).toMatchObject({
      kind: 'decision',
      entryId: dec!.entryId,
    })
  })

  it('enforces first-answer-wins, silent undo within grace window, and hold-on undo after dispatch', async () => {
    const h = createHarness({ decisionUndoGraceMs: 50 })
    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo' })
    await h.sessions.prompt(created.id, [{ type: 'text', text: 'Show me options' }])
    await vi.waitFor(() => {
      expect(h.prompts).toHaveLength(1)
      expect(h.sessions.summary(created.id).status).toBe('ready')
    })
    h.prompts.length = 0
    const dec = h.sessions.decisionCreated(created.id, sampleDecisionRequest(false))!

    // Answer and immediately undo within the grace window: nothing is sent to the agent.
    await h.sessions.answerDecision({
      sessionId: created.id,
      entryId: dec.entryId,
      kind: 'pick',
      optionId: 'compact',
      note: 'Use subtle divider',
    })
    expect(h.sessions.summary(created.id).permissionCount).toBe(0)
    expect(h.prompts).toHaveLength(0)

    const silentUndo = await h.sessions.undoDecision(created.id, dec.entryId)
    expect(silentUndo).toEqual({ dispatched: false })
    expect(h.sessions.summary(created.id).permissionCount).toBe(1)

    // Wait past the grace window to confirm the cancelled dispatch never fires.
    await new Promise((r) => setTimeout(r, 80))
    expect(h.prompts).toHaveLength(0)

    // Answer again and let the grace window expire: wakes the session with FromKettuEvent.
    await h.sessions.answerDecision({
      sessionId: created.id,
      entryId: dec.entryId,
      kind: 'pick',
      optionId: 'compact',
      note: 'Keep it crisp',
    })

    // Second answer elsewhere is refused with ALREADY_ANSWERED.
    await expect(
      h.sessions.answerDecision({
        sessionId: created.id,
        entryId: dec.entryId,
        kind: 'none',
      }),
    ).rejects.toMatchObject({
      code: 'not_found',
      data: { reason: ALREADY_ANSWERED },
    })

    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))
    const firstText = (h.prompts[0]!.blocks[0] as { text: string }).text
    expect(firstText).toContain('A · Compact header')
    expect(firstText).toContain('Switch header to compact spacing')
    expect(firstText).toContain('Keep it crisp')

    // The thread records a FromKettuEvent decision_answer entry.
    const snapAfterPick = await h.sessions.open(created.id)
    const answerMsg = snapAfterPick.entries.find(
      (e): e is Extract<ThreadEntry, { kind: 'user' }> =>
        e.kind === 'user' && e.from?.event?.kind === 'decision_answer',
    )
    expect(answerMsg?.from?.event).toMatchObject({
      kind: 'decision_answer',
      decisionId: dec.entryId,
      answer: 'pick',
      optionId: 'compact',
      note: 'Keep it crisp',
    })

    // Undo AFTER dispatch sends "Hold on: the user undid the last choice" and reopens the card.
    const lateUndo = await h.sessions.undoDecision(created.id, dec.entryId)
    expect(lateUndo).toEqual({ dispatched: true })
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    const undoText = (h.prompts[1]!.blocks[0] as { text: string }).text
    expect(undoText).toContain('Hold on: the user undid the last choice')
    expect(h.sessions.summary(created.id).permissionCount).toBe(1)
  })

  it('queues decision answers behind an active turn, cancels only blocking decisions on stop, and withdraws on archive', async () => {
    const h = createHarness({ decisionUndoGraceMs: 10 })
    await h.sessions.load()
    const created = await h.sessions.create({ agentId: 'claude-code', projectPath: '/repo' })

    // Start a running turn and hold it open.
    h.holdPrompts()
    const turnPromise = h.sessions.prompt(created.id, [{ type: 'text', text: 'Work on step 1' }])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1))

    // Post one blocking decision and one non-blocking decision while the turn is running.
    const blocking = h.sessions.decisionCreated(created.id, sampleDecisionRequest(true))!
    const nonBlocking = h.sessions.decisionCreated(created.id, sampleDecisionRequest(false))!
    expect(h.sessions.summary(created.id).permissionCount).toBe(2)

    // Stopping the turn cancels ONLY the blocking decision; the non-blocking one stays waiting.
    await h.sessions.cancel(created.id)
    await turnPromise.catch(() => {})
    const blockingOutcome = await blocking.answer
    expect(blockingOutcome).toEqual({ kind: 'ended' })

    const opened = await h.sessions.open(created.id)
    const blockingEntry = opened.entries.find((e) => e.id === blocking.entryId) as DecisionEntry
    const nonBlockingEntry = opened.entries.find(
      (e) => e.id === nonBlocking.entryId,
    ) as DecisionEntry
    expect(blockingEntry.status).toBe('expired')
    expect(nonBlockingEntry.status).toBe('waiting')
    expect(h.sessions.summary(created.id).permissionCount).toBe(1)

    // Updating the non-blocking decision bumps version to v2 and keeps v1 in history.
    const v2 = h.sessions.decisionUpdated(created.id, nonBlocking.entryId, {
      ...sampleDecisionRequest(false),
      title: 'Which header density? (v2)',
    })
    expect(v2?.version).toBe(2)
    const afterV2 = (await h.sessions.open(created.id)).entries.find(
      (e) => e.id === nonBlocking.entryId,
    ) as DecisionEntry
    expect(afterV2.version).toBe(2)
    expect(afterV2.history).toHaveLength(1)
    expect(afterV2.history?.[0]?.version).toBe(1)

    // Archiving withdraws any remaining waiting decision cards.
    await h.sessions.archive(created.id, true)
    const afterArchive = (await h.sessions.open(created.id)).entries.find(
      (e) => e.id === nonBlocking.entryId,
    ) as DecisionEntry
    expect(afterArchive.status).toBe('withdrawn')
    expect(h.sessions.summary(created.id).permissionCount).toBe(0)
  })
})
