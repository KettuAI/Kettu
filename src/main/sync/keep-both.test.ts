import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AccountStatus } from '@shared/account'
import { CONFIG_SYNC_DOMAINS, type ConfigSyncDomain } from '@shared/config-sync'
import { InMemorySyncKeyStore } from './crypto'
import type { LocalSyncAdapter, SyncApplyBatch } from './manager'
import type { LocalSyncInput } from './provider'
import { ConfigSyncService } from './service'
import { FakeVault } from './testing/fakes'

const ACCOUNT = {
  state: 'signed-in',
  account: { id: 'acc-9723', email: 'test@example.com', name: 'Test', avatar: null },
  plan: null,
  subscription: 'none',
} as unknown as AccountStatus

/** One item of each domain, whose text is what the computers disagree about. */
const ITEMS: Record<ConfigSyncDomain, (text: string) => unknown> = {
  settings: (text) => ({ settings: { general: { sessionTitleConstraints: text } } }),
  themes: (text) => ({ themes: [{ id: 'paper', catalogVersion: text }] }),
  skills: (text) => ({
    skills: {
      custom: [
        {
          id: 'review',
          name: 'review',
          description: '',
          agents: 'all',
          on: true,
          files: [{ relativePath: 'SKILL.md', content: text }],
        },
      ],
    },
  }),
  mcp: (text) => ({
    mcp: {
      servers: [
        {
          id: 'git',
          name: 'git',
          description: text,
          source: 'custom',
          origin: '',
          agents: 'all',
          on: true,
          spec: { type: 'stdio', command: 'git-mcp', args: [text], env: [] },
        },
      ],
    },
  }),
  workflows: (text) => ({ workflows: [{ id: 'deploy', name: 'deploy', content: text }] }),
  'commands-roles': (text) => ({
    commandsRoles: [{ id: 'ship', kind: 'command', name: 'ship', content: text }],
  }),
  plugins: (text) => ({
    plugins: [
      {
        id: 'notes',
        source: { kind: 'kettu', id: 'notes' },
        development: false,
        enabled: true,
        revision: null,
        origin: null,
        contents: {
          name: 'notes',
          title: 'Notes',
          version: '1.0.0',
          script: null,
          settings: [],
          servers: [],
        },
        values: { greeting: text },
      },
    ],
  }),
  optional: (text) => ({
    optional: {
      modelProviders: [
        { id: 'local', name: text, kind: 'custom', icon: null, endpoints: {}, models: [] },
      ],
    },
  }),
  memory: (text) => ({
    memories: [
      {
        kind: 'memory',
        layer: 'global',
        id: 'style',
        title: 'Style',
        description: '',
        body: text,
        source: 'user',
        updatedAt: 1,
      },
    ],
  }),
  secrets: (text) => ({ secretsVault: { providerKeys: { local: text } } }),
  'hosts-network': (text) => ({
    hostsNetwork: { hostAliases: [{ hostId: 'host-1', displayName: text }] },
  }),
  'tasks-board': (text) => ({
    tasksBoard: [{ kind: 'project_meta', key: 'app', name: 'app', groupName: text }],
  }),
  'client-prefs': (text) => ({ settings: { appearance: { theme: text } } }),
}

/** The versions, where the text has to be a valid value. */
const VERSIONS: Partial<Record<ConfigSyncDomain, [ours: string, theirs: string, before: string]>> =
  {
    themes: ['1.1.0', '1.2.0', '1.0.0'],
    'client-prefs': ['dark', 'light', 'system'],
  }

const KEEPS_BOTH: ConfigSyncDomain[] = ['settings', 'workflows', 'commands-roles']

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Two computers that both edited the item since their last sync, to `ours` and to `theirs`. */
async function conflicted(
  domain: ConfigSyncDomain,
  [ours, theirs, before] = VERSIONS[domain] ?? ['mine', 'theirs', 'before'],
) {
  const vault = new FakeVault()
  const device = async (id: string) => {
    const dir = await mkdtemp(join(tmpdir(), 'kettu-keep-both-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const applied: SyncApplyBatch[] = []
    let input = ITEMS[domain](before) as LocalSyncInput
    const adapter: LocalSyncAdapter = {
      readLocalInput: async () => structuredClone(input),
      applyRemoteChanges: async (batch) => void applied.push(structuredClone(batch)),
      restoreBackupState: async () => {},
    }
    const service = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => id,
      getDeviceName: () => id,
      getAccountStatus: () => ACCOUNT,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'token',
      keyStore: new InMemorySyncKeyStore(),
      adapter,
      createBackend: () => vault,
    })
    cleanups.push(() => service.stop())
    await service.start()
    // The setting itself syncs too, which would change the cloud beside the item under test.
    if (domain === 'client-prefs') await service.setDomainEnabled('settings', false)
    return { service, applied, set: (next: unknown) => (input = next as LocalSyncInput) }
  }
  const other = await device('dev-other')
  const { recovery } = await other.service.enableFresh()
  await other.service.syncNow()
  const here = await device('dev-here')
  await here.service.restoreWithRecoveryCode(recovery.recoveryCode)
  await here.service.syncNow()
  other.set(ITEMS[domain](theirs))
  await other.service.syncNow()
  here.set(ITEMS[domain](ours))
  const state = await here.service.syncNow()
  expect(state.error).toBeNull()
  const conflict = state.conflicts.find((one) => one.domain === domain)!
  expect(conflict).toBeDefined()
  return { vault, other, here, conflict, theirs }
}

