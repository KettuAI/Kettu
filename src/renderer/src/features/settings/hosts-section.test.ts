import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TFunction } from 'i18next'
import enSettings from '@shared/locales/en/settings.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'
import type { HostsStatus, HostStatus } from '@shared/remote/hosts'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import { CATALOG } from '@shared/settings-catalog'

const mockSettingsState = vi.hoisted(() => ({
  settings: {
    remote: { name: null as string | null },
    cloud: { enabled: true },
  } as SettingsFile,
}))

const mockRemoteState = vi.hoisted(() => ({
  status: null as { hostName: string; systemName: string } | null,
}))

vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>()
  return {
    ...actual,
    create:
      <T>() =>
      (initializer: Parameters<ReturnType<typeof actual.create<T>>>[0]) => {
        const store = actual.create<T>()(initializer)
        const hook = <U = T>(selector: (state: T) => U = (s) => s as unknown as U): U =>
          selector(store.getState())
        return Object.assign(hook, store)
      },
  }
})

vi.mock('@renderer/lib/platform', () => ({
  hasBand: false,
  isMac: false,
  isRelayPage: false,
  isWeb: false,
  platform: 'win32',
}))

vi.mock('@renderer/lib/i18n', () => ({
  currentLocale: () => 'en',
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => translate(key, params),
    i18n: { language: 'en' },
  }),
  Trans: ({ i18nKey, values }: { i18nKey: string; values?: Record<string, unknown> }) =>
    createElement('span', null, translate(i18nKey, values)),
}))

vi.mock('@renderer/stores/settings', () => ({
  useSettingsStore: Object.assign(
    <T>(selector: (state: typeof mockSettingsState) => T): T => selector(mockSettingsState),
    {
      getState: () => mockSettingsState,
    },
  ),
}))

vi.mock('@renderer/stores/remote', () => ({
  useRemoteStore: Object.assign(
    <T>(selector: (state: typeof mockRemoteState) => T): T => selector(mockRemoteState),
    {
      getState: () => mockRemoteState,
    },
  ),
}))

vi.mock('@renderer/stores/host-load', () => ({
  useLoadWatch: () => undefined,
  useLiveLoad: () => null,
  useLoadUnsupported: () => false,
}))

vi.mock('@renderer/stores/view', () => ({
  THIS_COMPUTER: '__local__',
  openSettings: vi.fn(),
  openSettingsItem: vi.fn(),
  useViewStore: Object.assign(
    <T>(selector: (state: { hostFilter: string | null; hostOrder: string[] }) => T): T =>
      selector({ hostFilter: null, hostOrder: [] }),
    {
      getState: () => ({ hostFilter: null, hostOrder: [] }),
      subscribe: vi.fn(() => () => {}),
    },
  ),
}))

vi.mock('@renderer/stores/terminals', () => ({
  reattachTerminals: vi.fn(),
}))

import { Dialog } from '@renderer/components/ui/dialog'
import { Added } from './host-added'
import { HostPage } from './host-page'
import { HostPicker } from './host-picker'
import {
  AutoUpdateSshDaemonsSwitch,
  ConnectPhoneButton,
  HostRow,
  SelfRow,
} from './hosts-section'
import { useFleetUpdatesStore } from '@renderer/stores/fleet-updates'
import {
  configuredRelay,
  hostHasDualRelay,
  hostRouteBadge,
  hostRowLine,
  isOlderHostVersion,
  mainRelayOrigin,
  nextHostDisplayName,
} from './host-text'
import {
  localHostLabel,
  nextLocalHostName,
  otherHosts,
  useHostsStore,
} from '@renderer/stores/hosts'
import { useHostLabel } from '@renderer/features/sidebar/host-label'
import { useHostInfo } from '@renderer/features/session/composer/host-info'
import { useHostName } from '@renderer/stores/window-host'

function lookup(catalog: Record<string, unknown>, key: string): string {
  const clean = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key
  const found = clean.split('.').reduce<unknown>((cur, part) => {
    if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
      return (cur as Record<string, unknown>)[part]
    }
    return undefined
  }, catalog)
  return typeof found === 'string' ? found : key
}

