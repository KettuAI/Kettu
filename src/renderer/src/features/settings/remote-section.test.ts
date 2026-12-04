import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import type { HostInfo, HostSettingsPart } from '@shared/remote/host-admin'
import { hostSettingsPart } from '@shared/remote/host-admin'
import type { PairedDevice } from '@shared/remote/device'
import type { RemoteStatus } from '@shared/remote/status'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'

const hostRequests = vi.hoisted(() => vi.fn())
const localUpdate = vi.hoisted(() => vi.fn())

const WEB_DEVICE_ID = '0123456789abcdef0123456789abcdef'
const OTHER_DEVICE_ID = 'fedcba9876543210fedcba9876543210'

const SAMPLE_DEVICES: PairedDevice[] = [
  {
    id: WEB_DEVICE_ID,
    publicKey: 'pk-web',
    name: 'Work Chrome',
    kind: 'web',
    platform: 'macOS',
    model: 'Chrome',
    addedAt: 1_700_000_000_000,
    lastConnectedAt: 1_700_000_100_000,
    account: null,
  },
  {
    id: OTHER_DEVICE_ID,
    publicKey: 'pk-phone',
    name: 'Studio iPhone',
    kind: 'ios',
    platform: 'iOS 26.1',
    model: 'iPhone',
    addedAt: 1_700_000_000_000,
    lastConnectedAt: 1_700_000_100_000,
    account: null,
  },
]

function makeSettings(): SettingsFile {
  const settings = structuredClone(DEFAULT_SETTINGS)
  settings.remote = {
    enabled: true,
    name: 'Studio Mac',
    direct: {
      enabled: true,
      web: false,
      port: 43210,
      addresses: [{ host: 'frp.example.com', port: 43210 }],
    },
    terminal: true,
    relay: true,
    relayRegions: ['gz-1'],
    relayPreference: 'auto',
    autoUpdateSshDaemons: false,
    ownRelayEnabled: true,
    ownRelay: { url: 'https://relay.example.com', pin: null },
    discoverable: true,
    preventSleep: 'ac',
  }
  return settings
}

function makeRemoteStatus(): RemoteStatus {
  return {
    state: 'on',
    hostName: 'Studio Mac',
    systemName: 'Studio Mac',
    devices: SAMPLE_DEVICES,
    online: [WEB_DEVICE_ID],
    plainTextKey: false,
    direct: { state: 'listening', port: 43210, addresses: [{ host: '192.168.1.8', port: 43210 }] },
    relay: {
      state: 'on',
      relays: [
        {
          id: 'main',
          url: 'https://relay.kettu.sh',
          connection: { state: 'connected' },
          rtt: 18,
        },
      ],
      available: [
        {
          id: 'main',
          url: 'https://relay.kettu.sh',
          connection: { state: 'connected' },
          rtt: 18,
        },
        {
          id: 'gz-1',
          url: 'https://gz-1.relay.kettu.sh',
          name: 'Guangzhou',
          connection: { state: 'connected' },
          rtt: 24,
        },
      ],
      own: {
        url: 'https://relay.example.com',
        keyEnd: 'a1b2',
        connection: { state: 'connected' },
        rtt: 30,
        pinned: false,
        version: '0.1.0',
        web: true,
      },
    },
    ownRelayKeyEnd: 'a1b2',
  }
}

function makeHostInfo(overrides: Partial<HostInfo> = {}): HostInfo {
  return {
    name: 'Kettu',
    version: '0.1.35',
    system: 'macOS 15.4',
    userDataPath: '/tmp/remote',
    isPackaged: true,
    sharing: true,
    updates: true,
    remoteSwitch: true,
    remoteReset: true,
    ownRelay: true,
    dualRelay: true,
    relayMeasure: true,
    thumbnails: true,
    computerUse: true,
    ...overrides,
  }
}

