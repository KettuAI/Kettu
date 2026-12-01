import { beforeEach, describe, expect, it, vi } from 'vitest'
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

import { useHostsStore } from './hosts'
import { useUpdatesStore } from './updates'
import {
  checkAllFleetUpdates,
  computeFleetSummary,
  fleetHostClosed,
  fleetHostEvent,
  fleetHostOpened,
  resetFleetCompleted,
  setFleetStrategy,
  startFleetUpdateAll,
  useFleetUpdatesStore,
} from './fleet-updates'

const REMOTE_INFO = (version = '0.1.41', updates = true): HostInfo => ({
  name: 'Kettu',
  version,
  system: 'macOS 15',
  userDataPath: '/tmp',
  isPackaged: true,
  sharing: true,
  updates,
  remoteUpdateFlow: updates,
  remoteSwitch: true,
  remoteReset: true,
  thumbnails: true,
})

const UPDATE_STATUS = (overrides: Partial<UpdateStatus> = {}): UpdateStatus => ({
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

const REMOTE_HOST = (id: string, name: string, version = '0.1.41'): HostStatus => ({
  id,
  publicKey: 'pk',
  name,
  platform: 'darwin',
  version,
  addresses: [],
  deviceName: 'MBP',
  addedAt: 1000,
  lastOnlineAt: 2000,
  removed: false,
  connection: { state: 'online', address: { host: '10.0.0.2', port: 4444 } },
})

describe('fleet-updates orchestrator store', () => {
  let hostRequestMock: ReturnType<typeof vi.fn>
  let localDownloadMock: ReturnType<typeof vi.fn>
  let localCheckMock: ReturnType<typeof vi.fn>
  let localRestartMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    hostRequestMock = vi.fn()
    localDownloadMock = vi.fn().mockResolvedValue(undefined)
    localCheckMock = vi.fn().mockResolvedValue(UPDATE_STATUS())
    localRestartMock = vi.fn().mockResolvedValue(undefined)

    ;(globalThis as unknown as { window: unknown }).window = {
      kettu: {
        hosts: {
          request: hostRequestMock,
          retry: vi.fn().mockResolvedValue(undefined),
          reconnect: vi.fn().mockResolvedValue({ ok: true }),
          updateSsh: vi.fn().mockResolvedValue({ ok: true }),
        },
        updates: {
          check: localCheckMock,
          download: localDownloadMock,
          cancel: vi.fn().mockResolvedValue(undefined),
          restart: localRestartMock,
        },
      },
    }

    resetFleetCompleted()
    setFleetStrategy('whenIdle')
    useFleetUpdatesStore.setState({
      hostInfos: {},
      remoteStatuses: {},
      restartSessions: {},
      completed: {},
      localErrors: {},
      pendingActions: {},
      checkingAll: false,
      batchActive: false,
      batchMembers: {},
      batchSkipped: {},
      dismissedVersion: null,
    })

    const hostsStatus: HostsStatus = {
      self: { name: 'MacBook Pro', platform: 'darwin', version: '0.1.41', model: 'MacBookPro' },
      hosts: [REMOTE_HOST('h1', 'Mac Studio')],
      plainTextKey: false,
      keyFailed: false,
    }
    useHostsStore.setState({ status: hostsStatus, sshUpdates: {} })
    useUpdatesStore.setState({ status: UPDATE_STATUS(), dialogOpen: false })
  })

  it('checks all online hosts in parallel and updates fleet summary', async () => {
    hostRequestMock.mockImplementation(async (_id: string, method: string) => {
      if (method === 'host.info') return REMOTE_INFO('0.1.41', true)
      if (method === 'updates.check') return UPDATE_STATUS()
      return null
    })

    await checkAllFleetUpdates()

    const summary = computeFleetSummary(Date.now())
    expect(summary.overallPhase).toBe('available')
    expect(summary.counts.triggerable).toBe(2)
    expect(summary.highestTargetVersion).toBe('0.1.43')
  })

  it('starts remote updates and local download without restarting local first, auto-answers whenIdle, and reconciles version on reconnect', async () => {
    useFleetUpdatesStore.setState({
      hostInfos: { h1: REMOTE_INFO('0.1.41', true) },
      remoteStatuses: { h1: UPDATE_STATUS() },
    })

    hostRequestMock.mockImplementation(async (_id: string, method: string) => {
      if (method === 'updates.download') {
        return UPDATE_STATUS({
          state: { kind: 'downloading', version: '0.1.43', percent: 25, manual: true },
          phase: 'downloading',
          progress: 25,
        })
      }
      if (method === 'updates.confirm') {
        return UPDATE_STATUS({
          state: { kind: 'ready', version: '0.1.43' },
          phase: 'waiting_for_idle',
          restartWhenIdle: { sessions: 2 },
        })
      }
      if (method === 'host.info') return REMOTE_INFO('0.1.43', true)
      if (method === 'updates.status') {
        return UPDATE_STATUS({
          current: '0.1.43',
          state: { kind: 'idle', checkedAt: 5000 },
          phase: 'idle',
        })
      }
      return null
    })

    await startFleetUpdateAll()

    // Local downloaded but never restarted automatically.
    expect(localDownloadMock).toHaveBeenCalledTimes(1)
    expect(localRestartMock).not.toHaveBeenCalled()
    expect(hostRequestMock).toHaveBeenCalledWith('h1', 'updates.download', undefined)

    // Local finishes downloading -> held as ready_self_hold while remote is still active.
    useUpdatesStore.setState({
      status: UPDATE_STATUS({ state: { kind: 'ready', version: '0.1.43' }, phase: 'ready' }),
    })
    expect(computeFleetSummary(Date.now()).shouldHoldSelfRestart).toBe(true)

    // Remote reports awaiting_confirmation with waitable sessions and 0 unsaved files -> auto-confirms whenIdle!
    fleetHostEvent('h1', {
      type: 'updates.changed',
      status: UPDATE_STATUS({
        state: { kind: 'ready', version: '0.1.43' },
        phase: 'awaiting_confirmation',
        confirmation: {
          requestId: 'req-auto',
          version: '0.1.43',
          initiator: { kind: 'remote', deviceId: 'dev1', deviceName: 'MBP' },
          busy: { sessions: 2, waitableSessions: 2, terminals: 0, unsavedFiles: 0 },
          choices: ['now', 'whenIdle', 'cancel'],
          requestedAt: Date.now(),
        },
      }),
    })

    await vi.waitFor(() =>
      expect(hostRequestMock).toHaveBeenCalledWith('h1', 'updates.confirm', {
        requestId: 'req-auto',
        action: 'whenIdle',
      }),
    )

    // Remote is now safely waiting for idle -> local can now restart cleanly!
    expect(computeFleetSummary(Date.now()).overallPhase).toBe('self_ready')

    // Remote enters restarting, drops connection, then reconnects on 0.1.43 -> verified updated!
    fleetHostEvent('h1', {
      type: 'updates.changed',
      status: UPDATE_STATUS({
        state: { kind: 'ready', version: '0.1.43' },
        phase: 'restarting',
      }),
    })
    fleetHostClosed('h1')
    expect(useFleetUpdatesStore.getState().restartSessions['h1']?.sawDisconnect).toBe(true)

    fleetHostOpened('h1')
    await vi.waitFor(() =>
      expect(useFleetUpdatesStore.getState().completed['h1']?.toVersion).toBe('0.1.43'),
    )
    expect(useFleetUpdatesStore.getState().restartSessions['h1']).toBeUndefined()
  })

  it('never auto-confirms when unsaved files exist on remote host', async () => {
    setFleetStrategy('now')
    useFleetUpdatesStore.setState({
      batchActive: true,
      batchMembers: { h1: true },
      hostInfos: { h1: REMOTE_INFO('0.1.41', true) },
    })

    fleetHostEvent('h1', {
      type: 'updates.changed',
      status: UPDATE_STATUS({
        state: { kind: 'ready', version: '0.1.43' },
        phase: 'awaiting_confirmation',
        confirmation: {
          requestId: 'req-unsaved',
          version: '0.1.43',
          initiator: { kind: 'remote', deviceId: 'dev1', deviceName: 'MBP' },
          busy: { sessions: 0, waitableSessions: 0, terminals: 0, unsavedFiles: 3 },
          choices: ['now', 'cancel'],
          requestedAt: Date.now(),
        },
      }),
    })

    await new Promise((r) => setTimeout(r, 30))
    expect(hostRequestMock).not.toHaveBeenCalledWith('h1', 'updates.confirm', expect.anything())
    const summary = computeFleetSummary(Date.now())
    expect(summary.overallPhase).toBe('attention')
    expect(summary.primaryNodes.find((n) => n.id === 'h1')?.unsavedFiles).toBe(3)
  })
})
