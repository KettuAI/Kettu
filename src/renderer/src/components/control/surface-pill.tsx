import { useEffect, useRef } from 'react'
import {
  ArrowTurnBackwardIcon,
  Cursor02Icon,
  Key01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { motion } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { ActiveControl, ControlAgent } from '@shared/control'
import { CONTROL_EASE, CONTROL_LEAVE_EASE } from './motion'
import { StaticAgentMark } from './static-agent-mark'

const CONTROL_ACTION_BASE =
  'inline-flex shrink-0 items-center justify-center whitespace-nowrap outline-none select-none [&_svg]:pointer-events-none [&_svg]:shrink-0'

/**
 * On the surface itself, at its bottom: the label's three states in the surface's own words. It
 * bobs each time `nudge` changes, for a click or key the agent's turn held back. Like the label, it
 * morphs between states and leaves inside an `AnimatePresence`.
 */
export function SurfacePill({
  control,
  agent,
  agentName,
  scope,
  nudge = 0,
  onTakeOver,
  onHandBack,
  onDone,
  readOnly = false,
  className,
}: {
  control: ActiveControl
  /** The agent, for its mark; null draws none. */
  agent: ControlAgent | null
  agentName: string
  /** What the user holds, as the pill names it: "this tab", "this device". */
  scope: string
  nudge?: number
  onTakeOver: () => void
  onHandBack: () => void
  onDone: () => void
  /** Watch-only Bot work session: show status without takeover/handback controls. */
  readOnly?: boolean
  className?: string
}) {
  const { t } = useTranslation('control')
  const box = useRef<HTMLSpanElement>(null)

  // Restarts the bob for each nudge; the stylesheet stills it under Reduce motion.
  useEffect(() => {
    const element = box.current
    if (!nudge || !element) return
    element.removeAttribute('data-nudged')
    void element.offsetWidth
    element.setAttribute('data-nudged', '')
  }, [nudge])

  const b = <b dir="auto" />
  return (
    <span ref={box} className={className ? `ctl-pill-nudge ${className}` : 'ctl-pill-nudge'}>
      <motion.span
        layout
        role="status"
        data-control-pill=""
        data-control={control.kind}
        data-readonly={readOnly ? '' : undefined}
        className="ctl-pill"
        style={{ borderRadius: 12 }}
        initial={{ opacity: 0, y: 12, scale: 0.96 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{
          opacity: 0,
          y: 10,
          scale: 0.97,
          filter: 'blur(2px)',
          transition: CONTROL_LEAVE_EASE,
        }}
        transition={CONTROL_EASE}
      >
        <motion.span
          layout="position"
          key={readOnly ? 'readonly' : control.kind}
          className="ctl-pill__in"
        >
          {readOnly ? (
            <>
              {agent ? (
                <StaticAgentMark agent={agent.id} size={14} dot={agent.dot} />
              ) : (
                <span className="ctl-pill__dot" aria-hidden />
              )}
              <span className="ctl-pill__text">
                {t('pill.watchOnly', { agent: agentName, scope })}
              </span>
            </>
          ) : control.kind === 'agent' ? (
            <>
              {agent ? (
                <StaticAgentMark agent={agent.id} size={14} dot={agent.dot} />
              ) : (
                <span className="ctl-pill__dot" aria-hidden />
              )}
              <span className="ctl-pill__text">{t('pill.agent', { agent: agentName, scope })}</span>
              <button
                type="button"
                data-slot="button"
                className={`${CONTROL_ACTION_BASE} ctl-action ctl-action--agent`}
                data-control-action=""
                onClick={onTakeOver}
              >
                <HugeiconsIcon
                  icon={Cursor02Icon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="size-3.5"
                />
                {t('actions.takeOver')}
              </button>
            </>
          ) : control.kind === 'you' ? (
            <>
              <span className="ctl-pill__mark">
                <HugeiconsIcon
                  icon={Cursor02Icon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="size-3.5"
                />
              </span>
              <span className="ctl-pill__text">
                <Trans
                  t={t}
                  i18nKey="pill.you"
                  values={{ agent: agentName, scope }}
                  components={{ b }}
                />
              </span>
              <button
                type="button"
                data-slot="button"
                className={`${CONTROL_ACTION_BASE} ctl-action ctl-action--ink`}
                data-control-action=""
                onClick={onHandBack}
              >
                <HugeiconsIcon
                  icon={ArrowTurnBackwardIcon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="size-3.5"
                />
                {t('actions.handBack')}
              </button>
            </>
          ) : (
            <>
              <span className="ctl-pill__asks">
                <HugeiconsIcon
                  icon={Key01Icon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="size-3.25"
                />
              </span>
              <span className="ctl-pill__text">
                <Trans t={t} i18nKey={`pill.asks.${control.ask.step}`} components={{ b }} />
              </span>
              <button
                type="button"
                data-slot="button"
                className={`${CONTROL_ACTION_BASE} ctl-action ctl-action--asks`}
                data-control-action=""
                onClick={onDone}
              >
                <HugeiconsIcon
                  icon={Tick02Icon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="size-3.5"
                />
                {t('actions.done')}
              </button>
            </>
          )}
        </motion.span>
      </motion.span>
    </span>
  )
}
