import { describe, expect, it } from 'vitest'
import type { HostInfo } from './remote/host-admin'
import { skippableVersion, type UpdateStatus } from './updates'
import {
  canAnswerUpdateConfirmation,
  canOfferSelfVersionToHost,
  compareFleetVersions,
  computeFleetLatestByChannel,
  deriveFleetNode,
  deriveFleetRestartTaskPlan,
  deriveFleetSummary,
  evaluateRemoteUpdateResponse,
  FLEET_CONFIRM_TIMEOUT_ERROR,
  FLEET_REMOTE_CHECK_STALE_MS,
  FLEET_UPDATE_NOT_STARTED_ERROR,
  fleetLatestForChannel,
  isConfirmationOutcomeSatisfied,
  isFleetChannelCompatible,
  isStaleRemoteUpdateStatus,
  isTrackedFleetClientNode,
  needsRemoteUpdateCheck,
  shouldAutoConfirmRemote,
  type FleetNodeInput,
} from './fleet-updates'
import {
  deriveFleetCombinedView,
  deriveFleetHarnessSummary,
  fleetHarnessKey,
  type FleetHarnessBatchEntry,
} from './fleet-harness-updates'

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
  it('keeps an unchecked idle paired remote host as unknown instead of fabricating available from fleetLatestVersion', () => {
    const node = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.65',
        fleetLatestVersion: '0.1.67',
        status: makeStatus({ current: '0.1.65', state: { kind: 'idle', checkedAt: null } }),
      }),
    )

    expect(node.channel).toBe('remote-admin')
    expect(node.phase).toBe('unknown')
    expect(node.targetVersion).toBeNull()
    expect(node.canTrigger).toBe(false)
    expect(node.inPrimaryList).toBe(false)
    expect(node.skipReason).toBeNull()
  })

  it('keeps a checked idle paired remote host as uptodate until its own updater reports available', () => {
    const node = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.65',
        fleetLatestVersion: '0.1.67',
        status: makeStatus({ current: '0.1.65', state: { kind: 'idle', checkedAt: NOW - 30_000 } }),
      }),
    )

    expect(node.phase).toBe('uptodate')
    expect(node.targetVersion).toBeNull()
    expect(node.canTrigger).toBe(false)
    expect(node.inPrimaryList).toBe(false)
    expect(node.skipReason).toBe('uptodate')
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

describe('a version skipped on one computer (#7435)', () => {
  const offered = (overrides: Partial<UpdateStatus> = {}): UpdateStatus =>
    makeStatus({
      phase: 'available',
      state: { kind: 'available', version: '0.1.67', mode: 'install' },
      skipped: null,
      ...overrides,
    })

  it('takes only that computer out of what is offered', () => {
    const skipped = deriveFleetNode(makeRemoteInput({ status: offered({ skipped: '0.1.67' }) }))
    const other = deriveFleetNode(makeRemoteInput({ id: 'remote-2', status: offered() }))
    expect(skipped).toMatchObject({
      phase: 'skipped',
      skipReason: 'version_skipped',
      targetVersion: '0.1.67',
      inPrimaryList: false,
      canTrigger: false,
    })
    expect(other).toMatchObject({ phase: 'available', inPrimaryList: true })
    expect(
      deriveFleetSummary([skipped, other], { checkingAll: false, batchActive: false }).primaryNodes,
    ).toEqual([other])
  })

  it('offers a higher version again, and the same one once the skip is gone', () => {
    const higher = offered({
      skipped: '0.1.67',
      state: { kind: 'available', version: '0.1.68', mode: 'install' },
    })
    expect(deriveFleetNode(makeRemoteInput({ status: higher })).phase).toBe('available')
    expect(deriveFleetNode(makeRemoteInput({ status: offered() })).phase).toBe('available')
  })

  it('offers skipping only to a host that can, and only for what it offers now', () => {
    expect(skippableVersion(offered())).toBe('0.1.67')
    expect(skippableVersion(offered({ skipped: undefined }))).toBeNull()
    expect(skippableVersion(offered({ skipped: '0.1.67' }))).toBeNull()
    expect(skippableVersion(makeStatus({ skipped: null }))).toBeNull()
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

  it('keeps an idle remote host uptodate and only marks available from its own updater status', () => {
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

    // Even when a newer fleet version appears, an idle remote host remains uptodate until its
    // own updates.check reports `available`.
    const stillIdle = deriveFleetNode(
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
    expect(stillIdle.phase).toBe('uptodate')
    expect(stillIdle.targetVersion).toBeNull()
    expect(stillIdle.canTrigger).toBe(false)

    // Once the remote host's own updater reports available, it becomes triggerable.
    const ownAvailable = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.77',
        fleetLatestVersion: '0.1.79',
        fleetLatestChannel: 'stable',
        status: makeStatus({
          current: '0.1.77',
          channel: 'stable',
          phase: 'available',
          state: { kind: 'available', version: '0.1.79', mode: 'install' },
        }),
      }),
    )
    expect(ownAvailable.phase).toBe('available')
    expect(ownAvailable.targetVersion).toBe('0.1.79')
    expect(ownAvailable.canTrigger).toBe(true)
  })
})

