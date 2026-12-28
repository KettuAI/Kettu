import { useRef, useState, useSyncExternalStore } from 'react'
import { Menu as MenuPrimitive } from '@base-ui/react/menu'
import {
  Alert02Icon,
  ArrowDown01Icon,
  Cancel01Icon,
  PauseIcon,
  PlayIcon,
  StopIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { goalElapsedMs, type SessionGoal, type SessionGoalAction } from '@shared/session-goal'
import { Trans } from '@renderer/components/trans'
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuShortcut,
} from '@renderer/components/ui/dropdown-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { HostPopoverTopLayer } from '@renderer/components/ui/top-layer'
import { Glyph } from '@renderer/features/shell/glyph'
import { compactDuration, tokens as formatTokens } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { dispatchGoalAction } from '@renderer/lib/remote-session-compat'
import { secondsTime, subscribeSeconds } from '@renderer/lib/use-now'
import { useSessionsStore } from '@renderer/stores/sessions'
import { TurnDots } from '../turn-dots'
import { runGoalStopAction } from './goal-actions'
import { DESCRIBED_ROW, ItemText } from './menu-parts'
import { StopButton } from './send-button'
import { isStopGuarded } from './stop-guard'

const noSubscribe = () => () => {}
const noTime = () => 0

/**
 * Above-composer Goal status bar:
 * - During a continuation gap between turns of an active goal: one-click Pause / Cancel bar.
 * - For an inherited/imported legacy goal kept paused by default: explicit Resume / Clear confirmation bar.
 */
