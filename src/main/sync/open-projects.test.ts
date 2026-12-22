import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { HostSyncSnapshot } from '@shared/config-sync-bridge'
import { AgentHostSyncBridge } from '../../agent-host/sync-bridge'
import { SettingsStore } from '../settings'
import { InMemorySyncKeyStore } from './crypto'
import { DesktopLocalSyncAdapter } from './local-adapter'
import { ConfigSyncManager } from './manager'
import { FakeVault } from './testing/fakes'

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

interface Project {
  path: string
  name: string
  archivedAt?: number
}

type BridgeDeps = ConstructorParameters<typeof AgentHostSyncBridge>[0]
type Read = () => Promise<HostSyncSnapshot | null>

const BOTH = ['note', 'other']

/** Two computers that sync the memories of a project, by the paths it has on each. */
async function pair(repo: string | null = null, pathA = '/a/app', pathB = '/b/app') {
  const vault = new FakeVault()
  let clock = 1_720_000_000_000 // The fake vault's.
  const keyStore = new InMemorySyncKeyStore()
  await keyStore.saveKey('acc', new Uint8Array(32).fill(7))
  const device = async (deviceId: string, projects: Project[], notes: Map<string, string[]>) => {
    const memory = {
      list: async (scope: { project?: string }) =>
        (notes.get(scope.project ?? '') ?? []).map((id) => ({
          id,
          title: id,
          description: '',
          body: 'kept',
          source: { agentId: null, sessionId: null },
          updatedAt: 1,
        })),
      syncUpsert: async (scope: { project: string }, { id }: { id: string }) => {
        notes.set(scope.project, [...new Set([...(notes.get(scope.project) ?? []), id])])
      },
      syncDelete: async (scope: { project: string }, id: string) => {
        notes.set(
          scope.project,
          (notes.get(scope.project) ?? []).filter((other) => other !== id),
        )
      },
    }
    const none = async () => []
    const deps = {
      plugins: { listForSync: none },
      marketSkills: { exportCustomSkillsForSync: none, sync: async () => {} },
      bots: { exportPersonasForSync: none },
      routines: { listRawForSync: none },
      providers: { list: () => [] },
      listProjects: () => projects,
      listProjectGroups: () => [],
      resolveProjectRepoId: () => repo,
      applyProjectMeta: async () => {},
      memory,
    }
    const bridge = new AgentHostSyncBridge(deps as unknown as BridgeDeps)
    const host: { deps: typeof deps; read: Read } = { deps, read: () => bridge.readSnapshot() }
    const dataDir = await mkdtemp(join(tmpdir(), 'kettu-open-projects-'))
    tempDirs.push(dataDir)
    const adapter = new DesktopLocalSyncAdapter({
      userDataPath: dataDir,
      settings: await SettingsStore.load(dataDir),
      agentHost: {
        readSnapshot: () => host.read(),
        applyChanges: (request) => bridge.applyChanges(request),
      },
    })
    const start = () =>
      new ConfigSyncManager({
        accountId: 'acc',
        deviceId,
        dataDir: join(dataDir, 'sync'),
        keyStore,
        backend: vault,
        adapter,
        enabledDomains: ['memory', 'tasks-board'],
        requireExecutableGate: false,
        now: () => (clock += 100),
      })
    return { manager: start(), start, projects, notes, host }
  }
  const project: Project = { path: pathA, name: 'app' }
  const a = await device('dev-a', [project], new Map([[pathA, BOTH]]))
  const b = await device('dev-b', [{ path: pathB, name: 'app' }], new Map())
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 3; round++) {
      for (const { manager } of [a, b]) expect((await manager.sync()).status).toBe('ok')
    }
  }
  await settle()
  expect(b.notes.get(pathB)).toEqual(BOTH)
  return { a, b, project, vault, settle }
}