describe('strict remote-host channel isolation and feedback (#7384)', () => {
  it('compares SemVer 2.0.0 prerelease versions accurately', () => {
    expect(compareFleetVersions('0.1.86-beta', '0.1.85')).toBeGreaterThan(0)
    expect(compareFleetVersions('0.1.86', '0.1.86-beta')).toBeGreaterThan(0)
    expect(compareFleetVersions('0.1.86-beta', '0.1.86')).toBeLessThan(0)
    expect(compareFleetVersions('0.1.86-beta.2', '0.1.86-beta.10')).toBeLessThan(0)
    expect(compareFleetVersions('0.1.86-beta.1', '0.1.86-rc.1')).toBeLessThan(0)
    expect(compareFleetVersions('v0.1.86-beta', '0.1.86-beta')).toBe(0)
  })

  it('computes fleet latest versions per channel without letting beta, prerelease, dev, or container builds bleed into stable', () => {
    expect(
      computeFleetLatestByChannel({
        localChannel: 'beta',
        localCurrent: '0.1.85',
        localTarget: '0.1.86-beta',
        remoteStatuses: [
          makeStatus({
            current: '0.1.85',
            channel: 'stable',
            state: { kind: 'idle', checkedAt: NOW },
          }),
        ],
      }),
    ).toEqual({ stable: '0.1.85', beta: '0.1.86-beta' })

    // Local host switched back to stable while still running an active beta build (plain X.Y.Z):
    // must NOT contaminate stable latest.
    expect(
      computeFleetLatestByChannel({
        localChannel: 'stable',
        localCurrent: '0.1.86',
        localTarget: null,
        localIsActiveBeta: true,
        remoteStatuses: [
          makeStatus({
            current: '0.1.85',
            channel: 'stable',
            state: { kind: 'idle', checkedAt: NOW },
          }),
        ],
      }),
    ).toEqual({ stable: '0.1.85', beta: '0.1.86' })

    // Prerelease string declared on stable channel is routed to beta; dev and container builds are ignored.
    expect(
      computeFleetLatestByChannel({
        localChannel: 'stable',
        localCurrent: '0.0.0',
        localTarget: null,
        localIsDev: true,
        remoteStatuses: [
          makeStatus({
            current: '0.1.84',
            channel: 'stable',
            state: { kind: 'available', version: '0.1.86-beta', mode: 'install' },
          }),
        ],
        legacyRemoteVersions: [
          { version: '0.1.87', updates: false, updatesUnavailableReason: 'container' },
          { version: '0.1.85', updates: false },
        ],
      }),
    ).toEqual({ stable: '0.1.85', beta: '0.1.86-beta' })
  })

  it('local beta (0.1.86-beta available) + remote stable (0.1.85, latest stable 0.1.85) shows remote as uptodate, not available', () => {
    const latest = computeFleetLatestByChannel({
      localChannel: 'beta',
      localCurrent: '0.1.85',
      localTarget: '0.1.86-beta',
      remoteStatuses: [
        makeStatus({
          current: '0.1.85',
          channel: 'stable',
          state: { kind: 'idle', checkedAt: NOW },
        }),
      ],
    })
    const stableNode = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.85',
        fleetLatestVersion: fleetLatestForChannel(latest, 'stable'),
        fleetLatestChannel: 'stable',
        selfVersion: '0.1.85',
        selfChannel: 'beta',
        status: makeStatus({
          current: '0.1.85',
          channel: 'stable',
          state: { kind: 'idle', checkedAt: NOW },
        }),
      }),
    )

    expect(stableNode.phase).toBe('uptodate')
    expect(stableNode.targetVersion).toBeNull()
    expect(stableNode.canTrigger).toBe(false)
    expect(stableNode.inPrimaryList).toBe(false)
  })

  it('local beta + remote beta (0.1.85 -> 0.1.86-beta) shows remote as available and triggerable', () => {
    const latest = computeFleetLatestByChannel({
      localChannel: 'beta',
      localCurrent: '0.1.85',
      localTarget: '0.1.86-beta',
      remoteStatuses: [
        makeStatus({
          current: '0.1.85',
          channel: 'beta',
          phase: 'available',
          state: { kind: 'available', version: '0.1.86-beta', mode: 'install' },
        }),
      ],
    })
    const betaNode = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.85',
        fleetLatestVersion: fleetLatestForChannel(latest, 'beta'),
        fleetLatestChannel: 'beta',
        selfVersion: '0.1.85',
        selfChannel: 'beta',
        status: makeStatus({
          current: '0.1.85',
          channel: 'beta',
          phase: 'available',
          state: { kind: 'available', version: '0.1.86-beta', mode: 'install' },
        }),
      }),
    )

    expect(betaNode.phase).toBe('available')
    expect(betaNode.targetVersion).toBe('0.1.86-beta')
    expect(betaNode.canTrigger).toBe(true)
    expect(betaNode.inPrimaryList).toBe(true)
  })

  it('remote stable (0.1.84, latest stable 0.1.85) with local beta (0.1.86-beta) shows 0.1.85, never 0.1.86-beta', () => {
    const latest = computeFleetLatestByChannel({
      localChannel: 'beta',
      localCurrent: '0.1.85',
      localTarget: '0.1.86-beta',
      remoteStatuses: [
        makeStatus({
          current: '0.1.84',
          channel: 'stable',
          phase: 'available',
          state: { kind: 'available', version: '0.1.85', mode: 'install' },
        }),
      ],
    })
    const stableNode = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.84',
        fleetLatestVersion: fleetLatestForChannel(latest, 'stable'),
        fleetLatestChannel: 'stable',
        selfVersion: '0.1.85',
        selfChannel: 'beta',
        status: makeStatus({
          current: '0.1.84',
          channel: 'stable',
          phase: 'available',
          state: { kind: 'available', version: '0.1.85', mode: 'install' },
        }),
      }),
    )

    expect(stableNode.phase).toBe('available')
    expect(stableNode.targetVersion).toBe('0.1.85')
    expect(stableNode.canTrigger).toBe(true)
    expect(stableNode.inPrimaryList).toBe(true)
  })

  it('ignores prerelease versions advertised on a stable remote host across available, ready, and link modes', () => {
    const stablePrereleaseAvailable = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.85',
        status: makeStatus({
          current: '0.1.85',
          channel: 'stable',
          phase: 'available',
          state: { kind: 'available', version: '0.1.86-beta', mode: 'install' },
        }),
      }),
    )
    expect(stablePrereleaseAvailable.phase).toBe('uptodate')
    expect(stablePrereleaseAvailable.targetVersion).toBeNull()
    expect(stablePrereleaseAvailable.canTrigger).toBe(false)

    const stablePrereleaseReady = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.85',
        status: makeStatus({
          current: '0.1.85',
          channel: 'stable',
          phase: 'ready',
          state: { kind: 'ready', version: '0.1.86-beta' },
        }),
      }),
    )
    expect(stablePrereleaseReady.phase).toBe('uptodate')
    expect(stablePrereleaseReady.targetVersion).toBeNull()
    expect(stablePrereleaseReady.canTrigger).toBe(false)

    const stablePrereleaseLink = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.85',
        status: makeStatus({
          current: '0.1.85',
          channel: 'stable',
          mode: 'link',
          state: { kind: 'available', version: '0.1.86-beta', mode: 'link' },
        }),
      }),
    )
    expect(stablePrereleaseLink.phase).toBe('uptodate')
    expect(stablePrereleaseLink.targetVersion).toBeNull()
    expect(stablePrereleaseLink.skipReason).toBe('uptodate')
  })

  it('does not offer SSH fallback when local desktop is on beta even if another stable peer is newer', () => {
    const legacySsh = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.84',
        hasSsh: true,
        hostInfo: makeHostInfo({ version: '0.1.84', updates: false }),
        status: null,
        fleetLatestVersion: '0.1.85',
        fleetLatestChannel: 'stable',
        selfVersion: '0.1.86-beta',
        selfChannel: 'beta',
      }),
    )

    expect(legacySsh.channel).toBe('manual-daemon')
    expect(legacySsh.phase).toBe('skipped')
    expect(legacySsh.skipReason).toBe('old_daemon')
    expect(legacySsh.targetVersion).toBe('0.1.85')
    expect(legacySsh.canTrigger).toBe(false)
  })

  it('enforces channel compatibility in canOfferSelfVersionToHost', () => {
    expect(
      canOfferSelfVersionToHost({
        hostVersion: '0.1.84',
        remoteStatus: null,
        selfVersion: '0.1.85',
        selfChannel: 'stable',
      }),
    ).toBe(true)
    expect(
      canOfferSelfVersionToHost({
        hostVersion: '0.1.85',
        remoteStatus: makeStatus({ current: '0.1.85', channel: 'stable' }),
        selfVersion: '0.1.86',
        selfChannel: 'beta',
      }),
    ).toBe(false)
    expect(
      canOfferSelfVersionToHost({
        hostVersion: '0.1.85',
        remoteStatus: makeStatus({ current: '0.1.85', channel: 'stable' }),
        selfVersion: '0.1.86-beta',
        selfChannel: 'stable',
      }),
    ).toBe(false)
    expect(
      canOfferSelfVersionToHost({
        hostVersion: '0.1.85',
        remoteStatus: makeStatus({ current: '0.1.85', channel: 'beta' }),
        selfVersion: '0.1.86-beta',
        selfChannel: 'beta',
      }),
    ).toBe(true)
    expect(
      canOfferSelfVersionToHost({
        hostVersion: '0.1.84',
        remoteStatus: null,
        selfVersion: '0.0.0',
        selfChannel: 'stable',
      }),
    ).toBe(false)
  })

  it('classifies remote updates.download responses cleanly via evaluateRemoteUpdateResponse', () => {
    expect(
      evaluateRemoteUpdateResponse(
        makeStatus({
          phase: 'accepted',
          state: { kind: 'available', version: '0.1.85', mode: 'install' },
        }),
      ),
    ).toEqual({ kind: 'started' })
    expect(
      evaluateRemoteUpdateResponse(
        makeStatus({
          phase: 'downloading',
          state: { kind: 'downloading', version: '0.1.85', percent: 10, manual: true },
        }),
      ),
    ).toEqual({ kind: 'started' })
    expect(
      evaluateRemoteUpdateResponse(
        makeStatus({ phase: 'idle', state: { kind: 'idle', checkedAt: NOW } }),
      ),
    ).toEqual({ kind: 'up_to_date' })
    expect(
      evaluateRemoteUpdateResponse(
        makeStatus({
          mode: 'link',
          state: { kind: 'available', version: '0.1.85', mode: 'link' },
        }),
      ),
    ).toEqual({ kind: 'manual_link' })
    expect(
      evaluateRemoteUpdateResponse(
        makeStatus({ phase: 'off', state: { kind: 'off', reason: 'development' } }),
      ),
    ).toEqual({ kind: 'unsupported' })
    expect(
      evaluateRemoteUpdateResponse(
        makeStatus({
          phase: 'available',
          state: { kind: 'available', version: '0.1.85', mode: 'install' },
        }),
      ),
    ).toEqual({ kind: 'failed', error: FLEET_UPDATE_NOT_STARTED_ERROR })
    expect(
      evaluateRemoteUpdateResponse(
        makeStatus({
          phase: 'failed',
          state: { kind: 'error', message: 'Checksum mismatch', manual: true },
        }),
      ),
    ).toEqual({ kind: 'failed', error: 'Checksum mismatch' })
  })
})

