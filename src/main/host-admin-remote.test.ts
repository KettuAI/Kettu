import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import enMain from '@shared/locales/en/main.json'
import zhMain from '@shared/locales/zh-CN/main.json'
import type { DiscoveryRequestEvent } from '@shared/remote/discovery'
import type { HostAdminEvent, HostSettingsPart } from '@shared/remote/host-admin'
import type { RemoteStatus } from '@shared/remote/status'
import { HostAdmin, type AdminRemote } from './host-admin'
import { setLocale } from './i18n'
import { SettingsStore } from './settings'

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
  options: { remotePair?: boolean } = {},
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
    sharing: null,
    updates: null,
    themes: {} as never,
    marketKeys: {} as never,
    thumbnail: null,
    png: null,
    remotePair: options.remotePair,
    send: (event, deviceId) => {
      events.push({ event, deviceId })
    },
  })
  return { admin, remote, events, status }
}

describe('HostAdmin remote trust boundary', () => {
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
    expect(remote.answerDiscovery).toHaveBeenCalledWith(7, true, 'My iPhone', 'Workstation')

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
    expect(remote.answerDiscovery).toHaveBeenCalledWith(7, true, 'Home MacBook', 'Phone')

    // Rejecting requires no non-empty name and forwards the approver name.
    expect(
      await admin.answer(ANDROID_ID, 'remote.answerDiscovery', {
        requestId: 7,
        add: false,
        name: '',
      }),
    ).toEqual({ result: null })
    expect(remote.answerDiscovery).toHaveBeenCalledWith(7, false, '', 'Pixel')

    // Returns 'gone' when the request was already answered elsewhere.
    vi.mocked(remote.answerDiscovery).mockResolvedValueOnce(false)
    expect(
      await admin.answer(HARMONY_ID, 'remote.answerDiscovery', {
        requestId: 7,
        add: true,
        name: 'Phone',
      }),
    ).toEqual({ result: 'gone' })
    expect(remote.answerDiscovery).toHaveBeenCalledWith(7, true, 'Phone', 'Mate')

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
      online: [CALLER_ID, OTHER_ID, ANDROID_ID, HARMONY_ID, DESKTOP_ID, DESKTOP_TWO_ID, DAEMON_ID],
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
      }),
    ).toEqual({ result: null })
    expect(remote.answerPairing).toHaveBeenCalledWith(42, true, 'Owner iPhone')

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
      'result' in regionsUpdated && (regionsUpdated.result as HostSettingsPart).remote.relayRegions,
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

  it('exposes appearance.effortControl via settings.get/update/changed while rejecting client-only appearance keys', async () => {
    const settings = await SettingsStore.load(dir)
    const { admin, events } = createAdmin(settings)
    settings.onChange((next) => admin.settingsChanged(next))

    const initial = await admin.answer(CALLER_ID, 'settings.get', undefined)
    expect('result' in initial && (initial.result as HostSettingsPart).appearance).toEqual({
      effortControl: 'segments',
    })

    const updated = await admin.answer(CALLER_ID, 'settings.update', {
      patch: { appearance: { effortControl: 'dial' } },
    })
    expect('result' in updated && (updated.result as HostSettingsPart).appearance).toEqual({
      effortControl: 'dial',
    })
    expect(settings.get().appearance.effortControl).toBe('dial')
    expect(events).toHaveLength(1)
    expect(events[0]?.event).toMatchObject({
      type: 'settings.changed',
      settings: { appearance: { effortControl: 'dial' } },
    })

    // 桌面主机侧本地切回分段时，也会实时广播 settings.changed 给已连接的 Web 客户端
    events.length = 0
    settings.update({ appearance: { effortControl: 'segments' } })
    expect(events).toHaveLength(1)
    expect(events[0]?.event).toMatchObject({
      type: 'settings.changed',
      settings: { appearance: { effortControl: 'segments' } },
    })

    // 其余客户端专属 appearance 字段不允许经主机通道写入
    for (const patch of [
      { appearance: { theme: 'dark' } },
      { appearance: { effortControl: 'dial', theme: 'dark' } },
    ]) {
      const rejected = await admin.answer(CALLER_ID, 'settings.update', { patch })
      expect(rejected).toMatchObject({ error: { code: 'invalid_params' } })
    }
    expect(settings.get().appearance.effortControl).toBe('segments')
    expect(settings.get().appearance.theme).toBe('system')
  })

  it('keeps en and zh-CN main.json hostAdmin keys synchronized', () => {
    expect(Object.keys(zhMain.hostAdmin).sort()).toEqual(Object.keys(enMain.hostAdmin).sort())
  })
})
