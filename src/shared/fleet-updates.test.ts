import { describe, expect, it } from 'vitest'
import type { UpdateConfirmationRequest, UpdateStatus } from './updates'
import {
  compareFleetVersions,
  deriveFleetNode,
  deriveFleetSummary,
  FLEET_RESTART_TIMEOUT_MS,
  shouldAutoConfirmRemote,
  type FleetNodeInput,
} from './fleet-updates'

const baseStatus = (overrides: Partial<UpdateStatus> = {}): UpdateStatus => ({
  state: { kind: 'idle', checkedAt: 1000 },
  mode: 'install',
  readOnly: false,
  current: '0.1.41',
  updatedFrom: null,
  dismissed: null,
  restartWhenIdle: null,
  phase: 'idle',
  ...overrides,
})

const baseInput = (overrides: Partial<FleetNodeInput> = {}): FleetNodeInput => ({
  id: 'host-1',
  name: 'Mac Studio',
  platform: 'darwin',
  isSelf: false,
  currentVersion: '0.1.41',
  connection: { state: 'online', address: { host: '10.0.0.2', port: 4444 } },
  hasSsh: false,
  hostInfo: {
    name: 'Kettu',
    version: '0.1.41',
    system: 'macOS',
    userDataPath: '/tmp',
    isPackaged: true,
    sharing: true,
    updates: true,
    remoteUpdateFlow: true,
    remoteSwitch: true,
    remoteReset: true,
    thumbnails: true,
  },
  status: baseStatus({
    state: { kind: 'available', version: '0.1.43', mode: 'install' },
    phase: 'available',
  }),
  sshUpdate: null,
  restartSession: null,
  completedFromVersion: null,
  completedToVersion: null,
  localError: null,
  busySessions: 0,
  fleetLatestVersion: '0.1.43',
  inBatch: false,
  batchSkipped: false,
  now: 10_000,
  ...overrides,
})

