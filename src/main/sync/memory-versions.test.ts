import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { HostSyncMemoryEntry } from '@shared/config-sync-bridge'
import { MemoryService } from '../../agent-host/memory/service'
import { AgentHostSyncBridge } from '../../agent-host/sync-bridge'
import { SettingsStore } from '../settings'
import { decryptSyncJson, encryptSyncJson, InMemorySyncKeyStore } from './crypto'
import { DesktopLocalSyncAdapter } from './local-adapter'
import { ConfigSyncManager } from './manager'
import { FakeVault } from './testing/fakes'

const REPO = 'github.com/x/app'
const KEY = new Uint8Array(32).fill(7)
const HOUR = 3_600_000
const BY = { agentId: null, sessionId: null }

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

type BridgeDeps = ConstructorParameters<typeof AgentHostSyncBridge>[0]
type Payload = { value: HostSyncMemoryEntry; replaces?: string[] }

/** A vault whose uploads from `old` lack what 0.1.97 and earlier do not send. */
class MixedVault extends FakeVault {
  readonly old = new Set<string>()
  beforeRead: (() => Promise<unknown>) | null = null

  override async get(domain: string, itemId: string): ReturnType<FakeVault['get']> {
    const act = this.beforeRead
    this.beforeRead = null
    await act?.()
    return super.get(domain, itemId)
  }

  override put(params: Parameters<FakeVault['put']>[0]): ReturnType<FakeVault['put']> {
    if (params.domain !== 'memory' || !this.old.has(params.deviceId ?? '')) return super.put(params)
    const about = {
      masterKey: KEY,
      accountId: 'acc',
      domain: params.domain,
      schemaVersion: params.schemaVersion,
      itemId: params.itemId,
    }
    const payload = decryptSyncJson<Payload>({ ...about, ciphertext: params.ciphertext })
    delete payload.replaces
    const { ciphertext } = encryptSyncJson({ ...about, vaultGeneration: 1, payload })
    return super.put({ ...params, ciphertext })
  }
}

let clock = 1_720_000_000_000

/** A computer with the repository in the folder `path`, whose clock is `skew` ahead. */
async function computer(
  deviceId: string,
  path: string,
  vault: MixedVault,
  { repo = REPO as string | null, skew = 0, old = false } = {},
) {
  const dataDir = await mkdtemp(join(tmpdir(), 'kettu-versions-'))
  tempDirs.push(dataDir)
  if (old) vault.old.add(deviceId)
  const now = () => (clock += 100) + skew
  const project = { path, name: 'app' }
  const projects = [project]
  const memory = new MemoryService({
    root: join(dataDir, 'memory'),
    log: () => {},
    projects: () => projects,
    claudeAgents: () => [],
    now,
  })
  const none = async () => []
  const bridge = new AgentHostSyncBridge({
    plugins: { listForSync: none },
    marketSkills: { exportCustomSkillsForSync: none, sync: async () => {} },
    bots: { exportPersonasForSync: none },
    routines: { listRawForSync: none },
    providers: { list: () => [] },
    listProjects: () => projects,
    resolveProjectRepoId: () => repo,
    applyProjectMeta: async () => {},
    memory,
  } as unknown as BridgeDeps)
  const keyStore = new InMemorySyncKeyStore()
  await keyStore.saveKey('acc', KEY)
  const manager = new ConfigSyncManager({
    accountId: 'acc',
    deviceId,
    dataDir: join(dataDir, 'sync'),
    keyStore,
    backend: vault,
    adapter: new DesktopLocalSyncAdapter({
      userDataPath: dataDir,
      settings: await SettingsStore.load(dataDir),
      agentHost: {
        // As it comes from another process.
        readSnapshot: async () => {
          const snapshot = structuredClone(await bridge.readSnapshot())
          if (old) delete snapshot.memoryProjects
          return snapshot
        },
        applyChanges: (request) => bridge.applyChanges(request),
      },
    }),
    enabledDomains: ['memory', 'tasks-board'],
    requireExecutableGate: false,
    now,
  })
  const scope = () => ({ layer: 'project' as const, project: project.path })
  const entry = async () => (await memory.list(scope())).find(({ title }) => title === 'Note')
  return {
    manager,
    memory,
    projects,
    project,
    text: async () => (await entry())?.body,
    write: async (body: string) =>
      memory.save(
        scope(),
        (await entry())?.id ?? null,
        { title: 'Note', description: '', body },
        BY,
      ),
    sync: async () => expect(await manager.sync()).toMatchObject({ status: 'ok' }),
    /** The texts of the conflicts, the local one first. */
    conflicts: async () =>
      (await manager.listConflicts()).map(({ localValue, remoteValue }) =>
        [localValue, remoteValue].map((value) => (value as HostSyncMemoryEntry).body),
      ),
    /** Renames the project's folder and adds it again, with the memories it had. */
    rename: async (to: string) => {
      const body = (await entry())!.body
      const all = await memory.list(scope())
      project.path = to
      for (const { id, title, description, source, updatedAt } of all) {
        await memory.syncUpsert(scope(), { id, title, description, body, source, updatedAt })
      }
    },
  }
}