function stubWindow(client: 'desktop' | 'web') {
  const storage = new Map<string, string>()
  if (client === 'desktop') {
    storage.set(
      'hosts.known',
      JSON.stringify([
        {
          id: 'remote-mac',
          name: 'Studio Mac',
          platform: 'darwin',
          lastOnlineAt: 1_700_000_000_000,
        },
        {
          id: 'remote-daemon',
          name: 'Build Linux',
          platform: 'linux',
          lastOnlineAt: 1_700_000_000_000,
        },
      ]),
    )
  }
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  })
  vi.stubGlobal('document', {
    addEventListener: () => {},
    removeEventListener: () => {},
    getElementById: () => null,
    documentElement: {
      dataset: {},
      style: { setProperty: () => {}, removeProperty: () => {} },
      setAttribute: () => {},
      removeAttribute: () => {},
    },
  })
  const neverSettle = new Promise(() => {})
  vi.stubGlobal('window', {
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    kettu: {
      platform: 'darwin',
      client,
      systemLocale: 'en',
      hostPlatform: () => 'darwin',
      agents: {
        request: vi.fn(() => neverSettle),
        onEvent: () => () => {},
        onConnection: () => () => {},
      },
      hosts: {
        request: hostRequests,
        onChanged: () => () => {},
        onSession: () => () => {},
        status: vi.fn(() => neverSettle),
      },
      settings: {
        get: vi.fn(async () => makeSettings()),
        update: localUpdate,
        onChanged: () => () => {},
      },
      remote: {
        status: vi.fn(async () => makeRemoteStatus()),
        activity: vi.fn(async () => []),
        onChanged: () => () => {},
        onDiscovery: () => () => {},
        onDeviceJoined: () => () => {},
        pendingDiscovery: vi.fn(async () => null),
        measureRelays: vi.fn(async () => {}),
      },
      marketplace: {
        setKeys: vi.fn(() => neverSettle),
        setAgentEnv: vi.fn(() => neverSettle),
      },
    },
  })
}

