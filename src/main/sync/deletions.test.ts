import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { HostSyncSnapshot } from '@shared/config-sync-bridge'
import type { Platform } from '@shared/platform'
import { MemoryService } from '../../agent-host/memory/service'
import { requestMove, resumeMove } from '../../agent-host/project-move/move'
import { AgentHostSyncBridge } from '../../agent-host/sync-bridge'
import { SettingsStore } from '../settings'
import { InMemorySyncKeyStore } from './crypto'
import { mayStillExist } from './deletions'
import { DesktopLocalSyncAdapter } from './local-adapter'
import { ConfigSyncManager } from './manager'
import { FakeVault } from './testing/fakes'

const tempDirs: string[] = []

it('does not send plugin deletions for incomplete source records during recovery', () => {
  const exported = { recoveringPluginIds: ['p0123456789ab'] }
  const check = (value: unknown) =>
    mayStillExist({ domain: 'plugins', itemId: 'unknown', value }, exported, {})
  for (const value of [
    null,
    undefined,
    {},
    { source: {} },
    { source: { kind: 'local' } },
    { source: { kind: 'github', url: 5 } },
    { source: { kind: 'kettu', id: '' } },
  ])
    expect(check(value)).toBe(true)
  expect(check({ source: { kind: 'kettu', id: 'unrelated' } })).toBe(false)
})

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

interface Project {
  path: string
  name: string
  archivedAt?: number
}

type BridgeDeps = ConstructorParameters<typeof AgentHostSyncBridge>[0]

const BY = { agentId: null, sessionId: null }
const BOTH = ['Note', 'Other']

/** A computer with its own memories, whose cloud sync runs over `vault`. */
async function computer(
  deviceId: string,
  path: string,
  shared: {
    vault: FakeVault
    keyStore: InMemorySyncKeyStore
    now: () => number
    skills: boolean
  },
  repo: string | null,
) {
  const dataDir = await mkdtemp(join(tmpdir(), 'kettu-deletions-'))
  tempDirs.push(dataDir)
  const project: Project = { path, name: 'app' }
  const projects = [project]
  const root = join(dataDir, 'memory')
  const memory = new MemoryService({
    root,
    log: () => {},
    projects: () => projects,
    claudeAgents: () => [],
    now: shared.now,
  })
  const none = async () => []
  const deps = {
    plugins: { listForSync: none },
    marketSkills: { exportCustomSkillsForSync: none, sync: async () => {} },
    bots: { exportPersonasForSync: none },
    routines: { listRawForSync: none },
    providers: { list: () => [] },
    listProjects: () => projects as readonly Project[],
    resolveProjectRepoId: () => repo,
    applyProjectMeta: async () => {},
    memory,
    partBudgetMs: 10_000,
  }
  const bridge = new AgentHostSyncBridge(deps as unknown as BridgeDeps)
  const host = {
    deps,
    read: (): Promise<HostSyncSnapshot | null> => bridge.readSnapshot(),
  }
  const manager = new ConfigSyncManager({
    accountId: 'acc',
    deviceId,
    dataDir: join(dataDir, 'sync'),
    keyStore: shared.keyStore,
    backend: shared.vault,
    adapter: new DesktopLocalSyncAdapter({
      userDataPath: dataDir,
      settings: await SettingsStore.load(dataDir),
      agentHost: {
        readSnapshot: () => host.read(),
        applyChanges: (request) => bridge.applyChanges(request),
      },
    }),
    enabledDomains: ['memory', 'tasks-board', ...(shared.skills ? (['skills'] as const) : [])],
    requireExecutableGate: false,
    now: shared.now,
  })
  const scope = () => ({ layer: 'project' as const, project: project.path })
  return {
    manager,
    project,
    projects,
    memory,
    host,
    /** Gives the project another folder in Kettu, as the host's next start does. */
    changeFolder: async (name: string) => {
      const to = join(dataDir, 'moved', name)
      await mkdir(to, { recursive: true })
      await mkdir(join(dataDir, 'state'), { recursive: true })
      const stored = JSON.stringify({ version: 1, projects: [project] })
      await writeFile(join(dataDir, 'state', 'projects.json'), stored)
      await requestMove(dataDir, { id: to, from: project.path, to, at: shared.now() })
      const moved = await resumeMove(dataDir, { platform: process.platform as Platform })
      expect(moved?.error).toBeUndefined()
      project.path = to
    },
    titles: async () => (await memory.list(scope())).map(({ title }) => title).sort(),
    add: (title: string) =>
      memory.save(scope(), null, { title, description: '', body: `${title}.` }, BY),
    edit: async (title: string, body: string) => {
      const entry = (await memory.list(scope())).find((one) => one.title === title)!
      return memory.save(scope(), entry.id, { title, description: '', body }, BY)
    },
    text: async (title: string) =>
      (await memory.list(scope())).find((one) => one.title === title)?.body,
    remove: async (title: string) => {
      const entry = (await memory.list(scope())).find((one) => one.title === title)
      return memory.remove(scope(), entry!.id, BY)
    },
    /** The folder of the project's memories. */
    folder: async () => join(root, 'projects', (await readdir(join(root, 'projects')))[0]!),
  }
}

