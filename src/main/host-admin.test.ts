// Consolidated HostAdmin exposure and remote trust boundary tests.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HOST_METHODS } from '@shared/agent-host'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HostAdminEvent, HostSettingsPart } from '@shared/remote/host-admin'
import { PortRequestError } from '@shared/port-rpc'
import { MAX_MESSAGE } from '@shared/remote/channel'
import {
  HostAdmin,
  PRINT_PDF_MAX_BYTES,
  foundProgram,
  runnableProgram,
  type AdminRemote,
  type AdminStorage,
  type AdminUpdates,
} from './host-admin'
import { SettingsStore } from './settings'
import type { ComputerUseStatus } from '@shared/computer-use'
import type { ConfigSyncState } from '@shared/config-sync'
import enMain from '@shared/locales/en/main.json'
import zhMain from '@shared/locales/zh-CN/main.json'
import type { DiscoveryRequestEvent } from '@shared/remote/discovery'
import type { RemoteStatus } from '@shared/remote/status'
import { setLocale } from './i18n'
import { createLogger } from './log'
import { SshSecretsStore, sshSecretsFile } from './ssh-secrets'
import { SshVault, sshVaultFile } from './ssh-vault'
import { forgetUnread } from './unread-files'

describe('host-admin-cloud', () => {
  const DEVICE_ID = '0123456789abcdef0123456789abcdef'

  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-host-admin-cloud-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  function createAdmin(
    settings: SettingsStore,
    options: { cloudAlwaysOn?: boolean; measureRelays?: () => Promise<void> } = {},
  ) {
    const events: { event: HostAdminEvent; deviceId: string | null }[] = []
    const admin = new HostAdmin({
      settings,
      agentFolders: {} as never,
      platform: 'darwin',
      remote: {
        pendingDiscovery: () => null,
        closePairing: vi.fn(),
        measureRelays: options.measureRelays ?? vi.fn(async () => {}),
      } as never,
      remoteStatus: () => ({
        state: 'on',
        hostName: 'Host',
        systemName: 'Host',
        devices: [
          {
            id: DEVICE_ID,
            publicKey: 'pk',
            name: 'Phone',
            kind: 'ios',
            platform: 'iOS 26.1',
            model: 'iPhone',
            addedAt: 0,
            lastConnectedAt: null,
            account: null,
          },
        ],
        online: [DEVICE_ID],
        plainTextKey: false,
        direct: { state: 'off' },
        relay: { state: 'off' },
      }),
      info: async () => ({}) as never,
      restart: vi.fn(),
      sharing: null,
      updates: null,
      themes: {} as never,
      marketKeys: {} as never,
      thumbnail: null,
      png: null,
      cloudAlwaysOn: options.cloudAlwaysOn,
      send: (event, deviceId) => {
        events.push({ event, deviceId })
      },
    })
    return { admin, events }
  }

  describe('HostAdmin cloud.enabled exposure', () => {
    it('exposes cloud.enabled in settings.get for both on and off states', async () => {
      const settings = await SettingsStore.load(dir)
      const { admin } = createAdmin(settings)

      const initial = await admin.answer(DEVICE_ID, 'settings.get', undefined)
      expect('result' in initial && (initial.result as HostSettingsPart).cloud).toEqual({
        enabled: true,
        marketplaceCatalog: false,
      })

      settings.update({ cloud: { enabled: false } })
      const afterOff = await admin.answer(DEVICE_ID, 'settings.get', undefined)
      expect('result' in afterOff && (afterOff.result as HostSettingsPart).cloud).toEqual({
        enabled: false,
        marketplaceCatalog: false,
      })

      settings.update({ cloud: { marketplaceCatalog: true } })
      const afterCatalogOn = await admin.answer(DEVICE_ID, 'settings.get', undefined)
      expect(
        'result' in afterCatalogOn && (afterCatalogOn.result as HostSettingsPart).cloud,
      ).toEqual({
        enabled: false,
        marketplaceCatalog: true,
      })
    })

    it('broadcasts live settings.changed events when the host toggles cloud.enabled', async () => {
      const settings = await SettingsStore.load(dir)
      const { admin, events } = createAdmin(settings)
      settings.onChange((next) => admin.settingsChanged(next))

      settings.update({ cloud: { enabled: false } })
      expect(events).toHaveLength(1)
      expect(events[0]?.deviceId).toBeNull()
      expect(events[0]?.event.type).toBe('settings.changed')
      if (events[0]?.event.type === 'settings.changed') {
        expect(events[0].event.settings.cloud).toEqual({
          enabled: false,
          marketplaceCatalog: false,
        })
      }

      // Re-notifying with the same state does not emit a duplicate broadcast.
      admin.settingsChanged(settings.get())
      expect(events).toHaveLength(1)

      settings.update({ cloud: { enabled: true } })
      expect(events).toHaveLength(2)
      if (events[1]?.event.type === 'settings.changed') {
        expect(events[1].event.settings.cloud).toEqual({
          enabled: true,
          marketplaceCatalog: false,
        })
      }
    })

    it('rejects remote settings.update attempts that touch cloud without modifying host settings', async () => {
      const settings = await SettingsStore.load(dir)
      const { admin } = createAdmin(settings)

      const direct = await admin.answer(DEVICE_ID, 'settings.update', {
        patch: { cloud: { enabled: false } },
      })
      expect(direct).toEqual({
        error: {
          code: 'invalid_params',
          message: 'Only the host itself can change these settings: cloud',
        },
      })
      expect(settings.get().cloud.enabled).toBe(true)

      const catalogPatch = await admin.answer(DEVICE_ID, 'settings.update', {
        patch: { cloud: { marketplaceCatalog: true } },
      })
      expect(catalogPatch).toMatchObject({ error: { code: 'invalid_params' } })
      expect(settings.get().cloud.marketplaceCatalog).toBe(false)

      const mixed = await admin.answer(DEVICE_ID, 'settings.update', {
        patch: { git: { backgroundFetch: true }, cloud: { enabled: false } },
      })
      expect(mixed).toMatchObject({ error: { code: 'invalid_params' } })
      expect(settings.get().cloud.enabled).toBe(true)
      expect(settings.get().git.backgroundFetch).toBe(false)
    })

    it('reports cloud.enabled as true when cloudAlwaysOn is set (daemon host)', async () => {
      const settings = await SettingsStore.load(dir)
      settings.update({ cloud: { enabled: false } })
      const { admin, events } = createAdmin(settings, { cloudAlwaysOn: true })

      const answer = await admin.answer(DEVICE_ID, 'settings.get', undefined)
      expect('result' in answer && (answer.result as HostSettingsPart).cloud).toEqual({
        enabled: true,
        marketplaceCatalog: false,
      })

      // Toggling the unused file key on a cloudAlwaysOn host does not flip what devices read.
      settings.update({ cloud: { enabled: true } })
      admin.settingsChanged(settings.get())
      expect(events).toHaveLength(0)
    })

    it('handles remote.measureRelays and remote.relayRegions updates over host-admin', async () => {
      const settings = await SettingsStore.load(dir)
      const measureRelays = vi.fn(async () => {})
      const { admin } = createAdmin(settings, { measureRelays })

      expect(await admin.answer(DEVICE_ID, 'remote.measureRelays', undefined)).toEqual({
        result: null,
      })
      expect(measureRelays).toHaveBeenCalledTimes(1)

      const updated = await admin.answer(DEVICE_ID, 'settings.update', {
        patch: { remote: { relayRegions: ['gz-1', 'sh-1'] } },
      })
      expect(
        'result' in updated && (updated.result as HostSettingsPart).remote.relayRegions,
      ).toEqual(['gz-1', 'sh-1'])
      expect(settings.get().remote.relayRegions).toEqual(['gz-1', 'sh-1'])
    })
  })
})

