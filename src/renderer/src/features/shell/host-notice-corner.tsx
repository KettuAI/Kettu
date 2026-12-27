import { useEffect, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Alert02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Spinner } from '@renderer/components/ui/spinner'
import { clearBeat, setBeatInterval } from '@renderer/lib/beat'
import { cn } from '@renderer/lib/utils'
import { Glyph } from './glyph'
import { HostNoticeCard } from './host-notice-card'
import { useHostNotice, useHostNoticeCorner, useHostNoticeSpot } from './use-host-notice'

const CARD_ID = 'kettu-host-notice'

/** The mark that says it while the sidebar is hidden; pressing it closes and opens the card. */
function Mark({
  className,
  size,
  tabIndex,
}: {
  className: string
  size: number
  tabIndex?: number
}) {
  const { t } = useTranslation('shell')
  const kind = useHostNotice()?.kind
  const open = useHostNoticeCorner((s) => s.open)
  if (!kind) return null
  return (
    <button
      type="button"
      data-ab-item="hostNotice"
      tabIndex={tabIndex}
      aria-label={t(kind === 'returning' ? 'hostNotice.restarting' : `hostNotice.${kind}`)}
      aria-expanded={open}
      aria-controls={open ? CARD_ID : undefined}
      onClick={() => useHostNoticeCorner.setState({ open: !open })}
      className={className}
    >
      {kind === 'returning' ? (
        <Spinner className="size-4 text-secondary" />
      ) : (
        <Glyph icon={Alert02Icon} size={size} className="text-danger" />
      )}
    </button>
  )
}

/** Its place at the foot of the icon bar, which stays while the panel beside it is collapsed. */
export function HostNoticeBarMark({ tabIndex }: { tabIndex: number }) {
  if (useHostNoticeSpot() !== 'bar') return null
  return <Mark className="kettu-ab-btn" size={20} tabIndex={tabIndex} />
}

/** What is free around the card, in pixels. */
const GAP = 12

/** How far from the window's foot the card stands so that it lies over no composer. */
function footAbove(card: DOMRect): number {
  let foot = GAP
  for (const composer of document.querySelectorAll('[data-kettu-region="composer"]')) {
    if (!composer.checkVisibility({ visibilityProperty: true })) continue
    const box = composer.getBoundingClientRect()
    const beside = box.right <= card.left || box.left >= card.right + GAP
    const above = box.bottom <= window.innerHeight - GAP - card.height
    if (!beside && !above) foot = Math.max(foot, window.innerHeight - box.top + GAP)
  }
  return foot
}

/**
 * The card in the window's bottom left corner while no sidebar shows it, over the page and never
 * moving it; the mark stands under it where there is no icon bar.
 */
export function HostNoticeCorner() {
  const spot = useHostNoticeSpot()
  const away = useHostNotice() !== null
  const open = useHostNoticeCorner((s) => s.open)
  useEffect(() => {
    if (!away) useHostNoticeCorner.setState({ open: true })
  }, [away])
  const root = useRef<HTMLDivElement>(null)
  const shown = spot !== null && away
  useLayoutEffect(() => {
    if (!shown) return
    const place = () => {
      const el = root.current
      if (el) el.style.bottom = `${footAbove(el.getBoundingClientRect())}px`
    }
    place()
    // The page beside it changes in many ways: another session, a split, a draft that grows.
    const timer = setBeatInterval(place, 500)
    window.addEventListener('resize', place)
    return () => {
      clearBeat(timer)
      window.removeEventListener('resize', place)
    }
  }, [shown, spot, open])
  if (!shown) return null
  return createPortal(
    <div
      ref={root}
      data-overlay-layer=""
      className={cn(
        'pointer-events-none fixed bottom-3 z-[70] flex flex-col items-start gap-2',
        spot === 'bar' ? 'left-[calc(60px*var(--ui-scale))]' : 'left-3',
      )}
    >
      {open && (
        <div id={CARD_ID} className="w-[calc(236px*var(--ui-scale))]">
          <HostNoticeCard className="pointer-events-auto bg-popover shadow-menu" />
        </div>
      )}
      {spot === 'corner' && (
        <Mark
          size={16}
          className="app-region-no-drag pointer-events-auto grid size-[calc(30px*var(--ui-scale))] place-items-center rounded-full bg-popover shadow-menu focus-ring outline-none"
        />
      )}
    </div>,
    document.body,
  )
}
