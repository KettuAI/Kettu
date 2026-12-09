import { describe, expect, it } from 'vitest'
import type { UpdateConfirmationRequest, UpdateStatus } from './updates'
import {
  blocksLocalRestart,
  compareFleetVersions,
  deriveFleetNode,
  deriveFleetSummary,
  evaluateRestartSession,
  FLEET_RESTART_INCOMPLETE_ERROR,
  FLEET_RESTART_SESSION_TTL_MS,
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

  it('converges an online host stuck on the old version out of restarting on timeout or reconnect', () => {
    // 1. Legacy/foreground SSH host staying online on old version converges to failed past 90s.
    const sshGrace = deriveFleetNode(
      baseInput({
        hasSsh: true,
        hostInfo: { ...baseInput().hostInfo!, version: '0.1.44', updates: false },
        currentVersion: '0.1.44',
        status: null,
        restartSession: {
          fromVersion: '0.1.44',
          targetVersion: '0.1.45',
          startedAt: 1000,
          sawDisconnect: false,
        },
        now: 30_000,
      }),
    )
    expect(sshGrace.phase).toBe('restarting')
    expect(sshGrace.restartTimedOut).toBe(false)

    const sshOnlineTimedOut = deriveFleetNode(
      baseInput({
        hasSsh: true,
        hostInfo: { ...baseInput().hostInfo!, version: '0.1.44', updates: false },
        currentVersion: '0.1.44',
        status: null,
        restartSession: {
          fromVersion: '0.1.44',
          targetVersion: '0.1.45',
          startedAt: 1000,
          sawDisconnect: false,
        },
        now: 1000 + FLEET_RESTART_TIMEOUT_MS,
      }),
    )
    expect(sshOnlineTimedOut.phase).toBe('failed')
    expect(sshOnlineTimedOut.error).toBe(FLEET_RESTART_INCOMPLETE_ERROR)
    expect(sshOnlineTimedOut.restartTimedOut).toBe(false)
    expect(sshOnlineTimedOut.canTrigger).toBe(true)

    // 2. Host that disconnected and reconnected still on the old version fails immediately.
    const sshReconnectedSame = deriveFleetNode(
      baseInput({
        hasSsh: true,
        hostInfo: { ...baseInput().hostInfo!, version: '0.1.44', updates: false },
        currentVersion: '0.1.44',
        status: null,
        restartSession: {
          fromVersion: '0.1.44',
          targetVersion: '0.1.45',
          startedAt: 1000,
          sawDisconnect: true,
        },
        now: 15_000,
      }),
    )
    expect(sshReconnectedSame.phase).toBe('failed')
    expect(sshReconnectedSame.error).toBe(FLEET_RESTART_INCOMPLETE_ERROR)
    expect(sshReconnectedSame.canTrigger).toBe(true)

    // 3. Remote-admin host reconnecting in idle/available on the old version fails immediately.
    const adminReconnectedIdle = deriveFleetNode(
      baseInput({
        currentVersion: '0.1.44',
        hostInfo: { ...baseInput().hostInfo!, version: '0.1.44', updates: true },
        status: baseStatus({
          current: '0.1.44',
          state: { kind: 'idle', checkedAt: 12_000 },
          phase: 'idle',
        }),
        restartSession: {
          fromVersion: '0.1.44',
          targetVersion: '0.1.45',
          startedAt: 1000,
          sawDisconnect: true,
        },
        now: 15_000,
      }),
    )
    expect(adminReconnectedIdle.phase).toBe('failed')
    expect(adminReconnectedIdle.error).toBe(FLEET_RESTART_INCOMPLETE_ERROR)
    expect(adminReconnectedIdle.canTrigger).toBe(true)

    // 4. Remote-admin host stuck online reporting phase='restarting' past 90s (and past TTL) fails.
    const stuckRestartingStatus = baseStatus({
      current: '0.1.44',
      state: { kind: 'ready', version: '0.1.45' },
      phase: 'restarting',
    })
    for (const now of [
      1000 + FLEET_RESTART_TIMEOUT_MS,
      1000 + FLEET_RESTART_SESSION_TTL_MS + 5_000,
    ]) {
      const stuck = deriveFleetNode(
        baseInput({
          currentVersion: '0.1.44',
          hostInfo: { ...baseInput().hostInfo!, version: '0.1.44', updates: true },
          status: stuckRestartingStatus,
          restartSession: {
            fromVersion: '0.1.44',
            targetVersion: '0.1.45',
            startedAt: 1000,
            sawDisconnect: false,
          },
          now,
        }),
      )
      expect(stuck.phase).toBe('failed')
      expect(stuck.error).toBe(FLEET_RESTART_INCOMPLETE_ERROR)
      expect(stuck.restartTimedOut).toBe(false)
    }

    // 5. Transient disconnect blip while still actively restarting within 90s stays restarting.
    const blip = deriveFleetNode(
      baseInput({
        currentVersion: '0.1.44',
        hostInfo: { ...baseInput().hostInfo!, version: '0.1.44', updates: true },
        status: stuckRestartingStatus,
        restartSession: {
          fromVersion: '0.1.44',
          targetVersion: '0.1.45',
          startedAt: 1000,
          sawDisconnect: true,
        },
        now: 20_000,
      }),
    )
    expect(blip.phase).toBe('restarting')
    expect(blip.restartTimedOut).toBe(false)
  })

  it('converges a genuinely upgraded host to updated even before completedToVersion is recorded', () => {
    const upgraded = deriveFleetNode(
      baseInput({
        currentVersion: '0.1.45',
        hostInfo: { ...baseInput().hostInfo!, version: '0.1.44', updates: true },
        status: baseStatus({
          current: '0.1.44',
          state: { kind: 'ready', version: '0.1.45' },
          phase: 'restarting',
        }),
        restartSession: {
          fromVersion: '0.1.44',
          targetVersion: '0.1.45',
          startedAt: 1000,
          sawDisconnect: true,
        },
        now: 25_000,
      }),
    )
    expect(upgraded.phase).toBe('updated')
    expect(upgraded.currentVersion).toBe('0.1.45')
    expect(upgraded.updatedFrom).toBe('0.1.44')
    expect(upgraded.restartTimedOut).toBe(false)
    expect(
      evaluateRestartSession({
        session: {
          fromVersion: '0.1.44',
          targetVersion: '0.1.45',
          startedAt: 1000,
          sawDisconnect: true,
        },
        currentVersion: '0.1.45',
        hostInfo: null,
        status: null,
        online: true,
        sshUpdateState: null,
        now: 25_000,
      }),
    ).toEqual({ kind: 'completed', toVersion: '0.1.45' })
  })

  it('does not permanently block local restart on timed-out, failed, or TTL-expired remote restarts', () => {
    const selfReady = deriveFleetNode(
      baseInput({
        id: null,
        name: 'MacBook Pro',
        isSelf: true,
        connection: null,
        status: baseStatus({ state: { kind: 'ready', version: '0.1.45' }, phase: 'ready' }),
        inBatch: true,
      }),
    )

    // Offline remote past 90s timeout: stays attention-flagged but no longer blocks local restart.
    const offlineTimedOut = deriveFleetNode(
      baseInput({
        id: 'h1',
        connection: { state: 'offline' },
        restartSession: {
          fromVersion: '0.1.44',
          targetVersion: '0.1.45',
          startedAt: 1000,
          sawDisconnect: true,
        },
        now: 1000 + FLEET_RESTART_TIMEOUT_MS + 1000,
      }),
    )
    expect(offlineTimedOut.phase).toBe('restarting')
    expect(offlineTimedOut.restartTimedOut).toBe(true)
    expect(blocksLocalRestart(offlineTimedOut.phase, offlineTimedOut.restartTimedOut)).toBe(false)

    const summaryTimedOut = deriveFleetSummary([selfReady, offlineTimedOut], {
      checkingAll: false,
      batchActive: true,
    })
    expect(summaryTimedOut.shouldHoldSelfRestart).toBe(false)
    expect(summaryTimedOut.overallPhase).toBe('attention')
    expect(summaryTimedOut.counts.needsAttention).toBe(1)
    expect(summaryTimedOut.counts.failed).toBe(0)

    // Offline remote past hard 15m TTL: expires cleanly to offline/skipped and promotes self_ready.
    const offlineExpired = deriveFleetNode(
      baseInput({
        id: 'h1',
        connection: { state: 'offline' },
        restartSession: {
          fromVersion: '0.1.44',
          targetVersion: '0.1.45',
          startedAt: 1000,
          sawDisconnect: true,
        },
        now: 1000 + FLEET_RESTART_SESSION_TTL_MS + 1000,
      }),
    )
    expect(offlineExpired.phase).toBe('skipped')
    expect(offlineExpired.skipReason).toBe('offline')
    expect(offlineExpired.restartTimedOut).toBe(false)

    const summaryExpired = deriveFleetSummary([selfReady, offlineExpired], {
      checkingAll: false,
      batchActive: true,
    })
    expect(summaryExpired.shouldHoldSelfRestart).toBe(false)
    expect(summaryExpired.overallPhase).toBe('self_ready')

    // Online remote stalled past 90s: fails cleanly without double-counting attention + failed.
    const onlineStalled = deriveFleetNode(
      baseInput({
        id: 'h1',
        currentVersion: '0.1.44',
        hostInfo: { ...baseInput().hostInfo!, version: '0.1.44', updates: false },
        hasSsh: true,
        status: null,
        restartSession: {
          fromVersion: '0.1.44',
          targetVersion: '0.1.45',
          startedAt: 1000,
          sawDisconnect: false,
        },
        now: 1000 + FLEET_RESTART_TIMEOUT_MS + 1000,
      }),
    )
    const summaryStalled = deriveFleetSummary([selfReady, onlineStalled], {
      checkingAll: false,
      batchActive: true,
    })
    expect(summaryStalled.shouldHoldSelfRestart).toBe(false)
    expect(summaryStalled.overallPhase).toBe('attention')
    expect(summaryStalled.counts.failed).toBe(1)
    expect(summaryStalled.counts.needsAttention).toBe(0)
  })

  it('does not offer an uncompletable SSH update when selfVersion does not exceed the remote daemon', () => {
    const beforeSelfUpgrade = deriveFleetNode(
      baseInput({
        id: 'cpu-dev',
        platform: 'linux',
        currentVersion: '0.1.44',
        hasSsh: true,
        hostInfo: { ...baseInput().hostInfo!, version: '0.1.44', updates: false },
        status: null,
        fleetLatestVersion: '0.1.45',
        selfVersion: '0.1.44',
      }),
    )
    expect(beforeSelfUpgrade.canTrigger).toBe(false)
    expect(beforeSelfUpgrade.phase).toBe('skipped')
    expect(beforeSelfUpgrade.skipReason).toBe('old_daemon')
    expect(beforeSelfUpgrade.manualCommand).toBe('kettu update')

    const afterSelfUpgrade = deriveFleetNode(
      baseInput({
        id: 'cpu-dev',
        platform: 'linux',
        currentVersion: '0.1.44',
        hasSsh: true,
        hostInfo: { ...baseInput().hostInfo!, version: '0.1.44', updates: false },
        status: null,
        fleetLatestVersion: '0.1.45',
        selfVersion: '0.1.45',
      }),
    )
    expect(afterSelfUpgrade.channel).toBe('ssh')
    expect(afterSelfUpgrade.phase).toBe('available')
    expect(afterSelfUpgrade.targetVersion).toBe('0.1.45')
    expect(afterSelfUpgrade.canTrigger).toBe(true)
  })

  it('存在后台终端或 cgroup 进程时禁止自动确认，并在节点快照中透传受影响摘要与警示标志', () => {
    const confirmation = {
      requestId: 'req-bg-1',
      version: '0.1.60',
      initiator: { kind: 'remote' as const, deviceId: 'd1', deviceName: 'Mac' },
      busy: {
        sessions: 0,
        waitableSessions: 0,
        terminals: 2,
        backgroundTerminals: 1,
        terminalDetails: [
          { title: 'npm run dev', projectPath: '/repo/web' },
          { title: 'sleep 7777', pid: 7777, background: true },
        ],
        systemdCgroupKill: true,
        unsavedFiles: 0,
      },
      choices: ['now' as const, 'cancel' as const],
      requestedAt: 1000,
    }

    // 即使在批量更新下选择了 now 或 whenIdle，也不得静默终止后台终端进程。
    expect(shouldAutoConfirmRemote(confirmation, 'now', true)).toBeNull()
    expect(shouldAutoConfirmRemote(confirmation, 'whenIdle', true)).toBeNull()

    const node = deriveFleetNode(
      baseInput({
        id: 'linux-dev',
        platform: 'linux',
        status: {
          state: { kind: 'ready', version: '0.1.60' },
          mode: 'install',
          readOnly: false,
          current: '0.1.59',
          updatedFrom: null,
          dismissed: null,
          restartWhenIdle: null,
          phase: 'awaiting_confirmation',
          requestId: 'req-bg-1',
          confirmation,
        },
      }),
    )

    expect(node.phase).toBe('awaiting_confirmation')
    expect(node.busyTerminals).toBe(2)
    expect(node.backgroundTerminals).toBe(1)
    expect(node.systemdCgroupKill).toBe(true)
    expect(node.terminalDetails).toEqual(confirmation.busy.terminalDetails)
  })
})