describe('host-admin-computer', () => {
  const DEVICE_ID = '0123456789abcdef0123456789abcdef'

  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-host-admin-computer-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  function createAdmin(
    settings: SettingsStore,
    options: { computerStatus?: (() => Promise<ComputerUseStatus>) | null } = {},
  ) {
    const events: { event: HostAdminEvent; deviceId: string | null }[] = []
    const admin = new HostAdmin({
      settings,
      agentFolders: {} as never,
      platform: 'darwin',
      remote: {
        pendingDiscovery: () => null,
        closePairing: vi.fn(),
      } as never,
      remoteStatus: () => ({
        state: 'on',
        hostName: 'Studio Mac',
        systemName: 'Studio Mac',
        devices: [
          {
            id: DEVICE_ID,
            publicKey: 'pk',
            name: 'Phone',
            kind: 'ios',
            platform: 'iOS 26.1',
            model: 'iPhone',
            addedAt: 0,
            lastConnectedAt: null,
            account: null,
          },
        ],
        online: [DEVICE_ID],
        plainTextKey: false,
        direct: { state: 'off' },
        relay: { state: 'off' },
      }),
      info: async () => ({}) as never,
      restart: vi.fn(),
      sharing: null,
      updates: null,
      computerStatus: options.computerStatus ?? null,
      themes: {} as never,
      marketKeys: {} as never,
      thumbnail: null,
      png: null,
      send: (event, deviceId) => {
        events.push({ event, deviceId })
      },
    })
    return { admin, events }
  }

  describe('HostAdmin computer use read-only exposure', () => {
    it('exposes computerUse settings in settings.get and broadcasts live settings.changed on desktop host', async () => {
      const settings = await SettingsStore.load(dir)
      const status: ComputerUseStatus = {
        driver: true,
        accessibility: 'granted',
        screenRecording: 'not-determined',
        sessionType: null,
        desktop: null,
      }
      const { admin, events } = createAdmin(settings, { computerStatus: async () => status })
      settings.onChange((next) => admin.settingsChanged(next))

      const initial = await admin.answer(DEVICE_ID, 'settings.get', undefined)
      expect('result' in initial && (initial.result as HostSettingsPart).computerUse).toEqual({
        enabled: false,
        allowedApps: [],
        blockedApps: [],
        pauseOnUse: true,
        stopShortcut: '',
        allowRemoteAgentAutomation: false,
      })

      settings.update({
        computerUse: {
          enabled: true,
          allowedApps: [{ id: 'com.apple.Safari', name: 'Safari' }],
          blockedApps: [{ id: 'com.example.bank', name: 'Bank' }],
          pauseOnUse: false,
          stopShortcut: 'Control+Alt+Command+K',
          allowRemoteAgentAutomation: true,
        },
      })

      const updated = await admin.answer(DEVICE_ID, 'settings.get', undefined)
      expect('result' in updated && (updated.result as HostSettingsPart).computerUse).toEqual({
        enabled: true,
        allowedApps: [{ id: 'com.apple.Safari', name: 'Safari' }],
        blockedApps: [{ id: 'com.example.bank', name: 'Bank' }],
        pauseOnUse: false,
        stopShortcut: 'Control+Alt+Command+K',
        allowRemoteAgentAutomation: true,
      })

      expect(events).toHaveLength(1)
      expect(events[0]?.deviceId).toBeNull()
      expect(events[0]?.event.type).toBe('settings.changed')
      if (events[0]?.event.type === 'settings.changed') {
        expect(events[0].event.settings.computerUse).toEqual({
          enabled: true,
          allowedApps: [{ id: 'com.apple.Safari', name: 'Safari' }],
          blockedApps: [{ id: 'com.example.bank', name: 'Bank' }],
          pauseOnUse: false,
          stopShortcut: 'Control+Alt+Command+K',
          allowRemoteAgentAutomation: true,
        })
      }

      // Paired devices cannot flip allowRemoteAgentAutomation remotely.
      const rejected = await admin.answer(DEVICE_ID, 'settings.update', {
        patch: { computerUse: { allowRemoteAgentAutomation: false } },
      })
      expect('error' in rejected && rejected.error.code).toBe('invalid_params')
      expect(settings.get().computerUse.allowRemoteAgentAutomation).toBe(true)

      // Re-notifying with the same state does not emit a duplicate broadcast.
      admin.settingsChanged(settings.get())
      expect(events).toHaveLength(1)
    })

    it('allows paired devices to update computerUse settings on desktop host and broadcasts settings.changed', async () => {
      const settings = await SettingsStore.load(dir)
      const { admin, events } = createAdmin(settings, {
        computerStatus: async () => ({
          driver: true,
          accessibility: 'granted',
          screenRecording: 'granted',
          sessionType: null,
          desktop: null,
        }),
      })

      const direct = await admin.answer(DEVICE_ID, 'settings.update', {
        patch: { computerUse: { enabled: true } },
      })
      expect('result' in direct && (direct.result as HostSettingsPart).computerUse).toMatchObject({
        enabled: true,
      })
      expect(settings.get().computerUse.enabled).toBe(true)

      const mixed = await admin.answer(DEVICE_ID, 'settings.update', {
        patch: {
          git: { backgroundFetch: true },
          computerUse: { allowedApps: [{ id: 'com.apple.TextEdit', name: 'TextEdit' }] },
        },
      })
      expect('result' in mixed && (mixed.result as HostSettingsPart).computerUse).toMatchObject({
        enabled: true,
        allowedApps: [{ id: 'com.apple.TextEdit', name: 'TextEdit' }],
      })
      expect(settings.get().computerUse.allowedApps).toEqual([
        { id: 'com.apple.TextEdit', name: 'TextEdit' },
      ])
      expect(settings.get().git.backgroundFetch).toBe(true)
      admin.settingsChanged(settings.get())
      expect(events).toHaveLength(1)
      expect(events[0]?.event.type).toBe('settings.changed')
    })

    it('serves read-only computer.status on desktop host and rejects mutation RPCs', async () => {
      const settings = await SettingsStore.load(dir)
      let current: ComputerUseStatus = {
        driver: true,
        accessibility: 'granted',
        screenRecording: 'denied',
        sessionType: null,
        desktop: null,
      }
      const { admin } = createAdmin(settings, { computerStatus: async () => current })

      const first = await admin.answer(DEVICE_ID, 'computer.status', undefined)
      expect(first).toEqual({ result: current })

      current = { ...current, screenRecording: 'granted' }
      const second = await admin.answer(DEVICE_ID, 'computer.status', undefined)
      expect(second).toEqual({ result: current })

      // Permission grant / mutation RPCs stay strictly local and are never exposed remotely.
      const requestPerm = await admin.answer(DEVICE_ID, 'computer.requestPermission', {
        kind: 'accessibility',
      })
      expect(requestPerm).toMatchObject({ error: { code: 'unknown_method' } })
    })

    it('omits computerUse from settings.get and returns unavailable for computer.status on daemon host', async () => {
      const settings = await SettingsStore.load(dir)
      settings.update({ computerUse: { enabled: true } })
      const { admin, events } = createAdmin(settings, { computerStatus: null })

      const part = await admin.answer(DEVICE_ID, 'settings.get', undefined)
      expect('result' in part && (part.result as HostSettingsPart).computerUse).toBeUndefined()

      const status = await admin.answer(DEVICE_ID, 'computer.status', undefined)
      expect(status).toMatchObject({ error: { code: 'unavailable' } })

      // Changing unused computerUse in daemon settings does not emit settings.changed.
      settings.update({ computerUse: { enabled: false } })
      admin.settingsChanged(settings.get())
      expect(events).toHaveLength(0)

      // Remote writes to computerUse are still rejected with invalid_params on daemon hosts.
      const writeAttempt = await admin.answer(DEVICE_ID, 'settings.update', {
        patch: { computerUse: { enabled: true } },
      })
      expect(writeAttempt).toMatchObject({ error: { code: 'invalid_params' } })
    })
  })
})