type Computer = Awaited<ReturnType<typeof computer>>
type Options = Parameters<typeof computer>[3]

async function settle(...computers: Computer[]): Promise<void> {
  for (let round = 0; round < 4; round++) for (const { sync } of computers) await sync()
}

async function expectTexts(text: string, ...computers: Computer[]): Promise<void> {
  for (const one of computers) {
    expect(await one.text()).toBe(text)
    expect(await one.conflicts()).toEqual([])
  }
}

/** Two computers that share a memory, whose project has folders of different names. */
async function pair(a: Options = {}, b: Options = {}) {
  const vault = new MixedVault()
  const first = await computer('dev-a', '/a/app-old', vault, a)
  const second = await computer('dev-b', '/b/app', vault, b)
  await first.write('one')
  await settle(first, second)
  await expectTexts('one', first, second)
  return { a: first, b: second, vault }
}

/** The other computer has this version, 0.1.97, or a clock an hour off. */
const others: Array<[string, Options]> = [
  ['this version', {}],
  ['0.1.97', { old: true }],
  ['a clock an hour ahead', { skew: HOUR }],
  ['a clock an hour behind', { skew: -HOUR }],
]

it.each(others)(
  'keeps a newer text when the other computer, with %s, sends the old one',
  async (_, options) => {
    const vault = new MixedVault()
    const a = await computer('dev-a', '/a/app-old', vault)
    const b = await computer('dev-b', '/b/app', vault, options)
    await a.write('one')
    await a.sync()
    await b.sync() // Takes the memory, and sends it under its own name with the next sync.
    await b.sync()
    await a.write('two')
    await a.sync()
    await expectTexts('two', a)
    await settle(b, a)
    await expectTexts('two', a, b)
  },
)

it.each(others)(
  'keeps a synced text when the other computer, with %s, is late',
  async (_, options) => {
    const vault = new MixedVault()
    const a = await computer('dev-a', '/a/app-old', vault)
    const b = await computer('dev-b', '/b/app', vault, options)
    await a.write('one')
    await a.sync()
    await b.sync()
    await a.write('two')
    // Its old text arrives just before the new one, which it has not seen.
    vault.beforePut = () => b.sync()
    await a.sync()
    await settle(a, b)
    await expectTexts('two', a, b)
  },
)

it.each(others)('keeps a newer text after a rename, with %s', async (_, options) => {
  const vault = new MixedVault()
  const a = await computer('dev-a', '/a/app', vault)
  const b = await computer('dev-b', '/b/app-b', vault, options)
  await a.write('one')
  await a.sync()
  await b.sync()
  await a.rename('/a/app-new')
  await a.write('two')
  await b.sync() // Sends what it has under its own name.
  await a.sync()
  await expectTexts('two', a)
  await settle(b, a)
  await expectTexts('two', a, b)
})