/** Two computers that already share the memories of a project, by the paths it has on each. */
async function pair(
  repo: string | null = null,
  pathA = '/a/app',
  pathB = '/b/app',
  skills = false,
) {
  const keyStore = new InMemorySyncKeyStore()
  await keyStore.saveKey('acc', new Uint8Array(32).fill(7))
  let clock = 1_720_000_000_000 // The fake vault's.
  const shared = { vault: new FakeVault(), keyStore, now: () => (clock += 100), skills }
  const a = await computer('dev-a', pathA, shared, repo)
  const b = await computer('dev-b', pathB, shared, repo)
  for (const title of BOTH) await a.add(title)
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 3; round++) {
      for (const { manager } of [a, b]) expect((await manager.sync()).status).toBe('ok')
    }
  }
  await settle()
  expect(await b.titles()).toEqual(BOTH)
  return { a, b, vault: shared.vault, settle }
}

type Pair = Awaited<ReturnType<typeof pair>>

/** A deletion by the user still reaches the other computer. */
async function expectDeletionsToSync({ a, b, settle }: Pair): Promise<void> {
  await a.remove('Note')
  expect(await a.manager.pendingLocalChanges()).not.toBeNull()
  await settle()
  expect(await b.titles()).toEqual(['Other'])
}

describe.each([null, 'github.com/x/app'])(
  'memories of a project with the repository %s',
  (repo) => {
    it('are deleted on the other computer once the user deletes them', async () => {
      const both = await pair(repo)
      await expectDeletionsToSync(both)
      const { undo } = await both.b.remove('Other')
      expect(await both.b.memory.undo(undo!)).toBe('undone')
      await both.settle()
      expect(await both.a.titles()).toEqual(['Other'])
      await both.b.remove('Other')
      await both.settle()
      expect(await both.a.titles()).toEqual([])
    })

    it('stay on the other computer while the project is archived on one', async () => {
      const both = await pair(repo)
      both.a.project.archivedAt = 1
      expect(await both.a.manager.pendingLocalChanges()).toBeNull()
      await both.settle()
      expect(await both.b.titles()).toEqual(BOTH)
      delete both.a.project.archivedAt
      await both.settle()
      await expectDeletionsToSync(both)
    })

    it.each(['/a/app', '/moved/app', '/a/app-new'])(
      'stay on the other computer when it is removed and added again as %s',
      async (path) => {
        const { a, b, settle } = await pair(repo)
        a.projects.splice(0)
        await settle()
        expect(await b.titles()).toEqual(BOTH)
        a.project.path = path
        a.projects.push(a.project)
        await settle()
        expect(await b.titles()).toEqual(BOTH)
        await a.add('New')
        await settle()
        await a.remove('New')
        await settle()
        // Without a repository, nothing tells that it is the same project under another name.
        const kept = path.endsWith('-new') && repo === null ? ['New'] : []
        expect(await b.titles()).toEqual([...kept, ...BOTH])
      },
    )

    it.each(['app', 'app-new'])(
      'are deleted there only if they were here when the project gets another folder named %s',
      async (name) => {
        const both = await pair(repo)
        const { a, b, settle } = both
        await a.remove('Note')
        await a.changeFolder(name)
        expect(await a.titles()).toEqual(['Other'])
        await settle()
        // Without a repository, nothing tells that it is the same project under another name.
        const same = repo !== null || name === 'app'
        expect(await b.titles()).toEqual(same ? ['Other'] : BOTH)
        expect(await a.titles()).toEqual(['Other'])
        await a.remove('Other')
        await settle()
        expect(await b.titles()).toEqual(same ? [] : BOTH)
        expect(await a.titles()).toEqual([])
      },
    )

    it('stay on the other computer when another folder takes its place at once', async () => {
      const { a, b, settle } = await pair(repo)
      a.project.path = '/moved/app'
      await settle()
      expect(await b.titles()).toEqual(BOTH)
    })
  },
)

