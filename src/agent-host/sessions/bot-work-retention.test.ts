import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hasPendingBotDelivery, type BotDelivery } from '@shared/bot-delivery'
import {
  DEFAULT_BOT_ARCHIVED_WORK_RETENTION_DAYS,
  isArchivedBotWorkRetentionDays,
  resolveArchivedBotWorkRetentionDays,
  shouldExcludeArchivedBotWorkFromSearch,
} from '@shared/bots'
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
import {
  evaluateArchivedBotWorkRetention,
  hasActiveSessionWorktree,
  isBotWorkSearchExcluded,
  RETENTION_DAY_MS,
  type RetentionEvaluationContext,
} from './bot-work-retention'

const NOW = 1_750_000_000_000
const dirs: string[] = []
const stores: ThreadStore[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-bot-work-retention-'))
  dirs.push(dir)
  return dir
}

function makeRecord(overrides: Partial<SessionRecord> & { id: string }): SessionRecord {
  return {
    agentId: 'claude-code',
    acpSessionId: `acp-${overrides.id}`,
    projectPath: '/repo/app',
    title: overrides.id,
    createdAt: NOW - 40 * RETENTION_DAY_MS,
    updatedAt: NOW - 35 * RETENTION_DAY_MS,
    lastViewedAt: NOW - 35 * RETENTION_DAY_MS,
    parentId: null,
    origin: 'bot_work',
    bot: { botId: 'bot-1', botName: 'Helper', role: 'work', visibility: 'project' },
    description: null,
    branch: null,
    archivedAt: NOW - 20 * RETENTION_DAY_MS,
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
    reportedAt: NOW - 21 * RETENTION_DAY_MS,
    ...overrides,
  }
}

function baseContext(
  records: ReadonlyMap<string, SessionRecord>,
  overrides: Partial<RetentionEvaluationContext> = {},
): RetentionEvaluationContext {
  const isArchived = (record: SessionRecord): boolean => {
    let cur: SessionRecord | undefined = record
    const seen = new Set<string>()
    while (cur && !seen.has(cur.id)) {
      if (cur.archivedAt !== undefined) return true
      seen.add(cur.id)
      cur = cur.parentId ? records.get(cur.parentId) : undefined
    }
    return false
  }
  return {
    cutoffMs: NOW - DEFAULT_BOT_ARCHIVED_WORK_RETENTION_DAYS * RETENTION_DAY_MS,
    hasRecord: (id) => records.has(id),
    isArchived,
    isLive: () => false,
    isActive: () => false,
    isTransitioning: () => false,
    isWatched: () => false,
    isProtectedByBotManager: () => false,
    ...overrides,
  }
}

function entryText(id: string, text: string): ThreadEntry {
  return { kind: 'user', id, content: [{ type: 'text', text }] }
}