function translate(key: string, params?: Record<string, unknown>): string {
  const fallbacks: Record<string, string> = {
    'hosts.thisComputer': 'This computer',
    'hosts.unknown': 'Unknown computer',
    'place.thisComputer': 'This computer',
    'place.unknownHost': 'Unknown computer',
    'windowHost.thisComputer': 'This computer',
    'windowHost.thisMac': 'This Mac',
    'windowHost.unknown': 'Unknown computer',
  }
  const raw = lookup(enSettings as Record<string, unknown>, key)
  const template = raw === key ? (fallbacks[key] ?? key) : raw
  if (!params) return template
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
    params[name] !== undefined ? String(params[name]) : `{{${name}}}`,
  )
}

const tSettings = ((key: string, params?: Record<string, unknown>) =>
  translate(key, params)) as unknown as TFunction<'settings'>

function makeHost(overrides: Partial<HostStatus> = {}): HostStatus {
  return {
    id: '0123456789abcdef0123456789abcdef',
    publicKey: 'AAAA',
    name: 'SuGerady',
    platform: 'linux',
    version: '0.1.34',
    addresses: [],
    deviceName: 'Windows',
    addedAt: 1_700_000_000_000,
    lastOnlineAt: 1_700_000_100_000,
    removed: false,
    ssh: { target: 'wsl-local', port: 41234 },
    connection: { state: 'online', address: { host: '127.0.0.1', port: 41234 } },
    ...overrides,
  }
}

function makeStatus(overrides: Partial<HostsStatus> = {}): HostsStatus {
  return {
    self: {
      name: 'SuGerady',
      systemName: 'SuGerady',
      platform: 'win32',
      version: '0.1.40',
      model: '',
    },
    hosts: [makeHost()],
    plainTextKey: false,
    keyFailed: false,
    ...overrides,
  }
}

beforeEach(() => {
  mockSettingsState.settings = structuredClone(DEFAULT_SETTINGS)
  mockRemoteState.status = null
  useHostsStore.setState({
    status: makeStatus(),
    kept: [],
    discovered: null,
    connecting: null,
    sshUpdates: {},
  })
})

