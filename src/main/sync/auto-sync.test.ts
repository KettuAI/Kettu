import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountStatus } from '@shared/account'
import type { HostEvent } from '@shared/agent-host'
import { CONFIG_SYNC_CORE_DOMAINS, type ConfigSyncBackendOption } from '@shared/config-sync'
import { watchSyncedChanges } from '../../agent-host/sync-changes'
import { EXIT_FLUSH_MS, hasNetwork, PULL_INTERVAL_MS, SETTLE_MS } from './auto-sync'
import { ChangeHandover } from './change-handover'
import { SyncBackendError } from './cloud-backend'
import { InMemorySyncKeyStore } from './crypto'
import { ConfigSyncManager } from './manager'
import { PluginSyncStorageBackend } from './plugin-backend'
import { ConfigSyncService } from './service'
import { FakeVault, SettingsAdapter } from './testing/fakes'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const TITLES = 'general.sessionTitleConstraints'

/** Counts what reaches the cloud and fails on request. */
class CountingVault extends FakeVault {
  pulls = 0
  writes = 0
  failure: Error | null = null
  hang = false

  override async status() {
    this.pulls += 1
    if (this.hang) await new Promise(() => {})
    if (this.failure) throw this.failure
    return super.status()
  }

  override async put(params: Parameters<FakeVault['put']>[0]) {
    this.writes += 1
    return super.put(params)
  }
}

const SIGNED_IN = {
  state: 'signed-in',
  account: { id: 'acc-auto' },
  plan: null,
  subscription: 'none',
  manageUrl: '',
} as unknown as AccountStatus

const dirs: string[] = []
const services: ConfigSyncService[] = []
let lookups: Array<Promise<unknown>> = []

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'],
  })
  lookups = []
  const { pendingLocalChanges } = ConfigSyncManager.prototype
  vi.spyOn(ConfigSyncManager.prototype, 'pendingLocalChanges').mockImplementation(function (
    this: ConfigSyncManager,
  ) {
    const lookup = pendingLocalChanges.call(this)
    lookups.push(lookup)
    return lookup
  })
})

afterEach(async () => {
  for (const service of services.splice(0)) service.stop()
  await settle()
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

/** Waits for the file system, which the fake clock does not drive, until nothing runs. */
async function settle(running: readonly ConfigSyncService[] = services): Promise<void> {
  for (let quiet = 0; quiet < 3;) {
    const seen = lookups.length
    await Promise.allSettled(lookups)
    const syncs = running.map(
      (service) => (service as unknown as { automaticSync: Promise<void> | null }).automaticSync,
    )
    await Promise.allSettled(syncs)
    await new Promise((resolve) => setImmediate(resolve))
    quiet = seen === lookups.length && syncs.every((sync) => sync === null) ? quiet + 1 : 0
  }
}

/** Lets time pass in steps, with what each one starts finished before the next. */
async function pass(ms: number, step = 15_000): Promise<void> {
  for (let left = ms; left > 0; left -= step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, left))
    await settle()
  }
}