describe('host-admin-remote', () => {
  const CALLER_ID = '0123456789abcdef0123456789abcdef'
  const OTHER_ID = 'fedcba9876543210fedcba9876543210'
  const ANDROID_ID = '11223344556677889900aabbccddeeff'
  const HARMONY_ID = 'ffeeddccbbaa00998877665544332211'
  const DESKTOP_ID = 'aa11bb22cc33dd44ee55ff6677889900'
  const DESKTOP_TWO_ID = 'bb22cc33dd44ee55ff6677889900aa11'
  const DAEMON_ID = 'cc33dd44ee55ff6677889900aa11bb22'

  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-host-admin-remote-'))
    setLocale('en')
  })

  afterEach(async () => {
    setLocale('en')
    await rm(dir, { recursive: true, force: true })
  })

  function createAdmin(
    settings: SettingsStore,
    remoteOverrides: Partial<AdminRemote> = {},
    options: {
      remotePair?: boolean
      allowWebRemoteAdmin?: boolean
      updates?: AdminUpdates | null
      avatars?: { load: (url: string) => Promise<string | null> } | null
      storage?: AdminStorage | null
      remoteDesktopSupported?: boolean
      sshVault?: SshVault | null
      marketKeys?: {
        setAgentEnv: (agentId: string, variable: string, value: string | null) => Promise<void>
      }
      themes?: {
        refresh: (options?: { force?: boolean; rescan?: boolean }) => Promise<unknown>
        hostThemes: () => unknown
      }
      sharing?: Partial<import('./host-admin').AdminSharing> | null
      printPdf?: ((id: unknown, version: unknown) => Promise<Buffer>) | null
    } = {},
  ) {
    const events: { event: HostAdminEvent; deviceId: string | null }[] = []
    const remote: AdminRemote = {
      pair: vi.fn(() => 1),
      closePairing: vi.fn(),
      answerPairing: vi.fn(),
      pendingDiscovery: vi.fn(() => null),
      answerDiscovery: vi.fn(async () => true),
      addReverseHost: vi.fn(async () => 'unsupported' as const),
      renameDevice: vi.fn(async () => true),
      removeDevice: vi.fn(async () => true),
      activity: vi.fn(async () => []),
      reset: vi.fn(async () => {}),
      retryDirect: vi.fn(),
      retryRelay: vi.fn(),
      measureRelays: vi.fn(async () => {}),
      useOwnRelay: vi.fn(async () => ({
        ok: true as const,
        url: 'https://relay.example.com',
        pin: null,
        version: '0.1.0',
      })),
      ...remoteOverrides,
    }
    const status: RemoteStatus = {
      state: 'on',
      hostName: 'Studio Mac',
      systemName: 'Studio Mac',
      devices: [
        {
          id: CALLER_ID,
          publicKey: 'pk-caller',
          name: 'Browser',
          kind: 'web',
          platform: 'macOS',
          model: 'Chrome',
          addedAt: 0,
          lastConnectedAt: 1000,
          account: null,
        },
        {
          id: OTHER_ID,
          publicKey: 'pk-other',
          name: 'Phone',
          kind: 'ios',
          platform: 'iOS 26.1',
          model: 'iPhone',
          addedAt: 0,
          lastConnectedAt: 1000,
          account: null,
        },
        {
          id: ANDROID_ID,
          publicKey: 'pk-android',
          name: 'Pixel',
          kind: 'android',
          platform: 'Android 16',
          model: 'Pixel 10',
          addedAt: 0,
          lastConnectedAt: 1000,
          account: null,
        },
        {
          id: HARMONY_ID,
          publicKey: 'pk-harmony',
          name: 'Mate',
          kind: 'harmonyos',
          platform: 'HarmonyOS 6',
          model: 'Mate 80',
          addedAt: 0,
          lastConnectedAt: 1000,
          account: null,
        },
        {
          id: DESKTOP_ID,
          publicKey: 'pk-desktop',
          name: 'Workstation',
          kind: 'desktop',
          platform: 'macOS 26.2',
          model: 'Mac Studio',
          addedAt: 0,
          lastConnectedAt: 1000,
          account: null,
        },
        {
          id: DESKTOP_TWO_ID,
          publicKey: 'pk-desktop-2',
          name: 'Windows PC',
          kind: 'desktop',
          platform: 'Windows 11',
          model: 'Desktop',
          addedAt: 0,
          lastConnectedAt: 1000,
          account: null,
        },
        {
          id: DAEMON_ID,
          publicKey: 'pk-daemon',
          name: 'Build Box',
          kind: 'daemon',
          platform: 'Linux',
          model: '',
          addedAt: 0,
          lastConnectedAt: 1000,
          account: null,
        },
      ],
      online: [CALLER_ID, OTHER_ID, DESKTOP_ID, DAEMON_ID],
      plainTextKey: false,
      direct: { state: 'listening', port: 41234, addresses: [] },
      relay: { state: 'off' },
    }
    const admin = new HostAdmin({
      settings,
      agentFolders: {} as never,
      platform: 'darwin',
      remote,
      remoteStatus: () => status,
      info: async () => ({}) as never,
      restart: vi.fn(),
      sharing: (options.sharing ?? null) as never,
      updates: options.updates ?? null,
      themes: (options.themes ?? {}) as never,
      marketKeys: (options.marketKeys ?? {}) as never,
      avatars: options.avatars ?? null,
      storage: options.storage ?? null,
      sshVault: options.sshVault ?? null,
      thumbnail: null,
      png: null,
      printPdf: options.printPdf ?? null,
      remotePair: options.remotePair,
      allowWebRemoteAdmin: options.allowWebRemoteAdmin,
      remoteDesktopSupported: options.remoteDesktopSupported,
      send: (event, deviceId) => {
        events.push({ event, deviceId })
      },
    })
    return { admin, remote, events, status }
  }

  it('tells devices what a turn that ended leaves running and changed (#10657)', async () => {
    const { admin, events } = createAdmin(await SettingsStore.load(dir))
    const ended = {
      kind: 'turn-ended',
      sessionId: 's1',
      title: 'Fix the build',
      body: 'Done',
    } as const
    const told = { agentId: 'claude-code', changedFiles: 3, backgroundTasks: 2 } as const
    admin.attention({ type: 'host:attention', ...ended, ...told })
    admin.attention({ type: 'host:attention', ...ended })
    expect(events).toEqual([
      { event: { type: 'attention', attention: { ...ended, ...told } }, deviceId: null },
      { event: { type: 'attention', attention: ended }, deviceId: null },
    ])
  })

  describe('HostAdmin remote trust boundary', () => {
    it("answers the device sessions to the host's own devices alone", async () => {
      const settings = await SettingsStore.load(dir)
      const { admin, status } = createAdmin(settings)
      status.sessions = [
        {
          device: OTHER_ID,
          via: 'lan-direct',
          address: '192.168.1.9',
          rtt: 3,
          since: 1,
          bytesIn: 0,
          bytesOut: 0,
        },
      ]
      const owner = await admin.answer(CALLER_ID, 'remote.status', undefined)
      expect('result' in owner && (owner.result as RemoteStatus).sessions).toEqual(status.sessions)
      const stranger = await admin.answer('f'.repeat(32), 'remote.status', undefined)
      expect('result' in stranger && 'sessions' in (stranger.result as RemoteStatus)).toBe(false)
    })

    it('sends new round trips at once only to the devices that read them', async () => {
      const { admin, events, status } = createAdmin(await SettingsStore.load(dir))
      const phone = { device: OTHER_ID, via: 'direct', since: 1, bytesIn: 0, bytesOut: 0 } as const
      const told = (rtt: number): (string | null)[] => {
        admin.remoteChanged({ ...status, sessions: [{ ...phone, rtt }] })
        return events.splice(0).map((entry) => entry.deviceId)
      }
      expect(told(1)).toEqual([null])
      expect(told(2)).toEqual([])
      await admin.answer(CALLER_ID, 'remote.status', undefined)
      expect(events.splice(0)).toMatchObject([{ deviceId: CALLER_ID }])
      expect(told(3)).toEqual([CALLER_ID])
      await admin.answer(DESKTOP_ID, 'remote.measureRelays', undefined)
      events.length = 0
      expect(told(4)).toEqual([CALLER_ID, DESKTOP_ID])
    })

    it('repeats the cloud sync state only for devices that connected since', async () => {
      const { admin, events, status } = createAdmin(await SettingsStore.load(dir))
      const state = (lastSyncAt: number) => ({ enabled: true, lastSyncAt }) as ConfigSyncState
      const told = (lastSyncAt: number): number => {
        admin.syncChanged(state(lastSyncAt))
        return events.splice(0).length
      }
      expect([told(1), told(1), told(2), told(2)]).toEqual([1, 0, 1, 0])
      admin.remoteChanged({ ...status, online: [...status.online, ANDROID_ID] })
      events.length = 0
      expect([told(2), told(2)]).toEqual([1, 0])
    })

    it('forbids paired devices from invoking host-only device-lifecycle and relay RPCs', async () => {
      const settings = await SettingsStore.load(dir)
      const { admin, remote } = createAdmin(settings)

      const pair = await admin.answer(CALLER_ID, 'remote.pair', undefined)
      expect(pair).toEqual({
        error: { code: 'forbidden', message: enMain.hostAdmin.pairHostOnly },
      })

      const closePairing = await admin.answer(CALLER_ID, 'remote.closePairing', { codeId: 1 })
      expect(closePairing).toEqual({
        error: { code: 'forbidden', message: enMain.hostAdmin.pairHostOnly },
      })

      const answerPairing = await admin.answer(CALLER_ID, 'remote.answerPairing', {
        codeId: 1,
        add: true,
        name: 'Rogue',
      })
      expect(answerPairing).toEqual({
        error: { code: 'forbidden', message: enMain.hostAdmin.pairHostOnly },
      })

      const answerDiscovery = await admin.answer(CALLER_ID, 'remote.answerDiscovery', {
        requestId: 2,
        add: true,
        name: 'Rogue',
      })
      expect(answerDiscovery).toEqual({
        error: { code: 'forbidden', message: enMain.hostAdmin.discoveryHostOnly },
      })

      const reset = await admin.answer(CALLER_ID, 'remote.reset', undefined)
      expect(reset).toEqual({
        error: { code: 'forbidden', message: enMain.hostAdmin.resetHostOnly },
      })

      const useOwnRelay = await admin.answer(CALLER_ID, 'remote.useOwnRelay', {
        url: 'https://relay.example.com',
        key: 'krk_0123456789abcdef',
        pin: null,
      })
      expect(useOwnRelay).toEqual({
        error: { code: 'forbidden', message: enMain.hostAdmin.ownRelayHostOnly },
      })

      expect(remote.pair).not.toHaveBeenCalled()
      expect(remote.closePairing).not.toHaveBeenCalled()
      expect(remote.answerPairing).not.toHaveBeenCalled()
      expect(remote.answerDiscovery).not.toHaveBeenCalled()
      expect(remote.reset).not.toHaveBeenCalled()
      expect(remote.useOwnRelay).not.toHaveBeenCalled()

      // Localized Chinese error messages match main.json.
      setLocale('zh-CN')
      expect(await admin.answer(CALLER_ID, 'remote.pair', undefined)).toEqual({
        error: { code: 'forbidden', message: zhMain.hostAdmin.pairHostOnly },
      })
      expect(await admin.answer(CALLER_ID, 'remote.reset', undefined)).toEqual({
        error: { code: 'forbidden', message: zhMain.hostAdmin.resetHostOnly },
      })
    })

    it('allows remote.removeDevice only for the calling device itself and forbids removing other devices', async () => {
      const settings = await SettingsStore.load(dir)
      const { admin, remote } = createAdmin(settings)

      // Removing another paired device is forbidden.
      const removeOther = await admin.answer(CALLER_ID, 'remote.removeDevice', { id: OTHER_ID })
      expect(removeOther).toEqual({
        error: { code: 'forbidden', message: enMain.hostAdmin.removeOtherDeviceHostOnly },
      })
      expect(remote.removeDevice).not.toHaveBeenCalled()

      // Malformed device id is still rejected as invalid_params.
      const badId = await admin.answer(CALLER_ID, 'remote.removeDevice', { id: 'not-a-device-id' })
      expect(badId).toMatchObject({ error: { code: 'invalid_params' } })
      expect(remote.removeDevice).not.toHaveBeenCalled()

      // Self-removal (e.g. web logout / clearing browser) succeeds.
      const removeSelf = await admin.answer(CALLER_ID, 'remote.removeDevice', { id: CALLER_ID })
      expect(removeSelf).toEqual({ result: null })
      expect(remote.removeDevice).toHaveBeenCalledTimes(1)
      expect(remote.removeDevice).toHaveBeenCalledWith(CALLER_ID)

      // Self-removal reports 'not_removed' when the underlying store returns false.
      vi.mocked(remote.removeDevice).mockResolvedValueOnce(false)
      expect(await admin.answer(CALLER_ID, 'remote.removeDevice', { id: CALLER_ID })).toEqual({
        result: 'not_removed',
      })
    })

    it('refuses every caller but the host itself to disconnect a device', async () => {
      const settings = await SettingsStore.load(dir)
      settings.update({ remote: { webRemoteAdmin: true } })
      const refused = {
        error: { code: 'forbidden', message: enMain.hostAdmin.disconnectHostOnly },
      }
      const guest = '00000000000000000000000000000000'
      // A Bot or an agent of another computer calls as that computer's paired app or daemon does.
      const callers = [CALLER_ID, OTHER_ID, ANDROID_ID, HARMONY_ID, DESKTOP_ID, DAEMON_ID, guest]
      for (const options of [{}, { remotePair: true, allowWebRemoteAdmin: true }]) {
        const { admin } = createAdmin(settings, {}, options)
        for (const caller of callers) {
          for (const id of [caller, caller === OTHER_ID ? CALLER_ID : OTHER_ID]) {
            expect(
              await admin.answer(caller, 'remote.disconnectDevice', { id }),
              `${caller} asks for ${id}`,
            ).toEqual(refused)
          }
        }
        expect(await admin.answer(null, 'remote.disconnectDevice', { id: OTHER_ID })).toMatchObject(
          { error: { code: 'invalid_params' } },
        )
      }
      // The agent host, which this computer's agents, Bots and plugins call, knows no such method.
      expect(HOST_METHODS.filter((method) => /disconnectDevice/i.test(method))).toEqual([])
    })

    it('delivers discovery requests to online native mobile and desktop clients while excluding web and daemon clients', async () => {
      const settings = await SettingsStore.load(dir)
      const pending: DiscoveryRequestEvent = {
        requestId: 7,
        request: {
          state: 'confirm',
          code: '123456',
          deviceConfirmed: true,
          startedAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          transcript: { hash: 'hash', hostNonce: 'host-nonce', deviceNonce: 'device-nonce' },
          device: {
            name: 'Phone',
            kind: 'ios',
            platform: 'iOS 26',
            model: 'iPhone 17 Pro',
            known: false,
          },
        },
      }
      const { admin, remote, events, status } = createAdmin(settings, {
        pendingDiscovery: () => pending,
      })

      // Online native mobile and desktop clients receive discovery events; web and daemon clients do not.
      admin.discoveryChanged(pending)
      expect(events).toEqual([
        { event: { type: 'remote.discovery', event: pending }, deviceId: OTHER_ID },
        { event: { type: 'remote.discovery', event: pending }, deviceId: DESKTOP_ID },
      ])

      // Web and daemon clients see null for pendingDiscovery and are forbidden from answering.
      expect(await admin.answer(CALLER_ID, 'remote.pendingDiscovery', undefined)).toEqual({
        result: null,
      })
      expect(await admin.answer(DAEMON_ID, 'remote.pendingDiscovery', undefined)).toEqual({
        result: null,
      })
      expect(
        await admin.answer(DAEMON_ID, 'remote.answerDiscovery', {
          requestId: 7,
          add: true,
          name: 'Phone',
        }),
      ).toEqual({
        error: { code: 'forbidden', message: enMain.hostAdmin.discoveryHostOnly },
      })

      // Paired native desktop and mobile clients can read pendingDiscovery and answer it.
      expect(await admin.answer(DESKTOP_ID, 'remote.pendingDiscovery', undefined)).toEqual({
        result: pending,
      })
      expect(
        await admin.answer(DESKTOP_ID, 'remote.answerDiscovery', {
          requestId: 7,
          add: true,
          name: 'My iPhone',
        }),
      ).toEqual({ result: null })
      expect(remote.answerDiscovery).toHaveBeenCalledWith(7, true, 'My iPhone', {
        id: DESKTOP_ID,
        name: 'Workstation',
      })

      expect(await admin.answer(OTHER_ID, 'remote.pendingDiscovery', undefined)).toEqual({
        result: pending,
      })
      expect(
        await admin.answer(OTHER_ID, 'remote.answerDiscovery', {
          requestId: 7,
          add: true,
          name: 'Home MacBook',
        }),
      ).toEqual({ result: null })
      expect(remote.answerDiscovery).toHaveBeenCalledWith(7, true, 'Home MacBook', {
        id: OTHER_ID,
        name: 'Phone',
      })

      // Rejecting requires no non-empty name and forwards the approver name.
      expect(
        await admin.answer(ANDROID_ID, 'remote.answerDiscovery', {
          requestId: 7,
          add: false,
          name: '',
        }),
      ).toEqual({ result: null })
      expect(remote.answerDiscovery).toHaveBeenCalledWith(7, false, '', {
        id: ANDROID_ID,
        name: 'Pixel',
      })

      // Returns 'gone' when the request was already answered elsewhere.
      vi.mocked(remote.answerDiscovery).mockResolvedValueOnce(false)
      expect(
        await admin.answer(HARMONY_ID, 'remote.answerDiscovery', {
          requestId: 7,
          add: true,
          name: 'Phone',
        }),
      ).toEqual({ result: 'gone' })
      expect(remote.answerDiscovery).toHaveBeenCalledWith(7, true, 'Phone', {
        id: HARMONY_ID,
        name: 'Mate',
      })

      // Host-only lifecycle RPCs remain forbidden on non-daemon hosts even for native clients.
      expect(await admin.answer(OTHER_ID, 'remote.pair', undefined)).toEqual({
        error: { code: 'forbidden', message: enMain.hostAdmin.pairHostOnly },
      })
      expect(await admin.answer(DESKTOP_ID, 'remote.pair', undefined)).toEqual({
        error: { code: 'forbidden', message: enMain.hostAdmin.pairHostOnly },
      })
      expect(await admin.answer(OTHER_ID, 'remote.reset', undefined)).toEqual({
        error: { code: 'forbidden', message: enMain.hostAdmin.resetHostOnly },
      })

      // Newly online native mobile and desktop clients receive a pending discovery request immediately.
      events.length = 0
      admin.remoteChanged({
        ...status,
        online: [
          CALLER_ID,
          OTHER_ID,
          ANDROID_ID,
          HARMONY_ID,
          DESKTOP_ID,
          DESKTOP_TWO_ID,
          DAEMON_ID,
        ],
      })
      const discoveryDeliveries = events.filter((entry) => entry.event.type === 'remote.discovery')
      expect(discoveryDeliveries.map((entry) => entry.deviceId)).toEqual([
        OTHER_ID,
        ANDROID_ID,
        HARMONY_ID,
        DESKTOP_ID,
        DESKTOP_TWO_ID,
      ])
      expect(events.some((entry) => entry.event.type === 'remote.changed')).toBe(true)
    })

    it('allows only paired desktop clients to open, answer, and close pairing codes on headless daemons', async () => {
      const settings = await SettingsStore.load(dir)
      const listenerRef: {
        current: ((pairing: import('@shared/remote/pairing').PairingState) => void) | null
      } = { current: null }
      const { admin, remote, events, status } = createAdmin(
        settings,
        {
          pair: vi.fn((listener) => {
            listenerRef.current = listener
            // Simulate synchronous waiting event emitted before pair() returns codeId.
            listener({ state: 'waiting', link: 'https://kettu.sh/pair#abc', expiresAt: 10_000 })
            return 42
          }),
        },
        { remotePair: true },
      )

      // Non-desktop clients (web, mobile, daemon) remain forbidden even on a daemon host.
      for (const caller of [CALLER_ID, OTHER_ID, ANDROID_ID, HARMONY_ID, DAEMON_ID]) {
        expect(await admin.answer(caller, 'remote.pair', undefined)).toEqual({
          error: { code: 'forbidden', message: enMain.hostAdmin.pairHostOnly },
        })
      }

      // Paired desktop client opens a pairing code and receives synchronous events scoped to itself.
      expect(await admin.answer(DESKTOP_ID, 'remote.pair', undefined)).toEqual({ result: 42 })
      expect(events).toEqual([
        {
          event: {
            type: 'remote.pairing',
            event: {
              codeId: 42,
              pairing: { state: 'waiting', link: 'https://kettu.sh/pair#abc', expiresAt: 10_000 },
            },
          },
          deviceId: DESKTOP_ID,
        },
      ])

      // Another desktop client cannot close or answer a code opened by DESKTOP_ID.
      expect(await admin.answer(DESKTOP_TWO_ID, 'remote.closePairing', { codeId: 42 })).toEqual({
        result: null,
      })
      expect(
        await admin.answer(DESKTOP_TWO_ID, 'remote.answerPairing', {
          codeId: 42,
          add: true,
          name: 'Hijack',
        }),
      ).toEqual({ result: null })
      expect(remote.closePairing).not.toHaveBeenCalled()
      expect(remote.answerPairing).not.toHaveBeenCalled()

      // The owning desktop client answers the pairing code and receives subsequent state updates.
      expect(
        await admin.answer(DESKTOP_ID, 'remote.answerPairing', {
          codeId: 42,
          add: true,
          name: 'Owner iPhone',
          attempt: 'attempt_1',
        }),
      ).toEqual({ result: null })
      expect(remote.answerPairing).toHaveBeenCalledWith(42, true, 'Owner iPhone', 'attempt_1')

      // Invalid attempt ids are rejected with invalid_params.
      expect(
        await admin.answer(DESKTOP_ID, 'remote.answerPairing', {
          codeId: 42,
          add: true,
          name: 'Owner iPhone',
          attempt: '',
        }),
      ).toMatchObject({ error: { code: 'invalid_params' } })

      // Disconnecting the owning desktop client automatically closes an active pairing code.
      events.length = 0
      listenerRef.current?.({
        state: 'confirm',
        code: '654321',
        device: {
          name: 'Owner iPhone',
          kind: 'ios',
          platform: 'iOS 26',
          model: 'iPhone',
          known: false,
        },
      })
      expect(events).toHaveLength(1)
      expect(events[0]?.deviceId).toBe(DESKTOP_ID)

      admin.remoteChanged({
        ...status,
        online: [CALLER_ID, OTHER_ID, DAEMON_ID],
      })
      expect(remote.closePairing).toHaveBeenCalledWith(42)
    })

    it('exposes all remote settings via settings.get and settings.changed while allowing only name and relayRegions updates', async () => {
      const settings = await SettingsStore.load(dir)
      settings.update({
        remote: {
          enabled: true,
          name: 'Studio Mac',
          terminal: true,
          direct: { enabled: true, port: 42345, addresses: [{ host: '10.0.0.5', port: 42345 }] },
          relay: true,
          relayRegions: ['gz-1'],
          discoverable: false,
          preventSleep: 'ac',
        },
      })
      const { admin, events } = createAdmin(settings)
      settings.onChange((next) => admin.settingsChanged(next))

      const initial = await admin.answer(CALLER_ID, 'settings.get', undefined)
      expect('result' in initial).toBe(true)
      const remotePart = (initial as { result: HostSettingsPart }).result.remote
      expect(remotePart).toMatchObject({
        enabled: true,
        name: 'Studio Mac',
        terminal: true,
        direct: { enabled: true, port: 42345, addresses: [{ host: '10.0.0.5', port: 42345 }] },
        relay: true,
        relayRegions: ['gz-1'],
        ownRelayEnabled: false,
        ownRelay: null,
        discoverable: false,
        preventSleep: 'ac',
      })
      expect('relayPreference' in remotePart).toBe(false)

      // Writable remote.name and remote.relayRegions updates succeed.
      const renamed = await admin.answer(CALLER_ID, 'settings.update', {
        patch: { remote: { name: 'Build Box' } },
      })
      expect('result' in renamed && (renamed.result as HostSettingsPart).remote.name).toBe(
        'Build Box',
      )
      expect(settings.get().remote.name).toBe('Build Box')

      const regionsUpdated = await admin.answer(CALLER_ID, 'settings.update', {
        patch: { remote: { relayRegions: ['sh-1', 'gz-1'] } },
      })
      expect(
        'result' in regionsUpdated &&
          (regionsUpdated.result as HostSettingsPart).remote.relayRegions,
      ).toEqual(['sh-1', 'gz-1'])
      expect(settings.get().remote.relayRegions).toEqual(['sh-1', 'gz-1'])

      // Local host changes to read-only remote fields still broadcast settings.changed to devices.
      events.length = 0
      settings.update({ remote: { terminal: false } })
      expect(events).toHaveLength(1)
      expect(events[0]?.event.type).toBe('settings.changed')
      if (events[0]?.event.type === 'settings.changed') {
        expect(events[0].event.settings.remote.terminal).toBe(false)
        expect(events[0].event.settings.remote.name).toBe('Build Box')
      }
    })

    it('strictly rejects remote settings.update patches touching any read-only remote key, nested or mixed', async () => {
      const settings = await SettingsStore.load(dir)
      settings.update({
        remote: {
          enabled: true,
          name: 'Original Host',
          terminal: false,
          direct: { enabled: true, port: 41000, addresses: [] },
          relay: true,
          discoverable: true,
        },
      })
      const { admin } = createAdmin(settings)
      const before = structuredClone(settings.get())

      const forbiddenPatches: Record<string, unknown>[] = [
        { remote: { enabled: false } },
        { remote: { terminal: true } },
        { remote: { direct: { enabled: false } } },
        { remote: { direct: { web: true } } },
        { remote: { direct: { port: 42000 } } },
        { remote: { direct: { addresses: [{ host: '203.0.113.7', port: 42000 }] } } },
        { remote: { relay: false } },
        { remote: { relay: 'off' } },
        { remote: { ownRelayEnabled: true } },
        { remote: { ownRelay: { url: 'https://relay.example.com', pin: null } } },
        { remote: { discoverable: false } },
        { remote: { preventSleep: 'always' } },
        // Mixed with writable remote.name or another writable section: must reject atomically.
        { remote: { name: 'Hijacked', terminal: true } },
        { remote: { name: 'Hijacked', direct: { port: 42000 } } },
        { git: { backgroundFetch: true }, remote: { enabled: false } },
        { remote: null },
      ]

      for (const patch of forbiddenPatches) {
        const answer = await admin.answer(CALLER_ID, 'settings.update', { patch })
        expect(answer, JSON.stringify(patch)).toMatchObject({
          error: { code: 'invalid_params' },
        })
        expect((answer as { error: { message: string } }).error.message).toContain(
          'Only the host itself can change these settings:',
        )
      }

      // Client-only relayPreference is rejected as a client setting, never written to host.
      const clientOnly = await admin.answer(CALLER_ID, 'settings.update', {
        patch: { remote: { relayPreference: 'official:gz-1' } },
      })
      expect(clientOnly).toMatchObject({ error: { code: 'invalid_params' } })

      // None of the rejected patches modified any setting on the host.
      expect(settings.get()).toEqual(before)
    })

    it('keeps appearance out of the host part and rejects appearance patches', async () => {
      const settings = await SettingsStore.load(dir)
      const { admin } = createAdmin(settings)

      const initial = await admin.answer(CALLER_ID, 'settings.get', undefined)
      expect('result' in initial && 'appearance' in (initial.result as object)).toBe(false)

      const rejected = await admin.answer(CALLER_ID, 'settings.update', {
        patch: { appearance: { theme: 'dark' } },
      })
      expect(rejected).toMatchObject({ error: { code: 'invalid_params' } })
      expect(settings.get().appearance.theme).toBe('system')
    })

    it('keeps en and zh-CN main.json hostAdmin keys synchronized', () => {
      expect(Object.keys(zhMain.hostAdmin).sort()).toEqual(Object.keys(enMain.hostAdmin).sort())
    })

    it('skips only a later release, or none, and only where the host can', async () => {
      const settings = await SettingsStore.load(dir)
      const status = { current: '0.1.65', skipped: null, state: { kind: 'idle', checkedAt: null } }
      const skip = vi.fn(() => status as never)
      const updates = {
        getStatus: () => status as never,
        check: async () => status as never,
        download: async () => {},
        cancel: () => {},
        restart: () => {},
        dismiss: () => {},
      }
      const { admin } = createAdmin(settings, {}, { updates: { ...updates, skip } })
      expect(
        'result' in (await admin.answer(CALLER_ID, 'updates.skip', { version: 'v0.1.67' })),
      ).toBe(true)
      expect('result' in (await admin.answer(CALLER_ID, 'updates.skip', { version: null }))).toBe(
        true,
      )
      expect(skip.mock.calls).toEqual([['0.1.67'], [null]])
      for (const params of [
        undefined,
        {},
        { version: 7 },
        { version: '../x' },
        { version: '0.1.65' },
      ]) {
        expect(await admin.answer(CALLER_ID, 'updates.skip', params)).toMatchObject({
          error: { code: 'invalid_params' },
        })
      }
      expect(skip).toHaveBeenCalledTimes(2)

      const old = createAdmin(settings, {}, { updates })
      expect(
        'error' in (await old.admin.answer(CALLER_ID, 'updates.skip', { version: '0.1.67' })),
      ).toBe(true)
    })

    it('routes updates.releaseNotesRange, validates params, and falls back to single-version notes', async () => {
      const settings = await SettingsStore.load(dir)
      const releaseNotesRange = vi.fn(async () => ({
        fromVersion: '0.1.56',
        toVersion: '0.1.59',
        releases: [
          {
            version: '0.1.59',
            publishedAt: '2026-12-08T20:00:00Z',
            body: '## 中文\n- **新功能**：跨版本日志',
            htmlUrl: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.59',
          },
        ],
      }))
      const { admin } = createAdmin(
        settings,
        {},
        {
          updates: {
            getStatus: () => ({}) as never,
            check: async () => ({}) as never,
            download: async () => {},
            cancel: () => {},
            restart: () => {},
            dismiss: () => {},
            releaseNotesRange,
          },
        },
      )

      const ok = await admin.answer(CALLER_ID, 'updates.releaseNotesRange', {
        version: 'v0.1.59',
        fromVersion: 'v0.1.56',
        limit: 10,
      })
      expect('result' in ok).toBe(true)
      expect(releaseNotesRange).toHaveBeenCalledWith('0.1.59', {
        fromVersion: '0.1.56',
        limit: 10,
      })

      const badFrom = await admin.answer(CALLER_ID, 'updates.releaseNotesRange', {
        version: '0.1.59',
        fromVersion: '../bad',
      })
      expect(badFrom).toMatchObject({ error: { code: 'invalid_params' } })

      // 仅提供单版 releaseNotes 时，updates.releaseNotesRange 自动回退并标记 partial。
      const singleNotes = vi.fn(async () => ({
        version: '0.1.59',
        publishedAt: null,
        body: 'single body',
        htmlUrl: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.59',
      }))
      const fallback = createAdmin(
        settings,
        {},
        {
          updates: {
            getStatus: () => ({}) as never,
            check: async () => ({}) as never,
            download: async () => {},
            cancel: () => {},
            restart: () => {},
            dismiss: () => {},
            releaseNotes: singleNotes,
          },
        },
      )
      const fallbackRes = await fallback.admin.answer(CALLER_ID, 'updates.releaseNotesRange', {
        version: '0.1.59',
        fromVersion: '0.1.55',
      })
      expect(fallbackRes).toEqual({
        result: {
          fromVersion: '0.1.55',
          toVersion: '0.1.59',
          releases: [
            {
              version: '0.1.59',
              publishedAt: null,
              body: 'single body',
              htmlUrl: 'https://github.com/KettuAI/Kettu/releases/tag/v0.1.59',
            },
          ],
          partial: true,
        },
      })
    })

    it('validates general.scratchRoot on disk via remote settings.update (#4565)', async () => {
      const settings = await SettingsStore.load(dir)
      const { admin } = createAdmin(settings, {})

      const plainFile = join(dir, 'not-a-folder')
      await writeFile(plainFile, 'hello', 'utf8')

      const badFile = await admin.answer(CALLER_ID, 'settings.update', {
        patch: { general: { scratchRoot: plainFile } },
      })
      expect(badFile).toMatchObject({ error: { code: 'invalid_params' } })
      expect(settings.get().general.scratchRoot).toBeNull()

      const badRoot = await admin.answer(CALLER_ID, 'settings.update', {
        patch: { general: { scratchRoot: process.platform === 'win32' ? 'C:\\' : '/' } },
      })
      expect(badRoot).toMatchObject({ error: { code: 'invalid_params' } })
      expect(settings.get().general.scratchRoot).toBeNull()

      const validDir = join(dir, 'remote-scratch')
      await mkdir(validDir, { recursive: true })
      const ok = await admin.answer(CALLER_ID, 'settings.update', {
        patch: { general: { scratchRoot: validDir } },
      })
      expect('result' in ok).toBe(true)
      expect((ok as { result: HostSettingsPart }).result.general.scratchRoot).toBe(validDir)

      const reset = await admin.answer(CALLER_ID, 'settings.update', {
        patch: { general: { scratchRoot: null } },
      })
      expect('result' in reset).toBe(true)
      expect((reset as { result: HostSettingsPart }).result.general.scratchRoot).toBeNull()
    })

    it('validates direct scratchSessionSubdirs against registered projects via remote settings.update (#6564)', async () => {
      const workRoot = join(dir, 'work')
      const projectDir = join(workRoot, 'registered-app')
      const dedicatedDir = join(dir, 'ai-work')
      await mkdir(projectDir, { recursive: true })
      await mkdir(dedicatedDir, { recursive: true })
      await mkdir(join(dir, 'state'), { recursive: true })
      await writeFile(
        join(dir, 'state', 'projects.json'),
        JSON.stringify({
          version: 1,
          projects: [{ path: projectDir, name: 'registered-app', addedAt: 1, lastOpenedAt: 1 }],
        }),
        'utf8',
      )

      const settings = await SettingsStore.load(dir)
      const { admin } = createAdmin(settings, {})

      // Ancestor directory is accepted while per-session scratch-* subfolders stay enabled.
      const setAncestor = await admin.answer(CALLER_ID, 'settings.update', {
        patch: { general: { scratchRoot: workRoot } },
      })
      expect('result' in setAncestor).toBe(true)
      expect(settings.get().general.scratchSessionSubdirs).toBe(true)

      // Turning off scratchSessionSubdirs on an ancestor of a registered project is rejected.
      const badDirect = await admin.answer(CALLER_ID, 'settings.update', {
        patch: { general: { scratchSessionSubdirs: false } },
      })
      expect(badDirect).toMatchObject({ error: { code: 'invalid_params' } })
      expect(settings.get().general.scratchSessionSubdirs).toBe(true)

      // Switching to a disjoint folder and disabling scratchSessionSubdirs succeeds.
      const okDirect = await admin.answer(CALLER_ID, 'settings.update', {
        patch: { general: { scratchRoot: dedicatedDir, scratchSessionSubdirs: false } },
      })
      expect('result' in okDirect).toBe(true)
      expect((okDirect as { result: HostSettingsPart }).result.general).toMatchObject({
        scratchRoot: dedicatedDir,
        scratchSessionSubdirs: false,
      })

      // While direct mode is active, changing scratchRoot to a registered project is rejected.
      const badRootChange = await admin.answer(CALLER_ID, 'settings.update', {
        patch: { general: { scratchRoot: projectDir } },
      })
      expect(badRootChange).toMatchObject({ error: { code: 'invalid_params' } })
      expect(settings.get().general.scratchRoot).toBe(dedicatedDir)
    })

    it('forbids remote devices from enabling remoteDesktop while allowing quality updates and disabling', async () => {
      const settings = await SettingsStore.load(dir)
      const { admin } = createAdmin(settings, {})

      // Remote attempt to turn remoteDesktop.enabled from false -> true must fail with forbidden.
      const denied = await admin.answer(CALLER_ID, 'settings.update', {
        patch: { remoteDesktop: { enabled: true } },
      })
      expect(denied).toMatchObject({ error: { code: 'forbidden' } })
      expect(settings.get().remoteDesktop.enabled).toBe(false)

      // Quality update without enabling is allowed.
      const qualityOk = await admin.answer(CALLER_ID, 'settings.update', {
        patch: { remoteDesktop: { defaultQuality: 'crisp' } },
      })
      expect('result' in qualityOk).toBe(true)
      expect(settings.get().remoteDesktop.defaultQuality).toBe('crisp')

      // Local desktop enables it, then a remote device may turn it back off.
      settings.update({ remoteDesktop: { enabled: true } })
      const disableOk = await admin.answer(CALLER_ID, 'settings.update', {
        patch: { remoteDesktop: { enabled: false } },
      })
      expect('result' in disableOk).toBe(true)
      expect(settings.get().remoteDesktop.enabled).toBe(false)

      // Headless daemon omits remoteDesktop and rejects remote writes to it.
      const headless = createAdmin(settings, {}, { remoteDesktopSupported: false })
      const got = await headless.admin.answer(CALLER_ID, 'settings.get', undefined)
      expect((got as { result: HostSettingsPart }).result.remoteDesktop).toBeUndefined()
      const rejected = await headless.admin.answer(CALLER_ID, 'settings.update', {
        patch: { remoteDesktop: { defaultQuality: 'smooth' } },
      })
      expect(rejected).toMatchObject({ error: { code: 'invalid_params' } })
    })

    it('validates and delegates avatars.load through HostAdmin', async () => {
      const settings = await SettingsStore.load(dir)
      const load = vi.fn(async (url: string) =>
        url === 'https://avatars.githubusercontent.com/u/1?v=4'
          ? 'data:image/png;base64,iVBORw0KGgo='
          : null,
      )
      const { admin } = createAdmin(settings, {}, { avatars: { load } })

      const ok = await admin.answer(CALLER_ID, 'avatars.load', {
        url: 'https://avatars.githubusercontent.com/u/1?v=4',
      })
      expect(ok).toEqual({ result: 'data:image/png;base64,iVBORw0KGgo=' })
      expect(load).toHaveBeenCalledWith('https://avatars.githubusercontent.com/u/1?v=4')

      for (const bad of [{}, { url: '' }, { url: 42 }, { url: 'a'.repeat(8193) }]) {
        const res = await admin.answer(CALLER_ID, 'avatars.load', bad)
        expect(res).toMatchObject({ error: { code: 'invalid_params' } })
      }

      const withoutAvatars = createAdmin(settings, {}, { avatars: null })
      const empty = await withoutAvatars.admin.answer(CALLER_ID, 'avatars.load', {
        url: 'https://avatars.githubusercontent.com/u/1?v=4',
      })
      expect(empty).toEqual({ result: null })
    })

    it('routes storage.scan and storage.clean through HostAdmin and rejects protected categories', async () => {
      const settings = await SettingsStore.load(dir)
      const scanResult = {
        scannedAt: 1_700_000_000_000,
        totalBytes: 2048,
        cleanableBytes: 1024,
        protectedBytes: 1024,
        categories: [
          {
            id: 'rotatedLogs' as const,
            bytes: 1024,
            fileCount: 2,
            protected: false,
            cleanable: true,
          },
          { id: 'threads' as const, bytes: 1024, fileCount: 1, protected: true, cleanable: false },
        ],
      }
      const cleanResult = {
        cleanedAt: 1_700_000_001_000,
        freedBytes: 1024,
        removedFiles: 2,
        items: [
          {
            id: 'rotatedLogs' as const,
            beforeBytes: 1024,
            afterBytes: 0,
            freedBytes: 1024,
            removedFiles: 2,
            ok: true,
          },
        ],
        scan: { ...scanResult, totalBytes: 1024, cleanableBytes: 0 },
      }
      const scan = vi.fn(async () => scanResult)
      const clean = vi.fn(async () => cleanResult)
      const { admin } = createAdmin(settings, {}, { storage: { scan, clean } })

      const scanned = await admin.answer(CALLER_ID, 'storage.scan', undefined)
      expect(scanned).toEqual({ result: scanResult })
      expect(scan).toHaveBeenCalledTimes(1)

      const cleaned = await admin.answer(CALLER_ID, 'storage.clean', {
        categories: ['rotatedLogs', 'rotatedLogs'],
      })
      expect(cleaned).toEqual({ result: cleanResult })
      expect(clean).toHaveBeenCalledWith(['rotatedLogs'])

      for (const bad of [
        {},
        { categories: [] },
        { categories: ['threads'] },
        { categories: ['rotatedLogs', 'threads'] },
        { categories: ['unknown'] },
      ]) {
        const refused = await admin.answer(CALLER_ID, 'storage.clean', bad)
        expect(refused).toMatchObject({ error: { code: 'invalid_params' } })
      }
      expect(clean).toHaveBeenCalledTimes(1)

      // An older paired computer or client may still ask for what 0.1.96 and earlier offered.
      for (const params of [undefined, { retentionDays: 1 }]) {
        expect(
          await admin.answer(CALLER_ID, 'storage.pruneArchivedBotWork' as never, params),
        ).toMatchObject({ error: { code: 'unknown_method' } })
      }

      const withoutStorage = createAdmin(settings, {}, { storage: null })
      expect(await withoutStorage.admin.answer(CALLER_ID, 'storage.scan', undefined)).toMatchObject(
        {
          error: { code: 'unavailable' },
        },
      )
      expect(
        await withoutStorage.admin.answer(CALLER_ID, 'storage.clean', {
          categories: ['rotatedLogs'],
        }),
      ).toMatchObject({ error: { code: 'unavailable' } })
    })

    it('enforces headless webRemoteAdmin trust boundaries across desktop, locked daemon, authorized web, non-web clients, and live revocation (#4426)', async () => {
      const settings = await SettingsStore.load(dir)

      // 1. Desktop host never honors settings.remote.webRemoteAdmin even if set in settings.json.
      settings.update({ remote: { webRemoteAdmin: true } })
      const desktopHost = createAdmin(settings, {}, { remotePair: false })
      const desktopSettings = await desktopHost.admin.answer(CALLER_ID, 'settings.get', undefined)
      expect(
        'result' in desktopSettings &&
          (desktopSettings.result as HostSettingsPart).remote.webRemoteAdmin,
      ).toBe(false)
      expect(
        await desktopHost.admin.answer(CALLER_ID, 'settings.update', {
          patch: { remote: { relay: false } },
        }),
      ).toMatchObject({ error: { code: 'invalid_params' } })
      expect(
        await desktopHost.admin.answer(CALLER_ID, 'remote.useOwnRelay', {
          url: 'https://relay.example.com',
          key: 'krk_0123456789abcdef',
          pin: null,
        }),
      ).toEqual({ error: { code: 'forbidden', message: enMain.hostAdmin.ownRelayHostOnly } })
      expect(await desktopHost.admin.answer(CALLER_ID, 'remote.pair', undefined)).toEqual({
        error: { code: 'forbidden', message: enMain.hostAdmin.pairHostOnly },
      })

      // 2. Headless daemon with webRemoteAdmin off keeps web clients strictly read-only.
      settings.update({ remote: { webRemoteAdmin: false } })
      let nextCodeId = 100
      const daemon = createAdmin(
        settings,
        {
          pair: vi.fn((listener) => {
            const id = ++nextCodeId
            listener({ state: 'waiting', link: `https://kettu.sh/pair#${id}`, expiresAt: 10_000 })
            return id
          }),
        },
        { remotePair: true, allowWebRemoteAdmin: true },
      )
      settings.onChange((next) => daemon.admin.settingsChanged(next))

      expect(
        await daemon.admin.answer(CALLER_ID, 'settings.update', {
          patch: { remote: { relay: false } },
        }),
      ).toMatchObject({ error: { code: 'invalid_params' } })
      expect(
        await daemon.admin.answer(CALLER_ID, 'settings.update', {
          patch: { remote: { discoverable: false } },
        }),
      ).toMatchObject({ error: { code: 'invalid_params' } })
      expect(
        await daemon.admin.answer(CALLER_ID, 'remote.useOwnRelay', {
          url: 'https://relay.example.com',
          key: 'krk_0123456789abcdef',
          pin: null,
        }),
      ).toEqual({ error: { code: 'forbidden', message: enMain.hostAdmin.ownRelayHostOnly } })
      expect(await daemon.admin.answer(CALLER_ID, 'remote.pair', undefined)).toEqual({
        error: { code: 'forbidden', message: enMain.hostAdmin.pairHostOnly },
      })

      // 3. Authorizing webRemoteAdmin on the daemon broadcasts live settings.changed and unlocks
      //    relays, discoverability, and pairing for authenticated web clients only.
      daemon.events.length = 0
      settings.update({ remote: { webRemoteAdmin: true } })
      expect(daemon.events).toContainEqual({
        event: {
          type: 'settings.changed',
          settings: expect.objectContaining({
            remote: expect.objectContaining({ webRemoteAdmin: true }),
          }),
        },
        deviceId: null,
      })

      const relayOff = await daemon.admin.answer(CALLER_ID, 'settings.update', {
        patch: { remote: { relay: false, discoverable: false } },
      })
      expect('result' in relayOff).toBe(true)
      expect(settings.get().remote.relay).toBe(false)
      expect(settings.get().remote.discoverable).toBe(false)

      // Enabling ownRelayEnabled before an own relay is configured still fails cleanly.
      expect(
        await daemon.admin.answer(CALLER_ID, 'settings.update', {
          patch: { remote: { ownRelayEnabled: true } },
        }),
      ).toMatchObject({ error: { code: 'invalid_params' } })

      // Valid own-relay input succeeds and delegates to remote.useOwnRelay; malformed input fails.
      const ownResult = await daemon.admin.answer(CALLER_ID, 'remote.useOwnRelay', {
        url: 'https://relay.example.com',
        key: 'krk_0123456789abcdef',
        pin: null,
      })
      expect(ownResult).toEqual({
        result: {
          ok: true,
          url: 'https://relay.example.com',
          pin: null,
          version: '0.1.0',
        },
      })
      expect(daemon.remote.useOwnRelay).toHaveBeenCalledWith({
        url: 'https://relay.example.com',
        key: 'krk_0123456789abcdef',
        pin: null,
      })
      for (const bad of [
        null,
        [],
        { url: 123, key: null, pin: null },
        { url: 'https://relay.example.com', key: 'x'.repeat(513), pin: null },
        { url: 'https://relay.example.com', key: null, pin: 'p'.repeat(257) },
      ]) {
        expect(await daemon.admin.answer(CALLER_ID, 'remote.useOwnRelay', bad)).toMatchObject({
          error: { code: 'invalid_params' },
        })
      }

      // After an own relay is saved on the host, the web client can toggle ownRelayEnabled.
      settings.useOwnRelay({ url: 'https://relay.example.com', pin: null })
      expect(
        await daemon.admin.answer(CALLER_ID, 'settings.update', {
          patch: { remote: { ownRelayEnabled: false } },
        }),
      ).toMatchObject({ result: { remote: { ownRelayEnabled: false } } })
      expect(
        await daemon.admin.answer(CALLER_ID, 'settings.update', {
          patch: { remote: { ownRelayEnabled: true } },
        }),
      ).toMatchObject({ result: { remote: { ownRelayEnabled: true } } })

      // Authorized web client still cannot mutate host-security keys, remove others, reset, or approve discovery.
      for (const patch of [
        { remote: { webRemoteAdmin: false } },
        { remote: { relay: true, webRemoteAdmin: false } },
        { remote: { enabled: false } },
        { remote: { terminal: false } },
        { remote: { direct: { web: true } } },
        { remote: { direct: { port: 42000 } } },
        { remote: { ownRelay: { url: 'https://evil.example.com', pin: null } } },
        { remote: { preventSleep: 'always' } },
        { cloud: { enabled: false } },
      ]) {
        expect(
          await daemon.admin.answer(CALLER_ID, 'settings.update', { patch }),
          JSON.stringify(patch),
        ).toMatchObject({ error: { code: 'invalid_params' } })
      }
      expect(settings.get().remote.webRemoteAdmin).toBe(true)
      expect(await daemon.admin.answer(CALLER_ID, 'remote.removeDevice', { id: OTHER_ID })).toEqual(
        { error: { code: 'forbidden', message: enMain.hostAdmin.removeOtherDeviceHostOnly } },
      )
      expect(await daemon.admin.answer(CALLER_ID, 'remote.reset', undefined)).toEqual({
        error: { code: 'forbidden', message: enMain.hostAdmin.resetHostOnly },
      })
      expect(
        await daemon.admin.answer(CALLER_ID, 'remote.answerDiscovery', {
          requestId: 9,
          add: true,
          name: 'Rogue',
        }),
      ).toEqual({ error: { code: 'forbidden', message: enMain.hostAdmin.discoveryHostOnly } })

      // 4. Non-web clients (mobile, desktop, daemon) remain forbidden from webRemoteAdmin privileges.
      for (const nonWeb of [OTHER_ID, ANDROID_ID, HARMONY_ID, DESKTOP_ID, DAEMON_ID]) {
        expect(
          await daemon.admin.answer(nonWeb, 'settings.update', {
            patch: { remote: { relay: true } },
          }),
          nonWeb,
        ).toMatchObject({ error: { code: 'invalid_params' } })
        expect(
          await daemon.admin.answer(nonWeb, 'remote.useOwnRelay', {
            url: 'https://relay.example.com',
            key: 'krk_0123456789abcdef',
            pin: null,
          }),
          nonWeb,
        ).toEqual({ error: { code: 'forbidden', message: enMain.hostAdmin.ownRelayHostOnly } })
      }
      for (const nonPairer of [OTHER_ID, ANDROID_ID, HARMONY_ID, DAEMON_ID]) {
        expect(await daemon.admin.answer(nonPairer, 'remote.pair', undefined)).toEqual({
          error: { code: 'forbidden', message: enMain.hostAdmin.pairHostOnly },
        })
      }

      // 5. Authorized web client can open, answer, and close its own pairing codes, and live
      //    revocation closes open web pairing codes without disturbing desktop pairing codes.
      daemon.events.length = 0
      const webCode = await daemon.admin.answer(CALLER_ID, 'remote.pair', undefined)
      expect(webCode).toEqual({ result: 101 })
      expect(daemon.events).toContainEqual({
        event: {
          type: 'remote.pairing',
          event: {
            codeId: 101,
            pairing: { state: 'waiting', link: 'https://kettu.sh/pair#101', expiresAt: 10_000 },
          },
        },
        deviceId: CALLER_ID,
      })
      expect(
        await daemon.admin.answer(CALLER_ID, 'remote.answerPairing', {
          codeId: 101,
          add: true,
          name: 'Phone',
          attempt: 'attempt_web',
        }),
      ).toEqual({ result: null })
      expect(daemon.remote.answerPairing).toHaveBeenCalledWith(101, true, 'Phone', 'attempt_web')

      const desktopCode = await daemon.admin.answer(DESKTOP_ID, 'remote.pair', undefined)
      expect(desktopCode).toEqual({ result: 102 })

      // Web client cannot close or answer the desktop client's pairing code.
      expect(await daemon.admin.answer(CALLER_ID, 'remote.closePairing', { codeId: 102 })).toEqual({
        result: null,
      })
      expect(daemon.remote.closePairing).not.toHaveBeenCalledWith(102)

      // Turning webRemoteAdmin off immediately closes the web client's open pairing code (101)
      // while leaving the desktop client's pairing code (102) open.
      settings.update({ remote: { webRemoteAdmin: false } })
      expect(daemon.remote.closePairing).toHaveBeenCalledWith(101)
      expect(daemon.remote.closePairing).not.toHaveBeenCalledWith(102)
      expect(await daemon.admin.answer(CALLER_ID, 'remote.pair', undefined)).toEqual({
        error: { code: 'forbidden', message: enMain.hostAdmin.pairHostOnly },
      })
      expect(
        await daemon.admin.answer(CALLER_ID, 'remote.useOwnRelay', {
          url: 'https://relay.example.com',
          key: 'krk_0123456789abcdef',
          pin: null,
        }),
      ).toEqual({ error: { code: 'forbidden', message: enMain.hostAdmin.ownRelayHostOnly } })
    })

    it('strips untrusted configFile paths in remote sshVault.upsertServer and sshVault.importServers while preserving verified host configFile', async () => {
      const settings = await SettingsStore.load(dir)
      const fakeHome = join(dir, 'home')
      const sshDir = join(fakeHome, '.ssh')
      await mkdir(sshDir, { recursive: true })
      const hostConfig = join(sshDir, 'config')
      await writeFile(hostConfig, 'Host remote-cfg\n', { encoding: 'utf8', mode: 0o644 })

      const appBundle = join(dir, 'Calculator.app')
      const execScript = join(dir, 'evil.sh')
      const outsideLink = join(dir, 'evil-link')
      await mkdir(appBundle)
      await writeFile(execScript, '#!/bin/sh\necho x\n', { encoding: 'utf8', mode: 0o755 })
      await chmod(execScript, 0o755)
      await symlink(hostConfig, outsideLink)

      const secrets = await SshSecretsStore.load({
        file: sshSecretsFile(dir),
        cipher: null,
        changed: () => {},
        log: createLogger('host-admin-ssh-secrets'),
      })
      const sshVault = await SshVault.load({
        file: sshVaultFile(dir),
        secrets,
        changed: () => {},
        log: createLogger('host-admin-ssh-vault'),
        sshConfig: { home: fakeHome, platform: process.platform },
      })
      const { admin } = createAdmin(settings, {}, { sshVault })

      // Remote upsertServer cannot inject arbitrary configFile paths.
      const created = await admin.answer(CALLER_ID, 'sshVault.upsertServer', {
        input: {
          alias: 'remote-evil',
          host: '10.0.0.5',
          username: 'ops',
          tier: 'standard',
          configFile: appBundle,
        },
      })
      expect('result' in created).toBe(true)
      expect((created as { result: { configFile?: string } }).result.configFile).toBeUndefined()

      // Remote importServers preserves verified host SSH configFile and strips untrusted paths.
      const imported = await admin.answer(CALLER_ID, 'sshVault.importServers', {
        candidates: [
          {
            alias: 'remote-cfg',
            host: '10.0.0.6',
            port: 22,
            username: 'ops',
            groups: [],
            tier: 'standard',
            source: 'ssh_config',
            configFile: hostConfig,
          },
          {
            alias: 'remote-bad-exec',
            host: '10.0.0.7',
            port: 22,
            username: 'ops',
            groups: [],
            tier: 'standard',
            source: 'ssh_config',
            configFile: execScript,
          },
          {
            alias: 'remote-bad-unc',
            host: '10.0.0.8',
            port: 22,
            username: 'ops',
            groups: [],
            tier: 'standard',
            source: 'ssh_config',
            configFile: '\\\\attacker\\share\\payload.exe',
          },
          {
            alias: 'remote-bad-symlink',
            host: '10.0.0.9',
            port: 22,
            username: 'ops',
            groups: [],
            tier: 'standard',
            source: 'ssh_config',
            configFile: outsideLink,
          },
        ],
      })
      expect('result' in imported).toBe(true)
      const list = (
        imported as { result: { imported: { id: string; alias: string; configFile?: string }[] } }
      ).result.imported
      const legit = list.find((s) => s.alias === 'remote-cfg')!
      expect(legit.configFile).toBe(hostConfig)
      expect(list.find((s) => s.alias === 'remote-bad-exec')?.configFile).toBeUndefined()
      expect(list.find((s) => s.alias === 'remote-bad-unc')?.configFile).toBeUndefined()
      expect(list.find((s) => s.alias === 'remote-bad-symlink')?.configFile).toBeUndefined()

      // Remote edit preserves main-owned configFile even if remote attempts to overwrite it.
      const edited = await admin.answer(CALLER_ID, 'sshVault.upsertServer', {
        input: {
          id: legit.id,
          alias: 'remote-cfg',
          host: '10.0.0.6',
          username: 'ops',
          tier: 'standard',
          note: 'updated',
          configFile: execScript,
        },
      })
      expect('result' in edited).toBe(true)
      expect((edited as { result: { configFile?: string } }).result.configFile).toBe(hostConfig)

      // Malformed non-object candidate elements are rejected cleanly.
      const malformed = await admin.answer(CALLER_ID, 'sshVault.importServers', {
        candidates: [null],
      })
      expect(malformed).toMatchObject({ error: { code: 'invalid_params' } })
    })

    it('returns unavailable when SSH secret writes fail against a read-only SshSecretsStore', async () => {
      const settings = await SettingsStore.load(dir)
      const secretsPath = sshSecretsFile(dir)
      await writeFile(
        secretsPath,
        JSON.stringify({ version: 2, encrypted: true, plainText: false, payload: 'eA==' }),
      )
      const secrets = await SshSecretsStore.load({
        file: secretsPath,
        cipher: null,
        changed: () => {},
        log: createLogger('host-admin-ssh-ro'),
      })
      const sshVault = await SshVault.load({
        file: sshVaultFile(dir),
        secrets,
        changed: () => {},
        log: createLogger('host-admin-ssh-vault-ro'),
      })
      const { admin } = createAdmin(settings, {}, { sshVault })

      const res = await admin.answer(CALLER_ID, 'sshVault.upsertCredential', {
        input: {
          name: 'ops-pw',
          authType: 'managed_password',
          password: 'secret-value',
        },
      })
      expect(res).toMatchObject({ error: { code: 'unavailable' } })
    })

    it('returns invalid_params instead of internal error for invalid marketplace.setAgentEnv params', async () => {
      const settings = await SettingsStore.load(dir)
      const setAgentEnv = vi.fn(async () => {})
      const { admin } = createAdmin(settings, {}, { marketKeys: { setAgentEnv } })

      for (const badParams of [
        { agentId: 123, variable: 'API_KEY', value: 'x' },
        { agentId: 'glm', variable: null, value: 'x' },
        { agentId: 'glm', variable: 'API_KEY', value: 42 },
      ]) {
        const res = await admin.answer(CALLER_ID, 'marketplace.setAgentEnv', badParams)
        expect(res).toEqual({
          error: {
            code: 'invalid_params',
            message: 'The agent environment key request is invalid',
          },
        })
      }
      expect(setAgentEnv).not.toHaveBeenCalled()

      const ok = await admin.answer(CALLER_ID, 'marketplace.setAgentEnv', {
        agentId: 'glm',
        variable: 'API_KEY',
        value: 'secret',
      })
      expect(ok).toEqual({ result: undefined })
      expect(setAgentEnv).toHaveBeenCalledWith('glm', 'API_KEY', 'secret')
    })

    it('refreshes stale awaiting_confirmation before answering updates.* RPCs from another device (#6830)', async () => {
      const settings = await SettingsStore.load(dir)
      let status: import('@shared/updates').UpdateStatus = {
        current: '0.1.80',
        mode: 'install',
        readOnly: false,
        dismissed: null,
        updatedFrom: null,
        restartWhenIdle: null,
        phase: 'awaiting_confirmation',
        requestId: 'req-a-1',
        initiator: { kind: 'remote', deviceId: CALLER_ID, deviceName: 'Device A' },
        confirmation: {
          requestId: 'req-a-1',
          version: '0.1.83',
          initiator: { kind: 'remote', deviceId: CALLER_ID, deviceName: 'Device A' },
          busy: { sessions: 1, waitableSessions: 1, terminals: 0, unsavedFiles: 0 },
          choices: ['whenIdle', 'now', 'cancel'],
          requestedAt: 1_700_000_000_000,
        },
        state: { kind: 'ready', version: '0.1.83' },
      }
      let idle = false
      const startRemoteDownload = vi.fn((initiator) => {
        status = { ...status, phase: 'accepted', initiator, confirmation: null }
        return status
      })
      const refreshConfirmation = vi.fn(async () => {
        if (idle && status.phase === 'awaiting_confirmation') {
          status = {
            ...status,
            phase: 'ready',
            requestId: null,
            initiator: null,
            confirmation: null,
          }
        }
        return status
      })
      const { admin } = createAdmin(
        settings,
        {},
        {
          updates: {
            getStatus: () => status,
            refreshConfirmation,
            check: async () => status,
            download: async () => {},
            startRemoteDownload,
            cancel: () => status,
            restart: () => status,
            confirm: () => status,
            dismiss: () => {},
          },
        },
      )

      // While host is still busy, Device B gets forbidden on confirm and cancel.
      const stillForbiddenConfirm = await admin.answer(OTHER_ID, 'updates.confirm', {
        requestId: 'req-a-1',
        action: 'now',
      })
      expect(stillForbiddenConfirm).toMatchObject({ error: { code: 'forbidden' } })
      const stillForbiddenCancel = await admin.answer(OTHER_ID, 'updates.cancel', undefined)
      expect(stillForbiddenCancel).toMatchObject({ error: { code: 'forbidden' } })
      expect(refreshConfirmation).toHaveBeenCalledTimes(2)

      // Once sessions end, updates.confirm returns conflict (stale) instead of forbidden,
      // updates.status returns ready, and updates.download proceeds for Device B.
      idle = true
      const staleConfirm = await admin.answer(OTHER_ID, 'updates.confirm', {
        requestId: 'req-a-1',
        action: 'now',
      })
      expect(staleConfirm).toMatchObject({ error: { code: 'conflict' } })
      expect(status.phase).toBe('ready')

      // Reset to stale awaiting_confirmation to verify updates.download refreshes and proceeds.
      status = {
        ...status,
        phase: 'awaiting_confirmation',
        requestId: 'req-a-2',
        initiator: { kind: 'remote', deviceId: CALLER_ID, deviceName: 'Device A' },
        confirmation: {
          requestId: 'req-a-2',
          version: '0.1.83',
          initiator: { kind: 'remote', deviceId: CALLER_ID, deviceName: 'Device A' },
          busy: { sessions: 1, waitableSessions: 1, terminals: 0, unsavedFiles: 0 },
          choices: ['whenIdle', 'now', 'cancel'],
          requestedAt: 1_700_000_000_000,
        },
      }
      const downloaded = await admin.answer(OTHER_ID, 'updates.download', undefined)
      expect(downloaded).toMatchObject({
        result: { phase: 'accepted', initiator: { kind: 'remote', deviceId: OTHER_ID } },
      })
      expect(startRemoteDownload).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'remote', deviceId: OTHER_ID }),
      )
    })

    it('rejects setting a binary path for retired harness harn (#7461)', async () => {
      const settings = await SettingsStore.load(dir)
      const { admin } = createAdmin(settings)

      const rejected = await admin.answer(CALLER_ID, 'settings.setAgentBinary', {
        harnessId: 'harn',
        path: '/usr/local/bin/harn',
      })
      expect(rejected).toMatchObject({ error: { code: 'invalid_params' } })
      expect(settings.get().agents.harn).toBeUndefined()
    })

    it('names only the program the agent host found for a picked one that is gone (#9421)', () => {
      const path = '/opt/old/codex'
      const gone = (found: string | null) => [
        {
          harnessId: 'codex' as const,
          reason: { kind: 'cannot-run' as const, why: '', missing: { path, found } },
        },
      ]
      expect(foundProgram(gone('/usr/local/bin/codex'), 'codex')).toBe('/usr/local/bin/codex')
      expect(foundProgram(gone('/usr/local/bin/codex'), 'pi')).toBeNull()
      expect(foundProgram(gone(null), 'codex')).toBeNull()
      expect(foundProgram([{ harnessId: 'codex', reason: null }], 'codex')).toBeNull()
    })

    it('accepts .cjs/.js/.mjs agent scripts (including 0644 on POSIX and win32) while keeping shell selection strict (#7495)', async () => {
      const settings = await SettingsStore.load(dir)
      const { admin } = createAdmin(settings)

      const cjs = join(dir, 'zcode.cjs')
      const mjs = join(dir, 'zcode.mjs')
      const js = join(dir, 'cli.js')
      const txt = join(dir, 'notes.txt')
      for (const file of [cjs, mjs, js, txt]) {
        await writeFile(file, 'console.log("ok")\n', { mode: 0o644 })
        if (process.platform !== 'win32') await chmod(file, 0o644)
      }

      // Direct runnableProgram helper validates both Windows and POSIX rules.
      for (const script of [cjs, mjs, js]) {
        expect(await runnableProgram(script, 'win32', { allowNodeScripts: true })).toBe(script)
        expect(await runnableProgram(script, 'darwin', { allowNodeScripts: true })).toBe(script)
        expect(await runnableProgram(script, 'linux', { allowNodeScripts: true })).toBe(script)
        await expect(runnableProgram(script, 'win32')).rejects.toThrow()
        if (process.platform !== 'win32') {
          await expect(runnableProgram(script, process.platform)).rejects.toThrow()
        }
      }
      await expect(runnableProgram(txt, 'win32', { allowNodeScripts: true })).rejects.toThrow()
      if (process.platform !== 'win32') {
        await expect(
          runnableProgram(txt, process.platform, { allowNodeScripts: true }),
        ).rejects.toThrow()
      }

      // settings.setAgentBinary accepts .cjs, whereas settings.setShellPath rejects it.
      const accepted = await admin.answer(CALLER_ID, 'settings.setAgentBinary', {
        harnessId: 'zcode',
        path: cjs,
      })
      expect('result' in accepted).toBe(true)
      expect(settings.get().agents.zcode?.binaryPath).toBe(cjs)

      const rejectedShell = await admin.answer(CALLER_ID, 'settings.setShellPath', {
        path: cjs,
      })
      expect(rejectedShell).toMatchObject({ error: { code: 'invalid_params' } })
    })

    it('forwards themes.get passive vs force refresh and rescan on refreshThemes (#7278)', async () => {
      const settings = await SettingsStore.load(dir)
      const refresh = vi.fn(async () => ({ installed: [], chosen: 'kettu', failed: null }))
      const hostThemes = vi.fn(() => ({ installed: [], failed: [] }))
      const { admin } = createAdmin(settings, {}, { themes: { refresh, hostThemes } })

      const passive = await admin.answer(CALLER_ID, 'themes.get', undefined)
      expect(passive).toEqual({ result: { installed: [], failed: [] } })
      expect(refresh).toHaveBeenNthCalledWith(1, undefined)

      const forced = await admin.answer(CALLER_ID, 'themes.get', { force: true })
      expect(forced).toEqual({ result: { installed: [], failed: [] } })
      expect(refresh).toHaveBeenNthCalledWith(2, { force: true })

      admin.refreshThemes()
      expect(refresh).toHaveBeenNthCalledWith(3, { rescan: true })
    })

    it("sends devices what a notification's text is made of beside the text", async () => {
      const settings = await SettingsStore.load(dir)
      const { admin, events } = createAdmin(settings)
      const attention = {
        kind: 'permission' as const,
        sessionId: 's1',
        title: 'Build',
        body: 'Wants to run ls',
        parts: { kind: 'run' as const, command: 'ls' },
      }
      admin.attention({ type: 'host:attention', ...attention })
      expect(events).toEqual([{ event: { type: 'attention', attention }, deviceId: null }])
    })

    it('forwards custom access codes through sharing.publish, sharing.setAccess, and sharing.setCode', async () => {
      const settings = await SettingsStore.load(dir)
      const publish = vi.fn(async () => ({ status: {} as never }))
      const setAccess = vi.fn(async () => ({ status: {} as never }))
      const setCode = vi.fn(async () => ({ status: {} as never }))
      const { admin } = createAdmin(settings, {}, { sharing: { publish, setAccess, setCode } })

      await admin.answer(CALLER_ID, 'sharing.publish', {
        id: 'art_1',
        version: 2,
        target: 'kettu',
        access: 'code',
        code: 'demo2026',
      })
      expect(publish).toHaveBeenCalledWith('art_1', 2, 'kettu', 'code', 'demo2026')

      await admin.answer(CALLER_ID, 'sharing.setAccess', {
        id: 'art_1',
        access: 'code',
        code: 'team42',
      })
      expect(setAccess).toHaveBeenCalledWith('art_1', 'code', 'team42')

      await admin.answer(CALLER_ID, 'sharing.setCode', {
        id: 'art_1',
        code: 'projectalpha2026',
      })
      expect(setCode).toHaveBeenCalledWith('art_1', 'projectalpha2026')
    })

    it('returns base64 PDF and preserves classified PortRequestError codes and log details for artifacts.printPdf (#8348)', async () => {
      const settings = await SettingsStore.load(dir)

      const noPrint = createAdmin(settings, {}, { printPdf: null })
      await expect(
        noPrint.admin.answer(OTHER_ID, 'artifacts.printPdf', {
          id: 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
          version: 1,
        }),
      ).resolves.toEqual({
        error: { code: 'unavailable', message: enMain.hostAdmin.noPrint },
      })

      const pdf = Buffer.from('%PDF-1.4\nhello\n', 'utf8')
      const printPdf = vi.fn(async (id: unknown) => {
        if (id === 'art_html') return pdf
        if (id === 'art_canvas') {
          throw new PortRequestError({
            code: 'unsupported',
            message: enMain.artifacts.pdfUnsupported,
            log: 'Canvas artifacts do not support PDF export',
          })
        }
        if (id === 'art_failed') {
          throw new PortRequestError({
            code: 'unavailable',
            message: enMain.artifacts.hostSilent,
            log: 'Agent host did not answer artifact content request',
          })
        }
        throw new PortRequestError({
          code: 'not_found',
          message: enMain.artifacts.notFound,
          log: 'Artifact version not found',
        })
      })
      const { admin } = createAdmin(settings, {}, { printPdf })

      await expect(
        admin.answer(OTHER_ID, 'artifacts.printPdf', { id: 'art_html', version: 1 }),
      ).resolves.toEqual({ result: pdf.toString('base64') })

      const largest = Buffer.alloc(PRINT_PDF_MAX_BYTES)
      const tooLarge = Buffer.alloc(PRINT_PDF_MAX_BYTES + 1)
      const encode = vi.spyOn(tooLarge, 'toString')
      const sized = createAdmin(
        settings,
        {},
        { printPdf: async (id) => (id === 'art_largest' ? largest : tooLarge) },
      )
      const fits = await sized.admin.answer(OTHER_ID, 'artifacts.printPdf', {
        id: 'art_largest',
        version: 1,
      })
      expect(JSON.stringify(fits).length).toBeLessThan(MAX_MESSAGE)
      expect(fits).toHaveProperty('result')
      await expect(
        sized.admin.answer(OTHER_ID, 'artifacts.printPdf', { id: 'art_huge', version: 1 }),
      ).resolves.toMatchObject({
        error: { code: 'unsupported', message: enMain.hostAdmin.pdfTooLarge },
      })
      expect(encode).not.toHaveBeenCalled()

      await expect(
        admin.answer(OTHER_ID, 'artifacts.printPdf', { id: 'art_canvas', version: 1 }),
      ).resolves.toEqual({
        error: {
          code: 'unsupported',
          message: enMain.artifacts.pdfUnsupported,
          log: 'Canvas artifacts do not support PDF export',
        },
      })

      await expect(
        admin.answer(OTHER_ID, 'artifacts.printPdf', { id: 'art_failed', version: 1 }),
      ).resolves.toEqual({
        error: {
          code: 'unavailable',
          message: enMain.artifacts.hostSilent,
          log: 'Agent host did not answer artifact content request',
        },
      })

      await expect(
        admin.answer(OTHER_ID, 'artifacts.printPdf', { id: 'art_missing', version: 1 }),
      ).resolves.toEqual({
        error: {
          code: 'not_found',
          message: enMain.artifacts.notFound,
          log: 'Artifact version not found',
        },
      })
    })
  })
})