export function GoalComposerBar({
  sessionId,
  goal: goalProp,
  running,
  onError,
}: {
  sessionId: string
  goal?: SessionGoal | null
  running: boolean
  onError?: (message: string) => void
}) {
  const { t } = useTranslation('session')
  const storedGoal = useSessionsStore((s) =>
    goalProp === undefined ? (s.byId[sessionId]?.goal ?? null) : null,
  )
  const goal = goalProp !== undefined ? goalProp : storedGoal
  const [busyAction, setBusyAction] = useState<SessionGoalAction | null>(null)

  const showContinuationGap = goal !== null && goal.status === 'active' && !running
  const showInheritedConfirm = goal !== null && goal.status === 'paused' && goal.inherited === true
  const ticking = showContinuationGap && typeof goal.wallClockResumedAt === 'number'
  const getTime = ticking ? secondsTime : noTime
  const now = useSyncExternalStore(ticking ? subscribeSeconds : noSubscribe, getTime, getTime)

  if (!showContinuationGap && !showInheritedConfirm) return null

  const run = async (action: SessionGoalAction) => {
    if (busyAction !== null) return
    setBusyAction(action)
    try {
      await dispatchGoalAction(sessionId, action)
    } catch (reason) {
      onError?.(errorMessage(reason))
    } finally {
      setBusyAction(null)
    }
  }

  if (showInheritedConfirm) {
    return (
      <div
        className="ks-goal-bar ks-goal-bar--inherited"
        role="region"
        aria-label={t('goalBar.inheritedTitle')}
        data-testid="goal-inherited-bar"
      >
        <span className="ks-goal-bar__icon" aria-hidden>
          <HugeiconsIcon icon={Alert02Icon} size={16} strokeWidth={1.9} />
        </span>
        <div className="ks-goal-bar__main">
          <div className="ks-goal-bar__top">
            <span className="ks-goal-bar__title">{t('goalBar.inheritedTitle')}</span>
            <span className="ks-goal-bar__meta">{t('goalBar.inheritedHint')}</span>
          </div>
          <p className="ks-goal-bar__objective">{goal.objective}</p>
        </div>
        <div className="ks-goal-bar__actions">
          <button
            type="button"
            className="ks-goal-btn ks-goal-btn--primary"
            data-testid="goal-inherited-resume"
            disabled={busyAction !== null}
            onClick={() => void run('resume')}
          >
            {busyAction === 'resume' ? (
              <Spinner aria-hidden role={undefined} aria-label={undefined} className="size-3.5" />
            ) : (
              <HugeiconsIcon icon={PlayIcon} size={13} strokeWidth={1.9} aria-hidden />
            )}
            <span>{t('goalBar.resume')}</span>
          </button>
          <button
            type="button"
            className="ks-goal-btn ks-goal-btn--danger"
            data-testid="goal-inherited-clear"
            disabled={busyAction !== null}
            onClick={() => void run('cancel')}
          >
            {busyAction === 'cancel' ? (
              <Spinner aria-hidden role={undefined} aria-label={undefined} className="size-3.5" />
            ) : (
              <HugeiconsIcon icon={Cancel01Icon} size={13} strokeWidth={1.9} aria-hidden />
            )}
            <span>{t('goalBar.clear')}</span>
          </button>
        </div>
      </div>
    )
  }

  const elapsed =
    compactDuration(goalElapsedMs(goal, now > 0 ? now : (goal.updatedAt ?? 0))) || '0s'
  const meta = t('goalBar.gapMetrics', {
    turns: goal.turnsUsed,
    tokens: formatTokens(goal.tokensUsed),
    elapsed,
  })

  return (
    <div
      className="ks-goal-bar"
      role="status"
      aria-label={t('goalBar.gapTitle')}
      data-testid="goal-gap-bar"
    >
      <span className="ks-goal-bar__icon" aria-hidden>
        <TurnDots phase="working" className="ks-goal-chip__dots" />
      </span>
      <div className="ks-goal-bar__main">
        <div className="ks-goal-bar__top">
          <span className="ks-goal-bar__title">{t('goalBar.gapTitle')}</span>
          <span className="ks-goal-bar__meta">{meta}</span>
        </div>
        <p className="ks-goal-bar__objective">{goal.objective}</p>
      </div>
      <div className="ks-goal-bar__actions">
        <button
          type="button"
          className="ks-goal-btn"
          data-testid="goal-gap-pause"
          disabled={busyAction !== null}
          onClick={() => void run('pause')}
        >
          {busyAction === 'pause' ? (
            <Spinner aria-hidden role={undefined} aria-label={undefined} className="size-3.5" />
          ) : (
            <HugeiconsIcon icon={PauseIcon} size={13} strokeWidth={1.9} aria-hidden />
          )}
          <span>{t('goalBar.pause')}</span>
        </button>
        <button
          type="button"
          className="ks-goal-btn ks-goal-btn--danger"
          data-testid="goal-gap-cancel"
          disabled={busyAction !== null}
          onClick={() => void run('cancel')}
        >
          {busyAction === 'cancel' ? (
            <Spinner aria-hidden role={undefined} aria-label={undefined} className="size-3.5" />
          ) : (
            <HugeiconsIcon icon={Cancel01Icon} size={13} strokeWidth={1.9} aria-hidden />
          )}
          <span>{t('goalBar.cancel')}</span>
        </button>
      </div>
    </div>
  )
}

/** Renders the split GoalStopButton while an active goal runs, else the regular StopButton. */
export function ComposerStopControl({
  sessionId,
  activeGoal,
  stopping,
  onStop,
  onError,
}: {
  sessionId: string
  activeGoal: boolean
  stopping: boolean
  onStop: () => void
  onError: (message: string) => void
}) {
  if (!activeGoal) return <StopButton stopping={stopping} onStop={onStop} />
  return (
    <GoalStopButton
      stopping={stopping}
      onStopAndPause={() => runGoalStopAction(sessionId, 'pause', onError)}
      onCancelGoal={() => runGoalStopAction(sessionId, 'cancel', onError)}
    />
  )
}

/**
 * Split composer Stop control while an active Kimi Code goal is running:
 * - Default click / Esc: "Stop and pause goal".
 * - Dropdown menu: "Stop and pause goal" and "Cancel goal".
 *   (No "Stop this turn only" item, since Kimi Code auto-pauses the goal on turn interrupt.)
 */