function setup() {
  const vault = new CountingVault()
  const plugins: ConfigSyncBackendOption[] = []
  let recoveryCode: string | null = null
  const device = async (
    id: string,
    settings: Record<string, Record<string, unknown>> = { general: {} },
    clockOffset = 0,
    /** What the app that ran before on the same computer left. */
    before?: { dir: string; adapter: SettingsAdapter; keyStore: InMemorySyncKeyStore },
  ) => {
    const dir = before?.dir ?? (await mkdtemp(join(tmpdir(), 'kettu-auto-sync-')))
    if (!before) dirs.push(dir)
    const adapter = before?.adapter ?? new SettingsAdapter(settings)
    const computer = { online: true, hostReady: true, account: SIGNED_IN, hostHangs: false }
    const keyStore = before?.keyStore ?? new InMemorySyncKeyStore()
    // The agent host tells of its changes a moment later, and of all of them when it is asked.
    const hostChanges = watchSyncedChanges(() => service.localChanged())
    const handover: ChangeHandover = new ChangeHandover((requestId) => {
      if (computer.hostHangs) return true
      hostChanges.flush()
      handover.answered(requestId)
      return true
    })
    const warnings: string[] = []
    const service = new ConfigSyncService({
      userDataPath: dir,
      getDeviceId: () => id,
      getDeviceName: () => id,
      getAccountStatus: () => computer.account,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'token',
      keyStore,
      adapter,
      createBackend: () => vault,
      listPluginBackends: () => plugins.map((plugin) => ({ ...plugin })),
      now: () => Date.now() + clockOffset,
      log: { info: () => {}, warn: (message) => void warnings.push(message), error: () => {} },
    })
    services.push(service)
    // As the stores do for whoever writes to them, a sync included.
    const { applyRemoteChanges } = SettingsAdapter.prototype
    adapter.applyRemoteChanges = async (batch) => {
      await applyRemoteChanges.call(adapter, batch)
      service.localChanged()
    }
    await service.start()
    // The domains the workspace in memory has.
    for (const domain of CONFIG_SYNC_CORE_DOMAINS) {
      await service.setDomainEnabled(domain, domain === 'settings' || domain === 'commands-roles')
    }
    const write = (key: string, value: unknown) => {
      const [section, field] = key.split('.') as [string, string]
      const all = adapter.settings as Record<string, Record<string, unknown>>
      adapter.settings = { ...all, [section]: { ...all[section], [field]: value } }
    }
    return {
      dir,
      adapter,
      computer,
      keyStore,
      service,
      warnings,
      get: (key: string) => {
        const [section, field] = key.split('.') as [string, string]
        return (adapter.settings as Record<string, Record<string, unknown>>)[section]?.[field]
      },
      set: (key: string, value: unknown) => {
        write(key, value)
        service.localChanged()
      },
      /** A change in one of the agent host's stores, such as a memory. */
      setInHost: (key: string, value: unknown) => {
        write(key, value)
        hostChanges.saw({ type: 'memory.changed' } as HostEvent)
      },
      /** Turns sync on, by hand as in the settings. */
      join: async () => {
        if (recoveryCode === null) {
          recoveryCode = (await service.enableFresh()).recovery.recoveryCode
        } else await service.restoreWithRecoveryCode(recoveryCode)
      },
      automatic: () =>
        service.startAutomatic({
          hostReady: () => computer.hostReady,
          online: () => computer.online,
          handOver: () => handover.ask(),
        }),
    }
  }
  /** Two computers that are in sync, with automatic sync past its first pull. */
  const pair = async (clockOffset = 0) => {
    const a = await device('a', { general: { [TITLES.split('.')[1]!]: 'short' } })
    const b = await device('b', { general: {} }, clockOffset)
    await a.join()
    await b.join()
    a.automatic()
    b.automatic()
    await pass(MINUTE)
    vault.pulls = 0
    vault.writes = 0
    return [a, b] as const
  }
  return { vault, plugins, device, pair }
}