describe('Remote access settings UI trust boundary', () => {
  afterAll(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  describe('desktop local vs remote host scopes', () => {
    let i18nMod: typeof import('@renderer/lib/i18n')
    let hostScopeMod: typeof import('@renderer/stores/host-scope')
    let remoteSectionDefMod: typeof import('./remote-section-def')
    let remoteDeviceMod: typeof import('./remote-device')
    let rowsMod: typeof import('./rows')

    beforeAll(async () => {
      vi.resetModules()
      stubWindow('desktop')
      i18nMod = await import('@renderer/lib/i18n')
      hostScopeMod = await import('@renderer/stores/host-scope')
      remoteSectionDefMod = await import('./remote-section-def')
      remoteDeviceMod = await import('./remote-device')
      rowsMod = await import('./rows')
    })

    beforeEach(() => {
      hostRequests.mockReset()
      localUpdate.mockReset()
      void i18nMod.i18n.changeLanguage('en')
    })

    function renderRemoteSection(scope: import('@renderer/stores/host-scope').HostScope): string {
      function Harness() {
        const section = remoteSectionDefMod.useRemoteSection()
        return createElement(rowsMod.SectionBody, { section })
      }
      return renderToStaticMarkup(
        createElement(
          hostScopeMod.HostScopeContext.Provider,
          { value: scope },
          createElement(Harness),
        ),
      )
    }

    function renderDevicePage(
      scope: import('@renderer/stores/host-scope').HostScope,
      deviceId: string,
    ): string {
      return renderToStaticMarkup(
        createElement(
          hostScopeMod.HostScopeContext.Provider,
          { value: scope },
          createElement(remoteDeviceMod.DevicePage, { id: deviceId }),
        ),
      )
    }

    function makeScope(hostId: string | null, info: HostInfo) {
      const scopedSettings = create(() => ({
        settings: makeSettings(),
        loaded: true,
        update: vi.fn(),
      })) as unknown as typeof hostScopeMod.LOCAL_SCOPE.useSettingsStore
      const scopedRemote = create(() => ({ status: makeRemoteStatus() }))
      const scopedInfo = create(() => ({ info }))
      return {
        ...hostScopeMod.LOCAL_SCOPE,
        hostId,
        useSettingsStore: scopedSettings,
        useRemoteStore: scopedRemote,
        useInfoStore: scopedInfo,
      } satisfies import('@renderer/stores/host-scope').HostScope
    }

    it('keeps local desktop Remote access settings fully editable', () => {
      const localScope = makeScope(null, makeHostInfo({ remoteSwitch: true }))
      const html = renderRemoteSection(localScope)

      expect(html).toContain('role="switch"')
      expect(html).toContain('Prevent idle sleep')
      expect(html).toContain('On power')
      expect(html).toContain('Always')
      expect(html).toContain('Add device…')
      expect(html).toContain('Reset…')
      expect(html).toContain('id="remote-direct-port"')
      expect(html).toContain('Add an address of your own')
      expect(html).toContain('Change…')
      expect(html).toContain('Replace…')
      expect(html).not.toContain('can only be changed on')
      // Host-side relay regions are automatic and read-only (no manual checkboxes or radios).
      const regionsRow = html.slice(
        html.indexOf('data-setting-row="relay-regions"'),
        html.indexOf('data-setting-row="own-relay"'),
      )
      expect(regionsRow).toContain('Guangzhou')
      expect(regionsRow).toContain('Show status')
      expect(regionsRow).toContain('For phones or other computers to reach this computer.')
      expect(regionsRow).toContain('data-latency-tier="low"')
      expect(regionsRow).not.toContain('role="checkbox"')
      expect(regionsRow).not.toContain('role="radio"')
      expect(regionsRow).not.toContain('gz-1.relay.kettu.sh')
      expect(regionsRow).toContain('Test speed')

      const deviceHtml = renderDevicePage(localScope, OTHER_DEVICE_ID)
      expect(deviceHtml).toContain('Remove')
      expect(deviceHtml).not.toContain('Other devices can only be removed')
    })

    it('renders read-only remote settings and hides pairing/reset/device-removal controls on a remote desktop host', () => {
      const scope = makeScope('remote-mac', makeHostInfo({ remoteSwitch: true }))
      const html = renderRemoteSection(scope)

      // Host name remains editable and official relay regions stay readable/measurable (read-only).
      expect(html).toContain('value="Studio Mac"')
      expect(html).toContain('Guangzhou')
      expect(html).toContain('For phones or other computers to reach Studio Mac.')
      expect(html).not.toContain('role="checkbox"')
      expect(html).not.toContain('role="radio"')

      // Security-sensitive controls are strictly read-only: no switches, no pairing, no reset, no direct/own-relay editors.
      expect(html).not.toContain('role="switch"')
      expect(html).not.toContain('Add device…')
      expect(html).not.toContain('Reset…')
      expect(html).not.toContain('id="remote-direct-port"')
      expect(html).not.toContain('Add an address of your own')
      expect(html).not.toContain('Change…')
      expect(html).not.toContain('Replace…')
      expect(html).not.toContain('Paste new link…')

      // Read-only values and explanatory copy are visible.
      expect(html).toContain('Prevent idle sleep')
      expect(html).toContain('On power')
      expect(html).not.toContain('role="radiogroup"')
      expect(html).toContain('43210')
      expect(html).toContain('frp.example.com:43210')
      expect(html).toContain('krk_••••a1b2')
      expect(html).toContain(
        'Remote access settings, device pairing, and device management can only be changed on Studio Mac.',
      )
      expect(html).toContain(
        'To add or remove other devices, open Settings › Remote access on Studio Mac.',
      )

      const deviceHtml = renderDevicePage(scope, OTHER_DEVICE_ID)
      expect(deviceHtml).toContain('Other devices can only be removed on Studio Mac.')
      expect(deviceHtml).not.toContain('ui-sg-danger')

      // Chinese localized copy.
      void i18nMod.i18n.changeLanguage('zh-CN')
      const zhHtml = renderRemoteSection(scope)
      expect(zhHtml).toContain('供手机或其他电脑连入 Studio Mac。')
      expect(zhHtml).toContain('远程访问设置、设备配对和设备管理只能在 Studio Mac 上更改。')
      expect(zhHtml).toContain('要添加或移除其他设备，请在 Studio Mac 上打开 设置 › 远程访问。')
      expect(zhHtml).not.toContain('role="switch"')
    })

    it('mentions kettu pair for older daemon remote hosts without remotePair capability', () => {
      const scope = makeScope('remote-daemon', makeHostInfo({ remoteSwitch: false }))
      const html = renderRemoteSection(scope)

      expect(html).toContain('kettu pair')
      expect(html).toContain('Build Linux')
      expect(html).not.toContain('Prevent idle sleep')
      expect(html).not.toContain('Add device…')
      expect(html).not.toContain('Reset…')
      expect(html).not.toContain('role="switch"')

      const deviceHtml = renderDevicePage(scope, OTHER_DEVICE_ID)
      expect(deviceHtml).toContain(
        'Manage or remove other devices on Build Linux using the kettu CLI.',
      )
      expect(deviceHtml).not.toContain('ui-sg-danger')
    })

    it('enables Add device for daemon remote hosts advertising remotePair while keeping other settings read-only', () => {
      const scope = makeScope(
        'remote-daemon',
        makeHostInfo({ remoteSwitch: false, remotePair: true }),
      )
      const html = renderRemoteSection(scope)

      expect(html).toContain('Build Linux')
      expect(html).toContain('Add device…')
      expect(html).toContain('You can add new devices to Build Linux right from here.')
      expect(html).toContain('You can pair new devices to Build Linux here.')
      expect(html).not.toContain('Prevent idle sleep')
      expect(html).not.toContain('Reset…')
      expect(html).not.toContain('role="switch"')

      const deviceHtml = renderDevicePage(scope, OTHER_DEVICE_ID)
      expect(deviceHtml).toContain(
        'Manage or remove other devices on Build Linux using the kettu CLI.',
      )
      expect(deviceHtml).not.toContain('ui-sg-danger')
    })

    it('enforces read-only remote keys in hostScope.useSettingsStore while forwarding writable name and relayRegions', async () => {
      const remoteFile = makeSettings()
      const remotePart: HostSettingsPart = hostSettingsPart(remoteFile)
      hostRequests.mockImplementation(async (_hostId: string, method: string, params: unknown) => {
        if (method === 'settings.get') return remotePart
        if (method === 'settings.update') {
          const patch = (params as { patch: { remote?: { name?: string | null } } }).patch
          return {
            ...remotePart,
            remote: { ...remotePart.remote, ...patch.remote },
          }
        }
        if (method === 'host.info') return makeHostInfo()
        if (method === 'remote.status') return makeRemoteStatus()
        if (method === 'agents.list') return []
        if (method === 'git.tools') {
          return {
            git: { state: 'ready', version: '2.45.0', path: '/usr/bin/git' },
            gh: { state: 'ready', version: '2.50.0', path: '/usr/bin/gh', account: null },
          }
        }
        return null
      })

      const scope = hostScopeMod.hostScope('remote-mac-scope-check')
      await Promise.resolve()
      await Promise.resolve()

      // Writable remote.name update is sent to the remote host.
      await scope.useSettingsStore.getState().update({ remote: { name: 'Renamed Mac' } })
      expect(hostRequests).toHaveBeenCalledWith('remote-mac-scope-check', 'settings.update', {
        patch: { remote: { name: 'Renamed Mac' } },
      })

      // Read-only remote settings reject locally and never leak to local settings.
      for (const patch of [
        { remote: { enabled: false } },
        { remote: { terminal: false } },
        { remote: { direct: { port: 49999 } } },
        { remote: { relay: false } },
        { remote: { ownRelayEnabled: false } },
        { remote: { discoverable: false } },
        { remote: { preventSleep: 'always' as const } },
      ]) {
        await expect(scope.useSettingsStore.getState().update(patch)).rejects.toThrow(/remote\./)
      }
      expect(localUpdate).not.toHaveBeenCalled()
    })
  })

  describe('web client scope', () => {
    let i18nMod: typeof import('@renderer/lib/i18n')
    let hostScopeMod: typeof import('@renderer/stores/host-scope')
    let remoteSectionDefMod: typeof import('./remote-section-def')
    let remoteDeviceMod: typeof import('./remote-device')
    let rowsMod: typeof import('./rows')

    beforeAll(async () => {
      vi.resetModules()
      stubWindow('web')
      vi.doMock('@renderer/stores/web-host', () => ({
        useWebHostStore: create(() => ({
          host: {
            id: 'web-host',
            name: 'Studio Mac',
            platform: 'darwin',
            version: '0.1.35',
            address: { host: '127.0.0.1', port: 43210 },
            connection: { state: 'online', address: { host: '127.0.0.1', port: 43210 } },
            lastOnlineAt: 1_700_000_000_000,
            device: { id: WEB_DEVICE_ID, name: 'Work Chrome' },
          },
          info: makeHostInfo({ remoteSwitch: true }),
          actions: null,
        })),
      }))
      i18nMod = await import('@renderer/lib/i18n')
      hostScopeMod = await import('@renderer/stores/host-scope')
      remoteSectionDefMod = await import('./remote-section-def')
      remoteDeviceMod = await import('./remote-device')
      rowsMod = await import('./rows')
    })

    afterAll(() => {
      vi.doUnmock('@renderer/stores/web-host')
    })

    beforeEach(() => {
      void i18nMod.i18n.changeLanguage('en')
    })

    it('renders read-only remote settings, allows removing this browser, and blocks removing other devices', () => {
      const webScope: import('@renderer/stores/host-scope').HostScope = {
        ...hostScopeMod.LOCAL_SCOPE,
        hostId: null,
        useSettingsStore: create(() => ({
          settings: makeSettings(),
          loaded: true,
          update: vi.fn(),
        })) as unknown as typeof hostScopeMod.LOCAL_SCOPE.useSettingsStore,
        useRemoteStore: create(() => ({ status: makeRemoteStatus() })),
        useInfoStore: create(() => ({ info: makeHostInfo({ remoteSwitch: true }) })),
      }

      function Harness() {
        const section = remoteSectionDefMod.useRemoteSection()
        return createElement(rowsMod.SectionBody, { section })
      }
      const sectionHtml = renderToStaticMarkup(
        createElement(
          hostScopeMod.HostScopeContext.Provider,
          { value: webScope },
          createElement(Harness),
        ),
      )

      expect(sectionHtml).not.toContain('role="switch"')
      expect(sectionHtml).not.toContain('Add device…')
      expect(sectionHtml).not.toContain('Reset…')
      expect(sectionHtml).toContain(
        'Remote access settings, device pairing, and device management can only be changed on Studio Mac.',
      )

      // Self-removal stays available for this browser.
      const ownHtml = renderToStaticMarkup(
        createElement(
          hostScopeMod.HostScopeContext.Provider,
          { value: webScope },
          createElement(remoteDeviceMod.DevicePage, { id: WEB_DEVICE_ID }),
        ),
      )
      expect(ownHtml).toContain('This browser')
      expect(ownHtml).toContain('ui-sg-danger')

      // Removing other paired devices is not offered on web.
      const otherHtml = renderToStaticMarkup(
        createElement(
          hostScopeMod.HostScopeContext.Provider,
          { value: webScope },
          createElement(remoteDeviceMod.DevicePage, { id: OTHER_DEVICE_ID }),
        ),
      )
      expect(otherHtml).toContain('Other devices can only be removed on Studio Mac.')
      expect(otherHtml).not.toContain('ui-sg-danger')
    })
  })

  describe('dual-relay offline-device warning (D3) and automatic region summary (D2)', () => {
    it('warns before disabling either official or own relay when both are enabled and offline devices exist', async () => {
      const { relayDisableWarning, summarizeHostRegions } = await import('./relay-ui-model')

      const devices = [
        { id: 'd1', name: 'iPhone 16 Pro' },
        { id: 'd2', name: 'Work Studio Mac' },
      ]

      // Both relays enabled + 1 offline device: turning off official MUST warn.
      expect(
        relayDisableWarning({
          target: 'official',
          officialEnabled: true,
          ownEnabled: true,
          dualRelay: true,
          devices,
          onlineIds: ['d1'],
        }),
      ).toEqual({
        target: 'official',
        leavesNone: false,
        affectedCount: 1,
        offlineNames: ['Work Studio Mac'],
      })

      // Both relays enabled + 1 offline device: turning off own MUST also warn.
      expect(
        relayDisableWarning({
          target: 'own',
          officialEnabled: true,
          ownEnabled: true,
          dualRelay: true,
          devices,
          onlineIds: ['d1'],
        }),
      ).toEqual({
        target: 'own',
        leavesNone: false,
        affectedCount: 1,
        offlineNames: ['Work Studio Mac'],
      })

      // Both relays enabled + all devices online: no offline-device warning needed.
      expect(
        relayDisableWarning({
          target: 'official',
          officialEnabled: true,
          ownEnabled: true,
          dualRelay: true,
          devices,
          onlineIds: ['d1', 'd2'],
        }),
      ).toBeNull()

      // Only one relay enabled + online device: disabling the last relay warns for all paired devices.
      expect(
        relayDisableWarning({
          target: 'official',
          officialEnabled: true,
          ownEnabled: false,
          dualRelay: true,
          devices,
          onlineIds: ['d1', 'd2'],
        }),
      ).toEqual({
        target: 'official',
        leavesNone: true,
        affectedCount: 2,
        offlineNames: [],
      })

      // No paired devices: never warns.
      expect(
        relayDisableWarning({
          target: 'own',
          officialEnabled: true,
          ownEnabled: true,
          dualRelay: true,
          devices: [],
          onlineIds: [],
        }),
      ).toBeNull()

      // Host automatic region summary keeps main + connected regions and hides standby clutter by default.
      const chips = summarizeHostRegions([
        { id: 'main', url: 'https://relay.kettu.sh', connection: { state: 'connected' }, rtt: 180 },
        {
          id: 'sh-1',
          url: 'https://sh-1.relay.kettu.sh',
          name: 'Shanghai',
          connection: { state: 'connected' },
          rtt: 16,
        },
        {
          id: 'sg-1',
          url: 'https://sg-1.relay.kettu.sh',
          name: 'Singapore',
          connection: { state: 'standby' },
          rtt: 220,
        },
      ])
      expect(chips.map((entry) => entry.id)).toEqual(['main', 'sh-1'])
    })

    it('renders unified relayLatencyTier color tokens in RegionPill for connected and standby regions', async () => {
      const { RegionPill } = await import('./remote-relay')

      const cases = [
        {
          id: 'gz-1',
          url: 'https://gz-1.relay.kettu.sh',
          connection: { state: 'connected' as const },
          rtt: 26,
          tone: 'ok',
          tier: 'low',
          ms: '26 ms',
        },
        {
          id: 'main',
          url: 'https://relay.kettu.sh',
          connection: { state: 'connected' as const },
          rtt: 154,
          tone: 'ok',
          tier: 'medium',
          ms: '154 ms',
        },
        {
          id: 'us-1',
          url: 'https://us-1.relay.kettu.sh',
          connection: { state: 'standby' as const },
          rtt: 312,
          tone: null,
          tier: 'high',
          ms: '312 ms',
        },
      ]

      for (const sample of cases) {
        const html = renderToStaticMarkup(
          createElement(RegionPill, {
            relay: {
              id: sample.id,
              url: sample.url,
              connection: sample.connection,
              rtt: sample.rtt,
            },
          }),
        )
        if (sample.tone) expect(html).toContain(`data-tone="${sample.tone}"`)
        else expect(html).not.toContain('data-tone=')
        expect(html).toContain(
          `<span class="k-num k-relay-node__latency" data-latency-tier="${sample.tier}">${sample.ms}</span>`,
        )
      }

      const unmeasuredHtml = renderToStaticMarkup(
        createElement(RegionPill, {
          relay: {
            id: 'sg-1',
            url: 'https://sg-1.relay.kettu.sh',
            connection: { state: 'standby' },
            rtt: null,
          },
        }),
      )
      expect(unmeasuredHtml).not.toContain('data-latency-tier')
      expect(unmeasuredHtml).not.toContain('k-relay-node__latency')
    })
  })
})
