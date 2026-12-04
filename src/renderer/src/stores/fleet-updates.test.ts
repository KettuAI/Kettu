import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FLEET_RESTART_INCOMPLETE_ERROR,
  FLEET_RESTART_SESSION_TTL_MS,
  FLEET_RESTART_TIMEOUT_MS,
} from '@shared/fleet-updates'
import type { HostInfo } from '@shared/remote/host-admin'
import type { HostsStatus, HostStatus } from '@shared/remote/hosts'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { UpdateStatus } from '@shared/updates'

vi.mock('@renderer/lib/platform', () => ({
  isWeb: false,
  isMac: true,
  hasBand: true,
  platform: 'darwin',
}))

const mockStorage = vi.hoisted(() => new Map<string, unknown>())
vi.mock('@renderer/lib/storage', () => ({
  readJson: (key: string, fallback: unknown) =>
    mockStorage.has(key) ? structuredClone(mockStorage.get(key)) : fallback,
  writeJson: vi.fn((key: string, value: unknown) => {
    mockStorage.set(key, structuredClone(value))
  }),
}))

import { useHostsStore } from './hosts'
import { useSettingsStore } from './settings'
import { useUpdatesStore } from './updates'
import {
  cancelFleetNode,
  checkAllFleetUpdates,
  computeFleetSummary,
  configureSshAutoUpdateForTesting,
  confirmFleetNode,
  evaluateAutoUpdateSshHosts,
  fleetHostClosed,
  fleetHostEvent,
  fleetHostOpened,
  initFleetUpdates,
  reconcileRestartSessions,
  reconnectFleetNode,
  resetFleetCompleted,
  resetSshAutoUpdateState,
  restartFleetNodeNow,
  retryFleetNode,
  setFleetStrategy,
  startFleetUpdateAll,
  updateFleetNode,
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
  let updateSshMock: ReturnType<typeof vi.fn>
  let localDownloadMock: ReturnType<typeof vi.fn>
  let localCheckMock: ReturnType<typeof vi.fn>
  let localRestartMock: ReturnType<typeof vi.fn>
  let stopFleetInit: (() => void) | null = null

  beforeEach(() => {
    mockStorage.clear()
    hostRequestMock = vi.fn()
    updateSshMock = vi.fn().mockResolvedValue({ ok: true })
    localDownloadMock = vi.fn().mockResolvedValue(undefined)
    localCheckMock = vi.fn().mockResolvedValue(UPDATE_STATUS())
    localRestartMock = vi.fn().mockResolvedValue(undefined)

    ;(globalThis as unknown as { window: unknown }).window = {
      kettu: {
        hosts: {
          request: hostRequestMock,
          retry: vi.fn().mockResolvedValue(undefined),
          reconnect: vi.fn().mockResolvedValue({ ok: true }),
          updateSsh: updateSshMock,
        },
        updates: {
          check: localCheckMock,
          download: localDownloadMock,
          cancel: vi.fn().mockResolvedValue(undefined),
          restart: localRestartMock,
        },
      },
    }

    resetSshAutoUpdateState()
    resetFleetCompleted()
    setFleetStrategy('whenIdle')
    useSettingsStore.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true })
    useFleetUpdatesStore.setState({
      hostInfos: {},
      remoteStatuses: {},
      restartSessions: {},
      completed: {},
      localErrors: {},
      pendingActions: {},
      autoSyncMembers: {},
      legacySshWaiting: {},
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

  afterEach(() => {
    stopFleetInit?.()
    stopFleetInit = null
    resetSshAutoUpdateState()
    vi.useRealTimers()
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

  describe('SSH daemon automatic update sync', () => {
    const SSH_HOST = (
      id: string,
      version = '0.1.40',
      connection: HostStatus['connection'] = {
        state: 'online',
        address: { host: '127.0.0.1', port: 41234 },
      },
    ): HostStatus => ({
      id,
      publicKey: 'pk-ssh',
      name: 'Dev Linux',
      platform: 'linux',
      version,
      addresses: [],
      deviceName: 'MBP',
      addedAt: 1000,
      lastOnlineAt: 2000,
      removed: false,
      ssh: { target: 'dev-box', port: 41234 },
      connection,
    })

    function setAutoUpdateSsh(enabled: boolean, loaded = true): void {
      const next = structuredClone(DEFAULT_SETTINGS)
      next.remote.autoUpdateSshDaemons = enabled
      useSettingsStore.setState({ settings: next, loaded })
    }

    function setDesktopVersion(version: string, dev = false): void {
      useHostsStore.setState((s) => ({
        status: s.status
          ? { ...s.status, self: { ...s.status.self, version } }
          : {
              self: { name: 'MacBook Pro', platform: 'darwin', version, model: 'MacBookPro' },
              hosts: [],
              plainTextKey: false,
              keyFailed: false,
            },
      }))
      useUpdatesStore.setState({
        status: UPDATE_STATUS({
          current: version,
          state: dev ? { kind: 'off', reason: 'development' } : { kind: 'idle', checkedAt: 2000 },
          phase: dev ? 'off' : 'idle',
        }),
      })
    }

    it('auto-updates a connected SSH daemon supporting AdminUpdates using whenIdle deferral and reconciles completion', async () => {
      setDesktopVersion('0.1.42')
      useHostsStore.setState((s) => ({
        status: { ...s.status!, hosts: [SSH_HOST('ssh1', '0.1.40')] },
      }))
      setAutoUpdateSsh(true)

      hostRequestMock.mockImplementation(async (_id: string, method: string) => {
        if (method === 'host.info') return REMOTE_INFO('0.1.40', true)
        if (method === 'updates.status') {
          return UPDATE_STATUS({
            current: '0.1.40',
            state: { kind: 'idle', checkedAt: null },
            phase: 'idle',
          })
        }
        if (method === 'updates.download') {
          return UPDATE_STATUS({
            current: '0.1.40',
            state: { kind: 'downloading', version: '0.1.42', percent: 30, manual: true },
            phase: 'downloading',
            progress: 30,
          })
        }
        if (method === 'updates.confirm') {
          return UPDATE_STATUS({
            current: '0.1.40',
            state: { kind: 'ready', version: '0.1.42' },
            phase: 'waiting_for_idle',
            restartWhenIdle: { sessions: 1 },
          })
        }
        return null
      })

      stopFleetInit = initFleetUpdates()

      await vi.waitFor(() =>
        expect(hostRequestMock).toHaveBeenCalledWith('ssh1', 'updates.download', undefined),
      )
      expect(updateSshMock).not.toHaveBeenCalled()

      // Remote daemon detects an active session -> auto-sync confirms `whenIdle` (never `now`).
      fleetHostEvent('ssh1', {
        type: 'updates.changed',
        status: UPDATE_STATUS({
          current: '0.1.40',
          state: { kind: 'ready', version: '0.1.42' },
          phase: 'awaiting_confirmation',
          confirmation: {
            requestId: 'req-ssh-1',
            version: '0.1.42',
            initiator: { kind: 'remote', deviceId: 'dev1', deviceName: 'MBP' },
            busy: { sessions: 1, waitableSessions: 1, terminals: 0, unsavedFiles: 0 },
            choices: ['now', 'whenIdle', 'cancel'],
            requestedAt: Date.now(),
          },
        }),
      })

      await vi.waitFor(() =>
        expect(hostRequestMock).toHaveBeenCalledWith('ssh1', 'updates.confirm', {
          requestId: 'req-ssh-1',
          action: 'whenIdle',
        }),
      )

      // Host restarts and reconnects on 0.1.42 -> marked completed and not re-triggered.
      fleetHostEvent('ssh1', {
        type: 'updates.changed',
        status: UPDATE_STATUS({
          current: '0.1.40',
          state: { kind: 'ready', version: '0.1.42' },
          phase: 'restarting',
        }),
      })
      fleetHostClosed('ssh1')

      hostRequestMock.mockImplementation(async (_id: string, method: string) => {
        if (method === 'host.info') return REMOTE_INFO('0.1.42', true)
        if (method === 'updates.status') {
          return UPDATE_STATUS({
            current: '0.1.42',
            state: { kind: 'idle', checkedAt: 5000 },
            phase: 'idle',
          })
        }
        return null
      })
      fleetHostOpened('ssh1')

      await vi.waitFor(() =>
        expect(useFleetUpdatesStore.getState().completed['ssh1']?.toVersion).toBe('0.1.42'),
      )
      expect(hostRequestMock.mock.calls.filter(([, m]) => m === 'updates.download')).toHaveLength(1)
    })

    it('deduplicates failed auto-updates per (hostId, desktopVersion) and retries only on newer desktop version or toggle cycle', async () => {
      setDesktopVersion('0.1.42')
      useHostsStore.setState((s) => ({
        status: { ...s.status!, hosts: [SSH_HOST('ssh1', '0.1.40')] },
      }))
      useFleetUpdatesStore.setState({
        hostInfos: { ssh1: REMOTE_INFO('0.1.40', true) },
        remoteStatuses: {
          ssh1: UPDATE_STATUS({
            current: '0.1.40',
            state: { kind: 'idle', checkedAt: null },
            phase: 'idle',
          }),
        },
      })
      setAutoUpdateSsh(true)

      hostRequestMock.mockRejectedValueOnce(new Error('network down'))
      await evaluateAutoUpdateSshHosts()
      expect(hostRequestMock).toHaveBeenCalledTimes(1)
      expect(useFleetUpdatesStore.getState().localErrors['ssh1']).toContain('network down')

      // Re-evaluating for the same desktop version must NOT loop-retry.
      await evaluateAutoUpdateSshHosts()
      expect(hostRequestMock).toHaveBeenCalledTimes(1)

      // Advancing desktop version to 0.1.43 allows a fresh automatic attempt.
      hostRequestMock.mockResolvedValueOnce(
        UPDATE_STATUS({
          current: '0.1.40',
          state: { kind: 'downloading', version: '0.1.43', percent: 10, manual: true },
          phase: 'downloading',
        }),
      )
      setDesktopVersion('0.1.43')
      await evaluateAutoUpdateSshHosts()
      expect(hostRequestMock).toHaveBeenCalledTimes(2)
    })

    it('defers legacy SSH daemon updates while sessions or terminals are busy and updates once idle for two polls', async () => {
      vi.useFakeTimers()
      setDesktopVersion('0.1.42')
      useHostsStore.setState((s) => ({
        status: { ...s.status!, hosts: [SSH_HOST('ssh-legacy', '0.1.38')] },
      }))
      useFleetUpdatesStore.setState({
        hostInfos: { 'ssh-legacy': REMOTE_INFO('0.1.38', false) },
      })
      setAutoUpdateSsh(true)

      let busyState: { ok: true; sessions: number; terminals: number } = {
        ok: true,
        sessions: 1,
        terminals: 1,
      }
      configureSshAutoUpdateForTesting({
        idlePollMs: 1000,
        busyProbe: async () => busyState,
      })

      await evaluateAutoUpdateSshHosts()

      // Must NOT interrupt active work.
      expect(updateSshMock).not.toHaveBeenCalled()
      expect(useFleetUpdatesStore.getState().legacySshWaiting['ssh-legacy']).toEqual({
        targetVersion: '0.1.42',
        sessions: 1,
        terminals: 1,
      })
      const waitingSummary = computeFleetSummary(Date.now())
      const waitingNode = waitingSummary.primaryNodes.find((n) => n.id === 'ssh-legacy')
      expect(waitingNode?.phase).toBe('waiting_idle')
      expect(waitingNode?.busySessions).toBe(1)
      expect(waitingNode?.busyTerminals).toBe(1)

      // Work finishes -> first idle poll keeps waiting (streak = 1).
      busyState = { ok: true, sessions: 0, terminals: 0 }
      await vi.advanceTimersByTimeAsync(1000)
      expect(updateSshMock).not.toHaveBeenCalled()
      expect(useFleetUpdatesStore.getState().legacySshWaiting['ssh-legacy']).toEqual({
        targetVersion: '0.1.42',
        sessions: 0,
        terminals: 0,
      })

      // Second consecutive idle poll confirms idle and launches SSH update.
      await vi.advanceTimersByTimeAsync(1000)
      expect(updateSshMock).toHaveBeenCalledTimes(1)
      expect(updateSshMock).toHaveBeenCalledWith('ssh-legacy')
      expect(useFleetUpdatesStore.getState().legacySshWaiting['ssh-legacy']).toBeUndefined()
    })

    it('never interrupts legacy SSH daemon when busy probe fails, and stops waiting when toggled off or cancelled', async () => {
      vi.useFakeTimers()
      setDesktopVersion('0.1.42')
      useHostsStore.setState((s) => ({
        status: { ...s.status!, hosts: [SSH_HOST('ssh-legacy', '0.1.38')] },
      }))
      useFleetUpdatesStore.setState({
        hostInfos: { 'ssh-legacy': REMOTE_INFO('0.1.38', false) },
      })
      setAutoUpdateSsh(true)

      // Unknown busy state must never blindly restart.
      configureSshAutoUpdateForTesting({
        idlePollMs: 500,
        busyProbe: async () => ({ ok: false }),
      })
      await evaluateAutoUpdateSshHosts()
      expect(updateSshMock).not.toHaveBeenCalled()
      expect(useFleetUpdatesStore.getState().legacySshWaiting['ssh-legacy']).toBeUndefined()

      // Toggle off and back on via initFleetUpdates subscription to clear attempts and test toggle-off cancellation.
      stopFleetInit = initFleetUpdates()
      setAutoUpdateSsh(false)
      configureSshAutoUpdateForTesting({
        idlePollMs: 500,
        busyProbe: async () => ({ ok: true, sessions: 2, terminals: 0 }),
      })
      setAutoUpdateSsh(true)
      await vi.waitFor(() =>
        expect(useFleetUpdatesStore.getState().legacySshWaiting['ssh-legacy']?.sessions).toBe(2),
      )

      // Toggling the setting off immediately cancels the pending idle watcher.
      setAutoUpdateSsh(false)
      expect(useFleetUpdatesStore.getState().legacySshWaiting['ssh-legacy']).toBeUndefined()

      configureSshAutoUpdateForTesting({
        idlePollMs: 500,
        busyProbe: async () => ({ ok: true, sessions: 0, terminals: 0 }),
      })
      await vi.advanceTimersByTimeAsync(2000)
      expect(updateSshMock).not.toHaveBeenCalled()
    })

    it('allows manual Restart now and Cancel on a legacy SSH host waiting for idle', async () => {
      vi.useFakeTimers()
      setDesktopVersion('0.1.42')
      useHostsStore.setState((s) => ({
        status: { ...s.status!, hosts: [SSH_HOST('ssh-legacy', '0.1.38')] },
      }))
      useFleetUpdatesStore.setState({
        hostInfos: { 'ssh-legacy': REMOTE_INFO('0.1.38', false) },
      })
      setAutoUpdateSsh(true)
      configureSshAutoUpdateForTesting({
        idlePollMs: 1000,
        busyProbe: async () => ({ ok: true, sessions: 1, terminals: 0 }),
      })

      await evaluateAutoUpdateSshHosts()
      expect(useFleetUpdatesStore.getState().legacySshWaiting['ssh-legacy']).toBeDefined()

      await cancelFleetNode('ssh-legacy')
      expect(useFleetUpdatesStore.getState().legacySshWaiting['ssh-legacy']).toBeUndefined()
      expect(updateSshMock).not.toHaveBeenCalled()

      // Re-arm and trigger immediate restart via restartFleetNodeNow.
      resetSshAutoUpdateState()
      configureSshAutoUpdateForTesting({
        idlePollMs: 1000,
        busyProbe: async () => ({ ok: true, sessions: 1, terminals: 0 }),
      })
      await evaluateAutoUpdateSshHosts()
      await restartFleetNodeNow('ssh-legacy')
      expect(updateSshMock).toHaveBeenCalledWith('ssh-legacy')
    })

    it('skips non-SSH hosts, dev 0.0.0 desktop builds, offline hosts, and when setting is disabled', async () => {
      setDesktopVersion('0.0.0', true)
      useHostsStore.setState((s) => ({
        status: {
          ...s.status!,
          hosts: [
            REMOTE_HOST('paired-1', 'Mac Studio', '0.1.38'),
            SSH_HOST('ssh-1', '0.1.38'),
            SSH_HOST('ssh-offline', '0.1.38', { state: 'offline' }),
          ],
        },
      }))
      useFleetUpdatesStore.setState({
        hostInfos: {
          'paired-1': REMOTE_INFO('0.1.38', true),
          'ssh-1': REMOTE_INFO('0.1.38', true),
          'ssh-offline': REMOTE_INFO('0.1.38', true),
        },
        remoteStatuses: {
          'paired-1': UPDATE_STATUS({
            current: '0.1.38',
            state: { kind: 'idle', checkedAt: null },
            phase: 'idle',
          }),
          'ssh-1': UPDATE_STATUS({
            current: '0.1.38',
            state: { kind: 'idle', checkedAt: null },
            phase: 'idle',
          }),
        },
      })
      setAutoUpdateSsh(true)

      await evaluateAutoUpdateSshHosts()
      expect(hostRequestMock).not.toHaveBeenCalled()
      expect(updateSshMock).not.toHaveBeenCalled()

      // Even with a real desktop version, setting disabled skips everything.
      setDesktopVersion('0.1.42')
      setAutoUpdateSsh(false)
      await evaluateAutoUpdateSshHosts()
      expect(hostRequestMock).not.toHaveBeenCalled()

      // Enabling triggers ONLY the online SSH host (never paired-1 or ssh-offline).
      hostRequestMock.mockResolvedValue(
        UPDATE_STATUS({
          current: '0.1.38',
          state: { kind: 'downloading', version: '0.1.42', percent: 5, manual: true },
          phase: 'downloading',
        }),
      )
      setAutoUpdateSsh(true)
      await evaluateAutoUpdateSshHosts()
      expect(hostRequestMock).toHaveBeenCalledTimes(1)
      expect(hostRequestMock).toHaveBeenCalledWith('ssh-1', 'updates.download', undefined)
    })

    it('clears pending idle wait cleanly if legacy SSH host disconnects mid-wait and does not loop on SSH failure', async () => {
      vi.useFakeTimers()
      setDesktopVersion('0.1.42')
      useHostsStore.setState((s) => ({
        status: { ...s.status!, hosts: [SSH_HOST('ssh-legacy', '0.1.38')] },
      }))
      useFleetUpdatesStore.setState({
        hostInfos: { 'ssh-legacy': REMOTE_INFO('0.1.38', false) },
      })
      setAutoUpdateSsh(true)

      configureSshAutoUpdateForTesting({
        idlePollMs: 1000,
        busyProbe: async () => ({ ok: true, sessions: 1, terminals: 0 }),
      })
      await evaluateAutoUpdateSshHosts()
      expect(useFleetUpdatesStore.getState().legacySshWaiting['ssh-legacy']).toBeDefined()

      // Disconnect while waiting -> clears watcher and allows re-evaluation on reconnect.
      fleetHostClosed('ssh-legacy')
      expect(useFleetUpdatesStore.getState().legacySshWaiting['ssh-legacy']).toBeUndefined()

      // Reconnect when idle -> runs SSH update which fails; must not retry loop.
      configureSshAutoUpdateForTesting({
        idlePollMs: 1000,
        busyProbe: async () => ({ ok: true, sessions: 0, terminals: 0 }),
      })
      updateSshMock.mockResolvedValueOnce({
        ok: false,
        reason: 'ssh_failed',
        detail: 'auth failed',
      })
      await evaluateAutoUpdateSshHosts()
      expect(updateSshMock).toHaveBeenCalledTimes(1)
      expect(useFleetUpdatesStore.getState().restartSessions['ssh-legacy']).toBeUndefined()
      expect(useFleetUpdatesStore.getState().localErrors['ssh-legacy']).toBe('auth failed')

      await evaluateAutoUpdateSshHosts()
      expect(updateSshMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('restartSession runtime convergence and expiry', () => {
    it('expires an online host stuck on the old version at 90s, ignores duplicate stuck snapshots, and unblocks local restart', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(10_000)

      useUpdatesStore.setState({
        status: UPDATE_STATUS({
          current: '0.1.44',
          state: { kind: 'ready', version: '0.1.45' },
          phase: 'ready',
        }),
      })
      useHostsStore.setState((s) => ({
        status: {
          ...s.status!,
          self: { ...s.status!.self, version: '0.1.44' },
          hosts: [REMOTE_HOST('h1', 'cpu-dev', '0.1.44')],
        },
      }))
      useFleetUpdatesStore.setState({
        batchActive: true,
        batchMembers: { __self__: true, h1: true },
        hostInfos: { h1: REMOTE_INFO('0.1.44', true) },
      })

      const stuckRestart = UPDATE_STATUS({
        current: '0.1.44',
        state: { kind: 'ready', version: '0.1.45' },
        phase: 'restarting',
        requestId: 'req-stuck-1',
      })
      fleetHostEvent('h1', { type: 'updates.changed', status: stuckRestart })

      expect(useFleetUpdatesStore.getState().restartSessions['h1']).toBeDefined()
      expect(computeFleetSummary(Date.now()).shouldHoldSelfRestart).toBe(true)

      // Host stays online on 0.1.44 past FLEET_RESTART_TIMEOUT_MS -> runtime timer settles it.
      await vi.advanceTimersByTimeAsync(FLEET_RESTART_TIMEOUT_MS)

      expect(useFleetUpdatesStore.getState().restartSessions['h1']).toBeUndefined()
      expect(mockStorage.get('fleetUpdates.restarts')).toEqual({})
      expect(useFleetUpdatesStore.getState().localErrors['h1']).toBe(FLEET_RESTART_INCOMPLETE_ERROR)

      const summary = computeFleetSummary(Date.now())
      const remoteNode = summary.primaryNodes.find((n) => n.id === 'h1')
      expect(remoteNode?.phase).toBe('failed')
      expect(remoteNode?.error).toBe(FLEET_RESTART_INCOMPLETE_ERROR)
      expect(summary.shouldHoldSelfRestart).toBe(false)

      // Re-receiving the exact same stuck restarting snapshot must NOT recreate restartSession.
      fleetHostEvent('h1', { type: 'updates.changed', status: stuckRestart })
      expect(useFleetUpdatesStore.getState().restartSessions['h1']).toBeUndefined()
      expect(computeFleetSummary(Date.now()).primaryNodes.find((n) => n.id === 'h1')?.phase).toBe(
        'failed',
      )

      // Explicit retry clears the stalled marker and invokes updates.restart again.
      hostRequestMock.mockResolvedValueOnce(
        UPDATE_STATUS({
          current: '0.1.44',
          state: { kind: 'ready', version: '0.1.45' },
          phase: 'restarting',
          requestId: 'req-retry-2',
        }),
      )
      await retryFleetNode('h1')
      expect(hostRequestMock).toHaveBeenCalledWith('h1', 'updates.restart', undefined)
      expect(useFleetUpdatesStore.getState().restartSessions['h1']).toBeDefined()
    })

    it('clears restartSession immediately when a host reconnects on the old version without looping', async () => {
      useUpdatesStore.setState({
        status: UPDATE_STATUS({
          current: '0.1.44',
          state: { kind: 'ready', version: '0.1.45' },
          phase: 'ready',
        }),
      })
      useHostsStore.setState((s) => ({
        status: {
          ...s.status!,
          self: { ...s.status!.self, version: '0.1.44' },
          hosts: [REMOTE_HOST('h1', 'Mac Studio', '0.1.44')],
        },
      }))
      useFleetUpdatesStore.setState({
        batchActive: true,
        batchMembers: { __self__: true, h1: true },
        hostInfos: { h1: REMOTE_INFO('0.1.44', true) },
      })

      fleetHostEvent('h1', {
        type: 'updates.changed',
        status: UPDATE_STATUS({
          current: '0.1.44',
          state: { kind: 'ready', version: '0.1.45' },
          phase: 'restarting',
        }),
      })
      fleetHostClosed('h1')
      expect(useFleetUpdatesStore.getState().restartSessions['h1']?.sawDisconnect).toBe(true)

      // Host reconnects still at 0.1.44 with phase='ready' -> fails cleanly without auto-restarting.
      hostRequestMock.mockImplementation(async (_id: string, method: string) => {
        if (method === 'host.info') return REMOTE_INFO('0.1.44', true)
        if (method === 'updates.status') {
          return UPDATE_STATUS({
            current: '0.1.44',
            state: { kind: 'ready', version: '0.1.45' },
            phase: 'ready',
          })
        }
        return null
      })

      fleetHostOpened('h1')
      await vi.waitFor(() =>
        expect(useFleetUpdatesStore.getState().restartSessions['h1']).toBeUndefined(),
      )
      expect(useFleetUpdatesStore.getState().localErrors['h1']).toBe(FLEET_RESTART_INCOMPLETE_ERROR)
      expect(hostRequestMock).not.toHaveBeenCalledWith('h1', 'updates.restart', undefined)

      const summary = computeFleetSummary(Date.now())
      expect(summary.primaryNodes.find((n) => n.id === 'h1')?.phase).toBe('failed')
      expect(summary.shouldHoldSelfRestart).toBe(false)
    })

    it('unblocks local restart past 90s for an offline remote host and prunes the session at hard TTL', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(20_000)

      useUpdatesStore.setState({
        status: UPDATE_STATUS({
          current: '0.1.44',
          state: { kind: 'ready', version: '0.1.45' },
          phase: 'ready',
        }),
      })
      useHostsStore.setState((s) => ({
        status: {
          ...s.status!,
          self: { ...s.status!.self, version: '0.1.44' },
          hosts: [
            {
              ...REMOTE_HOST('h1', 'Mac Studio', '0.1.44'),
              connection: { state: 'offline' },
            },
          ],
        },
      }))
      useFleetUpdatesStore.setState({
        batchActive: true,
        batchMembers: { __self__: true, h1: true },
        hostInfos: { h1: REMOTE_INFO('0.1.44', true) },
      })

      fleetHostEvent('h1', {
        type: 'updates.changed',
        status: UPDATE_STATUS({
          current: '0.1.44',
          state: { kind: 'ready', version: '0.1.45' },
          phase: 'restarting',
        }),
      })
      fleetHostClosed('h1')
      expect(computeFleetSummary(Date.now()).shouldHoldSelfRestart).toBe(true)

      // Past 90s while offline: timeout prompt shows, session remains tracked, local restart unblocked.
      await vi.advanceTimersByTimeAsync(FLEET_RESTART_TIMEOUT_MS)
      expect(useFleetUpdatesStore.getState().restartSessions['h1']).toBeDefined()
      const atTimeout = computeFleetSummary(Date.now())
      expect(atTimeout.primaryNodes.find((n) => n.id === 'h1')?.restartTimedOut).toBe(true)
      expect(atTimeout.shouldHoldSelfRestart).toBe(false)

      // Past hard 15m TTL: runtime timer prunes restartSession and local promotes to self_ready.
      await vi.advanceTimersByTimeAsync(FLEET_RESTART_SESSION_TTL_MS - FLEET_RESTART_TIMEOUT_MS)
      expect(useFleetUpdatesStore.getState().restartSessions['h1']).toBeUndefined()
      expect(mockStorage.get('fleetUpdates.restarts')).toEqual({})
      const atExpiry = computeFleetSummary(Date.now())
      expect(atExpiry.shouldHoldSelfRestart).toBe(false)
      expect(atExpiry.overallPhase).toBe('self_ready')
    })

    it('settles a stuck online legacy SSH restart when reconnectFleetNode confirms the old version', async () => {
      const sshHost: HostStatus = {
        ...REMOTE_HOST('ssh-stuck', 'cpu-dev', '0.1.44'),
        platform: 'linux',
        ssh: { target: 'cpu-dev', port: 41234 },
      }
      useHostsStore.setState((s) => ({
        status: {
          ...s.status!,
          self: { ...s.status!.self, version: '0.1.45' },
          hosts: [sshHost],
        },
      }))
      useFleetUpdatesStore.setState({
        hostInfos: { 'ssh-stuck': REMOTE_INFO('0.1.44', false) },
        restartSessions: {
          'ssh-stuck': {
            fromVersion: '0.1.44',
            targetVersion: '0.1.45',
            startedAt: Date.now() - 10_000,
            sawDisconnect: false,
          },
        },
      })

      hostRequestMock.mockImplementation(async (_id: string, method: string) => {
        if (method === 'host.info') return REMOTE_INFO('0.1.44', false)
        return null
      })

      await reconnectFleetNode('ssh-stuck')

      expect(useFleetUpdatesStore.getState().restartSessions['ssh-stuck']).toBeUndefined()
      expect(useFleetUpdatesStore.getState().localErrors['ssh-stuck']).toBe(
        FLEET_RESTART_INCOMPLETE_ERROR,
      )
      expect(
        computeFleetSummary(Date.now()).primaryNodes.find((n) => n.id === 'ssh-stuck')?.phase,
      ).toBe('failed')
    })

    it('never creates an uncompletable restartSession for a foreground SSH daemon at the same version as desktop', async () => {
      const cpuDev: HostStatus = {
        ...REMOTE_HOST('cpu-dev', 'cpu-dev', '0.1.44'),
        platform: 'linux',
        ssh: { target: 'cpu-dev', port: 41234 },
      }
      useHostsStore.setState((s) => ({
        status: {
          ...s.status!,
          self: { ...s.status!.self, version: '0.1.44' },
          hosts: [cpuDev],
        },
      }))
      useUpdatesStore.setState({
        status: UPDATE_STATUS({
          current: '0.1.44',
          state: { kind: 'available', version: '0.1.45', mode: 'install' },
          phase: 'available',
        }),
      })
      useFleetUpdatesStore.setState({
        hostInfos: { 'cpu-dev': REMOTE_INFO('0.1.44', false) },
      })

      await startFleetUpdateAll()
      expect(localDownloadMock).toHaveBeenCalledTimes(1)
      expect(updateSshMock).not.toHaveBeenCalled()
      expect(useFleetUpdatesStore.getState().restartSessions['cpu-dev']).toBeUndefined()

      // Even direct invocation refuses to leave an uncompletable restartSession behind.
      await updateFleetNode('cpu-dev')
      expect(updateSshMock).not.toHaveBeenCalled()
      expect(useFleetUpdatesStore.getState().restartSessions['cpu-dev']).toBeUndefined()
      expect(useFleetUpdatesStore.getState().localErrors['cpu-dev']).toBe(
        FLEET_RESTART_INCOMPLETE_ERROR,
      )
    })

    it('still completes smoothly when a remote host genuinely restarts and advances version', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(50_000)

      useUpdatesStore.setState({
        status: UPDATE_STATUS({
          current: '0.1.44',
          state: { kind: 'ready', version: '0.1.45' },
          phase: 'ready',
        }),
      })
      useHostsStore.setState((s) => ({
        status: {
          ...s.status!,
          self: { ...s.status!.self, version: '0.1.44' },
          hosts: [REMOTE_HOST('h1', 'Mac Studio', '0.1.44')],
        },
      }))
      useFleetUpdatesStore.setState({
        batchActive: true,
        batchMembers: { __self__: true, h1: true },
        hostInfos: { h1: REMOTE_INFO('0.1.44', true) },
      })

      fleetHostEvent('h1', {
        type: 'updates.changed',
        status: UPDATE_STATUS({
          current: '0.1.44',
          state: { kind: 'ready', version: '0.1.45' },
          phase: 'restarting',
        }),
      })
      fleetHostClosed('h1')

      hostRequestMock.mockImplementation(async (_id: string, method: string) => {
        if (method === 'host.info') return REMOTE_INFO('0.1.45', true)
        if (method === 'updates.status') {
          return UPDATE_STATUS({
            current: '0.1.45',
            state: { kind: 'idle', checkedAt: Date.now() },
            phase: 'idle',
          })
        }
        return null
      })

      await vi.advanceTimersByTimeAsync(15_000)
      fleetHostOpened('h1')
      await vi.waitFor(() =>
        expect(useFleetUpdatesStore.getState().completed['h1']?.toVersion).toBe('0.1.45'),
      )
      expect(useFleetUpdatesStore.getState().restartSessions['h1']).toBeUndefined()
      expect(useFleetUpdatesStore.getState().localErrors['h1']).toBeUndefined()

      // Advancing past 90s and 15m afterwards must not re-introduce any error or stale state.
      await vi.advanceTimersByTimeAsync(FLEET_RESTART_SESSION_TTL_MS)
      reconcileRestartSessions(Date.now())
      const summary = computeFleetSummary(Date.now())
      expect(summary.primaryNodes.find((n) => n.id === 'h1')?.phase).toBe('updated')
      expect(summary.shouldHoldSelfRestart).toBe(false)
      expect(summary.overallPhase).toBe('self_ready')
    })
  })

  describe('confirmation race, conflict feedback, and explicit Restart now override (#4008)', () => {
    const CONFIRMATION = (
      requestId: string,
      overrides: Partial<NonNullable<UpdateStatus['confirmation']>> = {},
    ): NonNullable<UpdateStatus['confirmation']> => ({
      requestId,
      version: '0.1.48',
      initiator: { kind: 'remote', deviceId: 'dev1', deviceName: 'MBP' },
      busy: { sessions: 2, waitableSessions: 2, terminals: 0, unsavedFiles: 0 },
      choices: ['now', 'whenIdle', 'cancel'],
      requestedAt: 1000,
      ...overrides,
    })

    it('never replays a consumed confirmation when an older awaiting_confirmation RPC reply arrives after waiting_for_idle', async () => {
      setFleetStrategy('whenIdle')
      useFleetUpdatesStore.setState({
        batchActive: true,
        batchMembers: { h1: true },
        hostInfos: { h1: REMOTE_INFO('0.1.47', true) },
      })

      const staleConfirmation = CONFIRMATION('req-consumed', { requestedAt: 1000 })
      const staleSnapshot = UPDATE_STATUS({
        current: '0.1.47',
        state: { kind: 'ready', version: '0.1.48' },
        phase: 'awaiting_confirmation',
        requestId: 'req-consumed',
        confirmation: staleConfirmation,
      })
      const waitingSnapshot = UPDATE_STATUS({
        current: '0.1.47',
        state: { kind: 'ready', version: '0.1.48' },
        phase: 'waiting_for_idle',
        requestId: 'req-consumed',
        confirmation: null,
        restartWhenIdle: { sessions: 2 },
      })

      // Simulate an older host whose `updates.confirm` RPC reply still carries the stale
      // `awaiting_confirmation` snapshot and resolves AFTER the newer `waiting_for_idle` event.
      let resolveConfirmRpc!: (value: UpdateStatus) => void
      hostRequestMock.mockImplementation(async (_id: string, method: string) => {
        if (method === 'updates.confirm') {
          return new Promise<UpdateStatus>((resolve) => {
            resolveConfirmRpc = resolve
          })
        }
        return null
      })

      // 1. Host sends awaiting_confirmation -> batch auto-confirms `whenIdle`.
      fleetHostEvent('h1', { type: 'updates.changed', status: staleSnapshot })
      await vi.waitFor(() =>
        expect(hostRequestMock).toHaveBeenCalledWith('h1', 'updates.confirm', {
          requestId: 'req-consumed',
          action: 'whenIdle',
        }),
      )

      // 2. Newer `waiting_for_idle` event arrives first.
      fleetHostEvent('h1', { type: 'updates.changed', status: waitingSnapshot })
      expect(useFleetUpdatesStore.getState().remoteStatuses['h1']?.phase).toBe('waiting_for_idle')

      // 3. Older stale RPC reply resolves afterwards -> must NOT replay awaiting_confirmation.
      resolveConfirmRpc(staleSnapshot)
      await new Promise((r) => setTimeout(r, 20))
      expect(useFleetUpdatesStore.getState().remoteStatuses['h1']?.phase).toBe('waiting_for_idle')
      expect(useFleetUpdatesStore.getState().remoteStatuses['h1']?.confirmation).toBeNull()

      // 4. Even a late out-of-order `updates.changed` carrying the same consumed confirmation is ignored.
      fleetHostEvent('h1', { type: 'updates.changed', status: staleSnapshot })
      expect(useFleetUpdatesStore.getState().remoteStatuses['h1']?.phase).toBe('waiting_for_idle')
      expect(hostRequestMock.mock.calls.filter(([, m]) => m === 'updates.confirm')).toHaveLength(1)
    })

    it('refreshes immediately when a legacy host returns a stale awaiting_confirmation reply before the next event arrives', async () => {
      useFleetUpdatesStore.setState({
        hostInfos: { h1: REMOTE_INFO('0.1.47', true) },
      })
      const staleConfirmation = CONFIRMATION('req-legacy', { requestedAt: 2000 })
      const staleSnapshot = UPDATE_STATUS({
        current: '0.1.47',
        state: { kind: 'ready', version: '0.1.48' },
        phase: 'awaiting_confirmation',
        requestId: 'req-legacy',
        confirmation: staleConfirmation,
      })
      const waitingSnapshot = UPDATE_STATUS({
        current: '0.1.47',
        state: { kind: 'ready', version: '0.1.48' },
        phase: 'waiting_for_idle',
        requestId: 'req-legacy',
        confirmation: null,
        restartWhenIdle: { sessions: 2 },
      })

      fleetHostEvent('h1', { type: 'updates.changed', status: staleSnapshot })
      hostRequestMock.mockImplementation(async (_id: string, method: string) => {
        if (method === 'updates.confirm') return staleSnapshot
        if (method === 'host.info') return REMOTE_INFO('0.1.47', true)
        if (method === 'updates.status') return waitingSnapshot
        return null
      })

      await confirmFleetNode('h1', 'req-legacy', 'whenIdle')

      expect(hostRequestMock).toHaveBeenCalledWith('h1', 'updates.status', undefined)
      expect(useFleetUpdatesStore.getState().remoteStatuses['h1']?.phase).toBe('waiting_for_idle')
      expect(useFleetUpdatesStore.getState().remoteStatuses['h1']?.confirmation).toBeNull()
    })

    it('refreshes to the real remote state and surfaces feedback when manual confirmFleetNode(..., now) hits conflict', async () => {
      useFleetUpdatesStore.setState({
        hostInfos: { h1: REMOTE_INFO('0.1.47', true) },
      })
      const staleConfirmation = CONFIRMATION('req-expired', { requestedAt: 3000 })
      const staleSnapshot = UPDATE_STATUS({
        current: '0.1.47',
        state: { kind: 'ready', version: '0.1.48' },
        phase: 'awaiting_confirmation',
        requestId: 'req-expired',
        confirmation: staleConfirmation,
      })
      const waitingSnapshot = UPDATE_STATUS({
        current: '0.1.47',
        state: { kind: 'ready', version: '0.1.48' },
        phase: 'waiting_for_idle',
        requestId: 'req-expired',
        confirmation: null,
        restartWhenIdle: { sessions: 2 },
      })

      fleetHostEvent('h1', { type: 'updates.changed', status: staleSnapshot })

      // Case 1: manual `now` hits conflict while host is actually `waiting_for_idle` ->
      // refreshes to `waiting_for_idle` AND surfaces error feedback instead of silently swallowing.
      hostRequestMock.mockImplementation(async (_id: string, method: string) => {
        if (method === 'updates.confirm') {
          throw new Error('This update confirmation is no longer pending')
        }
        if (method === 'host.info') return REMOTE_INFO('0.1.47', true)
        if (method === 'updates.status') return waitingSnapshot
        return null
      })

      await confirmFleetNode('h1', 'req-expired', 'now')

      expect(useFleetUpdatesStore.getState().remoteStatuses['h1']?.phase).toBe('waiting_for_idle')
      expect(useFleetUpdatesStore.getState().localErrors['h1']).toContain(
        'This update confirmation is no longer pending',
      )
      const summaryWaiting = computeFleetSummary(Date.now())
      const nodeWaiting = summaryWaiting.primaryNodes.find((n) => n.id === 'h1')
      expect(nodeWaiting?.phase).toBe('waiting_idle')
      expect(nodeWaiting?.error).toContain('This update confirmation is no longer pending')

      // Case 2: manual `now` hits conflict when host already cancelled ->
      // refreshes to `cancelled` AND surfaces a failed state with error feedback.
      const reqCancelled = CONFIRMATION('req-cancelled', { requestedAt: 3500 })
      fleetHostEvent('h1', {
        type: 'updates.changed',
        status: UPDATE_STATUS({
          current: '0.1.47',
          state: { kind: 'ready', version: '0.1.48' },
          phase: 'awaiting_confirmation',
          requestId: 'req-cancelled',
          confirmation: reqCancelled,
        }),
      })
      hostRequestMock.mockImplementation(async (_id: string, method: string) => {
        if (method === 'updates.confirm') {
          throw new Error('This update confirmation is no longer pending')
        }
        if (method === 'host.info') return REMOTE_INFO('0.1.47', true)
        if (method === 'updates.status') {
          return UPDATE_STATUS({
            current: '0.1.47',
            state: { kind: 'ready', version: '0.1.48' },
            phase: 'cancelled',
            requestId: 'req-cancelled',
            confirmation: null,
          })
        }
        return null
      })

      await confirmFleetNode('h1', 'req-cancelled', 'now')

      expect(useFleetUpdatesStore.getState().remoteStatuses['h1']?.phase).toBe('cancelled')
      expect(useFleetUpdatesStore.getState().localErrors['h1']).toContain(
        'This update confirmation is no longer pending',
      )
      expect(computeFleetSummary(Date.now()).primaryNodes.find((n) => n.id === 'h1')?.phase).toBe(
        'failed',
      )

      // Case 3: manual `now` hits conflict when host already moved to `restarting` ->
      // requested outcome is already satisfied, so no spurious error is shown.
      const req2 = CONFIRMATION('req-already-restarting', { requestedAt: 4000 })
      fleetHostEvent('h1', {
        type: 'updates.changed',
        status: UPDATE_STATUS({
          current: '0.1.47',
          state: { kind: 'ready', version: '0.1.48' },
          phase: 'awaiting_confirmation',
          requestId: 'req-already-restarting',
          confirmation: req2,
        }),
      })
      hostRequestMock.mockImplementation(async (_id: string, method: string) => {
        if (method === 'updates.confirm') {
          throw new Error('This update confirmation is no longer pending')
        }
        if (method === 'host.info') return REMOTE_INFO('0.1.47', true)
        if (method === 'updates.status') {
          return UPDATE_STATUS({
            current: '0.1.47',
            state: { kind: 'ready', version: '0.1.48' },
            phase: 'restarting',
            requestId: 'req-already-restarting',
            confirmation: null,
          })
        }
        return null
      })

      await confirmFleetNode('h1', 'req-already-restarting', 'now')

      expect(useFleetUpdatesStore.getState().remoteStatuses['h1']?.phase).toBe('restarting')
      expect(useFleetUpdatesStore.getState().localErrors['h1']).toBeUndefined()
    })

    it('overrides batch and SSH auto-sync whenIdle strategy when the user explicitly clicks restartFleetNodeNow, while still guarding unsaved files', async () => {
      setFleetStrategy('whenIdle')
      useFleetUpdatesStore.setState({
        batchActive: true,
        batchMembers: { h1: true },
        hostInfos: { h1: REMOTE_INFO('0.1.47', true) },
        remoteStatuses: {
          h1: UPDATE_STATUS({
            current: '0.1.47',
            state: { kind: 'ready', version: '0.1.48' },
            phase: 'waiting_for_idle',
            requestId: 'req-wait-1',
            restartWhenIdle: { sessions: 2 },
          }),
        },
      })

      hostRequestMock.mockImplementation(async (_id: string, method: string) => {
        if (method === 'updates.restart') {
          return UPDATE_STATUS({
            current: '0.1.47',
            state: { kind: 'ready', version: '0.1.48' },
            phase: 'accepted',
            requestId: 'req-now-2',
          })
        }
        if (method === 'updates.confirm') {
          return UPDATE_STATUS({
            current: '0.1.47',
            state: { kind: 'ready', version: '0.1.48' },
            phase: 'accepted',
            requestId: 'req-now-2',
          })
        }
        return null
      })

      // 1. User clicks "Restart now" from `waiting_for_idle` while batch strategy is still `whenIdle`.
      await restartFleetNodeNow('h1')
      expect(hostRequestMock).toHaveBeenCalledWith('h1', 'updates.restart', undefined)

      // 2. Host emits awaiting_confirmation for the busy sessions -> must confirm `now`, NOT `whenIdle`!
      fleetHostEvent('h1', {
        type: 'updates.changed',
        status: UPDATE_STATUS({
          current: '0.1.47',
          state: { kind: 'ready', version: '0.1.48' },
          phase: 'awaiting_confirmation',
          requestId: 'req-now-2',
          confirmation: CONFIRMATION('req-now-2', { requestedAt: 5000 }),
        }),
      })

      await vi.waitFor(() =>
        expect(hostRequestMock).toHaveBeenCalledWith('h1', 'updates.confirm', {
          requestId: 'req-now-2',
          action: 'now',
        }),
      )
      expect(hostRequestMock).not.toHaveBeenCalledWith('h1', 'updates.confirm', {
        requestId: 'req-now-2',
        action: 'whenIdle',
      })

      // 3. When unsaved files exist, restartFleetNodeNow still refuses to auto-confirm.
      hostRequestMock.mockClear()
      useFleetUpdatesStore.setState((s) => ({
        remoteStatuses: {
          ...s.remoteStatuses,
          h1: UPDATE_STATUS({
            current: '0.1.47',
            state: { kind: 'ready', version: '0.1.48' },
            phase: 'waiting_for_idle',
            requestId: 'req-wait-3',
            restartWhenIdle: { sessions: 1 },
          }),
        },
      }))

      await restartFleetNodeNow('h1')
      fleetHostEvent('h1', {
        type: 'updates.changed',
        status: UPDATE_STATUS({
          current: '0.1.47',
          state: { kind: 'ready', version: '0.1.48' },
          phase: 'awaiting_confirmation',
          requestId: 'req-unsaved-4',
          confirmation: CONFIRMATION('req-unsaved-4', {
            requestedAt: 6000,
            busy: { sessions: 1, waitableSessions: 1, terminals: 0, unsavedFiles: 2 },
            choices: ['now', 'cancel'],
          }),
        }),
      })

      await new Promise((r) => setTimeout(r, 20))
      expect(hostRequestMock).not.toHaveBeenCalledWith('h1', 'updates.confirm', expect.anything())
      expect(useFleetUpdatesStore.getState().remoteStatuses['h1']?.phase).toBe(
        'awaiting_confirmation',
      )

      // 4. SSH auto-sync (`whenIdle`) is also overridden by explicit restartFleetNodeNow.
      hostRequestMock.mockClear()
      const settingsWithSshAuto = structuredClone(DEFAULT_SETTINGS)
      settingsWithSshAuto.remote.autoUpdateSshDaemons = true
      useSettingsStore.setState({ settings: settingsWithSshAuto, loaded: true })
      useFleetUpdatesStore.setState((s) => ({
        batchActive: false,
        batchMembers: {},
        autoSyncMembers: { h1: true },
        remoteStatuses: {
          ...s.remoteStatuses,
          h1: UPDATE_STATUS({
            current: '0.1.47',
            state: { kind: 'ready', version: '0.1.48' },
            phase: 'waiting_for_idle',
            requestId: 'req-ssh-wait',
            restartWhenIdle: { sessions: 1 },
          }),
        },
      }))

      await restartFleetNodeNow('h1')
      fleetHostEvent('h1', {
        type: 'updates.changed',
        status: UPDATE_STATUS({
          current: '0.1.47',
          state: { kind: 'ready', version: '0.1.48' },
          phase: 'awaiting_confirmation',
          requestId: 'req-ssh-now',
          confirmation: CONFIRMATION('req-ssh-now', { requestedAt: 6500 }),
        }),
      })

      await vi.waitFor(() =>
        expect(hostRequestMock).toHaveBeenCalledWith('h1', 'updates.confirm', {
          requestId: 'req-ssh-now',
          action: 'now',
        }),
      )
    })

    it('does not regress awaiting_confirmation or restarting when an earlier accepted RPC reply resolves late', async () => {
      useFleetUpdatesStore.setState({
        hostInfos: { h1: REMOTE_INFO('0.1.47', true) },
        remoteStatuses: {
          h1: UPDATE_STATUS({
            current: '0.1.47',
            state: { kind: 'ready', version: '0.1.48' },
            phase: 'ready',
          }),
        },
      })

      // Case 1: `updates.restart` RPC reply (`accepted`) resolves AFTER `awaiting_confirmation` event.
      let resolveRestart!: (value: UpdateStatus) => void
      hostRequestMock.mockImplementation(async (_id: string, method: string) => {
        if (method === 'updates.restart') {
          return new Promise<UpdateStatus>((resolve) => {
            resolveRestart = resolve
          })
        }
        return null
      })

      const restartPromise = updateFleetNode('h1')
      await vi.waitFor(() => expect(resolveRestart).toBeDefined())
      fleetHostEvent('h1', {
        type: 'updates.changed',
        status: UPDATE_STATUS({
          current: '0.1.47',
          state: { kind: 'ready', version: '0.1.48' },
          phase: 'awaiting_confirmation',
          requestId: 'req-restart-race',
          confirmation: CONFIRMATION('req-restart-race', { requestedAt: 6800 }),
        }),
      })
      resolveRestart(
        UPDATE_STATUS({
          current: '0.1.47',
          state: { kind: 'ready', version: '0.1.48' },
          phase: 'accepted',
          requestId: 'req-restart-race',
          confirmation: null,
        }),
      )
      await restartPromise
      expect(useFleetUpdatesStore.getState().remoteStatuses['h1']?.phase).toBe(
        'awaiting_confirmation',
      )
      expect(useFleetUpdatesStore.getState().remoteStatuses['h1']?.confirmation?.requestId).toBe(
        'req-restart-race',
      )

      // Case 2: `updates.confirm` RPC reply (`accepted`) resolves AFTER `restarting` event.
      useFleetUpdatesStore.setState({
        hostInfos: { h1: REMOTE_INFO('0.1.47', true) },
        remoteStatuses: {
          h1: UPDATE_STATUS({
            current: '0.1.47',
            state: { kind: 'ready', version: '0.1.48' },
            phase: 'awaiting_confirmation',
            requestId: 'req-race',
            confirmation: CONFIRMATION('req-race', { requestedAt: 7000 }),
          }),
        },
      })

      let resolveConfirm!: (value: UpdateStatus) => void
      hostRequestMock.mockImplementation(async (_id: string, method: string) => {
        if (method === 'updates.confirm') {
          return new Promise<UpdateStatus>((resolve) => {
            resolveConfirm = resolve
          })
        }
        return null
      })

      const confirmPromise = confirmFleetNode('h1', 'req-race', 'now')
      await vi.waitFor(() => expect(resolveConfirm).toBeDefined())

      // `restarting` event arrives before `updates.confirm` RPC reply (`accepted`).
      fleetHostEvent('h1', {
        type: 'updates.changed',
        status: UPDATE_STATUS({
          current: '0.1.47',
          state: { kind: 'ready', version: '0.1.48' },
          phase: 'restarting',
          requestId: 'req-race',
          confirmation: null,
        }),
      })
      expect(useFleetUpdatesStore.getState().restartSessions['h1']).toBeDefined()

      resolveConfirm(
        UPDATE_STATUS({
          current: '0.1.47',
          state: { kind: 'ready', version: '0.1.48' },
          phase: 'accepted',
          requestId: 'req-race',
          confirmation: null,
        }),
      )
      await confirmPromise

      expect(useFleetUpdatesStore.getState().remoteStatuses['h1']?.phase).toBe('restarting')
      expect(useFleetUpdatesStore.getState().restartSessions['h1']).toBeDefined()
    })
  })
})
