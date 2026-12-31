import { describe, expect, it } from 'vitest'
import enUpdates from './locales/en/updates.json'
import zhUpdates from './locales/zh-CN/updates.json'
import {
  BETA_VOTING_CLOSED_ERROR_CODE,
  betaApprovalPercent,
  deriveAboutUpdatesSummary,
  deriveUpdateDialogTiming,
  isBetaPromptEligible,
  isBetaVotingClosedError,
  isBetaVotingOpen,
  isSameReleaseVersion,
  isUpdateRestartError,
  resolveAppNoticeReleaseNotesTarget,
  resolveFleetTargetReleaseNotesTarget,
  resolveReleaseNotesErrorBodyKind,
  resolveReleaseNotesEyebrowState,
  resolveSelfFleetReleaseNotesTarget,
  resolveUpdateStatusReleaseNotesTarget,
  shouldDismissUpdatedNoticeOnReleaseNotesClose,
  shouldShowUpdatesHeroActions,
  transitionReleaseNotesOpen,
  transitionUpdateDialogOpen,
  UpdateRestartError,
  type BetaGateStatus,
  type BetaVerificationSnapshot,
  type UpdateStatus,
} from './updates'

describe('shouldDismissUpdatedNoticeOnReleaseNotesClose (#5788)', () => {
  const updatedStatus = { current: '0.1.72', updatedFrom: '0.1.71' }

  it('auto-dismisses the sidebar updated notice when closing release notes opened from the updated context', () => {
    expect(
      shouldDismissUpdatedNoticeOnReleaseNotesClose(
        { version: '0.1.72', context: 'updated' },
        updatedStatus,
      ),
    ).toBe(true)

    // Version strings with a leading `v` prefix still match the running version.
    expect(
      shouldDismissUpdatedNoticeOnReleaseNotesClose(
        { version: 'v0.1.72', context: 'updated' },
        updatedStatus,
      ),
    ).toBe(true)
  })

  it('leaves Settings > About and pending-update dialogs unaffected when closed', () => {
    expect(
      shouldDismissUpdatedNoticeOnReleaseNotesClose(
        { version: '0.1.72', context: 'about' },
        updatedStatus,
      ),
    ).toBe(false)

    expect(
      shouldDismissUpdatedNoticeOnReleaseNotesClose(
        { version: '0.1.73', context: 'pending' },
        updatedStatus,
      ),
    ).toBe(false)

    expect(
      shouldDismissUpdatedNoticeOnReleaseNotesClose(
        { version: '0.1.73', context: 'available' },
        updatedStatus,
      ),
    ).toBe(false)
  })

  it('returns false when no updated notice is active or the viewed version differs', () => {
    expect(
      shouldDismissUpdatedNoticeOnReleaseNotesClose(
        { version: '0.1.72', context: 'updated' },
        { current: '0.1.72', updatedFrom: null },
      ),
    ).toBe(false)

    expect(
      shouldDismissUpdatedNoticeOnReleaseNotesClose(
        { version: '0.1.71', context: 'updated' },
        updatedStatus,
      ),
    ).toBe(false)

    expect(shouldDismissUpdatedNoticeOnReleaseNotesClose(null, updatedStatus)).toBe(false)
    expect(
      shouldDismissUpdatedNoticeOnReleaseNotesClose(
        { version: '0.1.72', context: 'updated' },
        null,
      ),
    ).toBe(false)
  })
})

describe('update prompt and release notes modal exclusivity (#6724)', () => {
  const target = { version: '0.1.83', context: 'pending' as const }

  it('closes any open update prompt when opening release notes so dialogs never stack', () => {
    expect(transitionReleaseNotesOpen(target)).toEqual({
      dialogOpen: false,
      releaseNotesTarget: target,
    })
  })

  it('closes any open release notes modal when opening the update prompt for restart confirmation', () => {
    expect(
      transitionUpdateDialogOpen({ dialogOpen: false, releaseNotesTarget: target }, true),
    ).toEqual({
      dialogOpen: true,
      releaseNotesTarget: null,
    })
  })

  it('preserves unrelated release notes state when explicitly closing the update prompt', () => {
    expect(
      transitionUpdateDialogOpen({ dialogOpen: true, releaseNotesTarget: null }, false),
    ).toEqual({
      dialogOpen: false,
      releaseNotesTarget: null,
    })
    expect(
      transitionUpdateDialogOpen({ dialogOpen: false, releaseNotesTarget: target }, false),
    ).toEqual({
      dialogOpen: false,
      releaseNotesTarget: target,
    })
  })
})

