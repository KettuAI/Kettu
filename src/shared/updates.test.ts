import { describe, expect, it } from 'vitest'
import {
  BETA_VOTING_CLOSED_ERROR_CODE,
  betaApprovalPercent,
  deriveAboutUpdatesSummary,
  isBetaPromptEligible,
  isBetaVotingClosedError,
  isBetaVotingOpen,
  shouldDismissUpdatedNoticeOnReleaseNotesClose,
  shouldShowUpdatesHeroActions,
  transitionReleaseNotesOpen,
  transitionUpdateDialogOpen,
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
