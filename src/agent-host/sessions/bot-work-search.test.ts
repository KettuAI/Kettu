import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hasPendingBotDelivery, type BotDelivery } from '@shared/bot-delivery'
import { shouldExcludeArchivedBotWorkFromSearch } from '@shared/bots'
import type { ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile, type SessionRecord } from '../storage'
import { inThreadWorker } from '../testing/thread-worker'
import { ThreadStore } from '../threads/store'
import { isBotWorkSearchExcluded } from './bot-work-search'

const NOW = 1_750_000_000_000
const DAY_MS = 24 * 60 * 60 * 1000
const dirs: string[] = []
const stores: ThreadStore[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-bot-work-search-'))
  dirs.push(dir)
  return dir
}

function makeRecord(overrides: Partial<SessionRecord> & { id: string }): SessionRecord {
  return {
    agentId: 'claude-code',
    acpSessionId: `acp-${overrides.id}`,
    projectPath: '/repo/app',
    title: overrides.id,
    createdAt: NOW - 40 * DAY_MS,
    updatedAt: NOW - 35 * DAY_MS,
    lastViewedAt: NOW - 35 * DAY_MS,
    parentId: null,
    origin: 'bot_work',
    bot: { botId: 'bot-1', botName: 'Helper', role: 'work', visibility: 'project' },
    description: null,
    branch: null,
    archivedAt: NOW - 20 * DAY_MS,
    ...overrides,
  }
}

function makeDelivery(overrides: Partial<BotDelivery> = {}): BotDelivery {
  return {
    summary: 'Applied fix',
    checks: [{ name: 'test', ok: true }],
    checksMs: 1200,
    rule: 'push, pr, ci, merge',
    steps: [
      { kind: 'push', state: 'done' },
      { kind: 'pr', state: 'done', pr: 42 },
      { kind: 'ci', state: 'done' },
      { kind: 'merge', state: 'done', into: 'dev' },
    ],
    base: 'dev',
    added: 10,
    removed: 2,
    files: 1,
    reportedAt: NOW - 21 * DAY_MS,
    ...overrides,
  }
}

function archivedIn(records: ReadonlyMap<string, SessionRecord>) {
  return (record: SessionRecord): boolean => {
    let cur: SessionRecord | undefined = record
    const seen = new Set<string>()
    while (cur && !seen.has(cur.id)) {
      if (cur.archivedAt !== undefined) return true
      seen.add(cur.id)
      cur = cur.parentId ? records.get(cur.parentId) : undefined
    }
    return false
  }
}

function entryText(id: string, text: string): ThreadEntry {
  return { kind: 'user', id, content: [{ type: 'text', text }] }
}