describe('beta verification helpers', () => {
  it('formats approval rates from both 0..1 ratios and 0..100 percentages', () => {
    expect(
      betaApprovalPercent({
        approves: 4,
        blocks: 1,
        totalVoters: 5,
        approvalRate: 0.8,
        minVoters: 5,
        minApprovalRate: 0.8,
        gateMet: true,
      }),
    ).toBe(80)
    expect(
      betaApprovalPercent({
        approves: 4,
        blocks: 1,
        totalVoters: 5,
        approvalRate: 80,
        minVoters: 5,
        minApprovalRate: 80,
        gateMet: true,
      }),
    ).toBe(80)
    expect(
      betaApprovalPercent({
        approves: 0,
        blocks: 0,
        totalVoters: 0,
        approvalRate: 0,
        minVoters: 5,
        minApprovalRate: 0.8,
        gateMet: false,
      }),
    ).toBe(100)
  })

  it('evaluates prompt eligibility strictly across local mode, auth, minutes, vote, and dismissal', () => {
    const base: BetaVerificationSnapshot = {
      version: '0.1.78',
      activeMinutes: 10,
      dismissedPrompt: false,
      signedIn: true,
      cloudEnabled: true,
      status: {
        version: '0.1.78',
        isActiveBeta: true,
        gateStatus: 'testing',
        minActiveMinutes: 10,
        summary: {
          approves: 4,
          blocks: 0,
          totalVoters: 4,
          approvalRate: 1,
          minVoters: 5,
          minApprovalRate: 0.8,
          gateMet: false,
        },
        rewards: {
          approveAccuratePoints: 2,
          blockAccuratePoints: 3,
          wrongConsolationPoints: 0,
          settleObserveHours: 24,
        },
        myVote: null,
      },
    }
    expect(isBetaPromptEligible(base)).toBe(true)
    expect(isBetaPromptEligible({ ...base, cloudEnabled: false })).toBe(false)
    expect(isBetaPromptEligible({ ...base, signedIn: false })).toBe(false)
    expect(isBetaPromptEligible({ ...base, dismissedPrompt: true })).toBe(false)
    expect(isBetaPromptEligible({ ...base, activeMinutes: 9 })).toBe(false)
    expect(isBetaPromptEligible({ ...base, activeMinutes: 10, snoozedUntilMinutes: 40 })).toBe(
      false,
    )
    expect(isBetaPromptEligible({ ...base, activeMinutes: 39, snoozedUntilMinutes: 40 })).toBe(
      false,
    )
    expect(isBetaPromptEligible({ ...base, activeMinutes: 40, snoozedUntilMinutes: 40 })).toBe(true)
    expect(
      isBetaPromptEligible({
        ...base,
        status: { ...base.status!, isActiveBeta: false },
      }),
    ).toBe(false)
    expect(
      isBetaPromptEligible({
        ...base,
        status: {
          ...base.status!,
          myVote: {
            verdict: 'approve',
            reason: null,
            reportId: null,
            activeMinutes: 10,
            updatedAt: '2026-12-16T03:00:00Z',
            settlementStatus: 'pending',
            settledPoints: null,
          },
        },
      }),
    ).toBe(false)

    // Active beta in `blocked` status stays open for voting so majority approvals can recover the gate (#8110).
    const blockedOpenStatus = {
      ...base.status!,
      isActiveBeta: true,
      gateStatus: 'blocked' as const,
    }
    expect(isBetaVotingOpen(blockedOpenStatus)).toBe(true)
    expect(isBetaPromptEligible({ ...base, status: blockedOpenStatus })).toBe(true)
    expect(isBetaVotingOpen({ ...base.status!, isActiveBeta: false, gateStatus: 'blocked' })).toBe(
      false,
    )

    // Settled/promoted/abandoned gate statuses disqualify voting and prompt eligibility even if isActiveBeta stays true (#6505).
    for (const closedGate of [
      'abandoned',
      'rolling_out',
      'paused',
      'full',
      'rolled_back',
      null,
    ] as (BetaGateStatus | null)[]) {
      const closedStatus = { ...base.status!, gateStatus: closedGate }
      expect(isBetaVotingOpen(closedStatus)).toBe(false)
      expect(isBetaPromptEligible({ ...base, status: closedStatus })).toBe(false)
    }
    expect(isBetaVotingOpen(base.status)).toBe(true)
  })

  it('classifies beta voting-closed errors by code, HTTP status, or server wording (#6505)', () => {
    expect(isBetaVotingClosedError(new Error(BETA_VOTING_CLOSED_ERROR_CODE))).toBe(true)
    expect(
      isBetaVotingClosedError(
        new Error('Voting is closed because this Beta version is settled or no longer in testing.'),
      ),
    ).toBe(true)
    expect(isBetaVotingClosedError({ code: 'voting_closed', status: 400, message: 'closed' })).toBe(
      true,
    )
    expect(isBetaVotingClosedError({ code: 'conflict', status: 409, message: 'settled' })).toBe(
      true,
    )
    expect(isBetaVotingClosedError({ code: 'gone', status: 410, message: 'gone' })).toBe(true)
    expect(isBetaVotingClosedError(new Error('Network request failed'))).toBe(false)
    expect(
      isBetaVotingClosedError({
        code: 'insufficient_active_minutes',
        status: 400,
        message: 'Use the app longer before voting',
      }),
    ).toBe(false)
  })
})

