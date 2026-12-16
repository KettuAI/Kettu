import { describe, expect, it } from 'vitest'
import type { HostInfo } from './remote/host-admin'
import type { UpdateStatus } from './updates'
import {
  deriveFleetNode,
  deriveFleetSummary,
  FLEET_REMOTE_CHECK_STALE_MS,
  fleetLatestForChannel,
  isFleetChannelCompatible,
  needsRemoteUpdateCheck,
  type FleetNodeInput,
} from './fleet-updates'

const NOW = 1_700_000_000_000

function makeStatus(overrides: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    current: '0.1.65',
    mode: 'install',
    readOnly: false,
    dismissed: null,
    updatedFrom: null,
    restartWhenIdle: null,
    phase: 'idle',
    state: { kind: 'idle', checkedAt: null },
    ...overrides,
  }
}

function makeHostInfo(overrides: Partial<HostInfo> = {}): HostInfo {
  return {
    name: 'Ubuntu Box',
    version: '0.1.65',
    system: 'Linux 6.8 (x64)',
    userDataPath: '/home/user/.local/share/kettu',
    isPackaged: true,
    sharing: false,
    updates: true,
    remoteSwitch: false,
    remoteReset: true,
    thumbnails: false,
    ...overrides,
  }
}

function makeRemoteInput(overrides: Partial<FleetNodeInput> = {}): FleetNodeInput {
  return {
    id: 'remote-ubuntu',
    name: 'Ubuntu Box',
    platform: 'linux',
    isSelf: false,
    currentVersion: '0.1.65',
    connection: { state: 'online', relay: 'self' },
    hasSsh: false,
    hostInfo: makeHostInfo(),
    status: makeStatus(),
    sshUpdate: null,
    restartSession: null,
    completedFromVersion: null,
    completedToVersion: null,
    localError: null,
    busySessions: 0,
    fleetLatestVersion: '0.1.67',
    selfVersion: '0.1.67',
    inBatch: false,
    batchSkipped: false,
    now: NOW,
    ...overrides,
  }
}

describe('needsRemoteUpdateCheck', () => {
  it('triggers an initial check when a paired daemon is idle with checkedAt: null', () => {
    expect(
      needsRemoteUpdateCheck(makeStatus({ state: { kind: 'idle', checkedAt: null } }), NOW),
    ).toBe(true)
  })

  it('triggers a refresh check when the last check is older than the stale threshold', () => {
    const staleStatus = makeStatus({
      state: { kind: 'idle', checkedAt: NOW - FLEET_REMOTE_CHECK_STALE_MS },
    })
    const freshStatus = makeStatus({
      state: { kind: 'idle', checkedAt: NOW - FLEET_REMOTE_CHECK_STALE_MS + 1_000 },
    })
    expect(needsRemoteUpdateCheck(staleStatus, NOW)).toBe(true)
    expect(needsRemoteUpdateCheck(freshStatus, NOW)).toBe(false)
  })

  it('triggers a check when an idle remote host trails fleetLatestVersion even with a recent checkedAt', () => {
    const recentLagging = makeStatus({
      current: '0.1.65',
      state: { kind: 'idle', checkedAt: NOW - 60_000 },
    })
    expect(needsRemoteUpdateCheck(recentLagging, NOW, { fleetLatestVersion: '0.1.67' })).toBe(true)
    expect(needsRemoteUpdateCheck(recentLagging, NOW, { fleetLatestVersion: '0.1.65' })).toBe(false)
  })

  it('does not trigger checks for null or non-idle updater states', () => {
    expect(needsRemoteUpdateCheck(null, NOW)).toBe(false)
    expect(
      needsRemoteUpdateCheck(
        makeStatus({ state: { kind: 'available', version: '0.1.67', mode: 'install' } }),
        NOW,
      ),
    ).toBe(false)
    expect(
      needsRemoteUpdateCheck(
        makeStatus({
          state: { kind: 'downloading', version: '0.1.67', percent: 40, manual: true },
        }),
        NOW,
      ),
    ).toBe(false)
    expect(
      needsRemoteUpdateCheck(makeStatus({ state: { kind: 'off', reason: 'development' } }), NOW),
    ).toBe(false)
  })
})