describe('host name normalization and local/remote consistency', () => {
  it('computes next local host name cleanly and clears back to null when blank or matching systemName', () => {
    expect(nextLocalHostName(null, 'SuGerady', '  Windows PC  ')).toEqual({
      changed: true,
      value: 'Windows PC',
    })
    expect(nextLocalHostName('Windows PC', 'SuGerady', '   ')).toEqual({
      changed: true,
      value: null,
    })
    expect(nextLocalHostName('Windows PC', 'SuGerady', 'SuGerady')).toEqual({
      changed: true,
      value: null,
    })
    expect(nextLocalHostName('Windows PC', 'SuGerady', 'Windows PC')).toEqual({
      changed: false,
      value: 'Windows PC',
    })
  })

  it('computes next remote host display name and clears back to null when blank or matching hostname', () => {
    expect(nextHostDisplayName(undefined, 'SuGerady', '  WSL Ubuntu  ')).toEqual({
      changed: true,
      value: 'WSL Ubuntu',
    })
    expect(nextHostDisplayName('WSL Ubuntu', 'SuGerady', '   ')).toEqual({
      changed: true,
      value: null,
    })
    expect(nextHostDisplayName('WSL Ubuntu', 'SuGerady', 'SuGerady')).toEqual({
      changed: true,
      value: null,
    })
    expect(nextHostDisplayName('WSL Ubuntu', 'SuGerady', 'WSL Ubuntu')).toEqual({
      changed: false,
      value: 'WSL Ubuntu',
    })
  })

  it('reflects custom local and remote names across store, sidebar headers, and host selectors', () => {
    const wsl = makeHost({ displayName: 'WSL Ubuntu' })
    mockSettingsState.settings.remote.name = 'Windows PC'
    useHostsStore.setState({
      status: makeStatus({
        self: {
          name: 'Windows PC',
          systemName: 'SuGerady',
          platform: 'win32',
          version: '0.1.40',
          model: '',
        },
        hosts: [wsl],
      }),
    })

    // Store exposes effective displayName as name and preserves original hostname.
    const listed = otherHosts(useHostsStore.getState())
    expect(listed).toHaveLength(1)
    expect(listed[0]?.name).toBe('WSL Ubuntu')
    expect(listed[0]?.hostName).toBe('SuGerady')
    expect(listed[0]?.version).toBe('0.1.34')

    // Sidebar label hook, composer host info hook, and window-host name hook all stay consistent.
    const Probe = () => {
      const localSidebar = useHostLabel(null)
      const remoteSidebar = useHostLabel(wsl.id)
      const localInfo = useHostInfo(null)
      const remoteInfo = useHostInfo(wsl.id)
      const hostName = useHostName()
      return createElement(
        'div',
        null,
        `sidebar:${localSidebar}|${remoteSidebar};info:${localInfo.name}|${remoteInfo.name};window:${hostName(null)}|${hostName(wsl.id)}`,
      )
    }
    const html = renderToStaticMarkup(createElement(Probe))
    expect(html).toContain('sidebar:Windows PC|WSL Ubuntu')
    expect(html).toContain('info:Windows PC|WSL Ubuntu')
    expect(html).toContain('window:Windows PC|WSL Ubuntu')

    // HostPicker shows custom local name on the trigger button.
    const pickerHtml = renderToStaticMarkup(createElement(HostPicker, { hostId: null }))
    expect(pickerHtml).toContain('Windows PC')

    // Clearing local custom name falls back cleanly to the default label for selectors and hostname for self.
    expect(
      localHostLabel(null, { name: 'SuGerady', systemName: 'SuGerady' }, 'This computer'),
    ).toBe('This computer')

    // Clearing both local and remote custom names restores fallback names across all hooks.
    mockSettingsState.settings.remote.name = null
    const clearedWsl = makeHost({ displayName: undefined })
    useHostsStore.setState({
      status: makeStatus({
        self: {
          name: 'SuGerady',
          systemName: 'SuGerady',
          platform: 'win32',
          version: '0.1.40',
          model: '',
        },
        hosts: [clearedWsl],
      }),
    })
    const fallbackHtml = renderToStaticMarkup(createElement(Probe))
    expect(fallbackHtml).toContain('sidebar:This computer|SuGerady')
    expect(fallbackHtml).toContain('info:This computer|SuGerady')
    expect(fallbackHtml).toContain('window:This computer|SuGerady')
    const fallbackPickerHtml = renderToStaticMarkup(createElement(HostPicker, { hostId: null }))
    expect(fallbackPickerHtml).toContain('This computer')
  })
})