it('syncs the memories of one repository in folders of different names', async () => {
  const both = await pair('github.com/x/app', '/a/app-old')
  await both.settle()
  expect(await both.a.titles()).toEqual(BOTH)
  expect(await both.b.titles()).toEqual(BOTH)
  await expectDeletionsToSync(both)
  await both.b.remove('Other')
  await both.settle()
  expect(await both.a.titles()).toEqual([])
})

describe.each([
  ['the same name', '/a/app'],
  ['different names', '/a/app-old'],
])('a memory deleted on one computer, in folders of %s', (_, pathA) => {
  const share = async () => {
    const both = await pair('github.com/x/app', pathA)
    await both.settle()
    return both
  }

  it.each(['local', 'remote'] as const)(
    'stays where it was edited until the user chooses the %s side',
    async (choice) => {
      const { a, b, settle } = await share()
      await b.remove('Note')
      expect(await b.manager.sync()).toMatchObject({ status: 'ok' })
      await a.edit('Note', 'edited')
      for (let round = 0; round < 3; round++) {
        await settle()
        expect(await a.text('Note')).toBe('edited')
        expect(await a.manager.listConflicts()).toMatchObject([
          { localValue: { body: 'edited' }, remoteValue: null },
        ])
      }
      const [conflict] = await a.manager.listConflicts()
      await a.manager.resolveConflict(conflict!.id, choice)
      await settle()
      const left = choice === 'local' ? 'edited' : undefined
      expect([await a.text('Note'), await b.text('Note')]).toEqual([left, left])
      expect([await a.titles(), await b.titles()]).toEqual(Array(2).fill(left ? BOTH : ['Other']))
      expect(await a.manager.listConflicts()).toEqual([])
      expect(await b.manager.listConflicts()).toEqual([])
    },
  )

  it('stays when it is edited while the deletion arrives', async () => {
    const { a, b, vault, settle } = await share()
    await b.remove('Note')
    expect(await b.manager.sync()).toMatchObject({ status: 'ok' })
    const get = vault.get.bind(vault)
    vault.get = async (...item) => {
      vault.get = get
      await a.edit('Note', 'edited')
      return get(...item)
    }
    await settle()
    expect(await a.text('Note')).toBe('edited')
    expect(await a.manager.listConflicts()).toHaveLength(1)
  })

  it('stays when it was edited and only some of the deletions arrived', async () => {
    const { a, b, vault, settle } = await share()
    await b.remove('Note')
    const remove = vault.delete.bind(vault)
    let sent = 0
    vault.delete = async (params) => {
      if (sent++ > 0) throw new Error('offline')
      return remove(params)
    }
    await b.manager.sync()
    vault.delete = remove
    await a.edit('Note', 'edited')
    await settle()
    expect(await a.text('Note')).toBe('edited')
  })

  it('goes without a question when the other computer wrote what is here', async () => {
    const { a, b, settle } = await share()
    await b.edit('Note', 'from b')
    expect(await b.manager.sync()).toMatchObject({ status: 'ok' })
    expect(await a.manager.sync()).toMatchObject({ status: 'ok' })
    expect(await a.text('Note')).toBe('from b')
    await b.remove('Note')
    expect(await b.manager.sync()).toMatchObject({ status: 'ok' })
    expect(await a.manager.sync()).toMatchObject({ status: 'ok', conflicts: [] })
    expect(await a.titles()).toEqual(['Other'])
    await settle()
    expect([await a.titles(), await b.titles()]).toEqual([['Other'], ['Other']])
    expect(await a.manager.listConflicts()).toEqual([])
  })

  it('goes when the project is only opened again after the deletion', async () => {
    const { a, b, settle } = await share()
    a.projects.splice(0)
    await b.remove('Note')
    await settle()
    await a.changeFolder('app-new')
    a.projects.push(a.project)
    expect(await a.titles()).toEqual(BOTH)
    await settle()
    expect([await a.titles(), await b.titles()]).toEqual([['Other'], ['Other']])
  })
})

/** What may keep a computer from finding memories that nobody deleted. */
const troubles: Array<[string, (device: Pair['a']) => unknown]> = [
  ['the host is not connected', ({ host }) => (host.read = async () => null)],
  [
    'the host stops while it answers',
    ({ host }) => (host.read = () => Promise.reject(new Error())),
  ],
  ['the project list is empty', ({ host }) => (host.deps.listProjects = () => [])],
  [
    'the project list cannot be read',
    ({ host }) =>
      (host.deps.listProjects = () => {
        throw new Error('EIO')
      }),
  ],
]

