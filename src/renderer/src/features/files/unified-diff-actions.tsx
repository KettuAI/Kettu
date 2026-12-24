// Per-change revert button overlay for unified diffs rendered by `@pierre/diffs`.
// Positioned at the first row of each change on the trailing edge of the scroller so it never
// overlaps `@pierre/diffs` line-number selection gutters or code prefixes, and never reads layout
// during vertical scroll.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { DIFFS_TAG_NAME } from '@pierre/diffs'
import { ArrowRightDoubleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { rowsOfChange, type DiffChange } from './diff-changes'
import type { DiffRevertControl } from './split-diff'

interface ChangeBand {
  index: number
  top: number
  bottom: number
}

function sameBands(a: readonly ChangeBand[], b: readonly ChangeBand[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (
      a[i]!.index !== b[i]!.index ||
      Math.abs(a[i]!.top - b[i]!.top) > 0.5 ||
      Math.abs(a[i]!.bottom - b[i]!.bottom) > 0.5
    ) {
      return false
    }
  }
  return true
}

export function UnifiedDiffActions({
  scrollerRef,
  changes,
  currentChange,
  drawnTick,
  revert,
}: {
  scrollerRef: RefObject<HTMLDivElement | null>
  changes: readonly DiffChange[]
  currentChange: number | null
  drawnTick: number
  revert: DiffRevertControl
}) {
  const { t } = useTranslation('files')
  const [bands, setBands] = useState<ChangeBand[]>([])
  const bandsRef = useRef<ChangeBand[]>([])
  const actionsRef = useRef<HTMLDivElement>(null)
  const hoveredRef = useRef<number | null>(null)
  const currentRef = useRef(currentChange)
  const busyRef = useRef(revert.busyIndex)

  const syncVisibility = useCallback(() => {
    const container = actionsRef.current
    if (!container) return
    const buttons = container.querySelectorAll<HTMLButtonElement>('[data-unified-revert-idx]')
    for (let i = 0; i < buttons.length; i++) {
      const button = buttons[i]!
      const idx = Number(button.dataset.unifiedRevertIdx)
      const show =
        idx === currentRef.current || idx === hoveredRef.current || idx === busyRef.current
      button.toggleAttribute('data-visible', show)
    }
  }, [])

  useLayoutEffect(() => {
    currentRef.current = currentChange
    busyRef.current = revert.busyIndex
    bandsRef.current = bands
    syncVisibility()
  })

  // Measure each change's vertical span ONLY after `@pierre/diffs` draws or the scroller resizes
  // (never inside scroll listeners).
  const measureBands = useCallback(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const shadowRoot = scroller.querySelector(DIFFS_TAG_NAME)?.shadowRoot
    if (!shadowRoot) return
    const scrollerTop = scroller.getBoundingClientRect().top
    const scrollTop = scroller.scrollTop
    const next: ChangeBand[] = []
    for (let i = 0; i < changes.length; i++) {
      const sides = rowsOfChange(shadowRoot, changes[i]!)
      if (sides.length === 0) continue
      let top = Infinity
      let bottom = -Infinity
      for (const { first, last } of sides) {
        const firstRect = first.getBoundingClientRect()
        const lastRect = last.getBoundingClientRect()
        if (firstRect.top < top) top = firstRect.top
        if (lastRect.bottom > bottom) bottom = lastRect.bottom
      }
      if (!Number.isFinite(top) || !Number.isFinite(bottom)) continue
      next.push({
        index: i,
        top: Math.round(top - scrollerTop + scrollTop),
        bottom: Math.round(bottom - scrollerTop + scrollTop),
      })
    }
    setBands((prev) => (sameBands(prev, next) ? prev : next))
  }, [changes, scrollerRef])

  useLayoutEffect(() => {
    measureBands()
  }, [measureBands, drawnTick])

  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const observer = new ResizeObserver(measureBands)
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [measureBands, scrollerRef])

  // Track pointer hover over change bands using cached coordinates (zero DOM layout work on scroll).
  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const onPointerMove = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null
      const direct = target?.closest<HTMLElement>('[data-unified-revert-idx]')
      let next: number | null = null
      if (direct) {
        const parsed = Number(direct.dataset.unifiedRevertIdx)
        if (Number.isInteger(parsed)) next = parsed
      } else {
        const scrollerTop = scroller.getBoundingClientRect().top
        const y = event.clientY - scrollerTop + scroller.scrollTop
        const list = bandsRef.current
        for (let i = 0; i < list.length; i++) {
          const band = list[i]!
          if (y >= band.top && y <= band.bottom) {
            next = band.index
            break
          }
        }
      }
      if (next !== hoveredRef.current) {
        hoveredRef.current = next
        syncVisibility()
      }
    }
    const onPointerLeave = () => {
      if (hoveredRef.current !== null) {
        hoveredRef.current = null
        syncVisibility()
      }
    }
    scroller.addEventListener('pointermove', onPointerMove, { passive: true })
    scroller.addEventListener('pointerleave', onPointerLeave, { passive: true })
    return () => {
      scroller.removeEventListener('pointermove', onPointerMove)
      scroller.removeEventListener('pointerleave', onPointerLeave)
    }
  }, [scrollerRef, syncVisibility])

  const onRevertButtonClick = useCallback(
    (changeIndex: number, scrollTop: number) => {
      if (revert.disabled || revert.busyIndex !== null) return
      revert.onRevert(changeIndex, scrollTop)
    },
    [revert],
  )

  if (bands.length === 0) return null

  const defaultLabel = t('diff.revertChange')
  const isDisabled = revert.disabled
  const tooltipText = isDisabled && revert.disabledReason ? revert.disabledReason : defaultLabel

  return (
    <div ref={actionsRef} className="kp-diff-uni-actions" data-unified-diff-actions="">
      {bands.map((band) => {
        const isBusy = revert.busyIndex === band.index
        const anyBusy = revert.busyIndex !== null
        return (
          <Tooltip key={band.index}>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="kp-diff-uni-revert"
                  style={{ top: band.top + 1 }}
                  data-unified-revert-idx={band.index}
                  data-disabled={isDisabled ? '' : undefined}
                  data-busy={isBusy ? '' : undefined}
                  aria-label={tooltipText}
                  aria-disabled={isDisabled || anyBusy || undefined}
                  onClick={(event) => {
                    event.stopPropagation()
                    const scrollTop =
                      event.currentTarget.closest<HTMLElement>('[data-diff-scroller]')?.scrollTop ??
                      0
                    onRevertButtonClick(band.index, scrollTop)
                  }}
                />
              }
            >
              {isBusy ? (
                <Spinner className="size-3" />
              ) : (
                <PaneIcon icon={ArrowRightDoubleIcon} size={13} />
              )}
            </TooltipTrigger>
            <TooltipContent side="left">{tooltipText}</TooltipContent>
          </Tooltip>
        )
      })}
    </div>
  )
}