describe('bot-work retention policy & search exclusion helpers', () => {
  it('validates and resolves bot retention and search exclusion settings', () => {
    expect(DEFAULT_BOT_ARCHIVED_WORK_RETENTION_DAYS).toBe(14)
    expect(resolveArchivedBotWorkRetentionDays(undefined)).toBe(14)
    expect(resolveArchivedBotWorkRetentionDays({})).toBe(14)
    expect(resolveArchivedBotWorkRetentionDays({ archivedWorkRetentionDays: 30 })).toBe(30)
    expect(resolveArchivedBotWorkRetentionDays({ archivedWorkRetentionDays: null })).toBeNull()
    expect(isArchivedBotWorkRetentionDays(null)).toBe(true)
    expect(isArchivedBotWorkRetentionDays(1)).toBe(true)
    expect(isArchivedBotWorkRetentionDays(365)).toBe(true)
    expect(isArchivedBotWorkRetentionDays(0)).toBe(false)
    expect(isArchivedBotWorkRetentionDays(-5)).toBe(false)
    expect(isArchivedBotWorkRetentionDays(14.5)).toBe(false)
    expect(isArchivedBotWorkRetentionDays(366)).toBe(false)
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
    const ctx = baseContext(map)
    const check = (record: SessionRecord, excludeArchivedBotWork = true) =>
      isBotWorkSearchExcluded(record, {
        excludeArchivedBotWork,
        isArchived: ctx.isArchived,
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

  it('enforces every retention eligibility and protection boundary fail-closed', () => {
    const eligible = makeRecord({
      id: 'bw-old',
      worktree: {
        path: '/wt/old',
        branch: 'kettu/old',
        base: 'dev',
        baseOid: 'abc',
        removed: 'branch',
      },
      botDelivery: makeDelivery(),
    })
    const eligibleSub = makeRecord({
      id: 'bw-old-sub',
      origin: 'subagent',
      parentId: 'bw-old',
      archivedAt: undefined,
    })
    const records = new Map<string, SessionRecord>([
      [eligible.id, eligible],
      [eligibleSub.id, eligibleSub],
    ])
    expect(evaluateArchivedBotWorkRetention(eligible, [eligibleSub], baseContext(records))).toEqual(
      { eligible: true },
    )

    // Exact cutoff boundary is eligible; 1ms newer stays protected.
    const exactBoundary = makeRecord({
      id: 'bw-boundary',
      archivedAt: NOW - 14 * RETENTION_DAY_MS,
    })
    const justInside = makeRecord({
      id: 'bw-fresh',
      archivedAt: NOW - 14 * RETENTION_DAY_MS + 1,
    })
    expect(
      evaluateArchivedBotWorkRetention(
        exactBoundary,
        [],
        baseContext(new Map([[exactBoundary.id, exactBoundary]])),
      ),
    ).toEqual({ eligible: true })
    expect(
      evaluateArchivedBotWorkRetention(
        justInside,
        [],
        baseContext(new Map([[justInside.id, justInside]])),
      ),
    ).toEqual({ eligible: false, reason: 'within_retention_window' })

    // Disabled retention protects everything.
    expect(
      evaluateArchivedBotWorkRetention(eligible, [], baseContext(records, { cutoffMs: null })),
    ).toEqual({ eligible: false, reason: 'disabled' })

    // Protected origins (user, bot_main, sibling bot_main, routine, task, subagent, corrupted role=main).
    for (const protectedRecord of [
      makeRecord({ id: 'u', origin: 'user', bot: undefined }),
      makeRecord({
        id: 'bm',
        origin: 'bot_main',
        bot: { botId: 'bot-1', botName: 'Helper', role: 'main' },
      }),
      makeRecord({ id: 'rt', origin: 'routine', bot: undefined }),
      makeRecord({ id: 'tk', origin: 'task', bot: undefined }),
      makeRecord({ id: 'sa', origin: 'subagent' }),
      makeRecord({
        id: 'corrupt-main',
        origin: 'bot_work',
        bot: { botId: 'bot-1', botName: 'Helper', role: 'main' },
      }),
    ]) {
      expect(
        evaluateArchivedBotWorkRetention(
          protectedRecord,
          [],
          baseContext(new Map([[protectedRecord.id, protectedRecord]])),
        ),
      ).toEqual({ eligible: false, reason: 'protected_origin' })
    }

    // Active / unarchived, pinned, live, watched, pending state, pending delivery, active worktree, BotManager guard.
    const unarchived = makeRecord({ id: 'bw-unarch', archivedAt: undefined })
    expect(
      evaluateArchivedBotWorkRetention(
        unarchived,
        [],
        baseContext(new Map([[unarchived.id, unarchived]])),
      ),
    ).toEqual({ eligible: false, reason: 'not_archived' })

    const pinned = makeRecord({ id: 'bw-pinned', pinnedAt: NOW - 30 * RETENTION_DAY_MS })
    expect(
      evaluateArchivedBotWorkRetention(pinned, [], baseContext(new Map([[pinned.id, pinned]]))),
    ).toEqual({ eligible: false, reason: 'pinned' })

    expect(
      evaluateArchivedBotWorkRetention(
        eligible,
        [],
        baseContext(records, { isLive: (id) => id === eligible.id }),
      ),
    ).toEqual({ eligible: false, reason: 'live_or_active' })

    expect(
      evaluateArchivedBotWorkRetention(
        eligible,
        [],
        baseContext(records, { isWatched: (id) => id === eligible.id }),
      ),
    ).toEqual({ eligible: false, reason: 'watched' })

    const queued = makeRecord({
      id: 'bw-queued',
      queue: [{ id: 'q-1', content: [{ type: 'text', text: 'pending' }], at: NOW }],
    })
    expect(
      evaluateArchivedBotWorkRetention(queued, [], baseContext(new Map([[queued.id, queued]]))),
    ).toEqual({ eligible: false, reason: 'pending_state' })

    const pendingDelivery = makeRecord({
      id: 'bw-delivery',
      botDelivery: makeDelivery({ rule: null, steps: [] }),
    })
    expect(
      evaluateArchivedBotWorkRetention(
        pendingDelivery,
        [],
        baseContext(new Map([[pendingDelivery.id, pendingDelivery]])),
      ),
    ).toEqual({ eligible: false, reason: 'pending_delivery' })

    const activeWt = makeRecord({
      id: 'bw-wt',
      worktree: { path: '/wt/active', branch: 'kettu/active', base: 'dev', baseOid: 'abc' },
    })
    expect(hasActiveSessionWorktree(activeWt)).toBe(true)
    expect(
      evaluateArchivedBotWorkRetention(
        activeWt,
        [],
        baseContext(new Map([[activeWt.id, activeWt]])),
      ),
    ).toEqual({ eligible: false, reason: 'active_worktree' })

    const pendingWt = makeRecord({
      id: 'bw-wt-pending',
      worktree: { path: '', branch: 'kettu/pending', base: 'dev', baseOid: 'abc', pending: true },
    })
    expect(hasActiveSessionWorktree(pendingWt)).toBe(true)
    expect(
      evaluateArchivedBotWorkRetention(
        pendingWt,
        [],
        baseContext(new Map([[pendingWt.id, pendingWt]])),
      ),
    ).toEqual({ eligible: false, reason: 'active_worktree' })

    expect(
      evaluateArchivedBotWorkRetention(
        eligible,
        [],
        baseContext(records, { isProtectedByBotManager: (id) => id === eligible.id }),
      ),
    ).toEqual({ eligible: false, reason: 'protected_by_bot_manager' })

    // Protected descendant blocks pruning the entire root so delete never collateral-damages user/bot_main.
    const userChild = makeRecord({
      id: 'user-child',
      origin: 'user',
      parentId: eligible.id,
      bot: undefined,
      archivedAt: undefined,
    })
    const mapWithUserChild = new Map(records)
    mapWithUserChild.set(userChild.id, userChild)
    expect(
      evaluateArchivedBotWorkRetention(eligible, [userChild], baseContext(mapWithUserChild)),
    ).toEqual({ eligible: false, reason: 'protected_descendant' })
  })
})

describe('SessionManager FTS exclusion and archived bot_work retention cleanup', () => {
  function setupManager(
    dir: string,
    options: {
      store: ThreadStore
      now?: () => number
      botsSettings?: Record<string, unknown>
      protectedIds?: ReadonlySet<string>
      onBotWorkPruned?: (ids: readonly string[]) => Promise<void>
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
            ...options.botsSettings,
          },
        }) as never,
      botWorkProtectedForRetention: (id) => options.protectedIds?.has(id) ?? false,
      onBotWorkPruned: options.onBotWorkPruned,
      now: options.now ?? (() => NOW),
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

  it('prunes only expired eligible archived bot_work history while strictly protecting user, bot_main, active, recent, pending-delivery, and worktree sessions', async () => {
    const dir = makeTempDir()
    const store = new ThreadStore({
      file: path.join(dir, 'state', 'threads.db'),
      createWorker: (data) => inThreadWorker(data, { startDelayMs: 5, sliceRestMs: 0 }),
      deferSearchIndex: true,
      log: () => {},
    })
    stores.push(store)
    await store.ready

    const oldArchivedAt = NOW - 20 * RETENTION_DAY_MS
    const recentArchivedAt = NOW - 5 * RETENTION_DAY_MS

    const records: SessionRecord[] = [
      // Eligible expired archived bot_work + its archived subagent
      makeRecord({
        id: 'bw-expired',
        archivedAt: oldArchivedAt,
        worktree: {
          path: '/wt/done',
          branch: 'kettu/done',
          base: 'dev',
          baseOid: '1'.repeat(40),
          removed: 'branch',
        },
        botDelivery: makeDelivery(),
      }),
      makeRecord({
        id: 'bw-expired-sub',
        origin: 'subagent',
        parentId: 'bw-expired',
        archivedAt: undefined,
      }),
      // Protected: archived user session (100 days old)
      makeRecord({
        id: 'user-ancient',
        origin: 'user',
        bot: undefined,
        archivedAt: NOW - 100 * RETENTION_DAY_MS,
      }),
      // Protected: Bot primary main chat & sibling chat (100 days old)
      makeRecord({
        id: 'bot-main-primary',
        origin: 'bot_main',
        bot: { botId: 'bot-1', botName: 'Helper', role: 'main' },
        archivedAt: NOW - 100 * RETENTION_DAY_MS,
      }),
      makeRecord({
        id: 'bot-main-sibling',
        origin: 'bot_main',
        bot: { botId: 'bot-1', botName: 'Helper', role: 'main' },
        archivedAt: NOW - 100 * RETENTION_DAY_MS,
      }),
      // Protected: active (unarchived) bot_work
      makeRecord({ id: 'bw-unarchived', archivedAt: undefined }),
      // Protected: archived within 14-day retention window
      makeRecord({ id: 'bw-recent', archivedAt: recentArchivedAt }),
      // Protected: archived expired bot_work with pending delivery
      makeRecord({
        id: 'bw-pending-delivery',
        archivedAt: oldArchivedAt,
        botDelivery: makeDelivery({ rule: null, steps: [] }),
      }),
      // Protected: archived expired bot_work with active unremoved worktree
      makeRecord({
        id: 'bw-active-worktree',
        archivedAt: oldArchivedAt,
        worktree: { path: '/wt/keep', branch: 'kettu/keep', base: 'dev', baseOid: '2'.repeat(40) },
      }),
      // Protected: flagged by BotManager retention guard
      makeRecord({ id: 'bw-bot-protected', archivedAt: oldArchivedAt }),
    ]

    const file = sessionsFile(dir, () => {})
    file.save({ version: 1, sessions: records })
    await file.flush()

    for (const rec of records) {
      await store.write(rec.id, {
        head: { agentId: rec.agentId, acpSessionId: rec.acpSessionId },
        entries: [
          { pos: 0, entry: entryText(`e-${rec.id}`, `history-${rec.id}-${'X'.repeat(512)}`) },
        ],
      })
    }

    const prunedCallbacks: string[][] = []
    const sessions = setupManager(dir, {
      store,
      protectedIds: new Set(['bw-bot-protected']),
      onBotWorkPruned: async (ids) => {
        prunedCallbacks.push([...ids])
      },
    })
    await sessions.load()
    await sessions.syncSearchIndexExclusions()

    // With 30-day override, 20-day-old bot_work is NOT pruned yet.
    const pass30 = await sessions.pruneArchivedBotWork({ retentionDays: 30 })
    expect(pass30.retentionDays).toBe(30)
    expect(pass30.prunedSessionIds).toEqual([])
    expect(sessions.has('bw-expired')).toBe(true)

    // With default 14-day retention, ONLY bw-expired (+ its subagent) is pruned.
    const pass14 = await sessions.pruneArchivedBotWork()
    expect(pass14.retentionDays).toBe(14)
    expect(pass14.prunedSessionIds).toEqual(['bw-expired'])
    expect(pass14.prunedThreadCount).toBe(2)
    expect(prunedCallbacks).toEqual([['bw-expired']])

    // Pruned session and its subagent are gone from sessions.json and threads.db.
    expect(sessions.has('bw-expired')).toBe(false)
    expect(sessions.has('bw-expired-sub')).toBe(false)
    expect(await store.load('bw-expired')).toBeNull()
    expect(await store.load('bw-expired-sub')).toBeNull()

    // Persisted sessions.json reflects the removal and retains EVERY protected session.
    const persistedIds = (await file.load()).sessions.map((s) => s.id).sort()
    expect(persistedIds).toEqual([
      'bot-main-primary',
      'bot-main-sibling',
      'bw-active-worktree',
      'bw-bot-protected',
      'bw-pending-delivery',
      'bw-recent',
      'bw-unarchived',
      'user-ancient',
    ])
    for (const keptId of persistedIds) {
      expect(await store.load(keptId)).not.toBeNull()
    }

    // Invalid retentionDays override is rejected without mutating anything.
    await expect(sessions.pruneArchivedBotWork({ retentionDays: 0 })).rejects.toThrow(
      /retentionDays/,
    )

    sessions.shutdown()
  })

  it('aborts pruning atomically per session if threads.remove fails so sessions.json never orphans threads.db rows', async () => {
    const dir = makeTempDir()
    const failingStore = {
      remove: vi.fn(async () => {
        throw new Error('database busy')
      }),
    } as unknown as ThreadStore

    const file = sessionsFile(dir, () => {})
    file.save({
      version: 1,
      sessions: [makeRecord({ id: 'bw-atomic', archivedAt: NOW - 25 * RETENTION_DAY_MS })],
    })
    await file.flush()

    const sessions = setupManager(dir, { store: failingStore })
    await sessions.load()

    const res = await sessions.pruneArchivedBotWork()
    expect(res.prunedSessionIds).toEqual([])
    expect(sessions.has('bw-atomic')).toBe(true)
    expect((await file.load()).sessions.map((s) => s.id)).toEqual(['bw-atomic'])
    sessions.shutdown()
  })

  it('skips pruning completely when archivedWorkRetentionDays is explicitly null (disabled)', async () => {
    const dir = makeTempDir()
    const store = new ThreadStore({
      file: path.join(dir, 'state', 'threads.db'),
      createWorker: (data) => inThreadWorker(data, { startDelayMs: 5, sliceRestMs: 0 }),
      log: () => {},
    })
    stores.push(store)
    await store.ready

    const file = sessionsFile(dir, () => {})
    file.save({
      version: 1,
      sessions: [makeRecord({ id: 'bw-disabled', archivedAt: NOW - 90 * RETENTION_DAY_MS })],
    })
    await file.flush()

    const sessions = setupManager(dir, {
      store,
      botsSettings: { archivedWorkRetentionDays: null },
    })
    await sessions.load()

    const res = await sessions.pruneArchivedBotWork()
    expect(res).toEqual({
      retentionDays: null,
      prunedSessionIds: [],
      prunedThreadCount: 0,
      reclaimedPages: 0,
    })
    expect(sessions.has('bw-disabled')).toBe(true)
    sessions.shutdown()
  })
})