describe('deriveFleetNode paired remote version comparison', () => {
  it('marks a lagging paired remote host in idle(checkedAt: null) as available instead of uptodate', () => {
    const node = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.65',
        fleetLatestVersion: '0.1.67',
        status: makeStatus({ current: '0.1.65', state: { kind: 'idle', checkedAt: null } }),
      }),
    )

    expect(node.channel).toBe('remote-admin')
    expect(node.phase).toBe('available')
    expect(node.targetVersion).toBe('0.1.67')
    expect(node.canTrigger).toBe(true)
    expect(node.inPrimaryList).toBe(true)
    expect(node.skipReason).toBeNull()
  })

  it('marks a lagging paired remote host as available even when idle has a non-null checkedAt', () => {
    const node = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.65',
        fleetLatestVersion: '0.1.67',
        status: makeStatus({ current: '0.1.65', state: { kind: 'idle', checkedAt: NOW - 30_000 } }),
      }),
    )

    expect(node.phase).toBe('available')
    expect(node.targetVersion).toBe('0.1.67')
    expect(node.canTrigger).toBe(true)
    expect(node.inPrimaryList).toBe(true)
  })

  it('treats a non-lagging paired remote host with idle(checkedAt: null) as unknown, not uptodate or manual', () => {
    const node = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.67',
        fleetLatestVersion: '0.1.67',
        status: makeStatus({ current: '0.1.67', state: { kind: 'idle', checkedAt: null } }),
      }),
    )

    expect(node.phase).toBe('unknown')
    expect(node.skipReason).toBeNull()
    expect(node.canTrigger).toBe(false)
    expect(node.inPrimaryList).toBe(false)

    const summary = deriveFleetSummary([node], { checkingAll: false, batchActive: false })
    expect(summary.counts.manual).toBe(0)
    expect(summary.counts.uptodate).toBe(0)
  })

  it('marks a checked non-lagging paired remote host as uptodate', () => {
    const node = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.67',
        fleetLatestVersion: '0.1.67',
        status: makeStatus({ current: '0.1.67', state: { kind: 'idle', checkedAt: NOW - 10_000 } }),
      }),
    )

    expect(node.phase).toBe('uptodate')
    expect(node.skipReason).toBe('uptodate')
    expect(node.canTrigger).toBe(false)
    expect(node.inPrimaryList).toBe(false)
  })

  it('clears failed and legacy manual attention states once explicitly skipped in batch', () => {
    const skippedFailed = deriveFleetNode(
      makeRemoteInput({
        status: makeStatus({
          current: '0.1.65',
          state: { kind: 'error', message: 'network error', manual: true },
        }),
        batchSkipped: true,
      }),
    )
    expect(skippedFailed.phase).toBe('skipped')
    expect(skippedFailed.inPrimaryList).toBe(false)
    expect(skippedFailed.canTrigger).toBe(false)

    const skippedOldDaemon = deriveFleetNode(
      makeRemoteInput({
        hostInfo: makeHostInfo({
          name: 'Old Box',
          version: '0.1.60',
          updates: false,
        }),
        currentVersion: '0.1.60',
        status: null,
        batchSkipped: true,
      }),
    )
    expect(skippedOldDaemon.phase).toBe('skipped')
    expect(skippedOldDaemon.skipReason).toBeNull()
  })

  it('computes summary progressPercent only over participating clients (#6131)', () => {
    const untouchedAvailable = deriveFleetNode(
      makeRemoteInput({
        id: 'remote-idle',
        name: 'Idle Box',
        status: makeStatus({
          current: '0.1.65',
          state: { kind: 'available', version: '0.1.67', mode: 'install' },
        }),
        inBatch: false,
      }),
    )
    const activeDownloading = deriveFleetNode(
      makeRemoteInput({
        id: 'remote-busy',
        name: 'Busy Box',
        status: makeStatus({
          current: '0.1.65',
          state: { kind: 'downloading', version: '0.1.67', percent: 50, manual: true },
        }),
        inBatch: false,
      }),
    )

    const summary = deriveFleetSummary([untouchedAvailable, activeDownloading], {
      checkingAll: false,
      batchActive: false,
    })
    expect(summary.primaryNodes).toHaveLength(2)
    // Only the downloading node (50 * 0.8 = 40) is participating; the untouched available node does not dilute it to 20.
    expect(summary.progressPercent).toBe(40)
  })
})