describe('when cloud sync runs by itself (#8680)', () => {
  it('asks for nothing while sync is off', async () => {
    const { vault, device } = setup()
    const a = await device('a')
    a.automatic()
    a.set(TITLES, 'short')
    a.service.resumed()
    a.computer.online = false
    await pass(MINUTE)
    a.computer.online = true
    await pass(2 * PULL_INTERVAL_MS, MINUTE)
    await a.service.flushAutomatic()
    expect(vault.pulls).toBe(0)
    expect(lookups).toHaveLength(0)
  })

  it('pulls once for a start, a wake-up and the network that come together', async () => {
    const { vault, device } = setup()
    const a = await device('a')
    await a.join()
    vault.pulls = 0
    a.computer.hostReady = false
    a.automatic()
    a.service.resumed()
    await pass(10_000)
    expect(vault.pulls).toBe(0)
    a.computer.hostReady = true
    await pass(MINUTE)
    expect(vault.pulls).toBe(1)

    a.computer.online = false
    await pass(MINUTE)
    a.computer.online = true
    // The network is noticed after 5 seconds, and the wake-up comes before the pull it asked for.
    await vi.advanceTimersByTimeAsync(6_000)
    a.service.resumed()
    await pass(MINUTE)
    expect(vault.pulls).toBe(2)
  })

  it('looks every half hour and writes nothing when nothing changed', async () => {
    const { vault, pair } = setup()
    await pair()
    await pass(3 * PULL_INTERVAL_MS + MINUTE, MINUTE)
    expect(vault.pulls).toBe(2 * 3)
    expect(vault.writes).toBe(0)
  })

  it('uploads changes once, after they have been quiet for 30 seconds', async () => {
    const { vault, pair } = setup()
    const [a] = await pair()
    for (const text of ['one', 'two', 'three', 'four']) {
      a.set(TITLES, text)
      await pass(20_000, 5_000)
    }
    expect(vault.writes).toBe(0)
    await pass(SETTLE_MS, 5_000)
    expect(vault.writes).toBe(1)
    await pass(10 * MINUTE)
    expect(vault.writes).toBe(1)
  })

  it('does not wait for signals that change nothing', async () => {
    const { vault, pair } = setup()
    const [a] = await pair()
    a.set(TITLES, 'changed')
    for (let i = 0; i < 18; i += 1) {
      await pass(5_000, 5_000)
      a.service.localChanged()
    }
    expect(vault.writes).toBe(1)
  })

  it('does not send back what a sync wrote, however long two computers run', async () => {
    const { vault, pair } = setup()
    const [a, b] = await pair()
    for (let turn = 0; turn < 4; turn += 1) {
      const [from, to] = turn % 2 === 0 ? [a, b] : [b, a]
      from.set(TITLES, `turn ${turn}`)
      await pass(PULL_INTERVAL_MS + 2 * MINUTE, MINUTE)
      expect(to.get(TITLES)).toBe(`turn ${turn}`)
      expect(vault.writes).toBe(turn + 1)
    }
    await pass(4 * PULL_INTERVAL_MS, MINUTE)
    expect(vault.writes).toBe(4)
  }, 30_000)

  it('uploads what was changed while a sync ran', async () => {
    const { vault, pair } = setup()
    const [a] = await pair()
    a.set(TITLES, 'first')
    vault.beforePut = async () => {
      a.set(TITLES, 'second')
    }
    await pass(2 * MINUTE)
    expect(vault.writes).toBe(2)
    expect((await a.service.getState()).conflicts).toHaveLength(0)
  })
})

