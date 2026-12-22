import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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

/** Two computers that sync the memories of a project, by the paths it has on each. */
async function pair(repo: string | null, pathA = '/a/app', pathB = '/b/app') {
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
    const agentHost = new AgentHostSyncBridge({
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
    const dataDir = await mkdtemp(join(tmpdir(), 'kettu-open-projects-'))
    tempDirs.push(dataDir)
    const adapter = new DesktopLocalSyncAdapter({
      userDataPath: dataDir,
      settings: await SettingsStore.load(dataDir),
      agentHost,
    })
    const manager = new ConfigSyncManager({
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
    return { manager, projects, notes }
  }
  const project = { path: pathA, name: 'app' }
  const a = await device('dev-a', [project], new Map([[pathA, ['note', 'other']]]))
  const b = await device('dev-b', [{ path: pathB, name: 'app' }], new Map())
  const settle = async (): Promise<void> => {
    for (let round = 0; round < 3; round++) {
      for (const { manager } of [a, b]) expect((await manager.sync()).status).toBe('ok')
    }
  }
  await settle()
  expect(b.notes.get(pathB)).toEqual(['note', 'other'])
  return { a, b, project, settle }
}

describe.each([null, 'github.com/x/app'])(
  'memories of a project whose repository is %s',
  (repo) => {
    it('stay on both computers when its folder gets another name on one', async () => {
      const { a, b, project, settle } = await pair(repo)
      a.notes.set('/a/app-old', a.notes.get('/a/app')!)
      a.notes.delete('/a/app')
      project.path = '/a/app-old'
      await settle()
      expect(a.notes.get('/a/app-old')).toEqual(['note', 'other'])
      expect(b.notes.get('/b/app')).toEqual(['note', 'other'])
      if (repo !== null) return
      // Another project under the old name has none of them, which deletes none either.
      a.projects.push({ path: '/a/app', name: 'app' })
      await settle()
      expect(b.notes.get('/b/app')).toEqual(['note', 'other'])
    })

    it('stay on the other computer when it is archived on one, and sync again afterwards', async () => {
      const { a, b, project, settle } = await pair(repo)
      Object.assign(project, { archivedAt: 1 })
      await settle()
      expect(b.notes.get('/b/app')).toEqual(['note', 'other'])
      Object.assign(project, { archivedAt: undefined })
      await settle()
      a.notes.set('/a/app', ['other'])
      await settle()
      expect(b.notes.get('/b/app')).toEqual(['other'])
    })
  },
)

it('keeps the memories of one repository in folders of different names', async () => {
  const { a, b } = await pair('github.com/x/app', '/a/app-old')
  expect(a.notes.get('/a/app-old')).toEqual(['note', 'other'])
  expect(b.notes.get('/b/app')).toEqual(['note', 'other'])
})