describe('remote confirmation ownership, error preservation, and post-upgrade staleness (#6719)', () => {
  const confirmation = {
    requestId: 'req-bg-1',
    version: '0.1.80',
    initiator: {
      kind: 'remote' as const,
      deviceId: 'device-mac-1',
      deviceName: 'MacBook Pro',
    },
    busy: {
      sessions: 0,
      waitableSessions: 0,
      terminals: 2,
      backgroundTerminals: 2,
      terminalDetails: [
        { title: 'ssh-agent', pid: 101, background: true },
        { title: 'java', pid: 202, background: true },
      ],
      systemdCgroupKill: true,
      unsavedFiles: 0,
    },
    choices: ['now', 'cancel'] as ('now' | 'whenIdle' | 'cancel')[],
    requestedAt: NOW - 5_000,
  }

  it('restricts confirmation answering to the initiating device when both deviceIds are known', () => {
    expect(canAnswerUpdateConfirmation(confirmation, 'device-mac-1')).toBe(true)
    expect(canAnswerUpdateConfirmation(confirmation, 'device-other-2')).toBe(false)
    expect(canAnswerUpdateConfirmation(confirmation, null)).toBe(true)
    expect(
      canAnswerUpdateConfirmation(
        {
          ...confirmation,
          initiator: { kind: 'local', deviceId: null, deviceName: null },
        },
        'device-mac-1',
      ),
    ).toBe(false)
  })

  it('never auto-confirms confirmations owned by local or another paired device (#7740)', () => {
    const cleanConfirmation = {
      ...confirmation,
      busy: {
        sessions: 2,
        waitableSessions: 2,
        terminals: 0,
        unsavedFiles: 0,
      },
      choices: ['whenIdle', 'now', 'cancel'] as ('now' | 'whenIdle' | 'cancel')[],
    }
    expect(shouldAutoConfirmRemote(cleanConfirmation, 'now', true, 'device-mac-1')).toBe('now')
    expect(shouldAutoConfirmRemote(cleanConfirmation, 'whenIdle', true, 'device-mac-1')).toBe(
      'whenIdle',
    )
    // Different paired device must never fire updates.confirm and hit forbidden.
    expect(shouldAutoConfirmRemote(cleanConfirmation, 'now', true, 'device-other-2')).toBeNull()
    expect(
      shouldAutoConfirmRemote(cleanConfirmation, 'whenIdle', true, 'device-other-2'),
    ).toBeNull()
    // Locally initiated desktop confirmations must never be auto-confirmed remotely.
    expect(
      shouldAutoConfirmRemote(
        {
          ...cleanConfirmation,
          initiator: { kind: 'local', deviceId: null, deviceName: null },
        },
        'now',
        true,
        'device-mac-1',
      ),
    ).toBeNull()
  })

  it('never auto-confirms or offers whenIdle when busy-work probes are incomplete (#7472)', async () => {
    const { updateConfirmationChoices } = await import('./updates')
    const incompleteBusy = {
      sessions: 1,
      waitableSessions: 1,
      terminals: 0,
      probeIncomplete: true,
      unsavedFiles: 0,
    }
    expect(updateConfirmationChoices(incompleteBusy)).toEqual(['now', 'cancel'])

    const incompleteConfirmation = {
      ...confirmation,
      busy: {
        sessions: 0,
        waitableSessions: 0,
        terminals: 0,
        probeIncomplete: true,
        unsavedFiles: 0,
      },
      choices: ['now', 'cancel'] as ('now' | 'whenIdle' | 'cancel')[],
    }
    expect(shouldAutoConfirmRemote(incompleteConfirmation, 'now', true, 'device-mac-1')).toBeNull()
    expect(
      shouldAutoConfirmRemote(incompleteConfirmation, 'whenIdle', true, 'device-mac-1'),
    ).toBeNull()
  })

  it('evaluates confirmation outcome satisfaction accurately across daemon and desktop transitions', () => {
    const awaiting = makeStatus({
      current: '0.1.77',
      phase: 'awaiting_confirmation',
      state: { kind: 'ready', version: '0.1.80' },
      confirmation,
    })
    const restarting = makeStatus({
      current: '0.1.77',
      phase: 'restarting',
      state: { kind: 'ready', version: '0.1.80' },
      confirmation: null,
    })
    const acceptedDesktop = makeStatus({
      current: '0.1.77',
      phase: 'accepted',
      state: { kind: 'ready', version: '0.1.80' },
      confirmation: null,
    })
    const waitingIdle = makeStatus({
      current: '0.1.77',
      phase: 'waiting_for_idle',
      state: { kind: 'ready', version: '0.1.80' },
      restartWhenIdle: { sessions: 1 },
      confirmation: null,
    })
    const cancelled = makeStatus({
      current: '0.1.77',
      phase: 'cancelled',
      state: { kind: 'ready', version: '0.1.80' },
      confirmation: null,
    })

    expect(isConfirmationOutcomeSatisfied('now', awaiting, false)).toBe(false)
    expect(isConfirmationOutcomeSatisfied('now', restarting, false)).toBe(true)
    expect(isConfirmationOutcomeSatisfied('now', acceptedDesktop, false)).toBe(true)
    expect(isConfirmationOutcomeSatisfied('now', awaiting, true)).toBe(true)
    expect(isConfirmationOutcomeSatisfied('whenIdle', waitingIdle, false)).toBe(true)
    expect(isConfirmationOutcomeSatisfied('whenIdle', awaiting, false)).toBe(false)
    expect(isConfirmationOutcomeSatisfied('cancel', cancelled, false)).toBe(true)
    expect(isConfirmationOutcomeSatisfied('cancel', awaiting, false)).toBe(false)
  })

  it('retains local confirmation error on awaiting_confirmation and clears stale confirmation once the host reconnects on a newer version', () => {
    const awaitingStatus = makeStatus({
      current: '0.1.77',
      phase: 'awaiting_confirmation',
      state: { kind: 'ready', version: '0.1.80' },
      confirmation,
    })

    // While still on 0.1.77, confirmation errors stay attached to the awaiting_confirmation snapshot.
    const failedConfirmNode = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.77',
        hostInfo: makeHostInfo({ version: '0.1.77' }),
        status: awaitingStatus,
        localError: FLEET_CONFIRM_TIMEOUT_ERROR,
        fleetLatestVersion: '0.1.80',
      }),
    )
    expect(failedConfirmNode.phase).toBe('awaiting_confirmation')
    expect(failedConfirmNode.error).toBe(FLEET_CONFIRM_TIMEOUT_ERROR)
    expect(failedConfirmNode.backgroundTerminals).toBe(2)
    expect(failedConfirmNode.systemdCgroupKill).toBe(true)

    // Once upgraded out-of-band (e.g. via CLI) to 0.1.80, the stale 0.1.77 confirmation and error drop.
    expect(isStaleRemoteUpdateStatus(awaitingStatus, '0.1.80')).toBe(true)
    expect(isStaleRemoteUpdateStatus(awaitingStatus, '0.1.77')).toBe(false)
    const reconnectedNode = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.80',
        hostInfo: makeHostInfo({ version: '0.1.77' }),
        status: awaitingStatus,
        localError: FLEET_CONFIRM_TIMEOUT_ERROR,
        fleetLatestVersion: '0.1.80',
      }),
    )
    expect(reconnectedNode.currentVersion).toBe('0.1.80')
    expect(reconnectedNode.phase).toBe('unknown')
    expect(reconnectedNode.confirmation).toBeNull()
    expect(reconnectedNode.error).toBeNull()
  })
})