describe('when an automatic sync fails (#8680)', () => {
  it('waits longer each time, says why, and catches up when the network is back', async () => {
    const { vault, pair } = setup()
    const [a, b] = await pair()
    b.service.stop()
    vault.failure = new Error('getaddrinfo ENOTFOUND')
    a.set(TITLES, 'offline')
    await pass(MINUTE)
    expect(vault.pulls).toBe(1)
    const state = await a.service.getState()
    expect(state.error).toBe('getaddrinfo ENOTFOUND')
    expect(state.lastSyncAt).not.toBeNull()
    // Then 1, 2, 5, 10 and 30 minutes apart, whatever changes meanwhile.
    a.set(TITLES, 'still offline')
    await pass(10 * MINUTE, MINUTE)
    expect(vault.pulls).toBe(4)
    await pass(80 * MINUTE, MINUTE)
    expect(vault.pulls).toBe(7)

    a.computer.online = false
    await pass(PULL_INTERVAL_MS + MINUTE, MINUTE)
    expect(vault.pulls).toBe(7)
    vault.failure = null
    a.computer.online = true
    await pass(MINUTE)
    expect(vault.pulls).toBe(8)
    expect(vault.writes).toBe(1)
    expect((await a.service.getState()).error).toBeNull()
  })

  it('brings together what two computers changed while one was offline', async () => {
    const { pair } = setup()
    const [a, b] = await pair()
    a.computer.online = false
    a.set('workflow.customModels', { codex: [{ value: 'from-a', name: 'A' }] })
    b.set('workflow.customModels', { codex: [{ value: 'from-b', name: 'B' }] })
    await pass(5 * MINUTE)
    a.computer.online = true
    await pass(PULL_INTERVAL_MS + 2 * MINUTE, MINUTE)
    for (const { get } of [a, b]) {
      const models = get('workflow.customModels') as { codex: Array<{ value: string }> }
      expect(models.codex.map(({ value }) => value).sort()).toEqual(['from-a', 'from-b'])
    }
  })

  it('leaves a refused sign-in to the user until something changes', async () => {
    const { vault, pair } = setup()
    const [a, b] = await pair()
    b.service.stop()
    vault.failure = new SyncBackendError('unauthorized', 'Unauthorized', { status: 401 })
    a.set(TITLES, 'changed')
    await pass(3 * PULL_INTERVAL_MS, MINUTE)
    expect(vault.pulls).toBe(1)
    vault.failure = null
    await a.service.onAccountChanged()
    await pass(MINUTE)
    expect(vault.writes).toBe(1)
  })

  it('leaves a sign-in the server of a plugin refused to the user (#9724)', async () => {
    const { vault, plugins, device } = setup()
    const id = 'plugin:p0123456789ab:webdav'
    const plugin: ConfigSyncBackendOption = { id, name: 'WebDAV', kind: 'plugin' }
    plugins.push(plugin, { id: 'plugin:pba9876543210:other', name: 'Other', kind: 'plugin' })
    const a = await device('a')
    await a.service.setBackend(id)
    await a.join()
    a.automatic()
    await a.service.onPluginBackendsChanged()
    await pass(MINUTE)
    vault.pulls = 0
    const refused = new PluginSyncStorageBackend({
      backendId: id,
      invoke: async () => ({ ok: false, code: 'invalid_response', message: 'No', status: 401 }),
    })
    vault.failure = await refused.status().then(
      () => null,
      (error: Error) => error,
    )
    a.set(TITLES, 'changed')
    await pass(3 * PULL_INTERVAL_MS, MINUTE)
    expect(vault.pulls).toBe(1)

    // What changes in another plugin does not make the password right.
    plugins[1]!.settingsRevision = 1
    await a.service.onPluginBackendsChanged()
    a.service.handleIncomingPeerNotification({
      accountId: 'acc-auto',
      sourceDeviceId: 'b',
      vaultGeneration: 1,
      sentAt: 0,
      changes: [],
    })
    await pass(PULL_INTERVAL_MS, MINUTE)
    expect(vault.pulls).toBe(1)

    vault.failure = null
    vault.writes = 0
    plugin.settingsRevision = 1
    await a.service.onPluginBackendsChanged()
    await pass(MINUTE)
    expect(vault.pulls).toBeGreaterThan(1)
    expect(vault.writes).toBe(1)
  })

  it('asks for nothing while signed out or without the key', async () => {
    const { vault, device } = setup()
    const a = await device('a')
    await a.join()
    vault.pulls = 0
    a.computer.account = { state: 'signed-out', reason: null, failure: null } as AccountStatus
    a.automatic()
    a.set(TITLES, 'changed')
    await pass(2 * PULL_INTERVAL_MS, MINUTE)
    expect(vault.pulls).toBe(0)
    a.computer.account = SIGNED_IN
    await a.service.onAccountChanged()
    await pass(MINUTE)
    expect(vault.pulls).toBe(1)

    const b = await device('b')
    await b.service.setEnabled(true)
    b.automatic()
    b.set(TITLES, 'changed')
    await pass(20 * MINUTE, MINUTE)
    expect(vault.pulls).toBe(1)
  })
})