it.each(troubles)('deletes nothing while %s, and goes on afterwards', async (_, fail) => {
  const both = await pair()
  const { read, deps } = both.a.host
  const before = { ...deps }
  fail(both.a)
  expect(await both.a.manager.pendingLocalChanges()).toBeNull()
  await both.settle()
  expect(await both.b.titles()).toEqual(BOTH)
  both.a.host.read = read
  Object.assign(deps, before)
  await expectDeletionsToSync(both)
})

it('deletes nothing when the folder or a file of the memories is gone, moved or unreadable', async () => {
  const { a, b, settle } = await pair()
  const folder = await a.folder()
  await rename(folder, `${folder}.away`)
  await settle()
  expect(await a.titles()).toEqual([])
  await mkdir(folder)
  await settle()
  expect(await b.titles()).toEqual(BOTH)
  await rm(folder, { recursive: true })
  await rename(`${folder}.away`, folder)

  const [note, other] = (await readdir(folder)).filter((name) => /^(note|other)/.test(name))
  await rename(join(folder, note!), join(folder, 'note.txt'))
  await rm(join(folder, other!))
  await mkdir(join(folder, other!)) // Reading it fails.
  await settle()
  expect(await a.titles()).toEqual([])
  expect(await b.titles()).toEqual(BOTH)
})

it('leaves out only the part of the snapshot that takes too long, and deletes nothing of it', async () => {
  const { a, b, vault, settle } = await pair(null, '/a/app', '/b/app', true)
  const skill = {
    id: 'local:11111111-1111-4111-8111-111111111111',
    name: 'notes',
    description: '',
    agents: 'all',
    on: true,
    files: [{ relativePath: 'SKILL.md', content: '# Notes' }],
  }
  const skills = a.host.deps.marketSkills as { exportCustomSkillsForSync: () => Promise<unknown[]> }
  skills.exportCustomSkillsForSync = async () => [skill]
  expect((await a.manager.sync()).status).toBe('ok')
  const inCloud = () =>
    [...vault.store.values()].filter(
      ({ domain, itemId, deleted }) =>
        domain === 'skills' && itemId !== '_builtin-disabled' && !deleted,
    )
  expect(inCloud()).toHaveLength(1)

  let reads = 0
  let finish: (skills: unknown[]) => void = () => {}
  a.host.deps.partBudgetMs = 300
  skills.exportCustomSkillsForSync = () => {
    reads += 1
    return new Promise((resolve) => (finish = resolve))
  }
  await a.add('Third')
  expect((await a.host.read())?.unavailableScopes).toEqual(['skills.custom'])
  expect((await a.manager.sync()).status).toBe('ok')
  expect(reads).toBe(1) // One that hangs is not started again.
  expect(inCloud()).toHaveLength(1)
  expect((await b.manager.sync()).status).toBe('ok')
  expect(await b.titles()).toEqual([...BOTH, 'Third'])

  finish([])
  skills.exportCustomSkillsForSync = async () => []
  await settle()
  expect(inCloud()).toHaveLength(0)
})

describe('deletions from a computer with 0.1.97', () => {
  /** What it sends for the project it does not have open any more, or for one memory. */
  const send = async (vault: FakeVault, wanted: (domain: string, index: number) => boolean) => {
    const live = [...vault.store.values()].filter((stored) => !stored.deleted)
    for (const [index, { domain, itemId }] of live.entries()) {
      if (wanted(domain, index)) await vault.delete({ domain, itemId, vaultGeneration: 1 })
    }
  }

  it('are not taken over, and are undone, when it lost the whole project', async () => {
    const both = await pair()
    for (let time = 0; time < 2; time++) {
      await send(both.vault, () => true)
      await both.settle()
      expect(await both.a.titles()).toEqual(BOTH)
      expect(await both.b.titles()).toEqual(BOTH)
      expect([...both.vault.store.values()].filter((stored) => stored.deleted)).toEqual([])
    }
    await expectDeletionsToSync(both)
  })

  it('are undone from a computer that has the project archived, too', async () => {
    const { b, vault, settle } = await pair()
    b.project.archivedAt = 1
    await send(vault, () => true)
    expect(await b.manager.sync()).toMatchObject({ status: 'ok' })
    expect([...vault.store.values()].filter((stored) => stored.deleted)).toEqual([])
    delete b.project.archivedAt
    await settle()
    expect(await b.titles()).toEqual(BOTH)
  })

  it('are taken over for single memories', async () => {
    const { b, vault, settle } = await pair()
    await send(vault, (domain, index) => domain === 'memory' && index < 2)
    await settle()
    expect((await b.titles()).length).toBeLessThan(BOTH.length)
  })
})
