// Verifies SessionManager.updateBotHandoffEntry persistence and safety boundaries:
// - updates closed unarchived source sessions after host restart without spawning an agent process;
// - skips archived source sessions without unarchiving or reviving them;
// - skips deleted source sessions cleanly.

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotHandoffEntry, StopReason, ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { StoredThread, ThreadWrite } from '../threads/model'
import type { ThreadStore } from '../threads/store'

function makeMemoryThreadStore() {
  const bySession = new Map<
    string,
    {
      head: StoredThread['head']
      session: StoredThread['session']
      entries: Map<string, { pos: number; entry: ThreadEntry }>
    }
  >()

  const store: Partial<ThreadStore> = {
    load: vi.fn(async (sessionId: string): Promise<StoredThread | null> => {
      const bucket = bySession.get(sessionId)
      if (!bucket) return null
      const entries = [...bucket.entries.values()]
        .sort((a, b) => a.pos - b.pos)
        .map((item) => ({ pos: item.pos, entry: structuredClone(item.entry) }))
      return {
        head: bucket.head,
        entries,
        session: bucket.session,
        setAside: [],
      }
    }),
    write: vi.fn(async (sessionId: string, change: ThreadWrite) => {
      const existing = bySession.get(sessionId)
      const bucket =
        !existing || change.replace
          ? {
              head: change.head,
              session: change.session ?? {
                title: null,
                config: [],
                commands: [],
                usage: null,
                subagent: null,
                context: null,
                sideChat: null,
                speed: null,
                lastRequest: null,
              },
              entries: new Map<string, { pos: number; entry: ThreadEntry }>(),
            }
          : existing
      if (!existing || change.replace) {
        bySession.set(sessionId, bucket)
      } else {
        bucket.head = change.head
        if (change.session) bucket.session = change.session
      }
      for (const item of change.entries) {
        bucket.entries.set(item.entry.id, {
          pos: item.pos,
          entry: structuredClone(item.entry),
        })
      }
    }),
    page: vi.fn(async () => null),
    origins: vi.fn(async () => []),
    remove: vi.fn(async (ids: string[]) => {
      for (const id of ids) bySession.delete(id)
    }),
  }

  return { store: store as ThreadStore, bySession }
}

describe('SessionManager.updateBotHandoffEntry (#3214)', () => {
  let tmpDir: string
  let projectDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-handoff-sess-'))
    projectDir = path.join(tmpDir, 'repo')
    await mkdir(projectDir, { recursive: true })
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      m.shutdown()
      await m.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  function createHarness(threads: ThreadStore) {
    let target: SessionTarget | null = null
    const ensureReady = vi.fn(async () => runtime)
    const loadSession = vi.fn(async () => ({ config: [], commands: [] }))
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_acpId: string, t: SessionTarget) => {
        target = t
      },
      unregister: () => {},
      newSession: async () => ({
        sessionId: 'acp-source-1',
        config: [],
        commands: [],
      }),
      loadSession,
      prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
      cancel: async () => {},
    }
    const runtime = {
      agentId: 'claude-code' as const,
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady,
        name: () => 'Claude Code',
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [{ path: projectDir, name: 'repo', missing: false, lastOpenedAt: 1000 }],
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(tmpDir, () => {}),
      returned: returnedFile(tmpDir, () => {}),
      portOpen: () => false,
      threads,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, {
        get: () => () => {},
      }),
      settings: () => ({ startModes: {} }) as never,
    })
    managers.push(sessions)
    return { sessions, ensureReady, loadSession, getTarget: () => target }
  }

  it('revives a closed unarchived source session after restart without spawning an agent, and skips archived or deleted sessions', async () => {
    const memoryThreads = makeMemoryThreadStore()

    // 1. Create a regular user session and add a bot_handoff entry.
    const first = createHarness(memoryThreads.store)
    await first.sessions.load()
    const created = await first.sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
    })
    // Trigger one prompt so the session record is saved to disk.
    await first.sessions.queue(created.id, [{ type: 'text', text: 'Initial message' }])
    await vi.waitFor(() => expect(first.sessions.summary(created.id).status).toBe('ready'))

    const entryId = first.sessions.addBotHandoffEntry(created.id, {
      botId: 'bot-aabbcc112233',
      botName: 'Ops Bot',
      botHandle: 'ops',
      botSessionId: 'main-1',
      prompt: 'Fix flaky tests',
    })
    expect(entryId).toBeTruthy()
    first.sessions.shutdown()
    await first.sessions.flush()

    // 2. Restart SessionManager: source session is closed (not open in memory).
    const second = createHarness(memoryThreads.store)
    await second.sessions.load()
    await second.sessions.updateBotHandoffEntry(created.id, entryId!, {
      status: 'completed',
      summary: 'All flaky tests fixed.',
      dispatches: [
        {
          requestId: 'req-1',
          title: 'Fix flaky tests',
          status: 'delivered',
          sessionId: 'work-1',
          targetHostId: null,
          projectPath: projectDir,
          projectName: 'repo',
        },
      ],
    })
    await second.sessions.flush()

    // Must not spawn/open an agent process just to update the persisted handoff card.
    expect(second.ensureReady).not.toHaveBeenCalled()
    expect(second.loadSession).not.toHaveBeenCalled()

    const storedAfterUpdate = await memoryThreads.store.load(created.id)
    const updatedEntry = storedAfterUpdate?.entries
      .map((item) => item.entry)
      .find((e): e is BotHandoffEntry => e.id === entryId && e.kind === 'bot_handoff')
    expect(updatedEntry).toMatchObject({
      status: 'completed',
      summary: 'All flaky tests fixed.',
      dispatches: [
        expect.objectContaining({
          requestId: 'req-1',
          status: 'delivered',
          sessionId: 'work-1',
        }),
      ],
    })

    // 3. Archive the source session: further updates must skip cleanly without unarchiving.
    await second.sessions.archive(created.id, true)
    await second.sessions.updateBotHandoffEntry(created.id, entryId!, {
      status: 'failed',
      summary: 'Should not overwrite archived session',
    })
    expect(second.sessions.summary(created.id).archivedAt).toEqual(expect.any(Number))
    const storedAfterArchive = await memoryThreads.store.load(created.id)
    const archivedEntry = storedAfterArchive?.entries
      .map((item) => item.entry)
      .find((e): e is BotHandoffEntry => e.id === entryId && e.kind === 'bot_handoff')
    expect(archivedEntry?.summary).toBe('All flaky tests fixed.')

    // 4. Deleted source session: update must be a safe no-op.
    await second.sessions.delete(created.id)
    await expect(
      second.sessions.updateBotHandoffEntry(created.id, entryId!, {
        status: 'failed',
        summary: 'Ignored',
      }),
    ).resolves.toBeUndefined()
  })
})
