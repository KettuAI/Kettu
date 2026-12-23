import { ArrowDown01Icon } from '@hugeicons/core-free-icons'
import { memo, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { StopReason, ThreadState } from '@shared/thread'
import { modelWaitKind } from '@shared/turn-phase'
import {
  MessageScrollerButton,
  useMessageScrollerScrollable,
} from '@renderer/components/ui/message-scroller'
import { useToastFloor } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { usePaneFocused } from '@renderer/features/split/pane-context'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { useThreadsStore } from '@renderer/stores/threads'
import { stopReasonText } from './entries/helpers'
import { useDotLoops } from './dot-loops'
import { ThemedJump } from './themed-jump'
import { BY_PHASE, CELLS, isDotCellStill, isRunningPhase } from './turn-dot-patterns'
import { TurnDots } from './turn-dots'
import { replicaTurnPhase } from './turn-phase'

type Mark = 'idle' | 'running' | 'waiting' | 'ended' | 'failed'

// Kettu's own records, which may follow the entry that ended a turn.
const AFTER_END = new Set([
  'git',
  'artifact',
  'browser_origin',
  'device_access',
  'surface_access',
  'computer_app',
  'computer_setup',
  'file_access',
  'control_ask',
  'control_note',
  'project_mcp',
  'project_hooks',
  'problem_report',
  'memory',
  'market_publish',
  'settings_change',
  'routine_change',
  'mcp_change',
  'extension_change',
  'bot_change',
  'bot_target_access',
  'bot_ssh_access',
  'bot_event',
  'bot_dispatch',
  'bot_handoff',
  'bot_channel_reply',
  'bot_receipt',
  'bot_notice',
  'bot_delivery',
  'task_delivery',
  'plugin_denial',
  'plugin_approval',
  'remote_delegation',
  'session_started',
  'ssh_access',
  'ssh_exec',
  'ssh_alert',
  'genui',
  'decision',
])

interface Ending {
  kind: 'ended' | 'failed' | null
  stopReason: StopReason | null
  durationMs: number
}

const NO_ENDING: Ending = { kind: null, stopReason: null, durationMs: 0 }

/**
 * How the latest turn ended, from the thread's last entries: with new content to read, with an
 * error, or neither, as when the user cancelled it.
 */
function turnEnding(state: ThreadState | null | undefined): Ending {
  if (!state) return NO_ENDING
  if (state.session.status === 'failed') return { ...NO_ENDING, kind: 'failed' }
  const { order, byId } = state
  for (let i = order.length - 1; i >= 0; i--) {
    const entry = byId[order[i]!]
    if (!entry) continue
    if (entry.kind === 'turn_end') {
      if (entry.stopReason === 'cancelled') return NO_ENDING
      return { kind: 'ended', stopReason: entry.stopReason, durationMs: entry.durationMs }
    }
    if (
      entry.kind === 'notice' &&
      !entry.dismissed &&
      (entry.cause || entry.severity === 'error')
    ) {
      return { ...NO_ENDING, kind: 'failed' }
    }
    if (!AFTER_END.has(entry.kind)) return NO_ENDING
  }
  return NO_ENDING
}

/**
 * Jumps to the thread's end. At rest it is an ink chevron; the turn's nine dots in the fox orange
 * appear only while there is a state to carry, the status line being out of view: the phase's
 * motion while the turn runs, the centre beating while it waits for the user, a red mark when it
 * failed. A turn that ended out of view turns the chevron fox orange until the end comes into
 * view. Pointing at it always shows the chevron.
 */
export const JumpToLatest = memo(function JumpToLatest({
  sessionId,
  working,
  onJump,
}: {
  sessionId: string
  working: boolean
  onJump?: () => void
}) {
  const { t } = useTranslation('session')
  const themed = useThemeComponent('thread.latest')
  const { end: below } = useMessageScrollerScrollable()
  const paneFocused = usePaneFocused()
  const buttonRef = useRef<HTMLButtonElement>(null)
  useToastFloor('scroll-bottom', buttonRef, below && paneFocused)
  const { phase, count } = useThreadsStore(
    useShallow((s) => replicaTurnPhase(s.replicas[sessionId])),
  )
  const preparing = useThreadsStore(
    (s) => modelWaitKind(s.replicas[sessionId]?.state?.session.modelWait) === 'preparing',
  )
  const ending = useThreadsStore(useShallow((s) => turnEnding(s.replicas[sessionId]?.state)))

  const [wasWorking, setWasWorking] = useState(working)
  const [unseen, setUnseen] = useState(false)
  if (working !== wasWorking) {
    setWasWorking(working)
    setUnseen(!working && below)
  }
  if (unseen && !below) setUnseen(false)

  let mark: Mark = 'idle'
  const waiting = phase === 'approval' || phase === 'question'
  if (working) mark = waiting ? 'waiting' : 'running'
  else if (unseen && ending.kind) mark = ending.kind

  let state: string | null = null
  if (working)
    state =
      phase === 'waiting_model' && preparing
        ? t('thread.modelWait.preparing')
        : t(`thread.phase.${phase}`, { count })
  else if (mark === 'ended' && ending.stopReason)
    state = stopReasonText(ending.stopReason, ending.durationMs)
  else if (mark === 'failed') state = t('thread.jump.failed')

  const pattern = mark === 'running' && !waiting ? BY_PHASE[phase] : null
  const spec = useMemo(() => (pattern ? { pattern, slower: 1 } : null), [pattern])
  // Pointed at, the hidden dots stop and start their loop again after; out of view at the thread's
  // end, they hold still instead of animating unseen.
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const cells = useRef<(SVGCircleElement | null)[]>([])
  useDotLoops(cells, hovered || focused ? null : spec, !below)

  const label = state ? t('thread.jump.labelWith', { state }) : t('thread.jump.label')
  if (themed) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <ThemedJump
              of={themed}
              data={{ mark, label, ...(state ? { state } : {}) }}
              dots={mark === 'running' && isRunningPhase(phase) && <TurnDots phase={phase} />}
            />
          }
          ref={buttonRef}
          onClick={onJump}
          aria-label={label}
        />
        <TooltipContent>
          {state ? t('thread.jump.tooltipWith', { state }) : t('thread.jump.label')}
        </TooltipContent>
      </Tooltip>
    )
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <MessageScrollerButton
            ref={buttonRef}
            variant="ghost"
            data-jump=""
            data-mark={mark}
            onClick={onJump}
            onPointerEnter={() => setHovered(true)}
            onPointerLeave={() => setHovered(false)}
            onFocus={(event) => setFocused(event.currentTarget.matches(':focus-visible'))}
            onBlur={() => setFocused(false)}
            aria-label={label}
            className="ks-jump size-[calc(34px*var(--ui-scale))] rounded-full data-[direction=end]:bottom-3"
          />
        }
      >
        <Glyph icon={ArrowDown01Icon} size={18} className="ks-jump__arrow size-[18px]" />
        <svg data-jump-dots viewBox="0 0 16 16" aria-hidden className="ks-jump__dots size-4">
          {CELLS.map(([x, y], i) => (
            <circle
              key={`${x}${y}`}
              ref={(cell) => {
                cells.current[i] = cell
              }}
              data-cell={i}
              data-still={pattern && isDotCellStill(pattern, i) ? '' : undefined}
              cx={3 + x * 5}
              cy={3 + y * 5}
              r={1.6}
            />
          ))}
        </svg>
      </TooltipTrigger>
      <TooltipContent>
        {state ? t('thread.jump.tooltipWith', { state }) : t('thread.jump.label')}
      </TooltipContent>
    </Tooltip>
  )
})