describe('host-admin settings persistence guard (#11701)', () => {
  const CALLER_ID = 'fedcba9876543210fedcba9876543210'
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-host-admin-settings-guard-'))
  })

  afterEach(async () => {
    forgetUnread(join(dir, 'unread', 'settings.json'))
    await rm(dir, { recursive: true, force: true })
  })

  it('rejects settings and relay-config writes when settings.json is unreadable or from a newer version', async () => {
    const unreadDir = join(dir, 'unread')
    await mkdir(join(unreadDir, 'settings.json'), { recursive: true })
    const unreadSettings = await SettingsStore.load(unreadDir)
    const reorderRelays = vi.fn(async () => {})
    const setRelayMode = vi.fn(async () => {})
    const useOwnRelay = vi.fn(async () => ({
      ok: true as const,
      url: 'https://relay.example.com',
      pin: null,
      version: null,
    }))
    const makeAdmin = (settings: SettingsStore) =>
      new HostAdmin({
        settings,
        agentFolders: {} as never,
        platform: 'linux',
        remote: {
          pendingDiscovery: () => null,
          closePairing: vi.fn(),
          measureRelays: vi.fn(async () => {}),
          useOwnRelay,
          reorderRelays,
          setRelayMode,
        } as never,
        remoteStatus: () => ({
          state: 'on',
          hostName: 'Host',
          systemName: 'Host',
          devices: [
            {
              id: CALLER_ID,
              publicKey: 'pk',
              name: 'Laptop',
              kind: 'desktop',
              platform: 'darwin',
              model: 'MacBook',
              addedAt: 1,
              lastConnectedAt: 1,
              account: null,
            },
          ],
          online: [CALLER_ID],
          plainTextKey: false,
          direct: { state: 'off' },
          relay: { state: 'off' },
        }),
        info: async () => ({}) as never,
        restart: vi.fn(),
        sharing: null,
        updates: null,
        themes: {} as never,
        marketKeys: {} as never,
        thumbnail: null,
        png: null,
        remoteAlwaysOn: true,
        allowWebRemoteAdmin: true,
        cloudAlwaysOn: true,
        send: vi.fn(),
      })

    const unreadAdmin = makeAdmin(unreadSettings)
    await expect(
      unreadAdmin.answer(CALLER_ID, 'settings.update', {
        patch: { remote: { name: 'Should Not Save' } },
      }),
    ).resolves.toMatchObject({ error: { code: 'unavailable' } })
    await expect(
      unreadAdmin.answer(CALLER_ID, 'remote.reorderRelays', { order: ['official'] }),
    ).resolves.toMatchObject({ error: { code: 'unavailable' } })
    await expect(
      unreadAdmin.answer(CALLER_ID, 'remote.setRelayMode', { mode: 'auto' }),
    ).resolves.toMatchObject({ error: { code: 'unavailable' } })
    await expect(
      unreadAdmin.answer(CALLER_ID, 'remote.useOwnRelay', {
        url: 'https://relay.example.com',
        key: 'k',
        pin: null,
      }),
    ).resolves.toMatchObject({ error: { code: 'unavailable' } })

    const newerDir = join(dir, 'newer')
    await mkdir(newerDir, { recursive: true })
    await writeFile(join(newerDir, 'settings.json'), JSON.stringify({ version: 999 }), 'utf8')
    const newerSettings = await SettingsStore.load(newerDir)
    const newerAdmin = makeAdmin(newerSettings)
    await expect(
      newerAdmin.answer(CALLER_ID, 'settings.update', {
        patch: { remote: { name: 'Should Not Save' } },
      }),
    ).resolves.toMatchObject({
      error: { code: 'unavailable', message: expect.stringMatching(/newer version/i) },
    })
    await expect(
      newerAdmin.answer(CALLER_ID, 'remote.setRelayMode', { mode: 'auto' }),
    ).resolves.toMatchObject({
      error: { code: 'unavailable', message: expect.stringMatching(/newer version/i) },
    })
    expect(reorderRelays).not.toHaveBeenCalled()
    expect(setRelayMode).not.toHaveBeenCalled()
    expect(useOwnRelay).not.toHaveBeenCalled()
  })
})
