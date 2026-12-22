// Neutral embedded Beta verification well for Settings > Updates (single-host and multi-host
// local computer rows) plus quiet channel micro-pills for Settings and sidebar update cards.

import { useState } from 'react'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  BETA_VOTE_REASON_MAX,
  betaApprovalPercent,
  isBetaVotingClosedError,
  isBetaVotingOpen,
} from '@shared/updates'
import { Icon } from '@renderer/components/affect/app-shell'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { signIn, useAccountStore } from '@renderer/stores/account'
import { useSettingsStore } from '@renderer/stores/settings'
import { refreshBetaStatus, submitBetaVote, useUpdatesStore } from '@renderer/stores/updates'
import { ControlError, DangerButton, Pill, SetButton } from '@renderer/features/settings/controls'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'

/** Subtle channel micro-pill for Settings > Updates computer rows. */
export function BetaChannelPill() {
  const { t } = useTranslation('updates')
  return <Pill tone="primary">{t('beta.badge')}</Pill>
}

/** Compact channel micro-pill for sidebar update cards (no colored outer border). */
export function BetaMiniPill() {
  const { t } = useTranslation('updates')
  return (
    <span className="inline-flex h-4.25 shrink-0 items-center rounded-full bg-(--primary-from) px-1.5 text-[calc(10.5px*var(--ui-scale))] leading-none font-medium text-(--primary-foreground)">
      {t('beta.shortBadge')}
    </span>
  )
}

/**
 * Neutral embedded verification well shown inside the local computer card in Settings > Updates
 * when running an active Beta build (or prompting sign-in when opted into Beta while signed out).
 * Automatically hidden in Web client and Local mode.
 */