it.each(others)('takes over what changed only on one, with %s', async (_, options) => {
  const { a, b } = await pair({}, options)
  await settle(a, b)
  await expectTexts('one', a, b)
  for (const [from, text] of [
    [b, 'two'],
    [a, 'three'],
    [b, 'four'],
    [b, 'one'],
  ] as const) {
    await from.write(text)
    await settle(b, a)
    await expectTexts(text, a, b)
  }
})

it.each(others)('offers both texts when both changed, with %s', async (_, options) => {
  for (const choice of ['local', 'remote'] as const) {
    const { a, b } = await pair({}, options)
    await b.write('from b')
    await b.sync()
    await a.write('from a')
    await a.sync()
    expect(await a.conflicts()).toEqual([['from a', 'from b']])
    expect(await a.text()).toBe('from a')
    await settle(a, b)
    expect(await a.conflicts()).toEqual([['from a', 'from b']])
    expect(await b.text()).toBe('from b')
    const [conflict] = await a.manager.listConflicts()
    // It would keep only one of them.
    await expect(a.manager.resolveConflict(conflict!.id, 'both')).rejects.toThrow()
    expect(await a.conflicts()).toHaveLength(1)
    await a.manager.resolveConflict(conflict!.id, choice)
    await settle(a, b)
    await expectTexts(choice === 'local' ? 'from a' : 'from b', a, b)
  }
})

it.each(others)(
  'loses neither text when the one from here was synced first, with %s',
  async (_, options) => {
    const { a, b } = await pair({}, options)
    await a.write('from a')
    await b.write('from b')
    await a.sync()
    await b.sync()
    await a.sync()
    const offered = [...(await a.conflicts()), ...(await b.conflicts())].flat()
    expect(offered.sort()).toEqual(expect.arrayContaining(['from a', 'from b']))
  },
)

it('offers both texts when two uploads cross, and settles with one choice', async () => {
  const { a, b, vault } = await pair()
  await a.write('from a')
  await b.write('from b')
  vault.beforePut = () => b.sync()
  await a.sync()
  await settle(b, a)
  expect(await a.conflicts()).toEqual([['from a', 'from b']])
  expect(await b.conflicts()).toEqual([['from b', 'from a']])
  await a.manager.resolveConflict((await a.manager.listConflicts())[0]!.id, 'local')
  await settle(a, b)
  await expectTexts('from a', a, b)
})

it('reports a change that was undone here when the other computer changed the text too', async () => {
  const { a, b } = await pair()
  const { undo } = await a.write('two')
  await settle(a, b)
  await b.write('three')
  await b.sync()
  await a.memory.undo(undo!)
  await a.sync()
  expect(await a.conflicts()).toEqual([['one', 'three']])
})

it('keeps an edit made while the sync runs', async () => {
  const { a, b, vault } = await pair()
  await b.write('from b')
  await b.sync()
  vault.beforeRead = () => a.write('from a')
  await a.sync()
  expect(await a.text()).toBe('from a')
  expect(await a.conflicts()).toEqual([['from a', 'from b']])
})

it('takes the latest text on a new computer, whatever old names the cloud has', async () => {
  const { a, b, vault } = await pair()
  await a.rename('/a/app-new')
  await b.write('two')
  await settle(b, a)
  const c = await computer('dev-c', '/c/app-c', vault)
  await settle(c, a, b)
  await expectTexts('two', a, b, c)
  await c.write('three')
  await settle(c, b, a)
  await expectTexts('three', a, b, c)
})

it('works for a renamed folder of a project without a repository', async () => {
  const { a, b } = await pair({ repo: null }, { repo: null })
  await a.write('two')
  await a.sync()
  await settle(b, a)
  await expectTexts('two', a, b)
})