describe('fleet-updates pure model', () => {
  it('compares semver versions accurately', () => {
    expect(compareFleetVersions('0.1.43', '0.1.41')).toBeGreaterThan(0)
    expect(compareFleetVersions('v0.1.43', '0.1.43')).toBe(0)
    expect(compareFleetVersions('0.1.40', '0.1.43')).toBeLessThan(0)
  })

  it('never auto-confirms when unsaved files are present, even under now strategy', () => {
    const confirmation: UpdateConfirmationRequest = {
      requestId: 'req-1',
      version: '0.1.43',
      initiator: { kind: 'remote', deviceId: 'd1', deviceName: 'MBP' },
      busy: { sessions: 1, waitableSessions: 0, terminals: 0, unsavedFiles: 2 },
      choices: ['now', 'cancel'],
      requestedAt: 1000,
    }
    expect(shouldAutoConfirmRemote(confirmation, 'now', true)).toBeNull()
    expect(shouldAutoConfirmRemote(confirmation, 'whenIdle', true)).toBeNull()
  })

  it('auto-confirms whenIdle or now according to strategy when no unsaved files exist', () => {
    const confirmation: UpdateConfirmationRequest = {
      requestId: 'req-2',
      version: '0.1.43',
      initiator: { kind: 'remote', deviceId: 'd1', deviceName: 'MBP' },
      busy: { sessions: 2, waitableSessions: 2, terminals: 0, unsavedFiles: 0 },
      choices: ['now', 'whenIdle', 'cancel'],
      requestedAt: 1000,
    }
    expect(shouldAutoConfirmRemote(confirmation, 'whenIdle', true)).toBe('whenIdle')
    expect(shouldAutoConfirmRemote(confirmation, 'now', true)).toBe('now')
    expect(shouldAutoConfirmRemote(confirmation, 'downloadOnly', true)).toBeNull()
    expect(shouldAutoConfirmRemote(confirmation, 'whenIdle', false)).toBeNull()
  })

  it('keeps restarting hosts out of offline state across disconnect and flags timeout past 90s', () => {
    const restarting = deriveFleetNode(
      baseInput({
        connection: { state: 'offline' },
        restartSession: {
          fromVersion: '0.1.41',
          targetVersion: '0.1.43',
          startedAt: 1000,
          sawDisconnect: true,
        },
        now: 25_000,
      }),
    )
    expect(restarting.phase).toBe('restarting')
    expect(restarting.restartTimedOut).toBe(false)
    expect(restarting.inPrimaryList).toBe(true)

    const timedOut = deriveFleetNode(
      baseInput({
        connection: { state: 'offline' },
        restartSession: {
          fromVersion: '0.1.41',
          targetVersion: '0.1.43',
          startedAt: 1000,
          sawDisconnect: true,
        },
        now: 1000 + FLEET_RESTART_TIMEOUT_MS + 1000,
      }),
    )
    expect(timedOut.phase).toBe('restarting')
    expect(timedOut.restartTimedOut).toBe(true)
  })

  it('classifies legacy non-SSH daemon, offline, dev, and link-only hosts transparently as skipped', () => {
    const oldDaemon = deriveFleetNode(
      baseInput({
        hasSsh: false,
        hostInfo: { ...baseInput().hostInfo!, updates: false, remoteUpdateFlow: false },
        status: null,
      }),
    )
    expect(oldDaemon.channel).toBe('manual-daemon')
    expect(oldDaemon.skipReason).toBe('old_daemon')
    expect(oldDaemon.manualCommand).toBe('kettu update')
    expect(oldDaemon.canTrigger).toBe(false)

    const offline = deriveFleetNode(baseInput({ connection: { state: 'offline' } }))
    expect(offline.skipReason).toBe('offline')
    expect(offline.inPrimaryList).toBe(false)

    const dev = deriveFleetNode(
      baseInput({
        status: baseStatus({ state: { kind: 'off', reason: 'development' }, phase: 'off' }),
      }),
    )
    expect(dev.skipReason).toBe('development')

    const link = deriveFleetNode(
      baseInput({
        status: baseStatus({
          mode: 'link',
          state: { kind: 'available', version: '0.1.43', mode: 'link' },
          phase: 'available',
        }),
      }),
    )
    expect(link.skipReason).toBe('link_only')
  })

  it('holds self restart until all remote nodes settle, then promotes overallPhase to self_ready', () => {
    const selfReady = deriveFleetNode(
      baseInput({
        id: null,
        name: 'MacBook Pro',
        isSelf: true,
        connection: null,
        status: baseStatus({ state: { kind: 'ready', version: '0.1.43' }, phase: 'ready' }),
        inBatch: true,
      }),
    )
    const remoteDownloading = deriveFleetNode(
      baseInput({
        id: 'h1',
        name: 'Win Workstation',
        status: baseStatus({
          state: { kind: 'downloading', version: '0.1.43', percent: 45, manual: true },
          phase: 'downloading',
          progress: 45,
        }),
        inBatch: true,
      }),
    )

    const whileRemoteRuns = deriveFleetSummary([selfReady, remoteDownloading], {
      checkingAll: false,
      batchActive: true,
    })
    expect(whileRemoteRuns.shouldHoldSelfRestart).toBe(true)
    expect(whileRemoteRuns.overallPhase).toBe('running')

    const remoteWaitingIdle = deriveFleetNode(
      baseInput({
        id: 'h1',
        name: 'Mac Studio',
        status: baseStatus({
          state: { kind: 'ready', version: '0.1.43' },
          phase: 'waiting_for_idle',
          restartWhenIdle: { sessions: 2 },
        }),
        inBatch: true,
      }),
    )
    const onceRemoteSettled = deriveFleetSummary([selfReady, remoteWaitingIdle], {
      checkingAll: false,
      batchActive: true,
    })
    expect(onceRemoteSettled.shouldHoldSelfRestart).toBe(false)
    expect(onceRemoteSettled.overallPhase).toBe('self_ready')
  })

  it('maps a legacy SSH daemon deferring auto-update for busy work to waiting_idle', () => {
    const waiting = deriveFleetNode(
      baseInput({
        id: 'ssh-1',
        name: 'Build Box',
        platform: 'linux',
        currentVersion: '0.1.40',
        hasSsh: true,
        hostInfo: {
          ...baseInput().hostInfo!,
          version: '0.1.40',
          updates: false,
          remoteUpdateFlow: false,
        },
        status: null,
        legacySshWaiting: { targetVersion: '0.1.42', sessions: 2, terminals: 1 },
      }),
    )
    expect(waiting.channel).toBe('ssh')
    expect(waiting.phase).toBe('waiting_idle')
    expect(waiting.targetVersion).toBe('0.1.42')
    expect(waiting.busySessions).toBe(2)
    expect(waiting.busyTerminals).toBe(1)
    expect(waiting.canTrigger).toBe(false)
    expect(waiting.inPrimaryList).toBe(true)
  })
})
