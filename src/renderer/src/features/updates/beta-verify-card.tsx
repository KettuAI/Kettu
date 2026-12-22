// Quiet bottom-left Beta confirmation card rendered in the sidebar footer when no real update,
// download, ready, or harness card occupies the slot. Appears once per active Beta build after
// reaching minActiveMinutes, never steals focus, supports inline issue submission with logs, and
// auto-closes after recording feedback.

import { useEffect, useRef, useState } from 'react'
import { Cancel01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  BETA_VOTE_REASON_MAX,
  DEFAULT_BETA_PROMPT_SNOOZE_MINUTES,
  isBetaPromptEligible,
  isBetaVotingClosedError,
  type BetaVerdict,
} from '@shared/updates'
import { BrandIcon } from '@renderer/components/brand'
import { Button } from '@renderer/components/ui/button'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import {
  dismissBetaPrompt,
  snoozeBetaPrompt,
  submitBetaVote,
  useUpdatesStore,
} from '@renderer/stores/updates'

const THANKS_HOLD_MS = 2600

type CardPhase = 'prompt' | 'report-form' | 'thanks' | 'closed'

export function BetaVerifyCard({ onHoldChange }: { onHoldChange?: (holding: boolean) => void }) {
  const { t } = useTranslation(['updates', 'common'])
  const beta = useUpdatesStore((s) => s.beta)
  const [phase, setPhase] = useState<CardPhase>('prompt')
  const [trackedVersion, setTrackedVersion] = useState<string | null>(beta?.version ?? null)
  const [reason, setReason] = useState('')
  const [submitting, setSubmitting] = useState<BetaVerdict | 'snooze' | 'dismiss' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [thanksMeta, setThanksMeta] = useState<{ verdict: BetaVerdict; points: number } | null>(
    null,
  )
  const inputRef = useRef<HTMLInputElement>(null)

  const currentVersion = beta?.version ?? null
  if (currentVersion !== trackedVersion) {
    setTrackedVersion(currentVersion)
    setPhase('prompt')
    setReason('')
    setError(null)
    setSubmitting(null)
    setThanksMeta(null)
  }

  useEffect(() => {
    if (phase === 'report-form') {
      inputRef.current?.focus()
    }
  }, [phase])

  useEffect(() => {
    const holding = phase === 'thanks'
    onHoldChange?.(holding)
    return () => {
      if (holding) onHoldChange?.(false)
    }
  }, [phase, onHoldChange])

  useEffect(() => {
    if (phase !== 'thanks') return
    const timer = setTimeout(() => setPhase('closed'), THANKS_HOLD_MS)
    return () => clearTimeout(timer)
  }, [phase])

  if (isWeb || phase === 'closed') return null

  const eligible = isBetaPromptEligible(beta)
  if (phase !== 'thanks' && !eligible) return null

  const status = beta?.status ?? null
  const version = status?.version || beta?.version || ''
  const activeMinutes = beta?.activeMinutes ?? 0
  const approvePoints = status?.rewards.approveAccuratePoints ?? 2
  const blockPoints = status?.rewards.blockAccuratePoints ?? 3
  const maxPoints = Math.max(approvePoints, blockPoints)
  const canSnooze = beta?.snoozedUntilMinutes == null || activeMinutes >= beta.snoozedUntilMinutes

  const handleDismiss = async (): Promise<void> => {
    if (submitting) return
    setError(null)
    setSubmitting('dismiss')
    try {
      await dismissBetaPrompt()
      setPhase('closed')
      toast(t('updates:beta.dismissedToast'), undefined, { tone: 'info' })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(null)
    }
  }

  const handleSnooze = async (): Promise<void> => {
    if (submitting) return
    setError(null)
    setSubmitting('snooze')
    try {
      await snoozeBetaPrompt()
      setPhase('prompt')
      toast(
        t('updates:beta.snoozedToast', { minutes: DEFAULT_BETA_PROMPT_SNOOZE_MINUTES }),
        undefined,
        { tone: 'info' },
      )
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSubmitting(null)
    }
  }

  const handleApprove = async (): Promise<void> => {
    if (submitting) return
    setError(null)
    setSubmitting('approve')
    try {
      const next = await submitBetaVote({ verdict: 'approve' })
      const pts = next.status?.rewards.approveAccuratePoints ?? approvePoints
      setThanksMeta({ verdict: 'approve', points: pts })
      setPhase('thanks')
    } catch (err) {
      if (isBetaVotingClosedError(err)) {
        setPhase('closed')
        toast(t('updates:beta.votingClosed'), undefined, { tone: 'info' })
        return
      }
      setError(errorMessage(err))
    } finally {
      setSubmitting(null)
    }
  }

  const handleSubmitReport = async (): Promise<void> => {
    if (submitting) return
    const trimmed = reason.trim()
    if (!trimmed) {
      setError(t('updates:beta.reasonRequired'))
      inputRef.current?.focus()
      return
    }
    setError(null)
    setSubmitting('block')
    try {
      const next = await submitBetaVote({
        verdict: 'block',
        reason: trimmed,
        attachReport: true,
      })
      const pts = next.status?.rewards.blockAccuratePoints ?? blockPoints
      setThanksMeta({ verdict: 'block', points: pts })
      setPhase('thanks')
    } catch (err) {
      if (isBetaVotingClosedError(err)) {
        setPhase('closed')
        toast(t('updates:beta.votingClosed'), undefined, { tone: 'info' })
        return
      }
      setError(errorMessage(err))
    } finally {
      setSubmitting(null)
    }
  }

  return (
    <ProtectedSurface surface="update" elevated={phase !== 'thanks'}>
      <div
        role="group"
        aria-label={t('updates:beta.cardAriaLabel', { version })}
        data-update-card=""
        className="relative rounded-xl bg-(--shell-card) px-2.75 pt-2.75 pb-2.5 shadow-(--shell-card-shadow) transition-shadow duration-(--duration-fast) hover:shadow-(--shell-card-shadow-hover) motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-2 motion-safe:animation-duration-(--duration-slow)"
      >
        {phase !== 'thanks' && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={t('updates:close')}
                  disabled={submitting !== null}
                  onClick={() => void handleDismiss()}
                  className="absolute top-1.75 right-1.75 grid size-5 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-(--shell-faint) transition-colors duration-(--duration-fast) hover:bg-(--shell-hover) hover:text-(--shell-ink) focus-visible:focus-ring disabled:opacity-50"
                />
              }
            >
              <Glyph icon={Cancel01Icon} size={12} />
            </TooltipTrigger>
            <TooltipContent>{t('updates:beta.dismissTooltip')}</TooltipContent>
          </Tooltip>
        )}

        {phase === 'thanks' ? (
          <div className="flex items-start gap-2.25">
            <span
              aria-hidden="true"
              className="mt-0.25 grid size-5.5 shrink-0 place-items-center rounded-md bg-success text-(--on-fill)"
            >
              <Glyph icon={Tick02Icon} size={13} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.25 text-[calc(12.5px*var(--ui-scale))] leading-snug font-semibold text-(--shell-ink)">
                <span>{t('updates:beta.cardThanksTitle')}</span>
                <span className="inline-flex h-4.5 items-center rounded-full bg-subtle px-1.75 text-[calc(10.5px*var(--ui-scale))] leading-none font-medium text-secondary">
                  {t('updates:beta.pendingSettlement')}
                </span>
              </div>
              <p className="mt-0.5 text-[calc(11.5px*var(--ui-scale))] leading-snug text-(--shell-muted)">
                {thanksMeta?.verdict === 'block'
                  ? thanksMeta.points > 0
                    ? t('updates:beta.cardThanksBlockedPoints', { points: thanksMeta.points })
                    : t('updates:beta.cardThanksBlocked')
                  : (thanksMeta?.points ?? 0) > 0
                    ? t('updates:beta.cardThanksApprovedPoints', {
                        points: thanksMeta?.points ?? approvePoints,
                      })
                    : t('updates:beta.cardThanksApproved')}
              </p>
            </div>
          </div>
        ) : phase === 'report-form' ? (
          <>
            <div className="flex items-start gap-2.25 pr-5">
              <BrandIcon size={22} className="mt-0.25 rounded-md" />
              <div className="min-w-0 flex-1">
                <div className="text-[calc(12.5px*var(--ui-scale))] leading-snug font-semibold text-(--shell-ink)">
                  {t('updates:beta.cardReportTitle', { version })}
                </div>
                <p className="mt-0.5 text-[calc(11.5px*var(--ui-scale))] leading-snug text-(--shell-muted)">
                  {t('updates:beta.cardReportNote')}
                </p>
              </div>
            </div>
            <div className="mt-2 border-t border-border-subtle pt-2">
              <input
                ref={inputRef}
                type="text"
                value={reason}
                maxLength={BETA_VOTE_REASON_MAX}
                placeholder={t('updates:beta.cardReportPlaceholder')}
                aria-label={t('updates:beta.cardReportPlaceholder')}
                onChange={(event) => {
                  setReason(event.target.value)
                  if (error) setError(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                    void handleSubmitReport()
                  } else if (
                    event.key === 'Escape' &&
                    !event.nativeEvent.isComposing &&
                    !submitting
                  ) {
                    event.preventDefault()
                    setError(null)
                    setPhase('prompt')
                  }
                }}
                className="mb-1.75 w-full rounded-lg border border-border-default bg-app px-2 py-1.5 text-caption text-(--shell-ink) outline-none placeholder:text-placeholder focus:border-border-strong"
              />
              {error && (
                <p className="mb-1.5 text-[calc(11px*var(--ui-scale))] leading-snug text-danger">
                  {error}
                </p>
              )}
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={submitting !== null}
                  onClick={() => {
                    setError(null)
                    setPhase('prompt')
                  }}
                >
                  {t('updates:beta.back')}
                </Button>
                <Button
                  size="xs"
                  variant="destructive-outline"
                  disabled={submitting !== null}
                  onClick={() => void handleSubmitReport()}
                  className="flex-1"
                >
                  {t('updates:beta.submitWithLogs')}
                </Button>
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-start gap-2.25 pr-5">
              <BrandIcon size={22} className="mt-0.25 rounded-md" />
              <div className="min-w-0 flex-1">
                <div className="text-[calc(12.5px*var(--ui-scale))] leading-snug font-semibold text-(--shell-ink)">
                  {t('updates:beta.cardTitle', { version })}
                </div>
                <p className="mt-0.5 text-[calc(11.5px*var(--ui-scale))] leading-snug text-(--shell-muted)">
                  {t('updates:beta.cardMetaPrefix', { minutes: activeMinutes })}
                  {maxPoints > 0 && (
                    <>
                      {' · '}
                      {t('updates:beta.cardMetaPointsPrefix')}
                      <strong className="font-medium whitespace-nowrap text-(--code-inline)">
                        {t('updates:beta.pointsDelta', { points: maxPoints })}
                      </strong>
                    </>
                  )}
                </p>
              </div>
            </div>
            {error && (
              <p className="mt-1.5 text-[calc(11px*var(--ui-scale))] leading-snug text-danger">
                {error}
              </p>
            )}
            <div className="mt-2.25 flex items-center gap-1.5">
              <Button
                size="xs"
                variant="default"
                disabled={submitting !== null}
                onClick={() => void handleApprove()}
                className="flex-1"
              >
                {t('updates:beta.confirmNoIssues')}
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={submitting !== null}
                onClick={() => {
                  setError(null)
                  setPhase('report-form')
                }}
                className="flex-1"
              >
                {t('updates:beta.reportIssue')}
              </Button>
            </div>
            {canSnooze && (
              <button
                type="button"
                disabled={submitting !== null}
                onClick={() => void handleSnooze()}
                className="mt-1.25 w-full cursor-pointer rounded-md border-0 bg-transparent py-1 text-center text-[calc(11px*var(--ui-scale))] font-medium text-(--shell-muted) transition-colors duration-(--duration-fast) hover:bg-(--shell-hover) hover:text-(--shell-ink) focus-visible:focus-ring disabled:opacity-50"
              >
                {t('updates:beta.snoozeButton', { minutes: DEFAULT_BETA_PROMPT_SNOOZE_MINUTES })}
              </button>
            )}
          </>
        )}
      </div>
    </ProtectedSurface>
  )
}