describe('when a check before an automatic sync fails (#10023)', () => {
  type Device = Awaited<ReturnType<ReturnType<typeof setup>['pair']>>[0]
  const broken = new Error('EIO: i/o error')
  const failReady = ({ keyStore }: Device) => vi.spyOn(keyStore, 'hasKey').mockRejectedValue(broken)
  const failManager = ({ service }: Device) =>
    vi
      .spyOn(
        service as unknown as { reconcileManager: () => Promise<ConfigSyncManager | null> },
        'reconcileManager',
      )
      .mockRejectedValue(broken)

  /** One computer whose next regular look at the cloud is a minute or less away. */
  const beforePull = async () => {
    const { vault, pair } = setup()
    const [a, b] = await pair()
    b.service.stop()
    await pass(PULL_INTERVAL_MS - 2 * MINUTE, MINUTE)
    expect(vault.pulls).toBe(0)
    return { vault, a }
  }

  it.each([
    ['the key cannot be read', failReady],
    ['the sync cannot be prepared', failManager],
  ])('tries again after the usual waits when %s', async (_, fail) => {
    const { vault, a } = await beforePull()
    const check = fail(a)
    await pass(2 * MINUTE)
    // The failed pull and those 1, 2, 5, 10 and 30 minutes apart, whatever changes meanwhile.
    a.set(TITLES, 'changed')
    await pass(50 * MINUTE, MINUTE)
    expect(check).toHaveBeenCalledTimes(6)
    expect(vault.pulls).toBe(0)
    expect(a.warnings.filter((text) => text.includes('EIO'))).toHaveLength(1)

    check.mockRestore()
    await pass(PULL_INTERVAL_MS, MINUTE)
    expect(vault.writes).toBe(1)
    const { pulls } = vault
    await pass(PULL_INTERVAL_MS, MINUTE)
    expect(vault.pulls).toBe(pulls + 1)
  })

  it('uploads a change although looking for it failed once', async () => {
    const { vault, pair } = setup()
    const [a] = await pair()
    vi.mocked(ConfigSyncManager.prototype.pendingLocalChanges).mockRejectedValueOnce(broken)
    a.set(TITLES, 'changed')
    await pass(SETTLE_MS)
    expect(vault.writes).toBe(0)
    await pass(MINUTE)
    expect(vault.writes).toBe(1)
    // The retry took the place of the regular pull instead of running beside it.
    vault.pulls = 0
    await pass(PULL_INTERVAL_MS + MINUTE, MINUTE)
    expect(vault.pulls).toBe(2)
  })

  it('does not put off a sync that was asked for while the check ran', async () => {
    const { vault, a } = await beforePull()
    let fail!: (error: Error) => void
    vi.spyOn(a.keyStore, 'hasKey').mockImplementationOnce(
      () => new Promise((_, reject) => (fail = reject)),
    )
    await pass(2 * MINUTE)
    a.service.resumed()
    fail(broken)
    await pass(15_000)
    expect(vault.pulls).toBe(1)
  })

  it('stops while sync is off, signed out or offline', async () => {
    const { vault, a } = await beforePull()
    const check = failReady(a)
    await pass(2 * MINUTE)
    const calls = check.mock.calls.length
    expect(calls).toBeGreaterThan(0)

    a.computer.online = false
    await pass(PULL_INTERVAL_MS, MINUTE)
    expect(check).toHaveBeenCalledTimes(calls)
    a.computer.online = true
    await pass(MINUTE)
    expect(check.mock.calls.length).toBeGreaterThan(calls)

    a.computer.account = { state: 'signed-out', reason: null, failure: null } as AccountStatus
    await pass(PULL_INTERVAL_MS, MINUTE)
    check.mockClear()
    await pass(2 * PULL_INTERVAL_MS, MINUTE)
    expect(check).not.toHaveBeenCalled()

    a.computer.account = SIGNED_IN
    await a.service.onAccountChanged()
    await pass(MINUTE)
    expect(check).toHaveBeenCalled()
    await a.service.setEnabled(false)
    check.mockClear()
    await pass(2 * PULL_INTERVAL_MS, MINUTE)
    expect(check).not.toHaveBeenCalled()
    expect(vault.pulls).toBe(0)
  })

  it('leaves a sign-in that was refused while the check ran to the user', async () => {
    const { vault, a } = await beforePull()
    let fail!: (error: Error) => void
    vi.spyOn(a.keyStore, 'hasKey').mockImplementationOnce(
      () => new Promise((_, reject) => (fail = reject)),
    )
    await pass(2 * MINUTE)
    vault.failure = new SyncBackendError('unauthorized', 'Unauthorized', { status: 401 })
    await a.service.syncNow()
    const { pulls } = vault
    fail(broken)
    await pass(2 * PULL_INTERVAL_MS, MINUTE)
    expect(vault.pulls).toBe(pulls)
  })
})

