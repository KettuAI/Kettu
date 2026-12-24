// The time and place of an imported Antigravity session in the lists, across the load of its
// history and restarts: a whole host whose Antigravity is the fake agent, over made-up transcripts.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionRecord } from '../storage'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'
import { tempFolder } from '../testing/temp'

const DAY = 86_400_000
const LAST_MESSAGE = Date.parse('2026-12-01T10:00:00.000Z')
const POLL = { timeout: 5_000, interval: 10 }

let dir = ''
const hosts: TestHost[] = []

beforeEach(async () => {
  dir = await tempFolder('kettu-import-times-')
})

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

describe('an imported Antigravity session', () => {
  const sourceId = (n: number): string => `${n}1111111-1111-4111-8111-111111111111`
  const agySession = async (id: string, at = LAST_MESSAGE): Promise<void> => {
    const logs = path.join(dir, '.gemini/antigravity-cli/brain', id, '.system_generated/logs')
    await mkdir(logs, { recursive: true })
    const line = (role: string, content: string, ms: number): string =>
      JSON.stringify({ role, content, timestamp: new Date(ms).toISOString() })
    await writeFile(
      path.join(logs, 'transcript.jsonl'),
      [line('user', 'Hello', at - 60_000), line('assistant', 'Hi', at)].join('\n'),
    )
  }
  const start = async (): Promise<TestPort> => {
    const host = await startTestHost({
      fakeAs: ['antigravity'],
      userDataPath: dir,
      agentEnv: { FAKE_AGENT_LOAD_NEWS: '1' },
    })
    hosts.push(host)
    return host.connect()
  }
  const quit = async (): Promise<void> => {
    for (const host of hosts.splice(0)) await host.stop()
  }
  const bring = (port: TestPort, acpSessionId: string) =>
    port.request('sessions.import', {
      agentId: 'antigravity',
      acpSessionId,
      projectPath: path.join(dir, 'project'),
    })
  const listed = async (port: TestPort) =>
    (await port.request('sessions.list', {})).map(({ id, updatedAt, cache }) => ({
      id,
      updatedAt,
      cache,
    }))
  /** Rewrites what is stored of a session, as an earlier version of Kettu left it. */
  const edit = async (id: string, change: (record: SessionRecord) => void): Promise<void> => {
    const file = path.join(dir, 'state', 'sessions.json')
    const data = JSON.parse(await readFile(file, 'utf8')) as { sessions: SessionRecord[] }
    change(data.sessions.find((record) => record.id === id)!)
    await writeFile(file, JSON.stringify(data))
  }

  it('keeps its time and place when it is opened, loaded and Kettu restarts', async () => {
    const ids = [sourceId(1), sourceId(2)]
    await agySession(ids[0]!, LAST_MESSAGE - DAY)
    await agySession(ids[1]!)
    let port = await start()
    const older = await bring(port, ids[0]!)
    await bring(port, ids[1]!)
    const before = await listed(port)
    expect(before.map((item) => item.updatedAt)).toEqual([LAST_MESSAGE, LAST_MESSAGE - DAY])

    await port.open(older.id)
    await port.until(() => port.thread(older.id).session.usage?.used === 10_000)
    expect(await listed(port)).toEqual(before)

    await quit()
    port = await start()
    await port.open(older.id)
    expect(await listed(port)).toEqual(before)
  })

  it('gets its time back once when an earlier version moved it up', async () => {
    await agySession(sourceId(1))
    let port = await start()
    const { id } = await bring(port, sourceId(1))
    await port.open(id)
    await quit()
    const moved = Date.now()
    const asEarlier = (record: SessionRecord): void => {
      delete record.importTimeKept
      record.updatedAt = moved
    }
    await edit(id, asEarlier)

    port = await start()
    expect((await listed(port))[0]!.updatedAt).toBe(moved)
    await port.open(id)
    await vi.waitFor(
      async () => expect((await listed(port))[0]!.updatedAt).toBe(LAST_MESSAGE),
      POLL,
    )
    await port.until(() => port.summary(id)?.updatedAt === LAST_MESSAGE)

    await quit()
    await edit(id, (record) => {
      expect(record.importTimeKept).toBe(true)
      record.updatedAt = moved
    })
    port = await start()
    await port.open(id)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect((await listed(port))[0]!.updatedAt).toBe(moved)
  })

  it('is never moved back once it was used, or when nothing tells the time', async () => {
    const cases: Record<string, (record: SessionRecord) => void> = {
      used: (record) => (record.lastTurn = { reason: 'end_turn', endedAt: Date.now() }),
      begun: (record) => (record.turnOrigin = 'owner'),
      elsewhere: (record) => (record.unarchivedAt = LAST_MESSAGE - 1),
      unreadable: () => {},
    }
    const ids = new Map<string, string>()
    let port = await start()
    for (const [n, name] of Object.keys(cases).entries()) {
      await agySession(sourceId(n))
      ids.set(name, (await bring(port, sourceId(n))).id)
      await port.open(ids.get(name)!)
    }
    await quit()
    const unreadable = sourceId(Object.keys(cases).indexOf('unreadable'))
    await rm(path.join(dir, '.gemini/antigravity-cli/brain', unreadable), { recursive: true })
    const moved = Date.now()
    for (const [name, id] of ids) {
      await edit(id, (record) => {
        delete record.importTimeKept
        record.updatedAt = moved
        cases[name]!(record)
      })
    }
    port = await start()
    for (const id of ids.values()) await port.open(id)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect((await listed(port)).map((item) => item.updatedAt)).toEqual(
      Object.keys(cases).map(() => moved),
    )
  })

  it('gets a title from its file once when an earlier version left it without (#10747)', async () => {
    const untitled = (record: SessionRecord): void => {
      record.title = null
      delete record.titleSource
      delete record.importTitleChecked
    }
    const [found, gone, renamed] = [sourceId(1), sourceId(2), sourceId(3)]
    let port = await start()
    const ids: string[] = []
    for (const id of [found, gone, renamed]) {
      await agySession(id)
      ids.push((await bring(port, id)).id)
    }
    const of = async (id: string) =>
      (await port.request('sessions.list', {})).find((session) => session.id === id)!
    const before = await of(ids[0]!)
    expect(before.title).toBe('Hello')
    await quit()
    await rm(path.join(dir, '.gemini/antigravity-cli/brain', gone), { recursive: true })
    await edit(ids[0]!, untitled)
    await edit(ids[1]!, untitled)
    await edit(ids[2]!, (record) => {
      untitled(record)
      record.customTitle = 'Mine'
    })

    port = await start()
    await vi.waitFor(async () => expect((await of(ids[0]!)).title).toBe('Hello'), POLL)
    // Neither its time nor whether it was read changes.
    expect(await of(ids[0]!)).toEqual(before)
    expect((await of(ids[2]!)).title).toBe('Mine')
    // The one after it, whose file is gone, was looked up too.
    await vi.waitFor(async () => {
      const stored = await readFile(path.join(dir, 'state', 'sessions.json'), 'utf8')
      const { sessions } = JSON.parse(stored) as { sessions: SessionRecord[] }
      expect(sessions.find((item) => item.id === ids[1])?.importTitleChecked).toBe(true)
    }, POLL)
    await quit()

    // Nothing is read again: neither the one without a file, now back, nor one that lost its title.
    await agySession(gone)
    await edit(ids[1]!, (record) => expect(record.importTitleChecked).toBe(true))
    await edit(ids[0]!, (record) => {
      expect(record).toMatchObject({ title: 'Hello', importTitleChecked: true })
      record.title = null
      delete record.titleSource
    })
    port = await start()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect((await of(ids[0]!)).title).toBeNull()
    expect((await of(ids[1]!)).title).toBeNull()
  })

  it('keeps the title of a migration plan when it is resumed (#10747)', async () => {
    await agySession(sourceId(1))
    const port = await start()
    const project = path.join(dir, 'project')
    await port.request('migration.apply', {
      plan: {
        schemaVersion: 1,
        migratorVersion: '0.1.0',
        generatedAt: '2026-12-21T00:00:00.000Z',
        sources: [],
        projects: [],
        sessions: [
          {
            dedupeKey: `antigravity::default::${sourceId(1)}`,
            source: 'orca',
            harnessId: 'antigravity',
            canonicalConfigDir: null,
            nativeSessionId: sourceId(1),
            title: 'Title of the plan',
            cwd: project,
            projectRoot: project,
            externalWorktree: false,
            tier: 'A',
          },
        ],
        bots: [],
        repoInitScripts: [],
        skipped: [],
        warnings: [],
      },
      options: {
        importProjects: false,
        importSessions: true,
        importBots: false,
        importRepoInitScripts: false,
        clearCacheAfter: false,
      },
    })
    const sessions = await port.request('sessions.list', {})
    expect(sessions).toMatchObject([{ title: 'Title of the plan', importInfo: { tier: 'native' } }])
  })
})