describe('daemon update unavailability reasons and manual upgrade convergence (#6971)', () => {
  it('classifies container, foreground, development, and package_manager hosts without falling back to old_daemon or SSH', () => {
    const containerNode = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.80',
        hasSsh: true,
        hostInfo: makeHostInfo({
          version: '0.1.80',
          updates: false,
          updatesUnavailableReason: 'container',
        }),
        status: null,
        fleetLatestVersion: '0.1.83',
        selfVersion: '0.1.83',
      }),
    )
    expect(containerNode.channel).toBe('manual-daemon')
    expect(containerNode.phase).toBe('skipped')
    expect(containerNode.skipReason).toBe('container')
    expect(containerNode.manualCommand).toBe('docker pull ghcr.io/kettuai/kettu:0.1.83')
    expect(containerNode.canTrigger).toBe(false)

    const foregroundNode = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.80',
        hasSsh: true,
        hostInfo: makeHostInfo({
          version: '0.1.80',
          updates: false,
          updatesUnavailableReason: 'foreground',
        }),
        status: null,
        fleetLatestVersion: '0.1.83',
        selfVersion: '0.1.83',
      }),
    )
    expect(foregroundNode.channel).toBe('manual-daemon')
    expect(foregroundNode.phase).toBe('skipped')
    expect(foregroundNode.skipReason).toBe('foreground')
    expect(foregroundNode.manualCommand).toBe('kettu update')
    expect(foregroundNode.canTrigger).toBe(false)

    const devNode = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.80',
        hostInfo: makeHostInfo({
          version: '0.1.80',
          updates: false,
          updatesUnavailableReason: 'development',
        }),
        status: null,
        fleetLatestVersion: '0.1.83',
      }),
    )
    expect(devNode.channel).toBe('unsupported')
    expect(devNode.skipReason).toBe('development')
    expect(devNode.manualCommand).toBeNull()

    const pkgNode = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.80',
        hostInfo: makeHostInfo({
          version: '0.1.80',
          updates: false,
          updatesUnavailableReason: 'package_manager',
        }),
        status: null,
        fleetLatestVersion: '0.1.83',
      }),
    )
    expect(pkgNode.channel).toBe('unsupported')
    expect(pkgNode.skipReason).toBe('package_manager')

    // Older daemons omitting updatesUnavailableReason stay compatible with legacy old_daemon guidance.
    const legacyNode = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.80',
        hasSsh: false,
        hostInfo: makeHostInfo({ version: '0.1.80', updates: false }),
        status: null,
        fleetLatestVersion: '0.1.83',
      }),
    )
    expect(legacyNode.skipReason).toBe('old_daemon')
    expect(legacyNode.manualCommand).toBe('kettu update')

    const summary = deriveFleetSummary([containerNode, foregroundNode, legacyNode], {
      checkingAll: false,
      batchActive: false,
    })
    expect(summary.counts.manual).toBe(3)
  })

  it('clears manual notices, stale sshUpdate failures, stale localErrors, and old completedToVersion after manual upgrade', () => {
    const upgradedContainer = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.83',
        hostInfo: makeHostInfo({
          version: '0.1.83',
          updates: false,
          updatesUnavailableReason: 'container',
        }),
        status: null,
        completedFromVersion: '0.1.78',
        completedToVersion: '0.1.80',
        fleetLatestVersion: '0.1.83',
      }),
    )
    expect(upgradedContainer.phase).toBe('uptodate')
    expect(upgradedContainer.currentVersion).toBe('0.1.83')
    expect(upgradedContainer.targetVersion).toBeNull()
    expect(upgradedContainer.skipReason).toBe('uptodate')
    expect(upgradedContainer.manualCommand).toBeNull()

    // Legacy SSH host whose previous update failed with update_foreground converges to uptodate
    // once manually upgraded and reconnected on 0.1.83.
    const upgradedLegacySsh = deriveFleetNode(
      makeRemoteInput({
        currentVersion: '0.1.83',
        hasSsh: true,
        hostInfo: makeHostInfo({ version: '0.1.80', updates: false }),
        status: null,
        sshUpdate: {
          state: 'failed',
          version: '0.1.83',
          result: { ok: false, reason: 'update_foreground' },
        },
        localError: 'update_foreground',
        fleetLatestVersion: '0.1.83',
        selfVersion: '0.1.83',
      }),
    )
    expect(upgradedLegacySsh.phase).toBe('uptodate')
    expect(upgradedLegacySsh.currentVersion).toBe('0.1.83')
    expect(upgradedLegacySsh.error).toBeNull()
    expect(upgradedLegacySsh.targetVersion).toBeNull()
  })
})