describe('bot-work search exclusion helpers', () => {
  it('resolves the search exclusion setting', () => {
    expect(shouldExcludeArchivedBotWorkFromSearch(undefined)).toBe(true)
    expect(shouldExcludeArchivedBotWorkFromSearch({})).toBe(true)
    expect(shouldExcludeArchivedBotWorkFromSearch({ excludeArchivedWorkFromSearch: true })).toBe(
      true,
    )
    expect(shouldExcludeArchivedBotWorkFromSearch({ excludeArchivedWorkFromSearch: false })).toBe(
      false,
    )
  })

  it('classifies pending vs settled BotDelivery states defensively', () => {
    expect(hasPendingBotDelivery(undefined)).toBe(false)
    expect(hasPendingBotDelivery(null)).toBe(false)
    expect(hasPendingBotDelivery(makeDelivery())).toBe(false)
    expect(hasPendingBotDelivery(makeDelivery({ empty: true, steps: [] }))).toBe(false)
    expect(hasPendingBotDelivery(makeDelivery({ choice: 'discard', steps: [] }))).toBe(false)
    expect(
      hasPendingBotDelivery(makeDelivery({ cleanedAt: NOW - 1000, steps: [], rule: null })),
    ).toBe(false)

    // Pending / in-flight / undecided / held / stuck deliveries MUST stay protected.
    expect(
      hasPendingBotDelivery(
        makeDelivery({
          steps: [{ kind: 'ci', state: 'running' }],
          empty: true,
        }),
      ),
    ).toBe(true)
    expect(hasPendingBotDelivery(makeDelivery({ rule: null, steps: [] }))).toBe(true)
    expect(
      hasPendingBotDelivery(
        makeDelivery({
          held: true,
          steps: [
            { kind: 'push', state: 'done' },
            { kind: 'pr', state: 'done', pr: 42 },
            { kind: 'merge', state: 'todo' },
          ],
        }),
      ),
    ).toBe(true)
    expect(
      hasPendingBotDelivery(
        makeDelivery({
          steps: [
            { kind: 'push', state: 'done' },
            { kind: 'pr', state: 'failed' },
          ],
        }),
      ),
    ).toBe(true)
    expect(
      hasPendingBotDelivery(
        makeDelivery({
          steps: [
            { kind: 'push', state: 'done' },
            { kind: 'pr', state: 'done', pr: 42 },
            { kind: 'merge', state: 'todo' },
          ],
        }),
      ),
    ).toBe(true)
  })

  it('excludes only archived bot_work sessions and their archived subagents from search indexing', () => {
    const archivedWork = makeRecord({ id: 'bw-archived' })
    const archivedWorkSub = makeRecord({
      id: 'bw-archived-sub',
      origin: 'subagent',
      parentId: 'bw-archived',
      archivedAt: undefined,
    })
    const activeWork = makeRecord({ id: 'bw-active', archivedAt: undefined })
    const activeWorkSub = makeRecord({
      id: 'bw-active-sub',
      origin: 'subagent',
      parentId: 'bw-active',
      archivedAt: undefined,
    })
    const archivedUser = makeRecord({
      id: 'user-archived',
      origin: 'user',
      bot: undefined,
    })
    const archivedUserSub = makeRecord({
      id: 'user-archived-sub',
      origin: 'subagent',
      parentId: 'user-archived',
      bot: undefined,
      archivedAt: undefined,
    })
    const archivedBotMain = makeRecord({
      id: 'bot-main-archived',
      origin: 'bot_main',
      bot: { botId: 'bot-1', botName: 'Helper', role: 'main' },
    })
    const archivedRoutine = makeRecord({
      id: 'routine-archived',
      origin: 'routine',
      bot: undefined,
    })
    const archivedTask = makeRecord({
      id: 'task-archived',
      origin: 'task',
      bot: undefined,
    })

    const map = new Map<string, SessionRecord>(
      [
        archivedWork,
        archivedWorkSub,
        activeWork,
        activeWorkSub,
        archivedUser,
        archivedUserSub,
        archivedBotMain,
        archivedRoutine,
        archivedTask,
      ].map((r) => [r.id, r]),
    )
    const isArchived = archivedIn(map)
    const check = (record: SessionRecord, excludeArchivedBotWork = true) =>
      isBotWorkSearchExcluded(record, {
        excludeArchivedBotWork,
        isArchived,
        parentOf: (id) => map.get(id),
      })

    expect(check(archivedWork)).toBe(true)
    expect(check(archivedWorkSub)).toBe(true)
    expect(check(activeWork)).toBe(false)
    expect(check(activeWorkSub)).toBe(false)
    expect(check(archivedUser)).toBe(false)
    expect(check(archivedUserSub)).toBe(false)
    expect(check(archivedBotMain)).toBe(false)
    expect(check(archivedRoutine)).toBe(false)
    expect(check(archivedTask)).toBe(false)

    // Opting back in disables exclusion cleanly.
    expect(check(archivedWork, false)).toBe(false)
    expect(check(archivedWorkSub, false)).toBe(false)
  })
})

