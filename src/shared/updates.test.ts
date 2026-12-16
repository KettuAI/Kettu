import { describe, expect, it } from 'vitest'
import {
  betaApprovalPercent,
  deriveAboutUpdatesSummary,
  isBetaPromptEligible,
  shouldDismissUpdatedNoticeOnReleaseNotesClose,
  shouldShowUpdatesHeroActions,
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
