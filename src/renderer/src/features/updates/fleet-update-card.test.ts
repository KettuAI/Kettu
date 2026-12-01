import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import enUpdates from '@shared/locales/en/updates.json'
import type { HostInfo } from '@shared/remote/host-admin'
import type { HostsStatus, HostStatus } from '@shared/remote/hosts'
import type { UpdateStatus } from '@shared/updates'

vi.mock('@renderer/lib/platform', () => ({
  isWeb: false,
  isMac: true,
  hasBand: true,
  platform: 'darwin',
}))

vi.mock('@renderer/lib/storage', () => ({
  readJson: (_k: string, fallback: unknown) => fallback,
  writeJson: vi.fn(),
}))

vi.mock('@renderer/lib/use-now', () => ({
  useNow: () => 10_000,
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const clean = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key
      const resolve = (k: string): string | undefined => {
        const val = k.split('.').reduce<unknown>((cur, part) => {
          if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
            return (cur as Record<string, unknown>)[part]
          }
          return undefined
        }, enUpdates)
        return typeof val === 'string' ? val : undefined
      }
      const count = typeof params?.count === 'number' ? params.count : undefined
      let raw =
        (count !== undefined ? resolve(`${clean}_${count === 1 ? 'one' : 'other'}`) : undefined) ??
        resolve(clean) ??
        key
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          raw = raw.replaceAll(`{{${k}}}`, String(v))
        }
      }
      return raw
    },
  }),
}))

import { useHostsStore } from '@renderer/stores/hosts'
import { useUpdatesStore } from '@renderer/stores/updates'
import { useFleetUpdatesStore } from '@renderer/stores/fleet-updates'
import { AboutCrossHostBanner, FleetUpdateCard } from './fleet-update-card'

const INFO: HostInfo = {
  name: 'Kettu',
  version: '0.1.41',
  system: 'macOS 15',
  userDataPath: '/tmp',
  isPackaged: true,
  sharing: true,
  updates: true,
  remoteUpdateFlow: true,
  remoteSwitch: true,
  remoteReset: true,
  thumbnails: true,
}

const STATUS = (overrides: Partial<UpdateStatus> = {}): UpdateStatus => ({
  state: { kind: 'available', version: '0.1.43', mode: 'install' },
  mode: 'install',
  readOnly: false,
  current: '0.1.41',
  updatedFrom: null,
  dismissed: null,
  restartWhenIdle: null,
  phase: 'available',
  ...overrides,
})

const REMOTE_HOST: HostStatus = {
  id: 'h1',
  publicKey: 'pk',
  name: 'Mac Studio',
  platform: 'darwin',
  version: '0.1.41',
  addresses: [],
  deviceName: 'MBP',
  addedAt: 1000,
  lastOnlineAt: 2000,
  removed: false,
  connection: { state: 'online', address: { host: '10.0.0.2', port: 4444 } },
}

describe('FleetUpdateCard and AboutCrossHostBanner', () => {
  beforeEach(() => {
    const hostsStatus: HostsStatus = {
      self: { name: 'MacBook Pro', platform: 'darwin', version: '0.1.41', model: 'MacBookPro' },
      hosts: [REMOTE_HOST],
      plainTextKey: false,
      keyFailed: false,
    }
    useHostsStore.setState({ status: hostsStatus, sshUpdates: {} })
    useUpdatesStore.setState({ status: STATUS() })
    useFleetUpdatesStore.setState({
      strategy: 'whenIdle',
      checkingAll: false,
      batchActive: false,
      batchMembers: {},
      batchSkipped: {},
      hostInfos: { h1: INFO },
      remoteStatuses: { h1: STATUS() },
      restartSessions: {},
      completed: {},
      localErrors: {},
      pendingActions: {},
      dismissedVersion: null,
    })
  })

  it('renders strategy controls and Update all CTA when multiple clients have updates', () => {
    const html = renderToStaticMarkup(createElement(FleetUpdateCard))
    expect(html).toContain('2 clients can update to 0.1.43')
    expect(html).toContain('Update all (2)')
    expect(html).toContain('Restart when idle')
    expect(html).toContain('Restarts last')
  })

  it('uses 3x3 TurnDots rather than circular spinners during active downloading', () => {
    useFleetUpdatesStore.setState({
      batchActive: true,
      batchMembers: { __self__: true, h1: true },
      remoteStatuses: {
        h1: STATUS({
          state: { kind: 'downloading', version: '0.1.43', percent: 55, manual: true },
          phase: 'downloading',
          progress: 55,
        }),
      },
    })
    const html = renderToStaticMarkup(createElement(FleetUpdateCard))
    expect(html).toContain('data-turn-dots')
    expect(html).toContain('55%')
    expect(html).not.toContain('animate-spin')
  })

  it('renders unsaved-files hard block banner and per-host controls', () => {
    useFleetUpdatesStore.setState({
      batchActive: true,
      batchMembers: { h1: true },
      remoteStatuses: {
        h1: STATUS({
          state: { kind: 'ready', version: '0.1.43' },
          phase: 'awaiting_confirmation',
          confirmation: {
            requestId: 'req-u',
            version: '0.1.43',
            initiator: { kind: 'remote', deviceId: 'dev1', deviceName: 'MBP' },
            busy: { sessions: 0, waitableSessions: 0, terminals: 0, unsavedFiles: 2 },
            choices: ['now', 'cancel'],
            requestedAt: 5000,
          },
        }),
      },
    })
    const html = renderToStaticMarkup(createElement(FleetUpdateCard))
    expect(html).toContain('Unsaved changes block automatic restart')
    expect(html).toContain('Restart without saving')
    expect(html).toContain('Skip')
  })

  it('renders self-ready handoff footer once remote hosts settle', () => {
    useUpdatesStore.setState({
      status: STATUS({ state: { kind: 'ready', version: '0.1.43' }, phase: 'ready' }),
    })
    useFleetUpdatesStore.setState({
      batchActive: true,
      batchMembers: { __self__: true, h1: true },
      completed: { h1: { fromVersion: '0.1.41', toVersion: '0.1.43', at: 9000 } },
    })
    const html = renderToStaticMarkup(createElement(FleetUpdateCard))
    expect(html).toContain('Remote computers settled')
    expect(html).toContain('Restart this computer')
  })

  it('renders cross-host linkage row in Settings › About when remote computers can update', () => {
    const html = renderToStaticMarkup(createElement(AboutCrossHostBanner))
    expect(html).toContain('1 other online computer can update to 0.1.43')
    expect(html).toContain('Manage all')
  })
})