describe('mutually paired restart ordering: non-batch vs batch (#6738)', () => {
  function makeSelfInput(overrides: Partial<FleetNodeInput> = {}): FleetNodeInput {
    return {
      id: null,
      name: 'Windows-A',
      platform: 'win32',
      isSelf: true,
      currentVersion: '0.1.80',
      connection: null,
      hasSsh: false,
      hostInfo: null,
      status: makeStatus({
        current: '0.1.80',
        phase: 'ready',
        state: { kind: 'ready', version: '0.1.81' },
      }),
      sshUpdate: null,
      restartSession: null,
      completedFromVersion: null,
      completedToVersion: null,
      localError: null,
      busySessions: 0,
      fleetLatestVersion: '0.1.81',
      selfVersion: '0.1.80',
      inBatch: false,
      batchSkipped: false,
      now: NOW,
      ...overrides,
    }
  }

  function makePairedRemote(
    id: string,
    name: string,
    overrides: Partial<FleetNodeInput> = {},
  ): FleetNodeInput {
    return makeRemoteInput({
      id,
      name,
      platform: 'win32',
      currentVersion: '0.1.80',
      hostInfo: makeHostInfo({ name, version: '0.1.80', system: 'Windows 11 (x64)' }),
      status: makeStatus({
        current: '0.1.80',
        phase: 'ready',
        state: { kind: 'ready', version: '0.1.81' },
      }),
      fleetLatestVersion: '0.1.81',
      selfVersion: '0.1.80',
      inBatch: false,
      ...overrides,
    })
  }

  it('shows local and remote ready restarts side-by-side on both mutually paired computers during non-batch updates', () => {
    // Perspective of Computer A (paired with Computer B, both auto-downloaded 0.1.81, no batch).
    const selfA = deriveFleetNode(makeSelfInput({ name: 'Windows-A' }))
    const remoteB = deriveFleetNode(makePairedRemote('host-b', 'Windows-B'))
    const summaryOnA = deriveFleetSummary([selfA, remoteB], {
      checkingAll: false,
      batchActive: false,
    })

    expect(summaryOnA.shouldHoldSelfRestart).toBe(false)
    expect(summaryOnA.selfRestartHoldHosts).toEqual([])
    expect(summaryOnA.primaryNodes.find((n) => n.isSelf)?.phase).toBe('ready')

    const planOnA = deriveFleetRestartTaskPlan({
      summary: summaryOnA,
      batchActive: false,
      hasActiveWork: false,
      hasPriorTasks: false,
      remainingAutoTriggerable: 0,
    })
    expect(planOnA).toEqual({
      showSelfRestart: true,
      remoteRestartHostIds: ['host-b'],
      selfHoldHosts: [],
      selfRestartBatchCompleted: false,
    })

    // Mirror perspective of Computer B (paired with Computer A, both auto-downloaded 0.1.81).
    const selfB = deriveFleetNode(makeSelfInput({ name: 'Windows-B' }))
    const remoteA = deriveFleetNode(makePairedRemote('host-a', 'Windows-A'))
    const summaryOnB = deriveFleetSummary([selfB, remoteA], {
      checkingAll: false,
      batchActive: false,
    })

    const planOnB = deriveFleetRestartTaskPlan({
      summary: summaryOnB,
      batchActive: false,
      hasActiveWork: false,
      hasPriorTasks: false,
      remainingAutoTriggerable: 0,
    })
    expect(planOnB).toEqual({
      showSelfRestart: true,
      remoteRestartHostIds: ['host-a'],
      selfHoldHosts: [],
      selfRestartBatchCompleted: false,
    })
  })

  it('keeps local ready restart visible alongside remote ready restart when non-batch has other attention tasks and available nodes', () => {
    const selfA = deriveFleetNode(makeSelfInput({ name: 'Windows-A' }))
    const remoteB = deriveFleetNode(makePairedRemote('host-b', 'Windows-B'))
    const summary = deriveFleetSummary([selfA, remoteB], {
      checkingAll: false,
      batchActive: false,
    })

    // With another attention task present (e.g. failed or old-daemon peer) and an available node,
    // neither remote ready nor local ready is hidden behind the other.
    expect(
      deriveFleetRestartTaskPlan({
        summary,
        batchActive: false,
        hasActiveWork: false,
        hasPriorTasks: true,
        remainingAutoTriggerable: 1,
      }),
    ).toEqual({
      showSelfRestart: true,
      remoteRestartHostIds: ['host-b'],
      selfHoldHosts: [],
      selfRestartBatchCompleted: false,
    })

    // When no attention tasks exist and other automatic downloads remain triggerable, defer
    // individual restart cards so "Update all" remains the unified entry point.
    expect(
      deriveFleetRestartTaskPlan({
        summary,
        batchActive: false,
        hasActiveWork: false,
        hasPriorTasks: false,
        remainingAutoTriggerable: 1,
      }),
    ).toEqual({
      showSelfRestart: false,
      remoteRestartHostIds: [],
      selfHoldHosts: [],
      selfRestartBatchCompleted: false,
    })
  })

  it('holds local restart last during batch updates and names every blocking remote computer until settled', () => {
    const selfInBatch = deriveFleetNode(makeSelfInput({ name: 'Windows-A', inBatch: true }))

    // 1. Remote B downloading + Remote C restarting -> hold local and name both.
    const remoteDownloading = deriveFleetNode(
      makePairedRemote('host-b', 'Windows-B', {
        inBatch: true,
        status: makeStatus({
          current: '0.1.80',
          phase: 'downloading',
          state: { kind: 'downloading', version: '0.1.81', percent: 45, manual: true },
        }),
      }),
    )
    const remoteRestarting = deriveFleetNode(
      makePairedRemote('host-c', 'Linux-C', {
        inBatch: true,
        status: makeStatus({
          current: '0.1.80',
          phase: 'restarting',
          state: { kind: 'ready', version: '0.1.81' },
        }),
      }),
    )
    const activeBatch = deriveFleetSummary([selfInBatch, remoteDownloading, remoteRestarting], {
      checkingAll: false,
      batchActive: true,
    })
    expect(activeBatch.shouldHoldSelfRestart).toBe(true)
    expect(activeBatch.selfRestartHoldHosts).toEqual(['Windows-B', 'Linux-C'])
    expect(activeBatch.overallPhase).toBe('running')
    expect(
      deriveFleetRestartTaskPlan({
        summary: activeBatch,
        batchActive: true,
        hasActiveWork: true,
        hasPriorTasks: false,
        remainingAutoTriggerable: 0,
      }),
    ).toEqual({
      showSelfRestart: false,
      remoteRestartHostIds: [],
      selfHoldHosts: ['Windows-B', 'Linux-C'],
      selfRestartBatchCompleted: false,
    })

    // 2. Remote B ready inside the batch (e.g. downloadOnly or pending batch restart) ->
    //    surface remote B restart while holding local and naming Windows-B without a running spinner.
    const remoteReadyInBatch = deriveFleetNode(
      makePairedRemote('host-b', 'Windows-B', { inBatch: true }),
    )
    const pendingRemoteBatch = deriveFleetSummary([selfInBatch, remoteReadyInBatch], {
      checkingAll: false,
      batchActive: true,
    })
    expect(pendingRemoteBatch.shouldHoldSelfRestart).toBe(true)
    expect(pendingRemoteBatch.selfRestartHoldHosts).toEqual(['Windows-B'])
    expect(pendingRemoteBatch.overallPhase).toBe('attention')
    expect(
      deriveFleetRestartTaskPlan({
        summary: pendingRemoteBatch,
        batchActive: true,
        hasActiveWork: false,
        hasPriorTasks: false,
        remainingAutoTriggerable: 0,
      }),
    ).toEqual({
      showSelfRestart: false,
      remoteRestartHostIds: ['host-b'],
      selfHoldHosts: ['Windows-B'],
      selfRestartBatchCompleted: false,
    })

    // 3. Remote harness installing on Ubuntu-D (deduplicated against client blocking hosts).
    const harnessHeldBatch = deriveFleetSummary([selfInBatch, remoteDownloading], {
      checkingAll: false,
      batchActive: true,
      extraRemoteBlocking: true,
      extraRemoteBlockingHosts: ['Windows-B', 'Ubuntu-D'],
    })
    expect(harnessHeldBatch.shouldHoldSelfRestart).toBe(true)
    expect(harnessHeldBatch.selfRestartHoldHosts).toEqual(['Windows-B', 'Ubuntu-D'])

    // 4. Remote B finishes updating -> hold clears and self restart becomes final batch step.
    const remoteUpdated = deriveFleetNode(
      makePairedRemote('host-b', 'Windows-B', {
        inBatch: true,
        currentVersion: '0.1.81',
        completedFromVersion: '0.1.80',
        completedToVersion: '0.1.81',
        status: makeStatus({
          current: '0.1.81',
          updatedFrom: '0.1.80',
          phase: 'idle',
          state: { kind: 'idle', checkedAt: NOW },
        }),
      }),
    )
    const settledBatch = deriveFleetSummary([selfInBatch, remoteUpdated], {
      checkingAll: false,
      batchActive: true,
    })
    expect(settledBatch.shouldHoldSelfRestart).toBe(false)
    expect(settledBatch.selfRestartHoldHosts).toEqual([])
    expect(settledBatch.overallPhase).toBe('self_ready')
    expect(
      deriveFleetRestartTaskPlan({
        summary: settledBatch,
        batchActive: true,
        hasActiveWork: false,
        hasPriorTasks: false,
        remainingAutoTriggerable: 0,
      }),
    ).toEqual({
      showSelfRestart: true,
      remoteRestartHostIds: [],
      selfHoldHosts: [],
      selfRestartBatchCompleted: true,
    })

    // 5. Remote B failed -> hold clears so user is not blocked from restarting locally, and
    //    selfRestartBatchCompleted stays false because not all remote computers succeeded.
    const remoteFailed = deriveFleetNode(
      makePairedRemote('host-b', 'Windows-B', {
        inBatch: true,
        status: makeStatus({
          current: '0.1.80',
          phase: 'failed',
          state: { kind: 'error', message: 'download failed', manual: true },
        }),
      }),
    )
    const failedRemoteBatch = deriveFleetSummary([selfInBatch, remoteFailed], {
      checkingAll: false,
      batchActive: true,
    })
    expect(failedRemoteBatch.shouldHoldSelfRestart).toBe(false)
    expect(failedRemoteBatch.selfRestartHoldHosts).toEqual([])
    expect(
      deriveFleetRestartTaskPlan({
        summary: failedRemoteBatch,
        batchActive: true,
        hasActiveWork: false,
        hasPriorTasks: true,
        remainingAutoTriggerable: 0,
      }),
    ).toEqual({
      showSelfRestart: true,
      remoteRestartHostIds: [],
      selfHoldHosts: [],
      selfRestartBatchCompleted: false,
    })
  })
})