type Conflicted = Awaited<ReturnType<typeof conflicted>>

/** Asking for both is refused and changes nothing, here, in the cloud or in the conflict. */
async function expectRefused({ vault, here, conflict }: Omit<Conflicted, 'other' | 'theirs'>) {
  const open = (await here.service.getState()).conflicts
  const applied = here.applied.length
  const { puts, revision } = vault
  await expect(here.service.resolveConflict({ id: conflict.id, strategy: 'both' })).rejects.toThrow(
    'choose one of them',
  )
  expect((await here.service.syncNow()).conflicts).toEqual(open)
  expect(here.applied).toHaveLength(applied)
  expect([vault.puts, vault.revision]).toEqual([puts, revision])
}

describe('keeping both versions of a sync conflict (#9723)', () => {
  it.each(CONFIG_SYNC_DOMAINS.filter((domain) => !KEEPS_BOTH.includes(domain)))(
    'is not offered for %s, and refused without losing either version',
    async (domain) => {
      const setup = await conflicted(domain)
      expect(setup.conflict.canKeepBoth).toBe(false)
      await expectRefused(setup)
      // The other version is still there to choose.
      const { here, conflict } = setup
      const state = await here.service.resolveConflict({ id: conflict.id, strategy: 'remote' })
      expect(state.conflicts.some(({ id }) => id === conflict.id)).toBe(false)
      const { itemId, value } = here.applied.at(-1)!.upserts[0]!
      expect(itemId).toBe(conflict.itemId)
      expect(JSON.stringify(value)).toContain(setup.theirs)
    },
  )

  it.each(['workflows', 'commands-roles'] as const)(
    'leaves the other version of %s under a name of its own',
    async (domain) => {
      const { here, conflict } = await conflicted(domain)
      expect(conflict.canKeepBoth).toBe(true)
      await here.service.resolveConflict({ id: conflict.id, strategy: 'both' })
      const kept = here.applied.at(-1)!.upserts
      expect(kept.map(({ value }) => (value as { content: string }).content)).toEqual([
        'mine',
        'theirs',
      ])
      expect(kept[0]!.itemId).toBe(conflict.itemId)
      expect(kept[1]!.itemId).not.toBe(conflict.itemId)
    },
  )

  it('joins the texts of a setting, unless they are too long together', async () => {
    const { here, conflict } = await conflicted('settings')
    expect(conflict.canKeepBoth).toBe(true)
    await here.service.resolveConflict({ id: conflict.id, strategy: 'both' })
    expect(here.applied.at(-1)!.settings).toEqual({
      'general.sessionTitleConstraints': 'mine; theirs',
    })

    const long = await conflicted('settings', ['a'.repeat(300), 'b'.repeat(300), ''])
    expect(long.conflict.canKeepBoth).toBe(false)
    await expectRefused(long)
  })

  it.each(['workflows', 'commands-roles'] as const)(
    'is refused for %s when one side was deleted',
    async (domain) => {
      const { vault, other, here, conflict } = await conflicted(domain)
      await here.service.resolveConflict({ id: conflict.id, strategy: 'local' })
      await here.service.syncNow()
      other.set(ITEMS[domain]('mine'))
      await other.service.syncNow()
      other.set(ITEMS[domain]('edited'))
      await other.service.syncNow()
      here.set({})
      const deleted = (await here.service.syncNow()).conflicts[0]!
      expect(deleted).toMatchObject({ domain, localPreview: '', remotePreview: 'edited' })
      expect(deleted.canKeepBoth).toBe(false)
      await expectRefused({ vault, here, conflict: deleted })
    },
  )
})
