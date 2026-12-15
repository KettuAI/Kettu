import { describe, expect, it } from 'vitest'
import {
  betaApprovalPercent,
  isBetaPromptEligible,
  shouldDismissUpdatedNoticeOnReleaseNotesClose,
  type BetaVerificationSnapshot,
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