describe('a client that is checking (#13794)', () => {
  const node = (id: string | null, status: Partial<UpdateStatus>, more?: Partial<FleetNodeInput>) =>
    deriveFleetNode(
      makeRemoteInput({
        id,
        isSelf: id === null,
        inBatch: true,
        status: makeStatus(status),
        ...more,
      }),
    )
  const check: Partial<UpdateStatus> = { state: { kind: 'checking', manual: true } }
  const offer: Partial<UpdateStatus> = {
    state: { kind: 'available', version: '0.1.67', mode: 'install' },
  }
  const ready = node('ready', { state: { kind: 'ready', version: '0.1.67' } })
  const downloading = node('downloading', {
    state: { kind: 'downloading', version: '0.1.67', percent: 50, manual: true },
  })
  const updated = deriveFleetNode(
    makeRemoteInput({ currentVersion: '0.1.67', completedToVersion: '0.1.67', inBatch: true }),
  )
  const summarize = (nodes: ReturnType<typeof node>[], checkingAll = false, batchActive = true) =>
    deriveFleetSummary(nodes, { checkingAll, batchActive })
  const noHarnesses = deriveFleetHarnessSummary({
    hosts: [],
    waiting: [],
    queued: [],
    installing: [],
    batch: [],
  })
  const view = (summary: ReturnType<typeof summarize>, batchActive = true) =>
    deriveFleetCombinedView(summary, noHarnesses, { dismissedKey: null, batchActive })

  it('is neither active nor part of the progress, here or remote', () => {
    for (const checking of [node(null, check), node('remote', check)]) {
      expect(isTrackedFleetClientNode(checking)).toBe(false)
      expect(summarize([checking]).counts.active).toBe(0)
      expect(summarize([checking]).overallPhase).toBe('idle')
      expect(view(summarize([checking])).overallPhase).toBe('idle')
      expect(summarize([checking, updated]).progressPercent).toBe(100)
      expect(summarize([checking, ready]).progressPercent).toBe(85)
      expect(summarize([checking, downloading]).progressPercent).toBe(40)
    }
  })

  it('leaves a finished batch finished while an updated host is checked', () => {
    const summary = summarize([node('remote', check, { completedToVersion: '0.1.67' }), updated])
    expect(summary.overallPhase).toBe('done')
    expect(view(summary)).toMatchObject({ overallPhase: 'done', canSettle: true })
  })

  it('does not count a client as updated because it is being checked', () => {
    const summary = summarize([node('remote', check), updated])
    expect(summary.overallPhase).toBe('idle')
    expect(view(summary)).toMatchObject({ overallPhase: 'idle', canSettle: false })
  })

  it('does not finish a batch with an updated program while its client is checked', () => {
    const program: FleetHarnessBatchEntry = {
      key: fleetHarnessKey('remote', 'codex'),
      hostId: 'remote',
      hostName: 'Remote',
      agentId: 'codex',
      harnessId: 'codex',
      name: 'Codex',
      from: '0.1.0',
      to: '0.2.0',
      command: null,
      ended: 'updated',
    }
    const host = { hostId: 'remote', hostName: 'Remote', platform: 'linux' as const }
    const harnesses = deriveFleetHarnessSummary({
      hosts: [{ ...host, isSelf: false, online: true, statuses: [] }],
      waiting: [],
      queued: [],
      installing: [],
      batch: [program],
    })
    expect(harnesses.counts.updated).toBe(1)
    const combined = (summary: ReturnType<typeof summarize>) =>
      deriveFleetCombinedView(summary, harnesses, { dismissedKey: null, batchActive: true })
    expect(combined(summarize([updated])).overallPhase).toBe('done')
    expect(combined(summarize([node('remote', check)]))).toMatchObject({
      overallPhase: 'idle',
      canSettle: false,
    })
  })

  it('does not settle while a client outside the batch, or every client, is checked', () => {
    const outside = summarize([node('remote', check, { inBatch: false }), updated])
    expect(outside.primaryNodes).toHaveLength(1)
    expect(view(outside)).toMatchObject({ overallPhase: 'done', canSettle: false })
    expect(view(summarize([updated])).canSettle).toBe(true)
    expect(view(summarize([updated], true)).canSettle).toBe(false)
  })

  it('holds the local restart while an update of another computer starts', () => {
    const self = node(null, { state: { kind: 'ready', version: '0.1.67' } })
    for (const [status, more] of [
      [check, { updating: true }],
      [offer, { updating: true }],
      [{ ...check, phase: 'accepted' }, {}],
    ] as const) {
      const starting = summarize([self, node('remote', status, more)])
      expect(starting).toMatchObject({ overallPhase: 'running', shouldHoldSelfRestart: true })
      expect(starting.selfRestartHoldHosts).toHaveLength(1)
    }
    expect(summarize([self, node('remote', check)]).overallPhase).toBe('self_ready')
  })

  it('leaves a ready restart task up during a check', () => {
    const summary = summarize([node('remote', check), ready], true)
    const plan = deriveFleetRestartTaskPlan({
      summary,
      batchActive: true,
      hasActiveWork: summary.counts.active > 0,
      hasPriorTasks: false,
      remainingAutoTriggerable: 0,
    })
    expect(plan.remoteRestartHostIds).toEqual(['ready'])
  })

  it('offers no second update of a client whose update is starting', () => {
    expect(summarize([node('remote', offer)]).counts.triggerable).toBe(1)
    expect(summarize([node('remote', offer, { updating: true })]).counts.triggerable).toBe(0)
  })

  it('is running while the check is a step of an update, up to the download', () => {
    for (const [id, status] of [
      [null, check],
      ['remote', check],
      ['remote', offer],
    ] as const) {
      const summary = summarize([node(id, status, { updating: true }), updated])
      expect(summary).toMatchObject({ overallPhase: 'running', progressPercent: 50 })
      expect(summary.counts.active).toBe(1)
      expect(view(summary)).toMatchObject({
        overallPhase: 'running',
        progressPercent: 50,
        shouldShowSidebar: true,
      })
    }
  })

  it('is running while a host still looks up the release of a download it accepted', () => {
    const summary = summarize([node('remote', { ...check, phase: 'accepted' }), updated])
    expect(summary).toMatchObject({ overallPhase: 'running', progressPercent: 50 })
    expect(summary.counts.active).toBe(1)
    expect(view(summary)).toMatchObject({ overallPhase: 'running', progressPercent: 50 })
  })

  it('lists and counts an update of one host outside a batch from its check on', () => {
    const single = node('remote', check, { inBatch: false, updating: true })
    const summary = summarize([single], false, false)
    expect(summary.primaryNodes).toHaveLength(1)
    expect(summary).toMatchObject({ overallPhase: 'running', progressPercent: 0 })
    expect(view(summary, false).overallPhase).toBe('running')
    const passive = node('remote', check, { inBatch: false })
    expect(summarize([passive], false, false).primaryNodes).toEqual([])
  })
})
