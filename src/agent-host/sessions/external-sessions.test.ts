import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXTERNAL_ABILITIES } from '@shared/external-bots'
import { threadEntries, type AgentId, type ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import { ExternalChats } from '../external/chats'
import { ExternalConnection } from '../external/connection'
import type { ExternalClient, ExternalMessage } from '../external/types'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import { ThreadDb } from '../threads/db'
import type { ThreadStore } from '../threads/store'
import type { SessionEvents } from './deps'
import { assertKeepsAgent } from './external-sessions'
import { turnRoundOf } from './stored-entries'

const tempDirs: string[] = []
const managers: SessionManager[] = []
const dbs: ThreadDb[] = []
const connections: ExternalConnection[] = []

afterEach(async () => {
  for (const conn of connections.splice(0)) conn.close()
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  for (const db of dbs.splice(0)) db.close()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('assertKeepsAgent', () => {
  it('moves no conversation of an external account to an agent of this computer', () => {
    expect(() => assertKeepsAgent({ agentId: 'claude-code~work' })).not.toThrow()
    expect(() => assertKeepsAgent({ agentId: 'external~cue-0123456789ab' })).toThrow(
      'external account',
    )
  })
})

describe('SessionManager with ExternalConnection first-read history ordering', () => {
  it('persists reordered history ahead of an already-checkpointed user entry without SQLite conflicts or false turn output', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-ext-session-'))
    tempDirs.push(dir)
    const repoDir = path.join(dir, 'repo')
    await mkdir(repoDir, { recursive: true })

    const db = ThreadDb.open(path.join(dir, 'threads.db'), () => {})
    dbs.push(db)
    const writeErrors: unknown[] = []
    const threads = {
      write: async (sessionId: string, change: Parameters<ThreadDb['write']>[1]) => {
        try {
          db.write(sessionId, change)
        } catch (error) {
          writeErrors.push(error)
          throw error
        }
      },
      load: async (sessionId: string) => db.load(sessionId),
      page: async (sessionId: string, before: number | null, limit: number, from?: number) =>
        db.page(sessionId, before, limit, from),
      entries: async (sessionId: string, ids: readonly string[]) => db.entries(sessionId, ids),
      blob: async (sessionId: string, hash: string) => db.blob(sessionId, hash),
      delete: async (sessionId: string) => {
        db.delete(sessionId)
      },
      close: async () => {},
    } as unknown as ThreadStore

    const messages: ExternalMessage[] = [
      { kind: 'user', id: 'h1', at: 1000, text: 'Old user', files: [], ref: null },
      {
        kind: 'agent',
        id: 'h2',
        at: 2000,
        text: 'Old assistant',
        files: [],
        streaming: false,
        proactive: false,
      },
    ]

    let releaseRead!: () => void
    const readPaused = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    let readStarted!: () => void
    const firstReadStarted = new Promise<void>((resolve) => {
      readStarted = resolve
    })
    let releaseSend!: () => void
    const sendPaused = new Promise<void>((resolve) => {
      releaseSend = resolve
    })
    let sendStarted!: () => void
    const firstSendStarted = new Promise<void>((resolve) => {
      sendStarted = resolve
    })
    let reads = 0

    const client: ExternalClient = {
      provider: 'muse',
      abilities: EXTERNAL_ABILITIES.muse,
      turnPollMs: 2,
      idlePollMs: 100_000,
      account: async () => ({ id: 'acc-1', name: 'Demo', email: null }),
      conversations: async () => [],
      read: async () => {
        if (++reads === 1) {
          readStarted()
          await readPaused
        }
        return { messages: [...messages], working: false, asks: [] }
      },
      send: async (conversation, message) => {
        sendStarted()
        await sendPaused
        messages.push({
          kind: 'user',
          id: 'm-new',
          at: 3000,
          text: message.text,
          files: [],
          ref: null,
        })
        messages.push({
          kind: 'agent',
          id: 'm-reply',
          at: 4000,
          text: `Answer to ${message.text}`,
          files: [],
          streaming: false,
          proactive: false,
        })
        return { conversation: conversation ?? 'main', messageId: null, ref: null }
      },
      close: () => {},
    }

    const chats = new ExternalChats(path.join(dir, 'chats.json'), Date.now, () => {})
    await chats.load()
    const agentId = 'external~muse-0123456789ab' as AgentId
    const connection = new ExternalConnection({
      client,
      chats,
      hooks: {
        traffic: () => {},
        account: () => {},
        authState: () => {},
        ignored: () => {},
        log: () => {},
      },
      conversationOf: () => 'main',
      started: () => {},
      wake: () => {},
      state: () => {},
      receives: () => true,
      accountId: 'acc-1',
      speed: 1000,
    })
    connections.push(connection)
    const init = await connection.initialize()

    const diagnostics = new Diagnostics(path.join(dir, 'diag.log'))
    const runtime = { init, connection }
    const agents = {
      has: (id: AgentId) => id === agentId,
      name: () => 'Muse',
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: { steering: false }, signIn: 'signed-in', limits: [] }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager

    const events = new Proxy({}, { get: () => () => {} }) as SessionEvents
    const projects = {
      list: () => [repoDir],
      find: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects
    const scratch = {
      contains: () => false,
      create: async () => dir,
    } as unknown as ScratchFolders

    const sessions = new SessionManager({
      agents,
      projects,
      scratch,
      file: sessionsFile(dir, () => {}),
      returned: returnedFile(dir, () => {}),
      portOpen: () => true,
      threads,
      reportsDir: path.join(dir, 'reports'),
      diagnostics,
      git: () => null,
      events,
      settings: () => ({ startModes: {} }) as never,
      platform: process.platform,
    })
    managers.push(sessions)
    await sessions.load()

    const summary = await sessions.create({ agentId, projectPath: repoDir })
    await firstReadStarted

    // Send a message with an inline image before the first history read completes.
    const sendPromise = sessions.prompt(summary.id, [
      { type: 'text', text: 'Fresh question' },
      {
        type: 'ref',
        ref: { kind: 'image', mimeType: 'image/png', data: Buffer.from('img').toString('base64') },
      },
    ])

    const internals = sessions as unknown as {
      live: Map<
        string,
        {
          thread: { order: string[]; byId: Record<string, ThreadEntry> }
          turn: { entryId: string | null; hadOutput: boolean } | null
          unread: boolean
        }
      >
      flushed(live: unknown): Promise<void>
    }
    const live = internals.live.get(summary.id)!
    // Wait until prompt() adds the user entry, then force a SQLite checkpoint at pos 0.
    await expect.poll(() => live.thread.order.length).toBe(1)
    await internals.flushed(live)
    expect(db.load(summary.id)?.entries.map(({ entry }) => entry.kind)).toEqual(['user'])

    // Release the first history read while send() is still paused so we inspect mid-turn state.
    releaseRead()
    await firstSendStarted

    const midEntries = threadEntries(live.thread)
    expect(midEntries.map((entry) => entry.kind)).toEqual(['user', 'agent', 'user'])
    expect(midEntries[2]!.id).toBe(live.turn!.entryId)
    expect(midEntries[2]!.kind === 'user' ? midEntries[2]!.content : []).toHaveLength(2)
    // Prepending historical agent entries must not mark the active turn as having output.
    expect(live.turn!.hadOutput).toBe(false)
    expect(turnRoundOf(live.thread, live.turn!.entryId!)).toBe(2)
    expect(live.unread).toBe(false)

    // Checkpoint after truncate + prepend + re-add must succeed without a position conflict.
    await internals.flushed(live)
    expect(writeErrors).toEqual([])
    const storedMid = db.load(summary.id)
    expect(storedMid?.entries.map(({ entry }) => entry.id)).toEqual(
      midEntries.map((entry) => entry.id),
    )

    // Finish the send and verify the reply lands below the user message and persists cleanly.
    releaseSend()
    await sendPromise
    await expect.poll(() => live.turn).toBeNull()
    await internals.flushed(live)
    expect(writeErrors).toEqual([])

    const finalStored = db.load(summary.id)
    const texts = (finalStored?.entries ?? []).flatMap(({ entry }) => {
      if (entry.kind === 'user') {
        return [`user:${entry.content.find((c) => c.type === 'text')?.text ?? ''}`]
      }
      if (entry.kind === 'agent') return [`agent:${entry.markdown}`]
      return []
    })
    expect(texts).toEqual([
      'user:Old user',
      'agent:Old assistant',
      'user:Fresh question',
      'agent:Answer to Fresh question',
    ])
  })
})