describe('web & desktop updates hero and about summary helpers (#6149)', () => {
  function makeUpdateStatus(state: UpdateStatus['state']): UpdateStatus {
    return {
      current: '0.1.73',
      mode: 'install',
      readOnly: false,
      dismissed: null,
      updatedFrom: null,
      restartWhenIdle: null,
      state,
    }
  }

  it('shows UpdatesHero actions on Web whenever the host supports updates and updater is not off', () => {
    expect(
      shouldShowUpdatesHeroActions({ hasRemoteHosts: false, updatable: true, statusKind: 'idle' }),
    ).toBe(true)
    expect(
      shouldShowUpdatesHeroActions({
        hasRemoteHosts: false,
        updatable: null,
        statusKind: 'checking',
      }),
    ).toBe(true)
    expect(
      shouldShowUpdatesHeroActions({ hasRemoteHosts: false, updatable: false, statusKind: 'idle' }),
    ).toBe(false)
    expect(
      shouldShowUpdatesHeroActions({ hasRemoteHosts: false, updatable: true, statusKind: 'off' }),
    ).toBe(false)
    expect(
      shouldShowUpdatesHeroActions({ hasRemoteHosts: true, updatable: false, statusKind: 'off' }),
    ).toBe(true)
  })

  it('distinguishes unchecked idle, checking, error, off, and checked upToDate states on Web', () => {
    // Unchecked idle (daemon startup state) must NOT report upToDate.
    expect(
      deriveAboutUpdatesSummary({
        isWeb: true,
        status: makeUpdateStatus({ kind: 'idle', checkedAt: null }),
        updatable: true,
      }),
    ).toEqual({ kind: 'notChecked', showDot: false, highlight: false, checkedAt: null })

    // Null status before initial fetch also reports notChecked.
    expect(deriveAboutUpdatesSummary({ isWeb: true, status: null, updatable: true })).toEqual({
      kind: 'notChecked',
      showDot: false,
      highlight: false,
      checkedAt: null,
    })

    // Checking state.
    expect(
      deriveAboutUpdatesSummary({
        isWeb: true,
        status: makeUpdateStatus({ kind: 'checking', manual: true }),
        updatable: true,
      }),
    ).toEqual({ kind: 'checking', showDot: false, highlight: false, checkedAt: null })

    // Error states.
    expect(
      deriveAboutUpdatesSummary({
        isWeb: true,
        status: makeUpdateStatus({ kind: 'error', message: 'timeout', manual: true }),
        updatable: true,
      }),
    ).toEqual({ kind: 'failed', showDot: true, highlight: true, checkedAt: null })
    expect(
      deriveAboutUpdatesSummary({
        isWeb: true,
        status: makeUpdateStatus({
          kind: 'error',
          message: 'offline',
          manual: true,
          githubUnreachable: true,
        }),
        githubOnly: true,
        updatable: true,
      }),
    ).toEqual({ kind: 'githubUnreachable', showDot: true, highlight: true, checkedAt: null })

    // Off states.
    expect(
      deriveAboutUpdatesSummary({
        isWeb: true,
        status: makeUpdateStatus({ kind: 'off', reason: 'development' }),
        updatable: true,
      }),
    ).toEqual({ kind: 'offDevelopment', showDot: false, highlight: false, checkedAt: null })
    expect(
      deriveAboutUpdatesSummary({
        isWeb: true,
        status: makeUpdateStatus({ kind: 'off', reason: 'unsupported' }),
        updatable: true,
      }),
    ).toEqual({ kind: 'offPackageManager', showDot: false, highlight: false, checkedAt: null })

    // Unsupported host.
    expect(
      deriveAboutUpdatesSummary({
        isWeb: true,
        status: makeUpdateStatus({ kind: 'idle', checkedAt: null }),
        updatable: false,
      }),
    ).toEqual({ kind: 'none', showDot: false, highlight: false, checkedAt: null })

    // Available & ready states.
    expect(
      deriveAboutUpdatesSummary({
        isWeb: true,
        status: makeUpdateStatus({ kind: 'available', version: '0.1.75', mode: 'install' }),
        updatable: true,
      }),
    ).toEqual({ kind: 'available', count: 1, showDot: false, highlight: true, checkedAt: null })
    expect(
      deriveAboutUpdatesSummary({
        isWeb: true,
        status: makeUpdateStatus({ kind: 'ready', version: '0.1.75' }),
        updatable: true,
      }),
    ).toEqual({ kind: 'available', count: 1, showDot: false, highlight: true, checkedAt: null })

    // Only checked idle (or justChecked) reports upToDate, carrying checkedAt.
    expect(
      deriveAboutUpdatesSummary({
        isWeb: true,
        status: makeUpdateStatus({ kind: 'idle', checkedAt: 1_700_000_000_000 }),
        updatable: true,
      }),
    ).toEqual({
      kind: 'upToDate',
      showDot: false,
      highlight: false,
      checkedAt: 1_700_000_000_000,
    })
    expect(
      deriveAboutUpdatesSummary({
        isWeb: true,
        status: makeUpdateStatus({ kind: 'idle', checkedAt: null }),
        justChecked: true,
        updatable: true,
      }),
    ).toEqual({ kind: 'upToDate', showDot: false, highlight: false, checkedAt: null })
  })

  it('preserves desktop fleet attention/available precedence while honoring checkedAt fallback', () => {
    expect(
      deriveAboutUpdatesSummary({
        isWeb: false,
        status: makeUpdateStatus({ kind: 'idle', checkedAt: null }),
        fleetAttentionCount: 2,
        fleetAvailableCount: 1,
      }),
    ).toEqual({ kind: 'attention', count: 2, showDot: true, highlight: true, checkedAt: null })

    expect(
      deriveAboutUpdatesSummary({
        isWeb: false,
        status: makeUpdateStatus({ kind: 'idle', checkedAt: null }),
        fleetAvailableCount: 3,
      }),
    ).toEqual({ kind: 'available', count: 3, showDot: false, highlight: true, checkedAt: null })

    expect(
      deriveAboutUpdatesSummary({
        isWeb: false,
        status: makeUpdateStatus({ kind: 'idle', checkedAt: null }),
        fleetLastCheckedAt: 1_700_000_500_000,
      }),
    ).toEqual({
      kind: 'upToDate',
      showDot: false,
      highlight: false,
      checkedAt: 1_700_000_500_000,
    })
  })
})

