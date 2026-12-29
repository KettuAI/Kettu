import { useMemo, useState, useSyncExternalStore } from 'react'
import {
  Alert02Icon,
  Cancel01Icon,
  Flag01Icon,
  PauseIcon,
  PlayIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  goalElapsedMs,
  hasPerCriterionProgress,
  parseGoalCriteria,
  type SessionGoal,
  type SessionGoalAction,
} from '@shared/session-goal'
import { Spinner } from '@renderer/components/ui/spinner'
import { compactDuration, tokens as formatTokens } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { dispatchGoalAction } from '@renderer/lib/remote-session-compat'
import { secondsTime, subscribeSeconds } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'

const noSubscribe = () => () => {}
const noTime = () => 0

export interface GoalPanelProps {
  sessionId: string
  goal: SessionGoal
  open: boolean
  onClose?: () => void
}

function budgetMeterOf(goal: SessionGoal, elapsedMs: number) {
  const { budget } = goal
  if (budget.tokenBudget !== null && budget.tokenBudget > 0) {
    const ratio = Math.min(1, goal.tokensUsed / budget.tokenBudget)
    return {
      kind: 'tokens' as const,
      percent: Math.min(100, Math.round((goal.tokensUsed / budget.tokenBudget) * 100)),
      ratio,
      used: formatTokens(goal.tokensUsed),
      limit: formatTokens(budget.tokenBudget),
      level: ratio >= 1 ? ('full' as const) : ratio >= 0.8 ? ('high' as const) : ('ok' as const),
    }
  }
  if (budget.turnBudget !== null && budget.turnBudget > 0) {
    const ratio = Math.min(1, goal.turnsUsed / budget.turnBudget)
    return {
      kind: 'turns' as const,
      percent: Math.min(100, Math.round((goal.turnsUsed / budget.turnBudget) * 100)),
      ratio,
      used: String(goal.turnsUsed),
      limit: String(budget.turnBudget),
      level: ratio >= 1 ? ('full' as const) : ratio >= 0.8 ? ('high' as const) : ('ok' as const),
    }
  }
  if (budget.wallClockBudgetMs !== null && budget.wallClockBudgetMs > 0) {
    const ratio = Math.min(1, elapsedMs / budget.wallClockBudgetMs)
    return {
      kind: 'time' as const,
      percent: Math.min(100, Math.round((elapsedMs / budget.wallClockBudgetMs) * 100)),
      ratio,
      used: compactDuration(elapsedMs) || '0s',
      limit: compactDuration(budget.wallClockBudgetMs) || '0s',
      level: ratio >= 1 ? ('full' as const) : ratio >= 0.8 ? ('high' as const) : ('ok' as const),
    }
  }
  return null
}

/**
 * 356 px Goal details popover: objective, completion criteria (or token/turn/time budget bar
 * fallback when per-criterion progress is unreported), live turns/tokens/elapsed metrics, and
 * Pause / Resume / Cancel Goal actions.
 */