describe('SessionManager FTS exclusion', () => {
  function setupManager(
    dir: string,
    options: {
      store: ThreadStore
      bots?: { excludeArchivedWorkFromSearch?: boolean }
    },
  ): SessionManager {
    const log = () => {}
    return new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({ capabilities: null }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => null,
      } as unknown as AgentManager,
      projects: {
        list: () => [{ path: '/repo/app', name: 'app', addedAt: 1, lastOpenedAt: 1 }],
        find: (p: string) =>
          p === '/repo/app'
            ? { path: '/repo/app', name: 'app', addedAt: 1, lastOpenedAt: 1 }
            : undefined,
        findPrimary: () => undefined,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(dir, log),
      returned: returnedFile(dir, log),
      portOpen: () => false,
      threads: options.store,
      reportsDir: path.join(dir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, {
        get: () => () => {},
      }),
      settings: () =>
        ({
          startModes: {},
          continueAfterLimit: false,
          bots: {
            maxConcurrent: null,
            allowAgentHandoff: true,
            ...options.bots,
          },
        }) as never,
      now: () => NOW,
    })
  }

  it('excludes archived bot_work sessions from FTS on archive and rebuild while preserving user and bot_main search', async () => {
    const dir = makeTempDir()
    const store = new ThreadStore({
      file: path.join(dir, 'state', 'threads.db'),
      createWorker: (data) => inThreadWorker(data, { startDelayMs: 5, sliceRestMs: 0 }),
      deferSearchIndex: true,
      log: () => {},
    })
    stores.push(store)
    await store.ready

    const file = sessionsFile(dir, () => {})
    const userSess = makeRecord({
      id: 'user-1',
      origin: 'user',
      bot: undefined,
      archivedAt: undefined,
    })
    const botMain = makeRecord({
      id: 'bot-main-1',
      origin: 'bot_main',
      bot: { botId: 'bot-1', botName: 'Helper', role: 'main' },
      archivedAt: undefined,
    })
    const botWork = makeRecord({
      id: 'bot-work-1',
      origin: 'bot_work',
      bot: { botId: 'bot-1', botName: 'Helper', role: 'work', visibility: 'project' },
      archivedAt: undefined,
    })
    const botWorkSub = makeRecord({
      id: 'bot-work-1-sub',
      origin: 'subagent',
      parentId: 'bot-work-1',
      bot: { botId: 'bot-1', botName: 'Helper', role: 'work', visibility: 'project' },
      archivedAt: undefined,
    })
    file.save({ version: 1, sessions: [userSess, botMain, botWork, botWorkSub] })
    await file.flush()

    await store.write('user-1', {
      head: { agentId: 'claude-code', acpSessionId: 'acp-user-1' },
      entries: [{ pos: 0, entry: entryText('u1', 'SHARED_FTS_TOKEN user conversation') }],
    })
    await store.write('bot-main-1', {
      head: { agentId: 'claude-code', acpSessionId: 'acp-bot-main-1' },
      entries: [{ pos: 0, entry: entryText('bm1', 'SHARED_FTS_TOKEN bot main chat') }],
    })
    await store.write('bot-work-1', {
      head: { agentId: 'claude-code', acpSessionId: 'acp-bot-work-1' },
      entries: [{ pos: 0, entry: entryText('bw1', 'SHARED_FTS_TOKEN bot work payload') }],
    })
    await store.write('bot-work-1-sub', {
      head: { agentId: 'claude-code', acpSessionId: 'acp-bot-work-1-sub' },
      entries: [{ pos: 0, entry: entryText('bws1', 'SUBAGENT_ONLY_TOKEN child work') }],
    })

    const sessions = setupManager(dir, { store })
    await sessions.load()
    await sessions.syncSearchIndexExclusions()

    // While unarchived, all three top-level sessions are indexed and searchable.
    await vi.waitFor(async () => {
      const res = await sessions.search('SHARED_FTS_TOKEN')
      expect(res.hits.map((h) => h.sessionId).sort()).toEqual([
        'bot-main-1',
        'bot-work-1',
        'user-1',
      ])
    })

    // Archive user, bot_main (simulated archived), and bot_work -> only bot_work + subagent leave search-4.db.
    await sessions.archive('user-1')
    await sessions.archive('bot-work-1')

    await vi.waitFor(async () => {
      const raw = await store.search(['shared_fts_token'])
      expect(raw.candidates.map((c) => c.sessionId).sort()).toEqual(['bot-main-1', 'user-1'])
      expect((await store.search(['subagent_only_token'])).candidates).toEqual([])
    })

    // Global search with includeArchived still finds archived user & bot_main, never archived bot_work.
    const archivedSearch = await sessions.search('SHARED_FTS_TOKEN', { includeArchived: true })
    expect(archivedSearch.hits.map((h) => h.sessionId).sort()).toEqual(['bot-main-1', 'user-1'])

    // In-session find still works on the archived bot_work session via threads.db fallback.
    const inSessionFind = await sessions.find('bot-work-1', 'SHARED_FTS_TOKEN')
    expect(inSessionFind.matches).toHaveLength(1)

    // Rebuilding search index skips archived bot_work + subagent while preserving user + bot_main.
    await store.rebuildSearchIndex(sessions.searchExcludedSessionIds())
    const afterRebuild = await store.search(['shared_fts_token'])
    expect(afterRebuild.candidates.map((c) => c.sessionId).sort()).toEqual(['bot-main-1', 'user-1'])
    expect((await store.search(['subagent_only_token'])).candidates).toEqual([])

    // Unarchiving bot_work re-includes it in search-4.db.
    await sessions.unarchive('bot-work-1')
    await vi.waitFor(async () => {
      const res = await sessions.search('SHARED_FTS_TOKEN')
      expect(res.hits.map((h) => h.sessionId).sort()).toEqual(['bot-main-1', 'bot-work-1'])
    })

    // Re-archive bot_work, then detach/promote to user -> re-included even while archived.
    await sessions.archive('bot-work-1')
    await vi.waitFor(async () => {
      const raw = await store.search(['shared_fts_token'])
      expect(raw.candidates.map((c) => c.sessionId)).not.toContain('bot-work-1')
    })
    expect(sessions.detachSession('bot-work-1')).toBe(true)
    await vi.waitFor(async () => {
      const res = await sessions.search('SHARED_FTS_TOKEN', { includeArchived: true })
      expect(res.hits.map((h) => h.sessionId).sort()).toEqual([
        'bot-main-1',
        'bot-work-1',
        'user-1',
      ])
    })

    sessions.shutdown()
  })

  it('finds no private Bot work, archived and indexed too, and does not name it as a parent', async () => {
    const dir = makeTempDir()
    const store = new ThreadStore({
      file: path.join(dir, 'state', 'threads.db'),
      createWorker: (data) => inThreadWorker(data, { startDelayMs: 5, sliceRestMs: 0 }),
      deferSearchIndex: true,
      log: () => {},
    })
    stores.push(store)
    await store.ready
    const file = sessionsFile(dir, () => {})
    const work = (id: string, visibility: 'project' | 'bot_private', archivedAt?: number) =>
      makeRecord({
        id,
        origin: 'bot_work',
        title: `Title of ${id}`,
        bot: { botId: 'bot-1', botName: 'Helper', role: 'work', visibility },
        archivedAt,
      })
    const child = (parentId: string) =>
      makeRecord({
        id: `${parentId}-child`,
        origin: 'user',
        parentId,
        bot: undefined,
        archivedAt: NOW,
      })
    const records = [
      work('shown', 'project'),
      work('private', 'bot_private'),
      work('shown-archived', 'project', NOW),
      work('private-archived', 'bot_private', NOW),
      child('shown'),
      child('private'),
    ]
    file.save({ version: 1, sessions: records })
    await file.flush()
    for (const { id } of records.slice(0, 4)) {
      await store.write(id, {
        head: { agentId: 'claude-code', acpSessionId: `acp-${id}` },
        entries: [{ pos: 0, entry: entryText(`${id}-1`, 'a pinecone fell') }],
      })
    }
    const sessions = setupManager(dir, { store, bots: { excludeArchivedWorkFromSearch: false } })
    await sessions.load()
    await sessions.syncSearchIndexExclusions()
    await vi.waitFor(async () => {
      expect((await store.search(['pinecone'])).candidates).toHaveLength(4)
    })

    const found = async (includeArchived: boolean) =>
      (await sessions.search('pinecone', { includeArchived })).hits.map((h) => h.sessionId).sort()
    expect(await found(false)).toEqual(['shown'])
    expect(await found(true)).toEqual(['shown', 'shown-archived'])

    const listed = sessions.listArchived({ includeDescendants: true }).items
    const parentOf = (id: string) => listed.find((item) => item.summary.id === id)?.parentTitle
    expect(parentOf('shown-child')).toBe('Title of shown')
    expect(parentOf('private-child')).toBeNull()

    sessions.shutdown()
  })
})