describe('release notes context, error body, and locale invariants (#8068)', () => {
  it('distinguishes installed, downloaded pending, and undownloaded available error & eyebrow states', () => {
    expect(isSameReleaseVersion('v1.2.0', '1.2.0')).toBe(true)
    expect(isSameReleaseVersion('1.0.0', '1.2.0')).toBe(false)

    // Installed version opened from About / up-to-date Settings > Updates.
    expect(
      resolveReleaseNotesErrorBodyKind({
        context: 'about',
        canRestart: false,
        version: '1.0.0',
        fromVersion: null,
        currentVersion: '1.0.0',
      }),
    ).toBe('installed')
    expect(
      resolveReleaseNotesEyebrowState({
        context: 'about',
        canRestart: false,
        version: 'v1.0.0',
        fromVersion: null,
        currentVersion: '1.0.0',
      }),
    ).toBe('about')
    expect(
      resolveReleaseNotesErrorBodyKind({
        context: 'about',
        canRestart: false,
        version: '1.0.0',
      }),
    ).toBe('installed')

    // Post-update notes for the currently running version.
    expect(
      resolveReleaseNotesErrorBodyKind({
        context: 'updated',
        canRestart: false,
        version: '1.2.0',
        fromVersion: '1.0.0',
        currentVersion: '1.2.0',
      }),
    ).toBe('installed')
    expect(
      resolveReleaseNotesEyebrowState({
        context: 'updated',
        canRestart: false,
        version: '1.2.0',
        fromVersion: '1.0.0',
        currentVersion: '1.2.0',
      }),
    ).toBe('updated')

    // Downloaded update ready to restart.
    expect(
      resolveReleaseNotesErrorBodyKind({
        context: 'pending',
        canRestart: true,
        version: '1.2.0',
        fromVersion: '1.0.0',
        currentVersion: '1.0.0',
      }),
    ).toBe('pending')
    expect(
      resolveReleaseNotesEyebrowState({
        context: 'pending',
        canRestart: true,
        version: '1.2.0',
        fromVersion: '1.0.0',
        currentVersion: '1.0.0',
      }),
    ).toBe('pending')

    // Pending context whose restartability is no longer true must never claim installed or ready.
    expect(
      resolveReleaseNotesErrorBodyKind({
        context: 'pending',
        canRestart: false,
        version: '1.2.0',
        fromVersion: '1.0.0',
        currentVersion: '1.0.0',
      }),
    ).toBe('available')
    expect(
      resolveReleaseNotesEyebrowState({
        context: 'pending',
        canRestart: false,
        version: '1.2.0',
        fromVersion: null,
        currentVersion: '1.0.0',
      }),
    ).toBe('available')

    // Undownloaded available update must never claim the version is already installed.
    expect(
      resolveReleaseNotesErrorBodyKind({
        context: 'available',
        canRestart: false,
        version: '1.2.0',
        fromVersion: '1.0.0',
        currentVersion: '1.0.0',
      }),
    ).toBe('available')
    expect(
      resolveReleaseNotesEyebrowState({
        context: 'available',
        canRestart: false,
        version: '1.2.0',
        fromVersion: null,
        currentVersion: '1.0.0',
      }),
    ).toBe('available')

    // Defensive fallback: even if a caller passes `about` or `updated` for a non-installed version
    // (or `about` with an upgrade span), never report it as already installed.
    expect(
      resolveReleaseNotesErrorBodyKind({
        context: 'about',
        canRestart: false,
        version: '1.2.0',
        fromVersion: '1.0.0',
        currentVersion: '1.0.0',
      }),
    ).toBe('available')
    expect(
      resolveReleaseNotesErrorBodyKind({
        context: 'about',
        canRestart: false,
        version: '1.2.0',
        fromVersion: '1.0.0',
        currentVersion: null,
      }),
    ).toBe('available')
    expect(
      resolveReleaseNotesErrorBodyKind({
        context: 'about',
        canRestart: false,
        version: '1.2.0',
        fromVersion: null,
        currentVersion: '1.0.0',
      }),
    ).toBe('available')
    expect(
      resolveReleaseNotesErrorBodyKind({
        context: 'updated',
        canRestart: false,
        version: '1.2.0',
        fromVersion: '1.0.0',
        currentVersion: '1.0.0',
      }),
    ).toBe('available')
  })

  it('resolves Settings > Updates self-node release notes targets across available, ready, and installed phases', () => {
    const availableTarget = resolveSelfFleetReleaseNotesTarget({
      currentVersion: '1.0.0',
      targetVersion: '1.2.0',
      phase: 'available',
      localState: { kind: 'available', version: '1.2.0', mode: 'install' },
    })
    expect(availableTarget).toEqual({
      version: '1.2.0',
      fromVersion: '1.0.0',
      context: 'available',
    })
    expect(
      resolveReleaseNotesErrorBodyKind({
        context: availableTarget.context,
        canRestart: false,
        version: availableTarget.version,
        fromVersion: availableTarget.fromVersion,
        currentVersion: '1.0.0',
      }),
    ).toBe('available')

    // Downloading, link-only skipped, or failed download for a newer version stay in `available`.
    for (const phase of ['downloading', 'skipped', 'failed']) {
      expect(
        resolveSelfFleetReleaseNotesTarget({
          currentVersion: '1.0.0',
          targetVersion: '1.2.0',
          phase,
          localState: { kind: 'downloading', version: '1.2.0', percent: 40, manual: true },
        }),
      ).toEqual({
        version: '1.2.0',
        fromVersion: '1.0.0',
        context: 'available',
      })
    }

    // Stale ready version 1.1.0 does not turn available 1.2.0 into pending.
    expect(
      resolveSelfFleetReleaseNotesTarget({
        currentVersion: '1.0.0',
        targetVersion: '1.2.0',
        phase: 'available',
        localState: { kind: 'ready', version: '1.1.0' },
      }),
    ).toEqual({
      version: '1.2.0',
      fromVersion: '1.0.0',
      context: 'available',
    })

    // Downloaded ready / held / confirming / restarting phases map to `pending`.
    for (const phase of [
      'ready',
      'ready_self_hold',
      'awaiting_confirmation',
      'waiting_idle',
      'awaiting_host',
      'restarting',
    ]) {
      const pendingTarget = resolveSelfFleetReleaseNotesTarget({
        currentVersion: '1.0.0',
        targetVersion: '1.2.0',
        phase,
        localState: { kind: 'ready', version: '1.2.0' },
      })
      expect(pendingTarget).toEqual({
        version: '1.2.0',
        fromVersion: '1.0.0',
        context: 'pending',
      })
      expect(
        resolveReleaseNotesErrorBodyKind({
          context: pendingTarget.context,
          canRestart: true,
          version: pendingTarget.version,
          fromVersion: pendingTarget.fromVersion,
          currentVersion: '1.0.0',
        }),
      ).toBe('pending')
    }

    // Failed restart while the package itself is still downloaded and ready keeps `pending`.
    expect(
      resolveSelfFleetReleaseNotesTarget({
        currentVersion: '1.0.0',
        targetVersion: '1.2.0',
        phase: 'failed',
        localState: { kind: 'ready', version: '1.2.0' },
      }),
    ).toEqual({
      version: '1.2.0',
      fromVersion: '1.0.0',
      context: 'pending',
    })

    // Up-to-date or same-version targets map to `about` (installed).
    const installedTarget = resolveSelfFleetReleaseNotesTarget({
      currentVersion: '1.0.0',
      targetVersion: null,
      phase: 'uptodate',
      localState: { kind: 'idle', checkedAt: 1_700_000_000_000 },
    })
    expect(installedTarget).toEqual({
      version: '1.0.0',
      fromVersion: null,
      context: 'about',
    })
    expect(
      resolveReleaseNotesErrorBodyKind({
        context: installedTarget.context,
        canRestart: false,
        version: installedTarget.version,
        fromVersion: installedTarget.fromVersion,
        currentVersion: '1.0.0',
      }),
    ).toBe('installed')
    expect(
      resolveSelfFleetReleaseNotesTarget({
        currentVersion: '1.0.0',
        targetVersion: 'v1.0.0',
        phase: 'uptodate',
      }),
    ).toEqual({
      version: '1.0.0',
      fromVersion: null,
      context: 'about',
    })
  })

  it('resolves account menu, fleet sidebar card, and app notice release notes targets accurately', () => {
    expect(resolveUpdateStatusReleaseNotesTarget(null)).toBeNull()
    expect(
      resolveUpdateStatusReleaseNotesTarget({
        current: '1.0.0',
        updatedFrom: null,
        state: { kind: 'available', version: '1.2.0', mode: 'install' },
      }),
    ).toEqual({ version: '1.2.0', fromVersion: '1.0.0', context: 'available' })
    expect(
      resolveUpdateStatusReleaseNotesTarget({
        current: '1.0.0',
        updatedFrom: null,
        state: { kind: 'downloading', version: '1.2.0', percent: 50, manual: true },
      }),
    ).toEqual({ version: '1.2.0', fromVersion: '1.0.0', context: 'available' })
    expect(
      resolveUpdateStatusReleaseNotesTarget({
        current: '1.0.0',
        updatedFrom: null,
        state: { kind: 'moving', version: '1.2.0' },
      }),
    ).toEqual({ version: '1.2.0', fromVersion: '1.0.0', context: 'available' })
    expect(
      resolveUpdateStatusReleaseNotesTarget({
        current: '1.0.0',
        updatedFrom: null,
        state: { kind: 'ready', version: '1.2.0' },
      }),
    ).toEqual({ version: '1.2.0', fromVersion: '1.0.0', context: 'pending' })
    expect(
      resolveUpdateStatusReleaseNotesTarget({
        current: '1.2.0',
        updatedFrom: '1.0.0',
        state: { kind: 'idle', checkedAt: null },
      }),
    ).toEqual({ version: '1.2.0', fromVersion: '1.0.0', context: 'updated' })
    expect(
      resolveUpdateStatusReleaseNotesTarget({
        current: '1.0.0',
        updatedFrom: null,
        state: { kind: 'idle', checkedAt: null },
      }),
    ).toEqual({ version: '1.0.0', fromVersion: null, context: 'about' })

    expect(
      resolveFleetTargetReleaseNotesTarget({
        targetVersion: '1.2.0',
        currentVersion: '1.0.0',
        localState: { kind: 'available', version: '1.2.0', mode: 'install' },
      }),
    ).toEqual({ version: '1.2.0', fromVersion: '1.0.0', context: 'available' })
    expect(
      resolveFleetTargetReleaseNotesTarget({
        targetVersion: '1.2.0',
        currentVersion: '1.0.0',
        localState: { kind: 'ready', version: '1.2.0' },
      }),
    ).toEqual({ version: '1.2.0', fromVersion: '1.0.0', context: 'pending' })
    expect(
      resolveFleetTargetReleaseNotesTarget({
        targetVersion: '1.2.0',
        currentVersion: 'v1.2.0',
        localState: { kind: 'idle', checkedAt: null },
      }),
    ).toEqual({ version: '1.2.0', fromVersion: null, context: 'about' })
    expect(
      resolveFleetTargetReleaseNotesTarget({
        targetVersion: '1.2.0',
        currentVersion: null,
        localState: null,
      }),
    ).toEqual({ version: '1.2.0', fromVersion: null, context: 'available' })

    expect(
      resolveAppNoticeReleaseNotesTarget({
        notice: { kind: 'available', version: '1.2.0' },
        currentVersion: '1.0.0',
      }),
    ).toEqual({ version: '1.2.0', fromVersion: '1.0.0', context: 'available' })
    expect(
      resolveAppNoticeReleaseNotesTarget({
        notice: { kind: 'link', version: '1.2.0' },
        currentVersion: '1.0.0',
      }),
    ).toEqual({ version: '1.2.0', fromVersion: '1.0.0', context: 'available' })
    expect(
      resolveAppNoticeReleaseNotesTarget({
        notice: { kind: 'downloading', version: '1.2.0' },
        currentVersion: '1.0.0',
      }),
    ).toEqual({ version: '1.2.0', fromVersion: '1.0.0', context: 'available' })
    expect(
      resolveAppNoticeReleaseNotesTarget({
        notice: { kind: 'ready', version: '1.2.0' },
        currentVersion: '1.0.0',
      }),
    ).toEqual({ version: '1.2.0', fromVersion: '1.0.0', context: 'pending' })
    expect(
      resolveAppNoticeReleaseNotesTarget({
        notice: { kind: 'updated', version: '1.2.0', from: '1.0.0' },
        currentVersion: '1.2.0',
      }),
    ).toEqual({ version: '1.2.0', fromVersion: '1.0.0', context: 'updated' })
  })

  it('maintains en and zh-CN key parity and non-misleading copy for errorLoadBodyAvailable', () => {
    const collectBaseKeys = (obj: Record<string, unknown>, prefix = ''): string[] => {
      const out = new Set<string>()
      for (const [key, value] of Object.entries(obj)) {
        const baseKey = key.replace(/_(?:one|other)$/, '')
        const fullKey = prefix ? `${prefix}.${baseKey}` : baseKey
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          for (const nested of collectBaseKeys(value as Record<string, unknown>, fullKey)) {
            out.add(nested)
          }
        } else {
          out.add(fullKey)
        }
      }
      return [...out].sort()
    }

    expect(collectBaseKeys(enUpdates.releaseNotes)).toEqual(collectBaseKeys(zhUpdates.releaseNotes))
    expect(collectBaseKeys(enUpdates.dialog)).toEqual(collectBaseKeys(zhUpdates.dialog))
    expect(collectBaseKeys(enUpdates.fleet)).toEqual(collectBaseKeys(zhUpdates.fleet))

    const enAvailable = enUpdates.releaseNotes.errorLoadBodyAvailable
    const zhAvailable = zhUpdates.releaseNotes.errorLoadBodyAvailable
    expect(enAvailable).toBeTruthy()
    expect(zhAvailable).toBeTruthy()
    expect(enAvailable).not.toBe(enUpdates.releaseNotes.errorLoadBody)
    expect(enAvailable).not.toBe(enUpdates.releaseNotes.errorLoadBodyPending)
    expect(zhAvailable).not.toBe(zhUpdates.releaseNotes.errorLoadBody)
    expect(zhAvailable).not.toBe(zhUpdates.releaseNotes.errorLoadBodyPending)

    // Available-update fetch failure must never claim the version is installed or ready to install.
    expect(enAvailable).not.toMatch(/installed|downloaded|ready to install/i)
    expect(zhAvailable).not.toMatch(/已装好|已就绪/)
  })
})

