// When nothing is cleared from a Bot's temporary folder at all, and what the log says of the rest.

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BOT_TERMINAL_STATUSES, type BotRequest, type BotRequestStatus } from '@shared/bots'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { SessionRecord } from '../storage'
import { QuietBotManager } from '../testing/bot-manager'
import { BotManager } from './manager'
import type { BotManagerDeps } from './manager-deps'
import { BotStorage, type BotHandoffRecord } from './storage'
import { spaceHold, TempRounds, type SpaceSessions, type TempRoundsHost } from './temp-rounds'

const BOT = 'bot-rounds1'
const WEEK_LATER_MS = 8 * 24 * 60 * 60_000

let dir: string
let storage: BotStorage
let old: string
let lines: string[]

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-bot-rounds-'))
  storage = new BotStorage(dir, () => {})
  old = path.join(await storage.ensureWorkspace(BOT), 'tmp', 'old.log')
  await writeFile(old, '12345')
  lines = []
})

afterEach(async () => {
  await storage.close()
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

const request = (changes: Partial<BotRequest>): BotRequest =>
  ({ id: 'req-1', botId: BOT, status: 'delivered', archivedAt: null, ...changes }) as BotRequest

async function rounds(changes: Partial<TempRoundsHost> = {}): Promise<TempRounds> {
  await storage.requests.load()
  return new TempRounds({
    storage,
    platform: process.platform as 'darwin',
    git: undefined,
    bots: new Map([[BOT, {}]]),
    requests: [],
    handoffs: new Map(),
    now: () => Date.now() + WEEK_LATER_MS,
    stopped: () => false,
    sessionHold: () => null,
    log: (_level, line) => void lines.push(line),
    ...changes,
  })
}

describe('a round', () => {
  it('clears old items once all work has ended, and says which and how large', async () => {
    const ended = [...BOT_TERMINAL_STATUSES].map((status) => request({ status }))
    await (await rounds({ requests: ended })).sweep()
    expect(existsSync(old)).toBe(false)
    expect(lines).toEqual([`Cleared "old.log" (5 B) from ${BOT}/tmp`])
  })

  const open: BotRequestStatus[] = [
    'received',
    'queued',
    'waiting_host',
    'running',
    'waiting_user',
    'paused',
    'approval_timeout',
  ]
  it.each(open)('clears nothing while work is %s', async (status) => {
    await (await rounds({ requests: [request({ status })] })).sweep()
    expect(existsSync(old)).toBe(true)
  })

  const holds: [string, Partial<TempRoundsHost>][] = [
    ['a session holds it', { sessionHold: () => 'a session waits' }],
    ['its sessions are not known', { sessionHold: () => undefined }],
    ['Kettu stops', { stopped: () => true }],
    [
      'it handed work to another Bot',
      { handoffs: new Map([['h', { botId: 'other', fromBotId: BOT } as BotHandoffRecord]]) },
    ],
  ]
  it.each(holds)('clears nothing while %s', async (_when, host) => {
    await (await rounds(host)).sweep()
    expect(existsSync(old)).toBe(true)
  })

  it('clears nothing when the list of work did not read', async () => {
    const unread = new BotStorage(dir, () => {}, {
      records: { call: () => Promise.reject(new Error('no database')) },
    })
    await unread.requests.load().catch(() => {})
    await (await rounds({ storage: unread })).sweep()
    expect(existsSync(old)).toBe(true)
  })

  it('says why something stays once, not in every round', async () => {
    await mkdir(path.join(path.dirname(old), 'repo', '.git'), { recursive: true })
    const work = request({ status: 'delivered' })
    const running = await rounds({ requests: [work] })
    await running.sweep()
    await running.sweep()
    expect(lines).toEqual([
      `Cleared "old.log" (5 B) from ${BOT}/tmp`,
      `Kept "repo" in ${BOT}/tmp: Git is not available to check a repository`,
    ])
    work.status = 'running'
    await running.sweep()
    await running.sweep()
    work.status = 'delivered'
    await running.sweep()
    expect(lines.slice(2)).toEqual([`Did not clear ${BOT}/tmp: work is not finished`])
  })
})

describe('what a session holds', () => {
  const space = '/data/bots/bot-rounds1/workspace'
  const record = (changes: Partial<SessionRecord>): SessionRecord =>
    ({ id: 's', projectPath: '/code/app', parentId: null, ...changes }) as SessionRecord
  const ofBot = { bot: { botId: BOT } } as Partial<SessionRecord>
  const limit = { lastTurn: { reason: 'limit', endedAt: 1 } } as Partial<SessionRecord>

  function hold(records: SessionRecord[], state: Partial<SpaceSessions> = {}): string | null {
    const sessions: SpaceSessions = {
      listIncomplete: false,
      allRecords: () => records,
      isWorkSessionActive: () => false,
      isSessionWaiting: () => false,
      sessionHoldReason: () => null,
      isSessionArchived: () => false,
      ...state,
    }
    return spaceHold(sessions, BOT, [space], 'darwin')
  }

  it('is nothing once it is done', () => {
    expect(hold([record(ofBot)])).toBeNull()
    expect(hold([record({ ...ofBot, ...limit })], { isSessionArchived: () => true })).toBeNull()
  })

  it.each<[string, Partial<SessionRecord>]>([
    ['a used-up plan', limit],
    ['a queued message', { queue: [{}] } as Partial<SessionRecord>],
    ['a restart', { interrupted: { at: 1, reason: 'crash' } }],
  ])('is its files while %s keeps it from going on', (_what, changes) => {
    expect(hold([record({ ...ofBot, ...changes })])).not.toBeNull()
    // One that another session of the Bot's started, and one that works in the folder.
    const child = record({ id: 'c', startedBy: 's', ...changes })
    expect(hold([record(ofBot), child])).not.toBeNull()
    expect(hold([record({ projectPath: `${space}/tmp/repo`, ...changes })])).not.toBeNull()
    expect(hold([record(changes)])).toBeNull()
  })

  it('is its files while it works or waits, or while the list is known in part', () => {
    expect(hold([record(ofBot)], { isWorkSessionActive: () => true })).not.toBeNull()
    expect(hold([record(ofBot)], { isSessionWaiting: () => true })).not.toBeNull()
    expect(hold([record(ofBot)], { sessionHoldReason: () => 'scheduled' })).not.toBeNull()
    expect(hold([], { listIncomplete: true })).not.toBeNull()
  })
})

describe('right after the start', () => {
  it.each(['settled', 'failed'])(
    'waits until what the last run left is settled, and it %s',
    async (end) => {
      let finish = (): void => {}
      const recovery = vi
        .spyOn(
          BotManager.prototype as unknown as { runStartupRecovery(): Promise<void> },
          'runStartupRecovery',
        )
        .mockImplementation(
          () =>
            new Promise((resolve, reject) => {
              finish = end === 'settled' ? resolve : () => reject(new Error('no answer'))
            }),
        )
      const sweeps = vi.spyOn(QuietBotManager.prototype, 'sweepTempFolders')
      const manager = new QuietBotManager({
        userDataPath: dir,
        platform: process.platform,
        hostName: () => 'Test',
        settings: () => DEFAULT_SETTINGS,
        projects: () => [],
        agents: () => [],
        sessions: {},
        emit: () => {},
        log: () => {},
      } as unknown as BotManagerDeps)
      try {
        await manager.load()
        expect(recovery).toHaveBeenCalledOnce()
        expect(sweeps).not.toHaveBeenCalled()
        finish()
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(sweeps).toHaveBeenCalledTimes(end === 'settled' ? 1 : 0)
      } finally {
        await manager.dispose()
        vi.restoreAllMocks()
      }
    },
  )
})