describe('Settings > Computers list and detail version & alias display', () => {
  it('shows local Kettu version, rename action, and original hostname when local computer is renamed', () => {
    const html = renderToStaticMarkup(
      createElement(SelfRow, {
        self: {
          name: 'Windows PC',
          systemName: 'SuGerady',
          platform: 'win32',
          version: '0.1.40',
          model: '',
        },
      }),
    )
    expect(html).toContain('Windows PC')
    expect(html).toContain('SuGerady')
    expect(html).toContain('Kettu 0.1.40')
    expect(html).toContain('aria-label="Rename this computer"')
  })

  it('shows remote SSH and paired host Kettu versions and rename action in Computers list, online and offline', () => {
    const sshOnlineOlder = makeHost({ displayName: 'WSL Ubuntu', version: '0.1.34' })
    const sshLine = hostRowLine(tSettings, sshOnlineOlder, '0.1.40')
    expect(sshLine).toContain('SuGerady')
    expect(sshLine).toContain('SSH \u00b7 wsl-local')
    expect(sshLine).toContain('Kettu 0.1.34 (older)')

    const html = renderToStaticMarkup(createElement(HostRow, { host: sshOnlineOlder }))
    expect(html).toContain('WSL Ubuntu')
    expect(html).toContain('SuGerady')
    expect(html).toContain('SSH \u00b7 wsl-local')
    expect(html).toContain('Kettu 0.1.34 (older)')
    expect(html).toContain('aria-label="Rename WSL Ubuntu"')

    // Offline daemon still surfaces its last known version.
    const offlineHost = makeHost({
      displayName: undefined,
      version: '0.1.40',
      connection: { state: 'offline' },
    })
    const offlineLine = hostRowLine(tSettings, offlineHost, '0.1.40')
    expect(offlineLine).toBe('SSH \u00b7 wsl-local \u00b7 Kettu 0.1.40')

    // Paired non-SSH host shows relay/route and version too.
    const pairedHost = makeHost({
      ssh: undefined,
      name: 'Studio Mac',
      platform: 'darwin',
      version: '0.1.40',
      connection: { state: 'online', relay: 'https://relay.kettu.sh', region: 'Tokyo' },
    })
    expect(hostRowLine(tSettings, pairedHost, '0.1.40')).toBe(
      'Kettu relay \u00b7 Tokyo \u00b7 Kettu 0.1.40',
    )

    // Blank version is omitted cleanly without trailing separator.
    const noVersion = makeHost({ version: '' })
    expect(hostRowLine(tSettings, noVersion, '0.1.40')).toBe('SSH \u00b7 wsl-local')
  })

  it('detects older remote versions safely', () => {
    expect(isOlderHostVersion('0.1.34', '0.1.40')).toBe(true)
    expect(isOlderHostVersion('0.1.40', '0.1.40')).toBe(false)
    expect(isOlderHostVersion('0.1.41', '0.1.40')).toBe(false)
    expect(isOlderHostVersion('', '0.1.40')).toBe(false)
    expect(isOlderHostVersion('0.1.34', null)).toBe(false)
  })

  it('renders HostPage with custom display name, original hostname subtitle, and Kettu version for paired hosts', () => {
    const paired = makeHost({
      id: 'abcdef0123456789abcdef0123456789',
      ssh: undefined,
      name: 'SuGerady',
      displayName: 'Cloud VM 1',
      platform: 'linux',
      version: '0.1.34',
      connection: { state: 'online', relay: 'https://relay.kettu.sh', region: 'Tokyo' },
    })
    useHostsStore.setState({
      status: makeStatus({ hosts: [paired] }),
    })

    const html = renderToStaticMarkup(createElement(HostPage, { id: paired.id }))
    expect(html).toContain('Cloud VM 1')
    expect(html).toContain('SuGerady')
    expect(html).toContain('Kettu 0.1.34')
    expect(html).toContain('0.1.34, older than this computer')
  })

  it('registers hosts.auto-update-ssh-daemons in settings-catalog with en/zh-CN labels and renders the toggle and waiting status', () => {
    const entry = CATALOG['hosts.auto-update-ssh-daemons']
    expect(entry.section).toBe('hosts')
    expect(entry.row).toBe('auto-update-ssh-daemons')
    expect(entry.part).toBe('desktop')
    expect(entry.access).toBe('change')
    expect(entry.kind).toBe('switch')
    expect(entry.get?.(DEFAULT_SETTINGS, null)).toBe(false)
    expect(entry.patch?.(true, DEFAULT_SETTINGS, null)).toEqual({
      remote: { autoUpdateSshDaemons: true },
    })

    // Both en and zh-CN locales provide the group, name, description, keywords, and waiting copy.
    for (const locale of [
      enSettings as Record<string, unknown>,
      zhSettings as Record<string, unknown>,
    ]) {
      for (const key of [
        'hosts.sshUpdates.group',
        'hosts.sshUpdates.autoUpdate.name',
        'hosts.sshUpdates.autoUpdate.description',
        'hosts.sshUpdates.autoUpdate.keywords',
        'hosts.page.kettu.waitingIdle',
      ]) {
        const resolved = lookup(locale, key)
        expect(resolved).not.toBe(key)
        expect(resolved.trim().length).toBeGreaterThan(0)
      }
    }

    // Toggle reflects current persisted setting state.
    mockSettingsState.settings.remote.autoUpdateSshDaemons = false
    const offHtml = renderToStaticMarkup(
      createElement(AutoUpdateSshDaemonsSwitch, {
        label: translate('hosts.sshUpdates.autoUpdate.name'),
      }),
    )
    expect(offHtml).toContain('role="switch"')
    expect(offHtml).toContain('aria-checked="false"')

    mockSettingsState.settings.remote.autoUpdateSshDaemons = true
    const onHtml = renderToStaticMarkup(
      createElement(AutoUpdateSshDaemonsSwitch, {
        label: translate('hosts.sshUpdates.autoUpdate.name'),
      }),
    )
    expect(onHtml).toContain('aria-checked="true"')

    // SSH host detail page renders deferred waiting-for-idle state with Kettu BackgroundDots.
    const sshHost = makeHost({ version: '0.1.38' })
    useHostsStore.setState({ status: makeStatus({ hosts: [sshHost] }) })
    useFleetUpdatesStore.setState({
      legacySshWaiting: {
        [sshHost.id]: { targetVersion: '0.1.40', sessions: 1, terminals: 0 },
      },
    })
    const detailHtml = renderToStaticMarkup(createElement(HostPage, { id: sshHost.id }))
    expect(detailHtml).toContain('Will update to 0.1.40 once running sessions and terminals finish')
    useFleetUpdatesStore.setState({ legacySshWaiting: {} })
  })

  it('classifies official vs own relay using runtime relay origin instead of hardcoded RELAY_URL', () => {
    const customMain = 'https://relay.staging.example.com'
    const host = {
      relay: {
        id: 'aeiscmkbkfqxdamrugy4dupb6e',
        urls: [customMain, 'https://hk.staging.example.com'],
      },
      connection: { state: 'offline' as const },
    }
    expect(configuredRelay(host, customMain)).toEqual({ kind: 'kettu' })
    expect(
      configuredRelay(
        {
          ...host,
          relay: { ...host.relay, own: { url: 'https://own.corp.internal' } },
        },
        customMain,
      ),
    ).toEqual({ kind: 'both', host: 'own.corp.internal' })
    expect(
      mainRelayOrigin({
        preference: 'auto',
        official: [{ id: 'main', url: customMain, rtt: 12, inUse: true }],
        own: [],
      }),
    ).toBe(customMain)
  })
})