describe('what automatic syncs leave alone (#8680)', () => {
  it('neither uploads nor reports a conflict again while the user has not settled it', async () => {
    const { vault, pair } = setup()
    const [a, b] = await pair()
    b.computer.online = false
    a.set(TITLES, 'from a')
    b.set(TITLES, 'from b')
    await pass(2 * MINUTE)
    b.computer.online = true
    await pass(2 * MINUTE)
    const before = (await b.service.getState()).conflicts
    expect(before).toHaveLength(1)
    const { writes } = vault
    b.service.localChanged()
    await pass(3 * PULL_INTERVAL_MS, MINUTE)
    expect((await b.service.getState()).conflicts).toEqual(before)
    expect(vault.writes).toBe(writes)

    await b.service.resolveConflict({ id: before[0]!.id, strategy: 'local' })
    await pass(PULL_INTERVAL_MS + 2 * MINUTE, MINUTE)
    expect(a.get(TITLES)).toBe('from b')
  }, 30_000)

  it.each([-DAY, DAY])('orders edits the same with a clock %i ms off', async (offset) => {
    const { pair } = setup()
    const [a, b] = await pair(offset)
    a.set('appearance.theme', 'dark')
    await pass(PULL_INTERVAL_MS + 2 * MINUTE, MINUTE)
    b.set('appearance.theme', 'light')
    await pass(PULL_INTERVAL_MS + 2 * MINUTE, MINUTE)
    a.set('appearance.theme', 'dark')
    await pass(PULL_INTERVAL_MS + 2 * MINUTE, MINUTE)
    expect([a.get('appearance.theme'), b.get('appearance.theme')]).toEqual(['dark', 'dark'])
  })
})

describe('quitting (#8680)', () => {
  it('uploads what still waits, and asks for nothing when nothing does', async () => {
    const { vault, pair } = setup()
    const [a, b] = await pair()
    a.set(TITLES, 'just before quitting')
    await a.service.flushAutomatic()
    expect(vault.writes).toBe(1)
    const { pulls } = vault
    await b.service.flushAutomatic()
    expect(vault.pulls).toBe(pulls)
  })

  it.each([0, 250, 999, 1_000])('uploads what the host changed %i ms before', async (ms) => {
    const { vault, pair } = setup()
    const [a] = await pair()
    a.setInHost(TITLES, 'just before quitting')
    await vi.advanceTimersByTimeAsync(ms)
    await a.service.flushAutomatic()
    expect(vault.writes).toBe(1)
  })

  it.each(['cloud', 'host'])('uploads first at the next start what the %s held up', async (who) => {
    const { vault, device, pair } = setup()
    const [a] = await pair()
    if (who === 'cloud') vault.hang = true
    else a.computer.hostHangs = true
    a.setInHost(TITLES, 'kept')
    let done = false
    const flushed = a.service.flushAutomatic().then(() => (done = true))
    await vi.advanceTimersByTimeAsync(EXIT_FLUSH_MS)
    expect(done).toBe(true)
    await flushed
    a.service.stop()
    services.splice(services.indexOf(a.service), 1)
    expect(vault.writes).toBe(0)

    vault.hang = false
    const again = await device('a', undefined, 0, a)
    again.automatic()
    await pass(5_000, 1_000)
    expect(vault.writes).toBe(1)
  })

  it('goes on after a few seconds when the cloud does not answer', async () => {
    const { vault, pair } = setup()
    const [a] = await pair()
    vault.hang = true
    a.set(TITLES, 'lost for now')
    let done = false
    const flushed = a.service.flushAutomatic().then(() => (done = true))
    await vi.advanceTimersByTimeAsync(EXIT_FLUSH_MS - 1)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await flushed
    // The hung sync never ends, so there is nothing for the cleanup to wait for.
    services.splice(services.indexOf(a.service), 1)
  })
})

describe('hasNetwork', () => {
  const address = (internal: boolean) =>
    ({ address: '10.0.0.2', internal }) as unknown as import('node:os').NetworkInterfaceInfo

  it('does not count the computer itself', () => {
    expect(hasNetwork({ lo: [address(true)] })).toBe(false)
    expect(hasNetwork({ lo: [address(true)], en0: [address(false)] })).toBe(true)
  })
})