export function GoalStopButton({
  stopping = false,
  onStopAndPause,
  onCancelGoal,
}: {
  stopping?: boolean
  onStopAndPause: () => void
  onCancelGoal: () => void
}) {
  const { t } = useTranslation(['composer', 'session'])
  const anchor = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const stoppingLabel = t('session:status.stopping')

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <div ref={anchor} className="ks-goal-stop" data-testid="goal-stop-split">
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className="ks-goal-stop__main"
                data-testid="goal-stop-button"
                aria-label={stopping ? stoppingLabel : t('prompt.stopAndPauseGoal')}
                aria-busy={stopping || undefined}
                disabled={stopping}
                onClick={() => {
                  if (stopping || isStopGuarded()) return
                  onStopAndPause()
                }}
              />
            }
          >
            {stopping ? (
              <Spinner aria-hidden role={undefined} aria-label={undefined} />
            ) : (
              <svg viewBox="0 0 16 16" aria-hidden>
                <rect x="4" y="4" width="8" height="8" rx="1.6" fill="currentColor" />
              </svg>
            )}
          </TooltipTrigger>
          <TooltipContent>
            {stopping ? (
              stoppingLabel
            ) : (
              <Trans
                t={t}
                i18nKey="prompt.stopAndPauseGoalTooltip"
                values={{ shortcut: 'Esc' }}
                components={{ shortcut: <span className="opacity-60" /> }}
              />
            )}
          </TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className="ks-goal-stop__menu"
                data-testid="goal-stop-menu-trigger"
                aria-label={t('prompt.goalStopOptions')}
                aria-expanded={open}
                aria-haspopup="menu"
                disabled={stopping}
                onClick={() => setOpen((prev) => !prev)}
              />
            }
          >
            <HugeiconsIcon icon={ArrowDown01Icon} size={12} strokeWidth={2} aria-hidden />
          </TooltipTrigger>
          <TooltipContent>{t('prompt.goalStopOptions')}</TooltipContent>
        </Tooltip>
      </div>

      <MenuPrimitive.Portal>
        <HostPopoverTopLayer>
          <MenuPrimitive.Positioner
            anchor={anchor}
            side="top"
            align="end"
            sideOffset={8}
            className="isolate z-(--layer-menu) outline-none app-region-no-drag"
          >
            <MenuPrimitive.Popup
              data-slot="dropdown-menu-content"
              data-kettu-slot="popover"
              data-overlay-layer=""
              data-testid="goal-stop-menu"
              className="z-50 w-78 origin-(--transform-origin) rounded-xl bg-popover p-1 text-popover-foreground shadow-menu duration-[calc(100ms*var(--motion-scale))] outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95"
            >
              <DropdownMenuItem
                className={DESCRIBED_ROW}
                data-testid="goal-stop-option-pause"
                onClick={() => {
                  setOpen(false)
                  onStopAndPause()
                }}
              >
                <Glyph icon={StopIcon} />
                <ItemText
                  name={t('prompt.stopAndPauseGoal')}
                  description={t('prompt.stopAndPauseGoalHint')}
                />
                <DropdownMenuShortcut>Esc</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuItem
                className={`${DESCRIBED_ROW} ks-goal-stop-item--danger`}
                data-testid="goal-stop-option-cancel"
                onClick={() => {
                  setOpen(false)
                  onCancelGoal()
                }}
              >
                <Glyph icon={Cancel01Icon} />
                <ItemText name={t('prompt.cancelGoal')} description={t('prompt.cancelGoalHint')} />
              </DropdownMenuItem>
            </MenuPrimitive.Popup>
          </MenuPrimitive.Positioner>
        </HostPopoverTopLayer>
      </MenuPrimitive.Portal>
    </DropdownMenu>
  )
}
