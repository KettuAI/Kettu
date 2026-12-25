import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CommentBatchMessage } from '@shared/artifact-comments'
import type { StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import { ArtifactStore } from '../artifacts/store'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import { startThreadService } from '../threads/service'
import { ThreadStoreError, type ThreadStore } from '../threads/store'
import {
  commentBatchStateOf,
  discardHeldBatchEntries,
  type HeldQueueEntryLike,
} from './comment-batches'

function threadsAt(folder: string): { store: ThreadStore; close: () => Promise<void> } {
  const pending = new Map<number, { resolve(value: unknown): void; reject(e: unknown): void }>()
  let next = 0
  const handle = startThreadService(
    { file: path.join(folder, 'state', 'threads.db'), contentDir: path.join(folder, 'content') },
    (reply) => {
      if (reply.type !== 'result' && reply.type !== 'error') return
      const waiting = pending.get(reply.id)
      pending.delete(reply.id)
      if (reply.type === 'result') waiting?.resolve(reply.value)
      else waiting?.reject(new ThreadStoreError(reply.message, reply.code, reply.data))
    },
  )
  const ask =
    (op: 'artifact' | 'runtime') =>
    (name: string, params: unknown): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const id = ++next
        pending.set(id, { resolve, reject })
        handle({ id, op, call: { name, params } as never })
      })
  const close = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const id = ++next
      pending.set(id, { resolve: () => resolve(), reject })
      handle({ id, op: 'close' })
    })
  return {
    store: {
      artifact: ask('artifact'),
      runtime: ask('runtime'),
      read: async () => null,
      write: async () => {},
      append: async () => {},
      update: async () => {},
      remove: async () => {},
    } as unknown as ThreadStore,
    close,
  }
}

const dirs: string[] = []
const closers: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function batchMeta(batchId: string, artifactId: string, threadId: string): CommentBatchMessage {
  return {
    batchId,
    artifactId,
    title: 'Page',
    items: [{ threadId, n: 1, text: 'Fix heading', where: 'Page' }],
  }
}

