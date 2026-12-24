// Two computers that sync settings through a cloud in memory, one with an account added only there.

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/agents'
import type { ConfigSyncDomain } from '@shared/config-sync'
import type { SettingsPatch } from '@shared/settings'
import { SettingsStore } from '../settings'
import { InMemorySyncKeyStore } from './crypto'
import { DesktopLocalSyncAdapter } from './local-adapter'
import { ConfigSyncManager } from './manager'
import { FakeVault } from './testing/fakes'

const ACCOUNT = 'antigravity~custom' as AgentId
const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

let root: string
let vault: FakeVault
let now: number

async function createDevice(name: string, domains: ConfigSyncDomain[]) {
  const dir = path.join(root, name)
  await mkdir(dir, { recursive: true })
  const settings = await SettingsStore.load(dir)
  const adapter = new DesktopLocalSyncAdapter({ userDataPath: dir, settings, log })
  const manager = new ConfigSyncManager({
    accountId: 'account',
    deviceId: `device-${name}`,
    dataDir: path.join(dir, 'sync'),
    keyStore: new InMemorySyncKeyStore(),
    backend: vault,
    adapter,
    enabledDomains: domains,
    now: () => now,
  })
  return {
    settings,
    manager,
    adapter,
    set: (patch: SettingsPatch) => settings.update(patch),
    defaultAgent: () => settings.get().general.defaultAgent,
    sync: async () => {
      now += 1000
      const result = await manager.sync({ automatic: true })
      expect(result.status).toBe('ok')
      return result
    },
  }
}

type Device = Awaited<ReturnType<typeof createDevice>>

async function settle(a: Device, b: Device, rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await a.sync()
    await b.sync()
  }
}

async function expectQuiet(a: Device, b: Device): Promise<void> {
  const uploads = vault.puts
  await settle(a, b)
  expect(vault.puts).toBe(uploads)
  expect(await a.manager.pendingLocalChanges()).toBeNull()
  expect(await b.manager.pendingLocalChanges()).toBeNull()
}

/** Both on the built-in agent and in step; `a` also has an account of its own. */
async function createPair(domains: ConfigSyncDomain[]): Promise<[Device, Device]> {
  const a = await createDevice('a', domains)
  const b = await createDevice('b', domains)
  a.settings.addAgent({
    id: ACCOUNT,
    name: 'Second account',
    configDir: path.join(root, 'second-account'),
    created: false,
  })
  a.set({ general: { defaultAgent: 'antigravity' } })
  const { recoveryCode } = await a.manager.initializeNewKey()
  await b.manager.importRecoveryCode(recoveryCode)
  await settle(a, b)
  expect(b.defaultAgent()).toBe('antigravity')
  return [a, b]
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kettu-agent-settings-'))
  vault = new FakeVault()
  now = 1_790_000_000_000
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe.each<{ domains: ConfigSyncDomain[] }>([
  { domains: ['settings', 'client-prefs'] },
  { domains: ['settings'] },
  { domains: ['client-prefs'] },
])('an account of this computer as the default agent, syncing $domains', ({ domains }) => {
  it('stays chosen, and the other computer keeps its own', async () => {
    const [a, b] = await createPair(domains)
    a.set({ general: { defaultAgent: ACCOUNT } })
    await settle(a, b)
    expect(a.defaultAgent()).toBe(ACCOUNT)
    expect(b.defaultAgent()).toBe('antigravity')
    await expectQuiet(a, b)
  })

  it('stays chosen when the other computer changes its own, and other settings arrive', async () => {
    const [a, b] = await createPair(domains)
    a.set({ general: { defaultAgent: ACCOUNT } })
    await settle(a, b)
    b.set({ general: { defaultAgent: 'codex', sendKey: 'mod-enter' } })
    await b.sync()
    await settle(a, b)
    expect(a.defaultAgent()).toBe(ACCOUNT)
    expect(a.settings.get().general.sendKey).toBe('mod-enter')
    expect(b.defaultAgent()).toBe('codex')
    await expectQuiet(a, b)
  })

  it('syncs again once the user picks another agent here', async () => {
    const [a, b] = await createPair(domains)
    a.set({ general: { defaultAgent: ACCOUNT } })
    await settle(a, b)
    a.set({ general: { defaultAgent: 'codex' } })
    await settle(a, b)
    expect(a.defaultAgent()).toBe('codex')
    expect(b.defaultAgent()).toBe('codex')
    b.set({ general: { defaultAgent: 'antigravity' } })
    await b.sync()
    await settle(a, b)
    expect(a.defaultAgent()).toBe('antigravity')
    await expectQuiet(a, b)
  })

  it('takes the synced agent once the account is removed', async () => {
    const [a, b] = await createPair(domains)
    a.set({ general: { defaultAgent: ACCOUNT } })
    await settle(a, b)
    b.set({ general: { defaultAgent: 'codex' } })
    await b.sync()
    await settle(a, b)
    a.settings.removeAgent(ACCOUNT)
    expect(a.defaultAgent()).toBeNull()
    await settle(a, b)
    expect(a.defaultAgent()).toBe('codex')
    expect(b.defaultAgent()).toBe('codex')
    await expectQuiet(a, b)
  })

  it('takes the agent it had last when the other computer changed nothing', async () => {
    const [a, b] = await createPair(domains)
    a.set({ general: { defaultAgent: ACCOUNT } })
    await settle(a, b)
    a.settings.removeAgent(ACCOUNT)
    await settle(a, b)
    expect(a.defaultAgent()).toBe('antigravity')
    expect(b.defaultAgent()).toBe('antigravity')
    await expectQuiet(a, b)
  })
})

describe('the other settings that name an agent', () => {
  const pinned = (agentId: AgentId) => ({ mode: 'pinned' as const, agentId, model: 'fast' })
  const choose = (agentId: AgentId): SettingsPatch => ({
    general: { lightModel: pinned(agentId), thinkingTranslationModel: pinned(agentId) },
    workflow: { defaultStepAgent: pinned(agentId) },
  })
  const agentsOf = (device: Device) => {
    const { general, workflow } = device.settings.get()
    return [general.lightModel, general.thinkingTranslationModel, workflow.defaultStepAgent].map(
      (choice) => (choice.mode === 'pinned' ? choice.agentId : choice.mode),
    )
  }

  it('keep an account of this computer until it is removed', async () => {
    const [a, b] = await createPair(['settings', 'client-prefs'])
    a.set(choose(ACCOUNT))
    await settle(a, b)
    b.set(choose('codex'))
    await b.sync()
    await settle(a, b)
    expect(agentsOf(a)).toEqual([ACCOUNT, ACCOUNT, ACCOUNT])
    expect(agentsOf(b)).toEqual(['codex', 'codex', 'codex'])
    await expectQuiet(a, b)

    a.settings.removeAgent(ACCOUNT)
    await settle(a, b)
    expect(agentsOf(a)).toEqual(['codex', 'codex', 'codex'])
    expect(agentsOf(b)).toEqual(['codex', 'codex', 'codex'])
    await expectQuiet(a, b)
  })
})

describe('restoring a snapshot', () => {
  it('brings back the agent it holds over an account of this computer', async () => {
    const [a] = await createPair(['settings'])
    const { exportPortableWorkspace } = await import('./provider')
    const before = exportPortableWorkspace(await a.adapter.readLocalInput(), {
      enabledDomains: ['settings'],
    })
    a.set({ general: { defaultAgent: ACCOUNT } })
    await a.adapter.restoreBackupState(before, { domains: ['settings'] })
    expect(a.defaultAgent()).toBe('antigravity')
  })
})