describe.each([null, 'github.com/x/app'])(
  'memories of a project whose repository is %s',
  (repo) => {
    it('are deleted on the other computer when the user deletes them', async () => {
      const { a, b, settle } = await pair(repo)
      a.notes.set('/a/app', ['other'])
      expect(await a.manager.pendingLocalChanges()).not.toBeNull()
      await settle()
      expect(b.notes.get('/b/app')).toEqual(['other'])
      b.notes.set('/b/app', [])
      await settle()
      expect(a.notes.get('/a/app')).toEqual([])
    })

    it('stay on both computers when its folder gets another name on one', async () => {
      const { a, b, project, settle } = await pair(repo)
      a.notes.set('/a/app-old', BOTH)
      a.notes.delete('/a/app')
      project.path = '/a/app-old'
      await settle()
      expect(a.notes.get('/a/app-old')).toEqual(BOTH)
      expect(b.notes.get('/b/app')).toEqual(BOTH)
    })

    it('stay on the other computer when it is archived on one, and sync again afterwards', async () => {
      const { a, b, project, settle } = await pair(repo)
      project.archivedAt = 1
      expect(await a.manager.pendingLocalChanges()).toBeNull()
      await settle()
      expect(b.notes.get('/b/app')).toEqual(BOTH)
      delete project.archivedAt
      await settle()
      a.notes.set('/a/app', ['other'])
      await settle()
      expect(b.notes.get('/b/app')).toEqual(['other'])
    })

    it('stay on the other computer when another folder of the name takes its place', async () => {
      const { a, b, project, vault, settle } = await pair(repo)
      a.projects.splice(0, 1, { ...project, path: '/moved/app' })
      expect(await a.manager.pendingLocalChanges()).toBeNull()
      await settle()
      expect(b.notes.get('/b/app')).toEqual(BOTH)
      // Listed again by the cloud, unchanged, and after a restart.
      for (const stored of vault.store.values()) stored.revision = vault.revision += 1
      await settle()
      a.manager = a.start()
      await settle()
      expect(b.notes.get('/b/app')).toEqual(BOTH)
      a.notes.set('/moved/app', ['new'])
      await settle()
      expect(b.notes.get('/b/app')).toEqual([...BOTH, 'new'])
      a.notes.set('/moved/app', [])
      await settle()
      expect(b.notes.get('/b/app')).toEqual(BOTH)
    })
  },
)

it('keeps the memories of one repository in folders of different names', async () => {
  const { a, b } = await pair('github.com/x/app', '/a/app-old')
  expect(a.notes.get('/a/app-old')).toEqual(BOTH)
  expect(b.notes.get('/b/app')).toEqual(BOTH)
})

type Device = Awaited<ReturnType<typeof pair>>['a']

/** What a sync may find of the projects while the host starts, restarts or has trouble. */
const unknown: Array<[string, (device: Device) => void]> = [
  ['the host is not connected', ({ host }) => (host.read = async () => null)],
  [
    'the host stops while it answers',
    ({ host }) => (host.read = () => Promise.reject(new Error())),
  ],
  ['the project list is not read yet', ({ projects }) => projects.splice(0)],
  [
    'the project list cannot be read',
    ({ host }) =>
      (host.deps.listProjects = () => {
        throw new Error('EIO')
      }),
  ],
  [
    'only the memories can be read',
    ({ host, notes }) => {
      host.deps.listProjectGroups = () => {
        throw new Error('EIO')
      }
      notes.set('/a/app', [])
    },
  ],
]

it.each(unknown)('deletes nothing while %s, and goes on afterwards', async (_, fail) => {
  const { a, b, settle } = await pair()
  const { deps, read } = a.host
  const before = { ...deps }
  const projects = [...a.projects]
  fail(a)
  expect(await a.manager.pendingLocalChanges()).toBeNull()
  await settle()
  expect(b.notes.get('/b/app')).toEqual(BOTH)

  Object.assign(deps, before)
  a.host.read = read
  a.projects.splice(0, a.projects.length, ...projects)
  a.notes.set('/a/app', BOTH)
  await settle()
  expect(b.notes.get('/b/app')).toEqual(BOTH)
  a.notes.set('/a/app', ['other'])
  await settle()
  expect(b.notes.get('/b/app')).toEqual(['other'])
})
