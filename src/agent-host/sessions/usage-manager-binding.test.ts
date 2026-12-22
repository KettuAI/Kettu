// Regression tests for #8380: SessionManager must invoke UsageManager and ThreadStore
// prototype methods with their owning instance as `this`, and log warnings when readers fail.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionUsage, ThreadEntry, TurnUsage } from '@shared/thread'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile, type SessionRecord } from '../storage'
import { inThreadWorker } from '../testing/thread-worker'
import { inUsageWorker } from '../testing/usage-worker'
import { EMPTY_SESSION, type StoredThread } from '../threads/model'
import { ThreadStore } from '../threads/store'
import { UsageManager } from '../usage/manager'
import { priceFor, type UsageRow } from '../usage/model'
import { UsageStore } from '../usage/store'

const tempDirs: string[] = []
const managers: SessionManager[] = []
const usageManagers: UsageManager[] = []
const threadStores: ThreadStore[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function noopEvents(): SessionEvents {
  return new Proxy({}, { get: () => () => {} }) as SessionEvents
}

function makeRecord(
  overrides: Partial<SessionRecord> & Pick<SessionRecord, 'id' | 'agentId' | 'acpSessionId'>,
): SessionRecord {
  return {
    projectPath: '/repo',
    title: overrides.id,
    createdAt: 10,
    updatedAt: 20,
    lastViewedAt: null,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
    ...overrides,
  }
}

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  for (const usage of usageManagers.splice(0)) {
    await usage.close()
  }
  for (const threads of threadStores.splice(0)) {
    await threads.close()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createRealStores(dir: string, home: string, diagnostics: Diagnostics) {
  const log = (level: 'info' | 'warn' | 'error', message: string): void =>
    diagnostics.log(level, message)
  const usageStore = new UsageStore({
    file: path.join(dir, 'state', 'usage.db'),
    createWorker: (file) => inUsageWorker(file, []),
    log,
    onChanged: () => {},
    onProgress: () => {},
    onStatus: () => {},
  })
  const usageManager = new UsageManager({
    store: usageStore,
    readers: [],
    fromComputer: false,
    platform: process.platform,
    home,
    env: async () => ({}),
    isScratch: () => false,
    log,
    changed: () => {},
    status: () => {},
  })
  usageManagers.push(usageManager)

  const threadStore = new ThreadStore({
    file: path.join(dir, 'state', 'threads.db'),
    createWorker: (data) => inThreadWorker(data),
    log,
  })
  threadStores.push(threadStore)

  await usageStore.ready
  return { usageStore, usageManager, threadStore }
}

function createSessionManager(options: {
  dir: string
  diagnostics: Diagnostics
  usage: NonNullable<ConstructorParameters<typeof SessionManager>[0]['usage']>
  threads: ConstructorParameters<typeof SessionManager>[0]['threads']
  parentAcpId?: string
}): SessionManager {
  const parentAcpId = options.parentAcpId ?? '11111111-1111-4111-8111-111111111111'
  const sessions = new SessionManager({
    platform: process.platform,
    agents: {
      has: () => true,
      name: () => 'Google Antigravity',
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      environmentConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: { steering: false }, signIn: 'signed-in' }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => undefined,
      ensureReady: async () => ({
        init: { capabilities: {} },
        connection: {
          newSession: async () => ({ sessionId: parentAcpId, config: [] }),
          prompt: () => new Promise(() => {}),
          register: () => {},
          unregister: () => {},
          isClosed: false,
        },
      }),
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      find: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: {
      contains: () => false,
      create: async () => options.dir,
    } as unknown as ScratchFolders,
    file: sessionsFile(options.dir, () => {}),
    returned: returnedFile(options.dir, () => {}),
    portOpen: () => true,
    threads: options.threads,
    usage: options.usage,
    reportsDir: path.join(options.dir, 'reports'),
    diagnostics: options.diagnostics,
    git: () => null,
    events: noopEvents(),
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)
  return sessions
}

async function writeAntigravityTranscript(
  home: string,
  acpSessionId: string,
  lines: Record<string, unknown>[],
): Promise<void> {
  const logDir = path.join(
    home,
    '.gemini',
    'antigravity-cli',
    'brain',
    acpSessionId,
    '.system_generated',
    'logs',
  )
  await mkdir(logDir, { recursive: true })
  const content = lines.map((line) => JSON.stringify(line)).join('\n') + '\n'
  await writeFile(path.join(logDir, 'transcript.jsonl'), content, 'utf8')
}

describe('SessionManager with real UsageManager and ThreadStore instances (#8380)', () => {
  it('computes subagent, snapshot, parent turn, and stored turn_end costs via real UsageManager and ThreadStore', async () => {
    const dir = await makeTempDir('kettu-usage-binding-')
    const home = path.join(dir, 'home')
    await mkdir(home, { recursive: true })
    const diagnostics = new Diagnostics()
    const { usageStore, usageManager, threadStore } = await createRealStores(dir, home, diagnostics)

    const parentAcpId = 'aaaaaaaa-1111-4111-8111-111111111111'
    const subDbAcpId = 'bbbbbbbb-2222-4222-8222-222222222222'
    const subSnapAcpId = 'cccccccc-3333-4333-8333-333333333333'
    const parentLegacyId = 's-parent-legacy'
    const storedRepriceId = 's-stored-reprice'

    const hydrogenPrice = priceFor('gemini-4-hydrogen-tiered-high')
    const neonPrice = priceFor('gemini-4-neon')
    expect(hydrogenPrice).not.toBeNull()
    expect(neonPrice).not.toBeNull()

    const at = Date.UTC(2026, 11, 20, 12, 0, 0)
    const rows: UsageRow[] = [
      // Antigravity subagent rows stored under ob-sub: with gemini-4-hydrogen-tiered-high and cost=null.
      {
        key: `ob-sub:antigravity:${subDbAcpId}:1`,
        source: 'kettu',
        agentId: 'antigravity',
        sessionId: subDbAcpId,
        project: '/repo',
        model: 'gemini-4-hydrogen-tiered-high',
        at,
        input: 100_000,
        output: 10_000,
        reasoning: null,
        cacheRead: 200_000,
        cacheWrite: 0,
        cacheWrite1h: 0,
        turn: 0,
        cost: null,
      },
      {
        key: `ob-sub:antigravity:${subDbAcpId}:2`,
        source: 'kettu',
        agentId: 'antigravity',
        sessionId: subDbAcpId,
        project: '/repo',
        model: 'gemini-4-hydrogen-tiered-high',
        at: at + 1_000,
        input: 20_000,
        output: 5_000,
        reasoning: null,
        cacheRead: 36_581,
        cacheWrite: 0,
        cacheWrite1h: 0,
        turn: 0,
        cost: null,
      },
      // Parent legacy session row stored under ob:<sessionId>:<turnEntryId>:<model>.
      {
        key: `ob:${parentLegacyId}:e:1:gemini-4-neon`,
        source: 'kettu',
        agentId: 'antigravity',
        sessionId: 'dddddddd-4444-4444-8444-444444444444',
        project: '/repo',
        model: 'gemini-4-neon',
        at: at + 2_000,
        input: 100_000,
        output: 10_000,
        reasoning: null,
        cacheRead: 200_000,
        cacheWrite: 0,
        cacheWrite1h: 0,
        turn: 1,
        cost: null,
      },
    ]
    await usageStore.write(rows)

    // On-disk Antigravity transcripts for waitingBackground parent and subagent snapshot fallback.
    await writeAntigravityTranscript(home, parentAcpId, [
      {
        step_index: 1,
        created_at: '2026-12-20T12:00:00.000Z',
        model: 'gemini-4-neon',
        input_tokens: 100_000,
        output_tokens: 10_000,
        cache_read_tokens: 200_000,
      },
    ])
    await writeAntigravityTranscript(home, subSnapAcpId, [
      {
        step_index: 1,
        created_at: '2026-12-20T12:01:00.000Z',
        model: 'gemini-4-hydrogen-tiered-high',
        input_tokens: 40_000,
        output_tokens: 4_000,
        cache_read_tokens: 80_000,
      },
    ])

    // Persist stored session threads into the real ThreadStore so usages() exercises both
    // UsageManager.sessionTurnUsage / subagentTurnUsage / readAntigravitySessionSnapshot and ThreadStore.byKind.
    await threadStore.write('s-sub-db', {
      head: { agentId: 'antigravity', acpSessionId: subDbAcpId },
      session: {
        ...EMPTY_SESSION,
        usage: {
          used: 0,
          size: 0,
          cost: null,
          tokens: {
            total: 371_581,
            input: 120_000,
            output: 15_000,
            thought: null,
            cacheRead: 236_581,
            cacheWrite: 0,
          },
        },
      },
      entries: [],
      replace: true,
    })

    await threadStore.write(parentLegacyId, {
      head: { agentId: 'antigravity', acpSessionId: 'dddddddd-4444-4444-8444-444444444444' },
      session: {
        ...EMPTY_SESSION,
        usage: {
          used: 50_000,
          size: 1_048_576,
          cost: null,
          tokens: {
            total: 310_000,
            input: 100_000,
            output: 10_000,
            thought: null,
            cacheRead: 200_000,
            cacheWrite: 0,
          },
        },
      },
      entries: [
        {
          pos: 0,
          entry: { kind: 'turn_end', id: 'e:1', stopReason: 'end_turn', durationMs: 1_000 },
        },
      ],
      replace: true,
    })

    await threadStore.write(storedRepriceId, {
      head: { agentId: 'antigravity', acpSessionId: 'eeeeeeee-5555-4555-8555-555555555555' },
      session: {
        ...EMPTY_SESSION,
        usage: {
          used: 12_000,
          size: 1_048_576,
          cost: null,
          tokens: {
            total: 60_000,
            input: 50_000,
            output: 10_000,
            thought: null,
            cacheRead: 0,
            cacheWrite: 0,
          },
        },
      },
      entries: [
        {
          pos: 0,
          entry: {
            kind: 'turn_end',
            id: 'e:1',
            stopReason: 'end_turn',
            durationMs: 900,
            usage: {
              models: [
                {
                  model: 'gemini-4-hydrogen-tiered-high',
                  input: 50_000,
                  output: 10_000,
                  cacheRead: 0,
                  cacheWrite: 0,
                  costUsd: null,
                },
              ],
              costUsd: null,
            },
          },
        },
      ],
      replace: true,
    })

    const store = sessionsFile(dir, () => {})
    store.save({
      version: 1,
      sessions: [
        makeRecord({
          id: 's-sub-db',
          agentId: 'antigravity',
          acpSessionId: subDbAcpId,
          origin: 'subagent',
        }),
        makeRecord({
          id: 's-sub-snap',
          agentId: 'antigravity',
          acpSessionId: subSnapAcpId,
          origin: 'subagent',
        }),
        makeRecord({
          id: parentLegacyId,
          agentId: 'antigravity',
          acpSessionId: 'dddddddd-4444-4444-8444-444444444444',
        }),
        makeRecord({
          id: storedRepriceId,
          agentId: 'antigravity',
          acpSessionId: 'eeeeeeee-5555-4555-8555-555555555555',
        }),
      ],
    })
    await store.flush()

    const sessions = createSessionManager({
      dir,
      diagnostics,
      usage: usageManager,
      threads: threadStore,
      parentAcpId,
    })
    await sessions.load()

    const parent = await sessions.create({ agentId: 'antigravity', projectPath: '/repo' })
    const liveMap = (
      sessions as unknown as {
        live: Map<
          string,
          {
            record: SessionRecord
            thread: {
              order: string[]
              byId: Record<string, unknown>
              session: { waitingBackground?: boolean; usage: SessionUsage | null }
            }
          }
        >
      }
    ).live
    const parentLive = liveMap.get(parent.id)!
    parentLive.thread.session.waitingBackground = true
    parentLive.thread.session.usage = { used: 80_000, size: 1_048_576, cost: null, tokens: null }

    // Also cover a live Antigravity subagent in memory (tokens set by applySubagentTokenTotals, cost null).
    const liveSub = await sessions.create({ agentId: 'antigravity', projectPath: '/repo' })
    const liveSubEntry = liveMap.get(liveSub.id)!
    liveSubEntry.record.origin = 'subagent'
    liveSubEntry.record.parentId = parent.id
    liveSubEntry.record.acpSessionId = subDbAcpId
    liveSubEntry.thread.session.usage = {
      used: 0,
      size: 0,
      cost: null,
      tokens: {
        total: 371_581,
        input: 120_000,
        output: 15_000,
        thought: null,
        cacheRead: 236_581,
        cacheWrite: 0,
      },
    }

    const results = await sessions.usages([
      parent.id,
      's-sub-db',
      's-sub-snap',
      parentLegacyId,
      storedRepriceId,
      liveSub.id,
    ])

    const expectedParentSnapCost =
      100_000 * neonPrice!.input + 10_000 * neonPrice!.output + 200_000 * neonPrice!.cacheRead
    const expectedSubDbCost =
      120_000 * hydrogenPrice!.input +
      15_000 * hydrogenPrice!.output +
      236_581 * hydrogenPrice!.cacheRead
    const expectedSubSnapCost =
      40_000 * hydrogenPrice!.input +
      4_000 * hydrogenPrice!.output +
      80_000 * hydrogenPrice!.cacheRead
    const expectedRepriceCost = 50_000 * hydrogenPrice!.input + 10_000 * hydrogenPrice!.output

    // 1. Live waitingBackground parent via UsageManager.readAntigravitySessionSnapshot
    expect(results[0]?.usage?.tokens).toEqual({
      total: 310_000,
      input: 100_000,
      output: 10_000,
      thought: null,
      cacheRead: 200_000,
      cacheWrite: null,
    })
    expect(results[0]?.usage?.cost).toMatchObject({ currency: 'USD', source: 'estimated' })
    expect(results[0]?.usage?.cost?.amount).toBeCloseTo(expectedParentSnapCost, 6)

    // 2. Stored Antigravity subagent via UsageManager.subagentTurnUsage (gemini-4-hydrogen-tiered-high -> gemini-4-hydrogen)
    expect(results[1]?.usage?.cost).toMatchObject({ currency: 'USD', source: 'estimated' })
    expect(results[1]?.usage?.cost?.amount).toBeCloseTo(expectedSubDbCost, 6)

    // 3. Antigravity subagent without usage.db rows via UsageManager.readAntigravitySessionSnapshot
    expect(results[2]?.usage?.tokens).toEqual({
      total: 124_000,
      input: 40_000,
      output: 4_000,
      thought: null,
      cacheRead: 80_000,
      cacheWrite: null,
    })
    expect(results[2]?.usage?.cost).toMatchObject({ currency: 'USD', source: 'estimated' })
    expect(results[2]?.usage?.cost?.amount).toBeCloseTo(expectedSubSnapCost, 6)

    // 4. Legacy parent session via UsageManager.sessionTurnUsage
    expect(results[3]?.usage?.cost).toMatchObject({ currency: 'USD', source: 'estimated' })
    expect(results[3]?.usage?.cost?.amount).toBeCloseTo(expectedParentSnapCost, 6)

    // 5. Stored session with stale unpriced turn_end repriced via real ThreadStore.byKind
    expect(results[4]?.usage?.cost).toMatchObject({ currency: 'USD', source: 'estimated' })
    expect(results[4]?.usage?.cost?.amount).toBeCloseTo(expectedRepriceCost, 6)

    // 6. Live Antigravity subagent in memory via UsageManager.subagentTurnUsage
    expect(results[5]?.usage?.cost).toMatchObject({ currency: 'USD', source: 'estimated' })
    expect(results[5]?.usage?.cost?.amount).toBeCloseTo(expectedSubDbCost, 6)

    // No unexpected warnings should be logged on the happy path.
    expect(diagnostics.logEntries().filter((entry) => entry.level === 'warn')).toEqual([])
  })

  it('backfills missing turn_end usage in both hydrateTurnEntries and hydrateStoredThread via a real UsageManager', async () => {
    const dir = await makeTempDir('kettu-usage-hydrate-')
    const home = path.join(dir, 'home')
    await mkdir(home, { recursive: true })
    const diagnostics = new Diagnostics()
    const { usageStore, usageManager, threadStore } = await createRealStores(dir, home, diagnostics)

    const sessionId = 's-legacy-hydrate'
    const neonPrice = priceFor('gemini-4-neon')!
    const hydrogenPrice = priceFor('gemini-4-hydrogen-tiered-high')!
    const at = Date.UTC(2026, 11, 20, 13, 0, 0)
    await usageStore.write([
      {
        key: `ob:${sessionId}:e:1:gemini-4-neon`,
        source: 'kettu',
        agentId: 'antigravity',
        sessionId: 'ffffffff-6666-4666-8666-666666666666',
        project: '/repo',
        model: 'gemini-4-neon',
        at,
        input: 50_000,
        output: 5_000,
        reasoning: null,
        cacheRead: 100_000,
        cacheWrite: 0,
        cacheWrite1h: 0,
        turn: 1,
        cost: null,
      },
      {
        key: `ob:${sessionId}:e:2:gemini-4-hydrogen-tiered-high`,
        source: 'kettu',
        agentId: 'antigravity',
        sessionId: 'ffffffff-6666-4666-8666-666666666666',
        project: '/repo',
        model: 'gemini-4-hydrogen-tiered-high',
        at: at + 1_000,
        input: 80_000,
        output: 8_000,
        reasoning: null,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
        turn: 1,
        cost: null,
      },
    ])

    const sessions = createSessionManager({
      dir,
      diagnostics,
      usage: usageManager,
      threads: threadStore,
    })
    await sessions.load()

    const expectedTurn1Cost =
      50_000 * neonPrice.input + 5_000 * neonPrice.output + 100_000 * neonPrice.cacheRead
    const expectedTurn2Cost = 80_000 * hydrogenPrice.input + 8_000 * hydrogenPrice.output

    const internal = sessions as unknown as {
      hydrateTurnEntries: (id: string, entries: ThreadEntry[]) => Promise<ThreadEntry[]>
      hydrateStoredThread: <T extends StoredThread>(id: string, thread: T) => Promise<T>
    }

    // Backfill path 1: hydrateTurnEntries (used by history/page loads).
    const hydratedEntries = await internal.hydrateTurnEntries(sessionId, [
      { kind: 'turn_end', id: 'e:1', stopReason: 'end_turn', durationMs: 1_000 },
      { kind: 'turn_end', id: 'e:2', stopReason: 'end_turn', durationMs: 1_200 },
    ])
    expect(hydratedEntries[0]?.kind).toBe('turn_end')
    expect(hydratedEntries[1]?.kind).toBe('turn_end')
    if (hydratedEntries[0]?.kind === 'turn_end' && hydratedEntries[1]?.kind === 'turn_end') {
      expect(hydratedEntries[0].usage?.costUsd).toBeCloseTo(expectedTurn1Cost, 6)
      expect(hydratedEntries[1].usage?.costUsd).toBeCloseTo(expectedTurn2Cost, 6)
    }

    // Backfill path 2: hydrateStoredThread (used by readThread when opening a stored session).
    const storedThread: StoredThread = {
      head: { agentId: 'antigravity', acpSessionId: 'ffffffff-6666-4666-8666-666666666666' },
      session: EMPTY_SESSION,
      entries: [
        {
          pos: 0,
          entry: { kind: 'turn_end', id: 'e:1', stopReason: 'end_turn', durationMs: 1_000 },
        },
        {
          pos: 1,
          entry: { kind: 'turn_end', id: 'e:2', stopReason: 'end_turn', durationMs: 1_200 },
        },
      ],
      setAside: [],
    }
    const hydratedThread = await internal.hydrateStoredThread(sessionId, storedThread)
    const entry0 = hydratedThread.entries[0]?.entry
    const entry1 = hydratedThread.entries[1]?.entry
    expect(entry0?.kind).toBe('turn_end')
    expect(entry1?.kind).toBe('turn_end')
    if (entry0?.kind === 'turn_end' && entry1?.kind === 'turn_end') {
      expect(entry0.usage?.costUsd).toBeCloseTo(expectedTurn1Cost, 6)
      expect(entry1.usage?.costUsd).toBeCloseTo(expectedTurn2Cost, 6)
    }

    expect(diagnostics.logEntries().filter((entry) => entry.level === 'warn')).toEqual([])
  })

  it('logs diagnostic warnings instead of silently swallowing unexpected usage and thread reader errors', async () => {
    const dir = await makeTempDir('kettu-usage-warn-')
    const diagnostics = new Diagnostics()

    const subRecord = makeRecord({
      id: 's-agy-sub-err',
      agentId: 'antigravity',
      acpSessionId: '12345678-1234-4123-8123-1234567890ab',
      origin: 'subagent',
    })
    const legacyRecord = makeRecord({
      id: 's-legacy-err',
      agentId: 'antigravity',
      acpSessionId: '22345678-1234-4123-8123-1234567890ab',
    })

    const store = sessionsFile(dir, () => {})
    store.save({ version: 1, sessions: [subRecord, legacyRecord] })
    await store.flush()

    const sessionTurnUsage = vi.fn(async (): Promise<Record<string, TurnUsage>> => {
      throw new Error('boom-session-turn-usage')
    })
    const subagentTurnUsage = vi.fn(async (): Promise<TurnUsage | null> => {
      throw new Error('boom-subagent-turn-usage')
    })
    const readAntigravitySessionSnapshot = vi.fn(async () => {
      throw new Error('boom-agy-snapshot')
    })
    const byKind = vi.fn(async () => {
      throw new Error('boom-thread-bykind')
    })

    const sessions = createSessionManager({
      dir,
      diagnostics,
      usage: {
        record: () => {},
        syncAgents: async () => {},
        sessionTurnUsage,
        subagentTurnUsage,
        readAntigravitySessionSnapshot,
      },
      threads: {
        usages: async () => ({
          's-agy-sub-err': {
            used: 0,
            size: 0,
            cost: null,
            tokens: {
              total: 1000,
              input: 800,
              output: 200,
              thought: null,
              cacheRead: 0,
              cacheWrite: 0,
            },
          },
          's-legacy-err': {
            used: 100,
            size: 1000,
            cost: null,
            tokens: {
              total: 500,
              input: 400,
              output: 100,
              thought: null,
              cacheRead: 0,
              cacheWrite: 0,
            },
          },
        }),
        byKind,
        write: async () => undefined,
      } as unknown as ThreadStore,
    })
    await sessions.load()

    const usages = await sessions.usages(['s-agy-sub-err', 's-legacy-err'])
    expect(usages).toHaveLength(2)
    expect(usages[0]?.usage?.cost).toBeNull()
    expect(usages[1]?.usage?.cost).toBeNull()

    const internal = sessions as unknown as {
      hydrateTurnEntries: (id: string, entries: ThreadEntry[]) => Promise<ThreadEntry[]>
      hydrateStoredThread: <T extends StoredThread>(id: string, thread: T) => Promise<T>
    }
    await internal.hydrateTurnEntries('s-legacy-err', [
      { kind: 'turn_end', id: 'e:1', stopReason: 'end_turn', durationMs: 500 },
    ])
    await internal.hydrateStoredThread('s-legacy-err', {
      head: { agentId: 'antigravity', acpSessionId: legacyRecord.acpSessionId! },
      session: EMPTY_SESSION,
      entries: [
        { pos: 0, entry: { kind: 'turn_end', id: 'e:1', stopReason: 'end_turn', durationMs: 500 } },
      ],
      setAside: [],
    })

    const warnings = diagnostics
      .logEntries()
      .filter((entry) => entry.level === 'warn')
      .map((entry) => entry.message)

    expect(warnings.some((msg) => msg.includes('boom-subagent-turn-usage'))).toBe(true)
    expect(warnings.some((msg) => msg.includes('boom-agy-snapshot'))).toBe(true)
    expect(warnings.some((msg) => msg.includes('boom-thread-bykind'))).toBe(true)
    expect(
      warnings.filter((msg) => msg.includes('boom-session-turn-usage')).length,
    ).toBeGreaterThanOrEqual(3)
  })
})