describe('session comment-batch stop and queue helpers (#11430)', () => {
  it('removes a stopped queued comment batch from SessionManager so drainQueue never dispatches it', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-session-batch-stop-'))
    dirs.push(dir)
    const project = path.join(dir, 'repo')
    await mkdir(project, { recursive: true })

    let releaseTurn1!: () => void
    const turn1Gate = new Promise<void>((resolve) => {
      releaseTurn1 = resolve
    })
    const promptsSent: string[] = []
    let turnNumber = 0

    const connection = {
      isClosed: false,
      register: () => {},
      unregister: () => {},
      reopen: () => {},
      newSession: async () => ({ sessionId: 'acp-batch-stop', config: [] }),
      setConfigOption: async () => [],
      loadSession: async () => ({ config: [] }),
      resumeSession: async () => ({ config: [] }),
      listSessions: async () => ({ sessions: [], nextCursor: null }),
      cancel: async () => {},
      prompt: async (_acpId: string, blocks: Array<{ type: string; text?: string }>) => {
        const text = blocks
          .filter((b) => b.type === 'text')
          .map((b) => b.text ?? '')
          .join('\n')
        promptsSent.push(text)
        turnNumber += 1
        if (turnNumber === 1) await turn1Gate
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
    }
    const runtime = {
      agentId: 'codex' as const,
      kettu: false,
      init: {
        name: 'Codex',
        version: '1.0.0',
        capabilities: {
          loadSession: true,
          listSessions: true,
          resumeSession: true,
          closeSession: false,
          deleteSession: false,
          forkSession: false,
          forkAtMessage: false,
          ownTitles: null,
          logout: false,
          steering: false,
          mcpHttp: true,
          mcpSse: false,
          mcpStdio: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
        raw: null,
      },
      connection,
    }
    const agents = {
      has: () => true,
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      name: () => 'Codex',
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      hasContext: () => false,
      refreshLimits: async () => {},
      runtime: () => runtime,
      ensureReady: async () => runtime,
      modelCatalogScope: () => 'codex',
    } as unknown as AgentManager

    const log = () => {}
    const threads = threadsAt(dir)
    const storeRef: { current: ArtifactStore | null } = { current: null }
    const sessions = new SessionManager({
      platform: 'darwin',
      agents,
      projects: {
        list: () => [],
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(dir, log),
      returned: returnedFile(dir, log),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy(
        {},
        {
          get: () => () => {},
        },
      ) as never,
      settings: () => ({ startModes: {} }) as never,
      commentBatches: {
        turnStarted: (sid, bid) => storeRef.current?.onCommentBatchTurnStarted(sid, bid),
        turnEnded: (sid, bids) => storeRef.current?.onCommentBatchTurnEnded(sid, bids),
        dropped: (sid, bid) => storeRef.current?.onCommentBatchDropped(sid, bid),
        queueChanged: (sid) => storeRef.current?.onCommentBatchQueueChanged(sid),
      },
    })
    const store = new ArtifactStore({
      threads: threads.store,
      contentDir: path.join(dir, 'content'),
      log,
      changed: () => {},
      version: () => {},
      activity: () => {},
      cancelSession: (sid) => sessions.cancel(sid),
      removeQueuedCommentBatch: (sid, bid) => sessions.removeQueuedCommentBatch(sid, bid),
      isSessionRunning: (sid) => sessions.runningTurn(sid) !== null,
      hasQueuedMessages: (sid) => sessions.commentBatchState(sid).hasQueued,
      runningCommentBatchIds: (sid) => sessions.commentBatchState(sid).running,
      queuedCommentBatchIds: (sid) => sessions.commentBatchState(sid).queued,
      isQueuePaused: (sid) => sessions.commentBatchState(sid).paused,
    })
    storeRef.current = store
    closers.push(async () => {
      store.stop()
      await sessions.shutdown()
      await threads.close()
    })

    await sessions.load()
    const created = await sessions.create({
      agentId: 'codex',
      projectPath: project,
      prompt: [{ type: 'text', text: 'Unrelated running task' }],
    })
    const sessionId = created.id
    await vi.waitFor(() => expect(promptsSent).toEqual(['Unrelated running task']))

    const { id: artifactId } = await store.create({
      project,
      sessionId,
      title: 'Page',
      files: [{ path: 'index.html', data: Buffer.from('<p>Heading</p>') }],
      pages: 1,
      note: null,
    })
    const thread = await store.addThread(artifactId, {
      anchor: {
        version: 1,
        path: 'index.html',
        page: null,
        offset: 0,
        tag: 'p',
        text: 'Heading',
        missing: false,
      },
      author: { person: 'owner', session: null },
      body: 'Fix heading',
    })

    // Hand over comment batch while the unrelated turn is running, plus queue another normal prompt.
    const batch = await store.startCommentBatch({
      id: artifactId,
      threadIds: [thread.id],
      sessionId,
    })
    expect(batch.status).toBe('queued')
    await sessions.queue(
      sessionId,
      [{ type: 'text', text: 'Apply comment batch prompt' }],
      undefined,
      undefined,
      undefined,
      {
        commentBatch: batchMeta(batch.id, artifactId, thread.id),
      },
    )
    await sessions.queue(sessionId, [{ type: 'text', text: 'Keep unrelated queued message' }])

    expect(sessions.commentBatchState(sessionId).queued.has(batch.id)).toBe(true)

    // Stop the queued comment batch: removes ONLY the batch prompt and returns comment to draft.
    const stopped = await store.stopCommentBatch(artifactId, batch.id)
    expect(stopped.status).toBe('stopped')
    expect(sessions.commentBatchState(sessionId).queued.has(batch.id)).toBe(false)
    expect(sessions.runningTurn(sessionId)).not.toBeNull()

    const [returnedThread] = await store.threads(artifactId)
    expect(returnedThread?.sentAt).toBeNull()
    expect(returnedThread?.comments[0]?.sentAt).toBeNull()

    // Release turn 1 -> drainQueue MUST send ONLY the unrelated queued message, never the stopped batch.
    releaseTurn1()
    await vi.waitFor(() => expect(promptsSent).toHaveLength(2))
    await vi.waitFor(() => expect(sessions.summary(sessionId).status).toBe('ready'))
    expect(promptsSent).toEqual(['Unrelated running task', 'Keep unrelated queued message'])
  })

  it('tracks sending steer attempts as running and discards held undo/edit entries silently on stop', () => {
    const meta = batchMeta(
      'bat_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
      'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
      'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
    )
    const state = commentBatchStateOf(
      {
        turn: { ended: false, commentBatchIds: new Set<string>() },
        thread: { session: { queue: [], queuePaused: false } },
        steeringInFlight: new Map([
          ['q1', { item: { id: 'q1', commentBatch: meta }, phase: 'sending', cancelled: false }],
        ]),
      } as never,
      undefined,
    )
    expect(state.running.has(meta.batchId)).toBe(true)

    const undoMap = new Map<string, HeldQueueEntryLike>()
    const editsMap = new Map<string, Map<string, HeldQueueEntryLike>>()
    let droppedMeta = 0
    const heldUndo: HeldQueueEntryLike = {
      item: { id: 'q1', content: [], at: 1, commentBatch: meta },
      timer: null,
      kettuMeta: {
        onDropped: () => {
          droppedMeta += 1
        },
      },
    }
    const heldEdit: HeldQueueEntryLike = {
      item: { id: 'q2', content: [], at: 2, commentBatch: meta },
      timer: null,
    }
    undoMap.set('s1', heldUndo)
    editsMap.set('s1', new Map([['q2', heldEdit]]))

    expect(discardHeldBatchEntries(undoMap, editsMap, 's1', meta.batchId)).toBe(true)
    expect(undoMap.size).toBe(0)
    expect(editsMap.size).toBe(0)
    expect(heldUndo.discarded).toBe(true)
    expect(heldEdit.discarded).toBe(true)
    expect(droppedMeta).toBe(1)
  })
})