describe('deriveUpdateDialogTiming (#7105)', () => {
  it('offers a harness wait on a daemon but not in native desktop quit', () => {
    const input = {
      work: { sessions: [], terminals: [], harnessInstalling: true },
      status: null,
      hostSupportsConfirm: true,
    }
    expect(deriveUpdateDialogTiming({ ...input, isWeb: true })).toMatchObject({
      busy: true,
      waitable: true,
      harnessInstalling: true,
    })
    expect(deriveUpdateDialogTiming({ ...input, isWeb: false })).toMatchObject({
      busy: false,
      waitable: false,
    })
    expect(
      deriveUpdateDialogTiming({
        ...input,
        work: null,
        isWeb: true,
        status: { restartWhenIdle: { sessions: 0, harnessInstalling: true } },
      }),
    ).toMatchObject({ waiting: true, harnessInstalling: true })
  })
  const activeSession = {
    sessionId: 'sess-1',
    agentId: 'codex' as const,
    title: 'Active turn',
    turnStartedAt: 1_700_000_000_000,
    background: null,
  }
  const backgroundTerminal = {
    id: 'term-bg',
    projectPath: '/srv/app',
    title: 'nohup worker',
    pid: 42,
    background: true,
  }
  const selfDeviceId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

  it('preserves Desktop timing parity for idle, waitable, background terminal, and waiting states', () => {
    expect(
      deriveUpdateDialogTiming({
        isWeb: false,
        work: { sessions: [activeSession], terminals: [] },
        status: { restartWhenIdle: null },
        hostSupportsConfirm: true,
      }),
    ).toMatchObject({
      waiting: false,
      busy: true,
      waitable: true,
      notWaited: false,
      waitUnavailableReason: null,
      useConfirmedRestart: true,
    })

    expect(
      deriveUpdateDialogTiming({
        isWeb: false,
        work: {
          sessions: [activeSession],
          terminals: [backgroundTerminal],
          systemdCgroupKill: true,
        },
        status: { restartWhenIdle: null },
        hostSupportsConfirm: true,
      }),
    ).toMatchObject({
      busy: true,
      waitable: false,
      hasCgroupKillWarning: true,
      waitUnavailableReason: null,
      useConfirmedRestart: true,
    })

    expect(
      deriveUpdateDialogTiming({
        isWeb: false,
        work: { sessions: [], terminals: [] },
        status: { restartWhenIdle: null },
        hostSupportsConfirm: true,
      }),
    ).toMatchObject({
      busy: false,
      waitable: false,
      useConfirmedRestart: false,
    })

    expect(
      deriveUpdateDialogTiming({
        isWeb: false,
        work: null,
        status: { restartWhenIdle: { sessions: 1 } },
        hostSupportsConfirm: true,
      }),
    ).toMatchObject({
      waiting: true,
      useConfirmedRestart: true,
    })
  })

  it('matches Desktop waitable timing on Web when the host supports remoteUpdateFlow and explains unsupported hosts up front', () => {
    expect(
      deriveUpdateDialogTiming({
        isWeb: true,
        work: { sessions: [activeSession], terminals: [] },
        status: { phase: 'ready', confirmation: null, restartWhenIdle: null },
        hostSupportsConfirm: true,
        selfDeviceId,
      }),
    ).toMatchObject({
      busy: true,
      waitable: true,
      waitUnavailableReason: null,
      useConfirmedRestart: true,
    })

    expect(
      deriveUpdateDialogTiming({
        isWeb: true,
        work: { sessions: [activeSession], terminals: [] },
        status: { phase: 'ready', confirmation: null, restartWhenIdle: null },
        hostSupportsConfirm: false,
        selfDeviceId,
      }),
    ).toMatchObject({
      busy: true,
      waitable: false,
      waitUnavailableReason: 'host_unsupported',
      useConfirmedRestart: true,
    })
  })

  it('reflects active host confirmation choices, unsaved files, incomplete probes, and foreign initiators on Web', () => {
    const ownedBase = {
      requestId: 'req-1',
      version: '0.1.89',
      initiator: { kind: 'remote' as const, deviceId: selfDeviceId, deviceName: 'Chrome' },
      requestedAt: 1_700_000_000_000,
    }

    // Owned confirmation allowing whenIdle stays waitable even before runningWork finishes loading.
    expect(
      deriveUpdateDialogTiming({
        isWeb: true,
        work: null,
        status: {
          phase: 'awaiting_confirmation',
          restartWhenIdle: null,
          confirmation: {
            ...ownedBase,
            busy: { sessions: 1, waitableSessions: 1, terminals: 0, unsavedFiles: 0 },
            choices: ['now', 'whenIdle', 'cancel'],
          },
        },
        hostSupportsConfirm: true,
        selfDeviceId,
      }),
    ).toMatchObject({
      busy: true,
      waitable: true,
      ownsConfirmation: true,
      waitUnavailableReason: null,
      useConfirmedRestart: true,
    })

    // Unsaved desktop files disallow whenIdle and surface pre-action warning.
    expect(
      deriveUpdateDialogTiming({
        isWeb: true,
        work: { sessions: [activeSession], terminals: [] },
        status: {
          phase: 'awaiting_confirmation',
          restartWhenIdle: null,
          confirmation: {
            ...ownedBase,
            busy: { sessions: 1, waitableSessions: 1, terminals: 0, unsavedFiles: 2 },
            choices: ['now', 'cancel'],
          },
        },
        hostSupportsConfirm: true,
        selfDeviceId,
      }),
    ).toMatchObject({
      busy: true,
      waitable: false,
      unsavedFiles: 2,
      waitUnavailableReason: 'unsaved_files',
      useConfirmedRestart: true,
    })

    // Incomplete busy probe disallows whenIdle and surfaces pre-action warning.
    expect(
      deriveUpdateDialogTiming({
        isWeb: true,
        work: { sessions: [], terminals: [] },
        status: {
          phase: 'awaiting_confirmation',
          restartWhenIdle: null,
          confirmation: {
            ...ownedBase,
            busy: {
              sessions: 0,
              waitableSessions: 0,
              terminals: 0,
              unsavedFiles: 0,
              probeIncomplete: true,
            },
            choices: ['now', 'cancel'],
          },
        },
        hostSupportsConfirm: true,
        selfDeviceId,
      }),
    ).toMatchObject({
      busy: true,
      waitable: false,
      probeIncomplete: true,
      waitUnavailableReason: 'probe_incomplete',
      useConfirmedRestart: true,
    })

    // Confirmation owned by another device identifies the foreign initiator before acting.
    expect(
      deriveUpdateDialogTiming({
        isWeb: true,
        work: { sessions: [activeSession], terminals: [] },
        status: {
          phase: 'awaiting_confirmation',
          restartWhenIdle: null,
          confirmation: {
            ...ownedBase,
            initiator: {
              kind: 'remote',
              deviceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
              deviceName: 'iPad',
            },
            busy: { sessions: 1, waitableSessions: 1, terminals: 0, unsavedFiles: 0 },
            choices: ['now', 'whenIdle', 'cancel'],
          },
        },
        hostSupportsConfirm: true,
        selfDeviceId,
      }),
    ).toMatchObject({
      ownsConfirmation: false,
      blockedByOtherInitiator: true,
      otherInitiatorName: 'iPad',
      waitUnavailableReason: 'other_initiator',
    })

    const err = new UpdateRestartError('when_idle_unsupported', 'not supported')
    expect(isUpdateRestartError(err)).toBe(true)
    expect(isUpdateRestartError(err, 'when_idle_unsupported')).toBe(true)
    expect(isUpdateRestartError(err, 'confirmation_timeout')).toBe(false)
    expect(isUpdateRestartError(new Error('plain'))).toBe(false)
  })
})