export function BetaVerificationWell() {
  const { t } = useTranslation(['updates', 'settings', 'common'])
  const beta = useUpdatesStore((s) => s.beta)
  const updateStatus = useUpdatesStore((s) => s.status)
  const channel = useSettingsStore((s) => s.settings.updates.channel)
  const accountStatus = useAccountStore((s) => s.status)
  const cloudOff = useCloudOffHere()

  const [drawerOpen, setDrawerOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [attachReport, setAttachReport] = useState(true)
  const [submitting, setSubmitting] = useState<'approve' | 'block' | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

  if (isWeb || cloudOff) return null
  if (beta && !beta.cloudEnabled) return null

  const signedIn = beta ? beta.signedIn : accountStatus?.state === 'signed-in'

  // Signed-out Beta users cannot query /api/v1/beta/status (requires auth); show a gentle sign-in well.
  if (!signedIn) {
    if (channel !== 'beta') return null
    const signingIn = accountStatus?.state === 'signing-in'
    return (
      <div className="k-beta-well">
        <div className="k-beta-well__top">
          <div className="k-beta-well__body">
            <div className="k-beta-well__title">
              <span className="k-dot" data-tone="new" aria-hidden="true" />
              <span>{t('updates:beta.signedOutTitle')}</span>
            </div>
            <div className="k-beta-well__meta">
              <span>{t('updates:beta.signedOutDesc')}</span>
            </div>
          </div>
          <div className="k-beta-well__actions">
            <SetButton
              variant="primary"
              size="sm"
              loading={signingIn}
              onClick={() => void signIn()}
            >
              {t('settings:account.signIn')}
            </SetButton>
          </div>
        </div>
      </div>
    )
  }

  const handleRefresh = async (): Promise<void> => {
    if (refreshing) return
    setRefreshing(true)
    try {
      await refreshBetaStatus(true)
    } finally {
      setRefreshing(false)
    }
  }

  const status = beta?.status ?? null
  const votingOpen = isBetaVotingOpen(status)
  const version = status?.version || updateStatus?.current || beta?.version || ''

  if (!beta) return null

  // Keep the verification area discoverable on the beta channel when status fails to load or
  // when a recently tested version has already promoted or has no active verification gate.
  if (!status) {
    if (channel !== 'beta') return null
    const hasError = Boolean(beta.error)
    return (
      <div className="k-beta-well">
        <div className="k-beta-well__top">
          <div className="k-beta-well__body">
            <div className="k-beta-well__title">
              <span className="k-dot" data-tone={hasError ? 'warn' : 'new'} aria-hidden="true" />
              <span>
                {hasError
                  ? t('updates:beta.wellErrorTitle')
                  : t('updates:beta.wellInactiveTitle', { version })}
              </span>
            </div>
            <div className="k-beta-well__meta">
              <span>
                {hasError ? t('updates:beta.wellErrorDesc') : t('updates:beta.wellInactiveDesc')}
              </span>
            </div>
          </div>
          <div className="k-beta-well__actions">
            <SetButton
              variant={hasError ? 'secondary' : 'ghost'}
              size="sm"
              loading={refreshing}
              onClick={() => void handleRefresh()}
            >
              {hasError ? t('common:actions.retry') : t('updates:beta.refreshStatus')}
            </SetButton>
          </div>
        </div>
      </div>
    )
  }

  if (!votingOpen && !status.myVote) {
    if (channel !== 'beta') return null
    const promoted =
      status.gateStatus === 'rolling_out' ||
      status.gateStatus === 'full' ||
      status.gateStatus === 'paused'
    const closed =
      status.gateStatus === 'blocked' ||
      status.gateStatus === 'abandoned' ||
      status.gateStatus === 'rolled_back'
    return (
      <div className="k-beta-well">
        <div className="k-beta-well__top">
          <div className="k-beta-well__body">
            <div className="k-beta-well__title">
              <span
                className="k-dot"
                data-tone={promoted ? 'ok' : closed ? 'warn' : 'new'}
                aria-hidden="true"
              />
              <span>
                {promoted
                  ? t('updates:beta.wellPromotedTitle', { version })
                  : closed
                    ? t('updates:beta.wellClosedTitle', { version })
                    : t('updates:beta.wellInactiveTitle', { version })}
              </span>
            </div>
            <div className="k-beta-well__meta">
              <span>
                {promoted
                  ? t('updates:beta.wellPromotedDesc')
                  : closed
                    ? t('updates:beta.wellClosedDesc')
                    : t('updates:beta.wellInactiveDesc')}
              </span>
            </div>
          </div>
          {!promoted && !closed && (
            <div className="k-beta-well__actions">
              <SetButton
                variant="ghost"
                size="sm"
                loading={refreshing}
                onClick={() => void handleRefresh()}
              >
                {t('updates:beta.refreshStatus')}
              </SetButton>
            </div>
          )}
        </div>
      </div>
    )
  }

  const { summary, rewards, myVote, minActiveMinutes } = status
  const activeMinutes = beta.activeMinutes
  const remainingMinutes = Math.max(0, minActiveMinutes - activeMinutes)
  const eligible = remainingMinutes === 0
  const isSettled = myVote?.settlementStatus === 'settled'
  const canVote = votingOpen && !isSettled
  const maxPoints = Math.max(rewards.approveAccuratePoints, rewards.blockAccuratePoints)
  const ratePct = betaApprovalPercent(summary)
  const voterPct =
    summary.minVoters > 0
      ? Math.min(100, Math.round((summary.approves / summary.minVoters) * 100))
      : 100
  const experiencePct =
    minActiveMinutes > 0 ? Math.min(100, Math.round((activeMinutes / minActiveMinutes) * 100)) : 100

  const handleApprove = async (): Promise<void> => {
    if (submitting || !eligible || !canVote) return
    setSubmitError(null)
    setSubmitting('approve')
    try {
      await submitBetaVote({ verdict: 'approve' })
      setDrawerOpen(false)
      setReason('')
      toast(
        rewards.approveAccuratePoints > 0
          ? t('updates:beta.toastApprovedPoints', { points: rewards.approveAccuratePoints })
          : t('updates:beta.toastApproved'),
        undefined,
        { tone: 'success' },
      )
    } catch (error) {
      if (isBetaVotingClosedError(error)) {
        setDrawerOpen(false)
        setReason('')
        setSubmitError(null)
        toast(t('updates:beta.votingClosed'), undefined, { tone: 'info' })
        void refreshBetaStatus(true)
        return
      }
      setSubmitError(errorMessage(error))
    } finally {
      setSubmitting(null)
    }
  }

  const handleBlockSubmit = async (): Promise<void> => {
    if (submitting || !canVote) return
    const trimmed = reason.trim()
    if (!trimmed) {
      setSubmitError(t('updates:beta.reasonRequired'))
      return
    }
    setSubmitError(null)
    setSubmitting('block')
    try {
      await submitBetaVote({ verdict: 'block', reason: trimmed, attachReport })
      setDrawerOpen(false)
      setReason('')
      toast(
        rewards.blockAccuratePoints > 0
          ? t('updates:beta.toastBlockedPoints', { points: rewards.blockAccuratePoints })
          : t('updates:beta.toastBlocked'),
        undefined,
        { tone: 'info' },
      )
    } catch (error) {
      if (isBetaVotingClosedError(error)) {
        setDrawerOpen(false)
        setReason('')
        setSubmitError(null)
        toast(t('updates:beta.votingClosed'), undefined, { tone: 'info' })
        void refreshBetaStatus(true)
        return
      }
      setSubmitError(errorMessage(error))
    } finally {
      setSubmitting(null)
    }
  }

  const openBlockDrawer = (): void => {
    setSubmitError(null)
    setDrawerOpen((prev) => !prev)
  }

  const communityMeta = (
    <>
      <span>
        {summary.minVoters > 0
          ? t('updates:beta.communityProgress', {
              approves: summary.approves,
              minVoters: summary.minVoters,
              rate: ratePct,
            })
          : t('updates:beta.communityCount', { approves: summary.approves })}
      </span>
      {summary.minVoters > 0 && (
        <span className="k-beta-track" aria-hidden="true">
          <span
            className={
              summary.gateMet || myVote?.verdict === 'approve'
                ? 'k-beta-fill is-done'
                : 'k-beta-fill'
            }
            style={{ width: `${voterPct}%` }}
          />
        </span>
      )}
    </>
  )

  const settlementPill = myVote ? (
    isSettled ? (
      <Pill tone="success">
        {myVote.settledPoints && myVote.settledPoints > 0
          ? t('updates:beta.settledPoints', { points: myVote.settledPoints })
          : t('updates:beta.settled')}
      </Pill>
    ) : (
      <Pill>{t('updates:beta.pendingSettlement')}</Pill>
    )
  ) : null

  const approveButton = (label: string) => {
    const btn = (
      <SetButton
        variant="primary"
        size="sm"
        disabled={!eligible || submitting !== null}
        loading={submitting === 'approve'}
        onClick={() => void handleApprove()}
      >
        {label}
      </SetButton>
    )
    if (eligible) return btn
    return (
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex" />}>{btn}</TooltipTrigger>
        <TooltipContent>
          {t('updates:beta.needMoreMinutes', { minutes: remainingMinutes })}
        </TooltipContent>
      </Tooltip>
    )
  }

  return (
    <div className="k-beta-well">
      <div className="k-beta-well__top">
        <div className="k-beta-well__body">
          {myVote?.verdict === 'approve' ? (
            <>
              <div className="k-beta-well__title">
                <span className="k-dot" data-tone="ok" aria-hidden="true" />
                <span>{t('updates:beta.wellApprovedTitle', { version })}</span>
                {settlementPill}
              </div>
              <div className="k-beta-well__meta">
                {communityMeta}
                {!isSettled && rewards.approveAccuratePoints > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>
                      {t('updates:beta.wellApprovedMeta', {
                        points: rewards.approveAccuratePoints,
                      })}
                    </span>
                  </>
                )}
              </div>
            </>
          ) : myVote?.verdict === 'block' ? (
            <>
              <div className="k-beta-well__title">
                <span className="k-dot" data-tone="bad" aria-hidden="true" />
                <span>{t('updates:beta.wellBlockedTitle', { version })}</span>
                {settlementPill}
              </div>
              <div className="k-beta-well__meta">
                {!isSettled && (
                  <span>
                    {rewards.blockAccuratePoints > 0
                      ? t('updates:beta.wellBlockedMeta', {
                          points: rewards.blockAccuratePoints,
                        })
                      : t('updates:beta.wellBlockedMetaPlain')}
                  </span>
                )}
                {myVote.reportId && (
                  <>
                    {!isSettled && <span aria-hidden="true">·</span>}
                    <span className="k-num">
                      {t('updates:beta.reportIdTag', { id: myVote.reportId })}
                    </span>
                  </>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="k-beta-well__title">
                <span className="k-dot" data-tone="new" aria-hidden="true" />
                <span>{t('updates:beta.wellTitle', { version })}</span>
                {maxPoints > 0 && (
                  <span className="ui-ss-badge k-beta-points-pill">
                    {t('updates:beta.maxPointsPill', { points: maxPoints })}
                  </span>
                )}
              </div>
              <div className="k-beta-well__meta">
                {eligible ? (
                  <>
                    <span>{t('updates:beta.experiencedMinutes', { minutes: activeMinutes })}</span>
                    <span aria-hidden="true">·</span>
                    {communityMeta}
                  </>
                ) : (
                  <>
                    <span>
                      {t('updates:beta.experienceProgress', {
                        minutes: activeMinutes,
                        min: minActiveMinutes,
                      })}
                    </span>
                    <span className="k-beta-track" aria-hidden="true">
                      <span className="k-beta-fill" style={{ width: `${experiencePct}%` }} />
                    </span>
                    <span aria-hidden="true">·</span>
                    {communityMeta}
                  </>
                )}
              </div>
            </>
          )}
        </div>

        <div className="k-beta-well__actions">
          {myVote?.verdict === 'approve' ? (
            <>
              <span className="ui-ss-badge k-beta-confirmed-pill">
                <Icon icon={Tick02Icon} size={12} />
                {t('updates:beta.confirmedPill')}
              </span>
              {canVote && (
                <SetButton
                  variant="ghost"
                  size="sm"
                  disabled={submitting !== null}
                  onClick={openBlockDrawer}
                >
                  {t('updates:beta.foundIssueLater')}
                </SetButton>
              )}
            </>
          ) : myVote?.verdict === 'block' ? (
            canVote && approveButton(t('updates:beta.switchToApprove'))
          ) : (
            <>
              {approveButton(t('updates:beta.confirmNoIssues'))}
              <SetButton
                variant="secondary"
                size="sm"
                disabled={submitting !== null}
                aria-expanded={drawerOpen}
                onClick={openBlockDrawer}
              >
                {t('updates:beta.reportIssueEllipsis')}
              </SetButton>
            </>
          )}
        </div>
      </div>

      {!drawerOpen && submitError && (
        <div className="k-beta-well__error">
          <ControlError error={submitError} wrap />
        </div>
      )}

      {drawerOpen && canVote && (
        <div className="k-beta-drawer">
          <textarea
            className="k-beta-textarea"
            value={reason}
            maxLength={BETA_VOTE_REASON_MAX}
            placeholder={t('updates:beta.reasonPlaceholder')}
            aria-label={t('updates:beta.reasonPlaceholder')}
            onChange={(event) => {
              setReason(event.target.value)
              if (submitError) setSubmitError(null)
            }}
          />
          {submitError && (
            <div className="k-beta-well__error">
              <ControlError error={submitError} wrap />
            </div>
          )}
          <div className="k-beta-drawer__footer">
            <label className="k-beta-check">
              <Checkbox
                checked={attachReport}
                onCheckedChange={(checked) => setAttachReport(checked === true)}
              />
              <span>{t('updates:beta.attachLogsLabel')}</span>
            </label>
            <div className="k-beta-well__actions">
              <SetButton
                variant="ghost"
                size="sm"
                disabled={submitting !== null}
                onClick={() => {
                  setDrawerOpen(false)
                  setSubmitError(null)
                }}
              >
                {t('common:actions.cancel')}
              </SetButton>
              <DangerButton busy={submitting === 'block'} onClick={() => void handleBlockSubmit()}>
                {t('updates:beta.submitFeedback')}
              </DangerButton>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