export function GoalPanel({ sessionId, goal, open, onClose }: GoalPanelProps) {
  const { t } = useTranslation('session')
  const [busyAction, setBusyAction] = useState<SessionGoalAction | null>(null)
  const [error, setError] = useState<string | null>(null)

  const ticking = open && goal.status === 'active' && typeof goal.wallClockResumedAt === 'number'
  const getTime = ticking ? secondsTime : noTime
  const now = useSyncExternalStore(ticking ? subscribeSeconds : noSubscribe, getTime, getTime)
  const elapsedMs = goalElapsedMs(goal, now > 0 ? now : (goal.updatedAt ?? 0))

  const criteria = useMemo(
    () =>
      goal.criteria && goal.criteria.length > 0
        ? goal.criteria
        : parseGoalCriteria(goal.completionCriterion),
    [goal.criteria, goal.completionCriterion],
  )
  const hasCriterionProgress = useMemo(() => hasPerCriterionProgress(criteria), [criteria])
  const doneCriteriaCount = useMemo(
    () => criteria.filter((item) => item.completed === true).length,
    [criteria],
  )
  const budgetMeter = useMemo(() => budgetMeterOf(goal, elapsedMs), [goal, elapsedMs])

  const runAction = async (action: SessionGoalAction) => {
    if (busyAction !== null) return
    setBusyAction(action)
    setError(null)
    try {
      await dispatchGoalAction(sessionId, action)
      if (action === 'cancel') onClose?.()
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusyAction(null)
    }
  }

  const statusLabel = t(`goalChip.status.${goal.status}`)
  const factTone =
    goal.status === 'blocked'
      ? 'err'
      : goal.status === 'paused' || goal.budget.overBudget
        ? 'warn'
        : undefined
  const factText = goal.inherited
    ? t('goalChip.fact.inherited')
    : goal.status === 'active'
      ? t('goalChip.fact.autoContinuing')
      : goal.status === 'complete'
        ? t('goalChip.fact.completed')
        : goal.budget.overBudget
          ? t('goalChip.fact.overBudget')
          : goal.actor
            ? t(`goalChip.actor.${goal.actor}`)
            : ''

  const elapsedDisplay = compactDuration(elapsedMs) || '0s'
  const tokensDisplay = formatTokens(goal.tokensUsed)

  return (
    <div className="ks-goal-panel" data-testid="goal-popover-body" data-status={goal.status}>
      <div className="ks-goal-head">
        <div className="ks-goal-head__row">
          <span className="ks-goal-head__icon" aria-hidden>
            <HugeiconsIcon icon={Flag01Icon} size={14} strokeWidth={1.9} />
          </span>
          <span className="ks-goal-title">{t('goalChip.title')}</span>
          <span className="ks-goal-pill" data-status={goal.status} data-testid="goal-status-pill">
            <i className="ks-goal-pill__dot" aria-hidden />
            {statusLabel}
          </span>
          {factText !== '' && (
            <span className="ks-goal-fact" data-tone={factTone}>
              {factText}
            </span>
          )}
        </div>

        <div className="ks-goal-meter-wrap">
          {hasCriterionProgress ? (
            <>
              <div
                className="ks-plan-bar"
                role="meter"
                aria-label={t('goalChip.criteriaMeterLabel', {
                  done: doneCriteriaCount,
                  total: criteria.length,
                })}
                aria-valuemin={0}
                aria-valuemax={criteria.length}
                aria-valuenow={doneCriteriaCount}
              >
                {criteria.map((item, index) => (
                  <i
                    key={index}
                    data-k={
                      item.completed
                        ? 'done'
                        : goal.status === 'active'
                          ? 'running'
                          : goal.status === 'paused'
                            ? 'waiting'
                            : 'pending'
                    }
                  />
                ))}
              </div>
              <div className="ks-goal-meter__caption">
                <span>{t('goalChip.criteriaProgress')}</span>
                <strong>
                  {t('goalChip.criteriaCount', { done: doneCriteriaCount, total: criteria.length })}
                </strong>
              </div>
            </>
          ) : budgetMeter ? (
            <>
              <div
                className="ks-goal-meter"
                role="meter"
                aria-label={t(`goalChip.budget.${budgetMeter.kind}Label`, {
                  used: budgetMeter.used,
                  limit: budgetMeter.limit,
                  percent: budgetMeter.percent,
                })}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={budgetMeter.percent}
              >
                <div
                  className="ks-goal-meter__fill"
                  data-status={goal.status}
                  data-level={budgetMeter.level}
                  style={{
                    width: `${budgetMeter.percent > 0 ? Math.max(budgetMeter.percent, 3) : 0}%`,
                  }}
                />
              </div>
              <div className="ks-goal-meter__caption" data-level={budgetMeter.level}>
                <span>{t(`goalChip.budget.${budgetMeter.kind}Title`)}</span>
                <strong>
                  {budgetMeter.used} / {budgetMeter.limit} ({budgetMeter.percent}%)
                </strong>
              </div>
            </>
          ) : (
            <>
              <div className="ks-goal-meter" aria-hidden>
                <div
                  className="ks-goal-meter__fill"
                  data-status={goal.status}
                  style={{
                    width:
                      goal.status === 'complete'
                        ? '100%'
                        : goal.status === 'active'
                          ? '36%'
                          : '18%',
                  }}
                />
              </div>
              <div className="ks-goal-meter__caption">
                <span>{t('goalChip.budget.none')}</span>
                <span>{t('goalChip.turnsSummary', { count: goal.turnsUsed })}</span>
              </div>
            </>
          )}
        </div>
      </div>

      <div className="ks-goal-body">
        <div className="ks-goal-section">
          <div className="ks-goal-section__head">
            <span className="ks-goal-label">{t('goalChip.objective')}</span>
          </div>
          <p className="ks-goal-objective" data-testid="goal-objective">
            {goal.objective}
          </p>
        </div>

        {criteria.length > 0 && (
          <div className="ks-goal-section">
            <div className="ks-goal-section__head">
              <span className="ks-goal-label">{t('goalChip.criteria')}</span>
              <span className="ks-goal-metric__label tabular">
                {hasCriterionProgress
                  ? t('goalChip.criteriaCount', { done: doneCriteriaCount, total: criteria.length })
                  : String(criteria.length)}
              </span>
            </div>
            <ul className="ks-goal-criteria" data-testid="goal-criteria-list">
              {criteria.map((item, index) => (
                <li
                  key={`${index}:${item.text}`}
                  className="ks-goal-criterion"
                  data-done={item.completed === true ? 'true' : undefined}
                >
                  <span className="ks-goal-criterion__mark" aria-hidden>
                    {item.completed === true ? (
                      <HugeiconsIcon icon={Tick02Icon} size={13} strokeWidth={2} />
                    ) : (
                      <i className="ks-goal-criterion__bullet" />
                    )}
                  </span>
                  <span className="ks-goal-criterion__text">{item.text}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {goal.terminalReason && (goal.status === 'paused' || goal.status === 'blocked') && (
          <div
            className="ks-goal-reason"
            data-tone={goal.status === 'blocked' ? 'blocked' : 'paused'}
            data-testid="goal-terminal-reason"
          >
            <HugeiconsIcon
              icon={Alert02Icon}
              size={14}
              strokeWidth={1.9}
              className="mt-0.5 shrink-0"
              aria-hidden
            />
            <span className="ks-goal-reason__body">
              {goal.terminalReason}
              {goal.actor && (
                <span className="ks-goal-reason__actor">· {t(`goalChip.actor.${goal.actor}`)}</span>
              )}
            </span>
          </div>
        )}

        <div className="ks-goal-metrics" data-testid="goal-metrics">
          <div className="ks-goal-metric">
            <span className="ks-goal-metric__label">{t('goalChip.metrics.turns')}</span>
            <span className="ks-goal-metric__value">
              {goal.turnsUsed}
              {goal.budget.turnBudget !== null && (
                <span className="ks-goal-metric__limit"> / {goal.budget.turnBudget}</span>
              )}
            </span>
          </div>
          <div className="ks-goal-metric">
            <span className="ks-goal-metric__label">{t('goalChip.metrics.tokens')}</span>
            <span className="ks-goal-metric__value">
              {tokensDisplay}
              {goal.budget.tokenBudget !== null && (
                <span className="ks-goal-metric__limit">
                  {' '}
                  / {formatTokens(goal.budget.tokenBudget)}
                </span>
              )}
            </span>
          </div>
          <div className="ks-goal-metric">
            <span className="ks-goal-metric__label">{t('goalChip.metrics.elapsed')}</span>
            <span className="ks-goal-metric__value">
              {elapsedDisplay}
              {goal.budget.wallClockBudgetMs !== null && (
                <span className="ks-goal-metric__limit">
                  {' '}
                  / {compactDuration(goal.budget.wallClockBudgetMs)}
                </span>
              )}
            </span>
          </div>
        </div>
      </div>

      {error && (
        <p className="ks-goal-error" role="alert">
          {error}
        </p>
      )}

      <div className="ks-goal-foot">
        {goal.status === 'active' ? (
          <button
            type="button"
            className="ks-goal-btn"
            data-testid="goal-action-pause"
            disabled={busyAction !== null}
            onClick={() => void runAction('pause')}
          >
            {busyAction === 'pause' ? (
              <Spinner aria-hidden role={undefined} aria-label={undefined} className="size-3.5" />
            ) : (
              <HugeiconsIcon icon={PauseIcon} size={13} strokeWidth={1.9} aria-hidden />
            )}
            <span>{t('goalChip.actions.pause')}</span>
          </button>
        ) : goal.status === 'paused' || goal.status === 'blocked' ? (
          <button
            type="button"
            className="ks-goal-btn ks-goal-btn--primary"
            data-testid="goal-action-resume"
            disabled={busyAction !== null}
            onClick={() => void runAction('resume')}
          >
            {busyAction === 'resume' ? (
              <Spinner aria-hidden role={undefined} aria-label={undefined} className="size-3.5" />
            ) : (
              <HugeiconsIcon icon={PlayIcon} size={13} strokeWidth={1.9} aria-hidden />
            )}
            <span>{t('goalChip.actions.resume')}</span>
          </button>
        ) : (
          <span />
        )}

        <button
          type="button"
          className={cn('ks-goal-btn', goal.status !== 'complete' && 'ks-goal-btn--danger')}
          data-testid="goal-action-cancel"
          disabled={busyAction !== null}
          onClick={() => void runAction('cancel')}
        >
          {busyAction === 'cancel' ? (
            <Spinner aria-hidden role={undefined} aria-label={undefined} className="size-3.5" />
          ) : (
            <HugeiconsIcon icon={Cancel01Icon} size={13} strokeWidth={1.9} aria-hidden />
          )}
          <span>
            {goal.status === 'complete' || goal.inherited
              ? t('goalChip.actions.clear')
              : t('goalChip.actions.cancel')}
          </span>
        </button>
      </div>
    </div>
  )
}