describe('Connection & Relay Unification hi-fi UI (D1-D4)', () => {
  it('renders Connect phone secondary trigger and clear route & dual-relay pills without leaking official hostnames', () => {
    const connectPhoneHtml = renderToStaticMarkup(createElement(ConnectPhoneButton))
    expect(connectPhoneHtml).toContain('Connect phone…')

    const relayNodes = {
      preference: 'auto',
      official: [
        { id: 'sh-1', url: 'https://sh-1.relay.kettu.sh', name: 'Shanghai', rtt: 16, inUse: true },
      ],
      own: [{ origin: 'https://relay.home.example', rtt: 14, inUse: true }],
    }

    const dualHost = makeHost({
      id: '11111111111111111111111111111111',
      ssh: undefined,
      name: 'Home Linux Rig',
      platform: 'linux',
      version: '0.1.46',
      relay: {
        id: 'aeiscmkbkfqxdamrugy4dupb6e',
        urls: ['https://relay.kettu.sh', 'https://sh-1.relay.kettu.sh'],
        own: { url: 'https://relay.home.example', pin: 'abc123' },
      },
      relayRoute: 'own',
      connection: { state: 'online', relay: 'https://relay.home.example', own: true },
    })

    const officialHost = makeHost({
      id: '22222222222222222222222222222222',
      ssh: undefined,
      name: 'Office Mac mini',
      platform: 'darwin',
      version: '0.1.46',
      relay: {
        id: 'beiscmkbkfqxdamrugy4dupb6e',
        urls: ['https://relay.kettu.sh', 'https://sh-1.relay.kettu.sh'],
      },
      connection: {
        state: 'online',
        relay: 'https://sh-1.relay.kettu.sh',
        region: 'Shanghai',
      },
    })

    useHostsStore.setState({
      status: makeStatus({ hosts: [dualHost, officialHost], relayNodes }),
    })

    expect(hostHasDualRelay(dualHost, 'https://relay.kettu.sh')).toBe(true)
    expect(hostHasDualRelay(officialHost, 'https://relay.kettu.sh')).toBe(false)
    expect(hostRouteBadge(tSettings, dualHost, relayNodes)).toEqual({
      label: 'Own relay',
      tone: 'primary',
      rtt: 14,
    })
    expect(hostRouteBadge(tSettings, officialHost, relayNodes)).toEqual({
      label: 'Official · Shanghai',
      tone: 'success',
      rtt: 16,
    })

    const dualRowHtml = renderToStaticMarkup(createElement(HostRow, { host: dualHost }))
    expect(dualRowHtml).toContain('Own relay')
    expect(dualRowHtml).toContain('14 ms')
    expect(dualRowHtml).toContain('Dual relay')
    expect(dualRowHtml).toContain('Prefer own')
    expect(dualRowHtml).not.toContain('sh-1.relay.kettu.sh')

    const officialRowHtml = renderToStaticMarkup(createElement(HostRow, { host: officialHost }))
    expect(officialRowHtml).toContain('Official · Shanghai')
    expect(officialRowHtml).toContain('16 ms')
    expect(officialRowHtml).not.toContain('Dual relay')
    expect(officialRowHtml).not.toContain('sh-1.relay.kettu.sh')
  })

  it('renders 3-way per-host relay preference only for dual-relay hosts on HostPage', () => {
    const relayNodes = {
      preference: 'auto',
      official: [
        { id: 'main', url: 'https://relay.kettu.sh', rtt: 180, inUse: false },
        { id: 'sh-1', url: 'https://sh-1.relay.kettu.sh', name: 'Shanghai', rtt: 16, inUse: false },
      ],
      own: [{ origin: 'https://relay.home.example', rtt: 14, inUse: true }],
    }
    const dualHost = makeHost({
      id: '33333333333333333333333333333333',
      ssh: undefined,
      name: 'Home Linux Rig',
      platform: 'linux',
      version: '0.1.46',
      addresses: [{ host: '192.168.1.42', port: 43210 }],
      relay: {
        id: 'aeiscmkbkfqxdamrugy4dupb6e',
        urls: ['https://relay.kettu.sh', 'https://sh-1.relay.kettu.sh'],
        own: { url: 'https://relay.home.example', pin: 'pin-sha256' },
      },
      relayRoute: 'own',
      connection: { state: 'online', relay: 'https://relay.home.example', own: true },
    })
    const officialOnlyHost = makeHost({
      id: '44444444444444444444444444444444',
      ssh: undefined,
      name: 'Cloud Mac',
      platform: 'darwin',
      version: '0.1.46',
      relay: {
        id: 'ceiscmkbkfqxdamrugy4dupb6e',
        urls: ['https://relay.kettu.sh'],
      },
      connection: { state: 'online', relay: 'https://relay.kettu.sh', region: 'Shanghai' },
    })
    useHostsStore.setState({
      status: makeStatus({ hosts: [dualHost, officialOnlyHost], relayNodes }),
    })

    const dualHtml = renderToStaticMarkup(createElement(HostPage, { id: dualHost.id }))
    expect(dualHtml).toContain('Relay preference')
    expect(dualHtml).toContain('Auto')
    expect(dualHtml).toContain('Prefer own')
    expect(dualHtml).toContain('Official only')
    expect(dualHtml).toContain('Official relay · Auto region')
    expect(dualHtml).toContain('Own relay · relay.home.example (pinned)')
    expect(dualHtml).toContain('Update relay…')
    expect(dualHtml).toContain('192.168.1.42:43210')
    expect(dualHtml).not.toContain('sh-1.relay.kettu.sh')

    const officialOnlyHtml = renderToStaticMarkup(
      createElement(HostPage, { id: officialOnlyHost.id }),
    )
    expect(officialOnlyHtml).not.toContain('Relay preference')
    expect(officialOnlyHtml).not.toContain('Prefer own')
    expect(officialOnlyHtml).toContain('Official relay · Auto region')
  })

  it('renders Add computer success screen as strictly one-way (D4) with no reverse-pair shortcut', () => {
    const addedHost = makeHost({
      id: '55555555555555555555555555555555',
      ssh: undefined,
      name: 'Office Mac mini',
      platform: 'darwin',
      version: '0.1.46',
      deviceName: 'friendMac',
      connection: { state: 'online', relay: 'https://sh-1.relay.kettu.sh', region: 'Shanghai' },
    })
    useHostsStore.setState({
      status: makeStatus({
        self: {
          name: 'friendMac',
          systemName: 'friendMac',
          platform: 'darwin',
          version: '0.1.46',
          model: '',
        },
        hosts: [addedHost],
      }),
    })

    const html = renderToStaticMarkup(
      createElement(Dialog, { open: true }, createElement(Added, { host: addedHost, onDone: () => {} })),
    )
    expect(html).toContain('Connected to Office Mac mini')
    expect(html).toContain('Connected')
    expect(html).toContain('One-way connection:')
    expect(html).toContain('friendMac → Office Mac mini')
    expect(html).toContain('Name shown on Office Mac mini')
    expect(html).toContain('Done')
    // Must strictly omit any reverse-pairing shortcut or checkbox.
    expect(html).not.toContain('Also let')
    expect(html).not.toContain('type="checkbox"')
    expect(html).not.toContain('sh-1.relay.kettu.sh')
  })

  it('orders Settings > Computers groups correctly, conditionally hides SSH auto-update when 0 SSH hosts exist, removes duplicate AccountHostsPicker from AddHostDialog, and avoids circular spinners', () => {
    const sectionDefsSource = readFileSync(resolve(__dirname, './section-defs.tsx'), 'utf8')
    const desktopSection = sectionDefsSource.slice(
      sectionDefsSource.indexOf('function useDesktopHostsSection()'),
    )
    const hostsIdx = desktopSection.indexOf("group('hosts', t('hosts.connectedGroup')")
    const accountIdx = desktopSection.indexOf("group('account-hosts', t('hosts.account.group')")
    const relayIdx = desktopSection.indexOf("group('relay-nodes', t('hosts.relayNodes.group')")
    const sshIdx = desktopSection.indexOf('if (hasSshHosts)')

    expect(hostsIdx).toBeGreaterThan(-1)
    expect(accountIdx).toBeGreaterThan(hostsIdx)
    expect(relayIdx).toBeGreaterThan(accountIdx)
    expect(sshIdx).toBeGreaterThan(relayIdx)
    expect(desktopSection).toContain('<ConnectPhoneButton />')
    expect(desktopSection).toContain('<ClientRelayNodesSummary')

    // AddHostDialog must not include the duplicate account computer picker.
    const hostAddSource = readFileSync(resolve(__dirname, './host-add.tsx'), 'utf8')
    expect(hostAddSource).not.toContain('AccountHostsPicker')
    expect(hostAddSource).not.toContain('AccountPairFlow')

    // None of the overhauled connection & relay UI files should render generic circular Spin/Spinner.
    for (const file of [
      './hosts-section.tsx',
      './client-relay-nodes.tsx',
      './host-add.tsx',
      './host-account.tsx',
      './host-added.tsx',
      './remote-pairing.tsx',
      './remote-relay.tsx',
      './remote-relay-choice.tsx',
    ]) {
      const source = readFileSync(resolve(__dirname, file), 'utf8')
      expect(source, `${file} must use TurnDots instead of Spin/Spinner`).not.toMatch(/<Spin\b|<Spinner\b/)
    }
  })
})
