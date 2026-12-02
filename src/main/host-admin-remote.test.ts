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

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kettu-host-admin-remote-'))
  setLocale('en')
})

afterEach(async () => {
  setLocale('en')
  await rm(dir, { recursive: true, force: true })
})

function createAdmin(settings: SettingsStore, remoteOverrides: Partial<AdminRemote> = {}) {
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
    ],
    online: [CALLER_ID, OTHER_ID],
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

  it('does not broadcast discovery approval requests to paired devices', async () => {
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
          name: 'Laptop',
          kind: 'desktop',
          platform: 'macOS',
          model: 'MacBook Pro',
          known: false,
        },
      },
    }
    const { admin, events, status } = createAdmin(settings, {
      pendingDiscovery: () => pending,
    })

    admin.discoveryChanged(pending)
    expect(events).toHaveLength(0)

    admin.remoteChanged(status)
    expect(events).toHaveLength(1)
    expect(events[0]?.event.type).toBe('remote.changed')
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

  it('keeps en and zh-CN main.json hostAdmin keys synchronized', () => {
    expect(Object.keys(zhMain.hostAdmin).sort()).toEqual(Object.keys(enMain.hostAdmin).sort())
  })
})
