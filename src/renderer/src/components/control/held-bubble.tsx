import { useEffect, useLayoutEffect, useRef } from 'react'
import { Cursor02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { ControlPoint } from '@shared/control'
import { attachHeldBubbleDismiss, type HeldBubbleEventHost } from './use-held-bubble'

const CONTROL_ACTION_BASE =
  'inline-flex shrink-0 items-center justify-center whitespace-nowrap outline-none select-none [&_svg]:pointer-events-none [&_svg]:shrink-0'

/** Room the bubble keeps from the surface's sides and top. */
const EDGE = 8
/** The bubble's gap from the click, for its tip. */
const GAP = 14
/** Minimum inset so the rotated caret never overlaps the bubble's rounded corners. */
const TIP_INSET = 18

/**
 * Where the user clicked while the agent used the surface: the click was held back, and Take over
 * is one click away. It sits above the click, or below it near the top, and keeps inside the
 * surface, its tip still on the click. `at` is in the pixels of the positioned box it sits in.
 */
export function HeldBubble({
  at,
  agentName,
  scope,
  hint,
  leaving,
  readOnly = false,
  onTakeOver,
  onDismiss,
}: {
  at: ControlPoint
  agentName: string
  /** What the user cannot use now, as the bubble names it: "this tab", "this device". */
  scope: string
  /** What else it says, in place of how to take over. */
  hint?: string
  leaving?: boolean
  /** Watch-only Bot work session: explain read-only ownership without a Take over button. */
  readOnly?: boolean
  onTakeOver: () => void
  /** Called when the user clicks outside the bubble, presses Escape, or the window loses focus. */
  onDismiss?: () => void
}) {
  const { t } = useTranslation('control')
  const bubble = useRef<HTMLSpanElement>(null)
  const dismissRef = useRef(onDismiss)

  useEffect(() => {
    dismissRef.current = onDismiss
  }, [onDismiss])

  // Placed from its own size before it paints, so it never shows outside the surface first, and
  // again whenever the surface or the bubble changes size, so Take over never ends up cut off.
  useLayoutEffect(() => {
    const element = bubble.current
    const surface = element?.offsetParent
    if (!element || !surface) return
    const place = (): void => {
      const half = element.offsetWidth / 2
      const height = element.offsetHeight
      const room = surface.clientWidth
      const x = Math.min(Math.max(at.x, half + EDGE), Math.max(half + EDGE, room - half - EDGE))
      const maxTip = Math.max(0, half - TIP_INSET)
      const tip = Math.min(maxTip, Math.max(-maxTip, at.x - x))
      // A surface that got shorter can leave the click below its foot.
      let y = Math.min(at.y, surface.clientHeight + GAP - EDGE)
      const below = y < height + GAP + EDGE
      if (below) y = Math.max(EDGE - GAP, Math.min(y, surface.clientHeight - height - GAP - EDGE))
      element.style.left = `${x}px`
      element.style.top = `${y}px`
      element.style.setProperty('--ctl-bubble-tip', `${tip}px`)
      element.toggleAttribute('data-below', below)
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(surface)
    observer.observe(element)
    return () => observer.disconnect()
  }, [at.x, at.y])

  const canDismiss = Boolean(onDismiss) && !leaving
  useEffect(() => {
    if (!canDismiss) return
    return attachHeldBubbleDismiss({
      bubble: () => bubble.current,
      onDismiss: () => dismissRef.current?.(),
      doc: document as unknown as HeldBubbleEventHost,
      win: window as unknown as HeldBubbleEventHost,
    })
  }, [canDismiss])

  return (
    <span
      ref={bubble}
      role="status"
      className="ctl-bubble"
      data-leaving={leaving ? '' : undefined}
      data-readonly={readOnly ? '' : undefined}
    >
      <span className="ctl-bubble__text">
        <b>{t('bubble.title', { agent: agentName, scope })}</b>
        <span>{readOnly ? t('bubble.hintReadOnly') : (hint ?? t('bubble.hint'))}</span>
      </span>
      {!readOnly && (
        <button
          type="button"
          data-slot="button"
          className={`${CONTROL_ACTION_BASE} ctl-action ctl-action--agent`}
          onClick={onTakeOver}
        >
          <HugeiconsIcon icon={Cursor02Icon} strokeWidth={1.9} aria-hidden className="size-3.5" />
          {t('actions.takeOver')}
        </button>
      )}
    </span>
  )
}