describe('multi-host beta/stable channel isolation (#6490)', () => {
  it('isolates fleetLatestForChannel so beta versions never bleed into stable', () => {
    expect(isFleetChannelCompatible('stable', 'beta')).toBe(false)
    expect(isFleetChannelCompatible('stable', 'stable')).toBe(true)
    expect(isFleetChannelCompatible('beta', 'beta')).toBe(true)
    expect(isFleetChannelCompatible('beta', 'stable')).toBe(true)

    const mixed = { stable: '0.1.77', beta: '0.1.78' }
    expect(fleetLatestForChannel(mixed, 'stable')).toBe('0.1.77')
    expect(fleetLatestForChannel(mixed, 'beta')).toBe('0.1.78')

    // Beta nodes still see a newer stable version when no higher beta exists.
    expect(fleetLatestForChannel({ stable: '0.1.79', beta: '0.1.78' }, 'beta')).toBe('0.1.79')
    expect(fleetLatestForChannel({ stable: null, beta: '0.1.78' }, 'stable')).toBeNull()
  })

  it('does not re-trigger needsRemoteUpdateCheck on stable hosts for a beta-only version or confirmed idle target', () => {
    const stableRemote = makeStatus({
      current: '0.1.77',
      channel: 'stable',
      state: { kind: 'idle', checkedAt: NOW - 60_000 },
    })
    const betaRemote = makeStatus({
      current: '0.1.77',
      channel: 'beta',
      state: { kind: 'idle', checkedAt: NOW - 60_000 },
    })

    expect(
      needsRemoteUpdateCheck(stableRemote, NOW, {
        fleetLatestVersion: '0.1.78',
        fleetLatestChannel: 'beta',
      }),
    ).toBe(false)
    expect(
      needsRemoteUpdateCheck(stableRemote, NOW, {
        fleetLatestByChannel: { stable: '0.1.77', beta: '0.1.78' },
      }),
    ).toBe(false)
    expect(
      needsRemoteUpdateCheck(betaRemote, NOW, {
        fleetLatestByChannel: { stable: '0.1.77', beta: '0.1.78' },
      }),
    ).toBe(true)

    // Confirmed idle suppresses repeated checks for the same target, but resumes for a newer one.
    expect(
      needsRemoteUpdateCheck(stableRemote, NOW, {
        fleetLatestVersion: '0.1.78',
        fleetLatestChannel: 'stable',
        confirmedIdleVersion: '0.1.78',
      }),
    ).toBe(false)
    expect(
      needsRemoteUpdateCheck(stableRemote, NOW, {
        fleetLatestVersion: '0.1.79',
        fleetLatestChannel: 'stable',
        confirmedIdleVersion: '0.1.78',
      }),
    ).toBe(true)
  })

  it('keeps stable idle, error, and legacy SSH remote hosts from adopting beta target versions', () => {
    const stableIdle = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.77',
        fleetLatestVersion: '0.1.78',
        fleetLatestChannel: 'beta',
        selfVersion: '0.1.78',
        selfChannel: 'beta',
        status: makeStatus({
          current: '0.1.77',
          channel: 'stable',
          state: { kind: 'idle', checkedAt: NOW - 10_000 },
        }),
      }),
    )
    expect(stableIdle.phase).toBe('uptodate')
    expect(stableIdle.targetVersion).toBeNull()
    expect(stableIdle.canTrigger).toBe(false)
    expect(stableIdle.inPrimaryList).toBe(false)

    const stableError = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.77',
        fleetLatestVersion: '0.1.78',
        fleetLatestChannel: 'beta',
        status: makeStatus({
          current: '0.1.77',
          channel: 'stable',
          state: { kind: 'error', message: 'timeout', manual: true },
        }),
      }),
    )
    expect(stableError.phase).toBe('failed')
    expect(stableError.targetVersion).toBeNull()

    const legacySsh = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.77',
        hasSsh: true,
        hostInfo: makeHostInfo({ version: '0.1.77', updates: false }),
        status: null,
        fleetLatestVersion: '0.1.78',
        fleetLatestChannel: 'beta',
        selfVersion: '0.1.78',
        selfChannel: 'beta',
      }),
    )
    expect(legacySsh.phase).toBe('uptodate')
    expect(legacySsh.targetVersion).toBeNull()
    expect(legacySsh.canTrigger).toBe(false)
  })

  it('stops bouncing an idle remote host back to available once updates.check confirms idle', () => {
    const confirmedIdle = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.77',
        fleetLatestVersion: '0.1.78',
        fleetLatestChannel: 'stable',
        confirmedIdleVersion: '0.1.78',
        status: makeStatus({
          current: '0.1.77',
          channel: 'stable',
          state: { kind: 'idle', checkedAt: NOW },
        }),
      }),
    )
    expect(confirmedIdle.phase).toBe('uptodate')
    expect(confirmedIdle.canTrigger).toBe(false)
    expect(confirmedIdle.targetVersion).toBeNull()

    // Once a newer version on the same channel appears, the host shows available again.
    const newerRelease = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.77',
        fleetLatestVersion: '0.1.79',
        fleetLatestChannel: 'stable',
        confirmedIdleVersion: '0.1.78',
        status: makeStatus({
          current: '0.1.77',
          channel: 'stable',
          state: { kind: 'idle', checkedAt: NOW },
        }),
      }),
    )
    expect(newerRelease.phase).toBe('available')
    expect(newerRelease.targetVersion).toBe('0.1.79')
    expect(newerRelease.canTrigger).toBe(true)
  })
})
