// Per-change revert button and commit checkbox overlay for unified diffs rendered by `@pierre/diffs`.
// Positioned at the first row of each change on the trailing edge of the scroller so it never
// overlaps `@pierre/diffs` line-number selection gutters or code prefixes, and never reads layout
// during vertical scroll.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { DIFFS_TAG_NAME } from '@pierre/diffs'
import { ArrowRightDoubleIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { rowsOfChange, type DiffChange } from './diff-changes'
import type { DiffPartialControl, DiffRevertControl } from './split-diff'

type UnifiedBandTone = 'add' | 'del' | 'gone'

interface ChangeBand {
  index: number
  top: number
  bottom: number
  tone: UnifiedBandTone
}

function sameBands(a: readonly ChangeBand[], b: readonly ChangeBand[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (
      a[i]!.index !== b[i]!.index ||
      a[i]!.tone !== b[i]!.tone ||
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
  partial,
}: {
  scrollerRef: RefObject<HTMLDivElement | null>
  changes: readonly DiffChange[]
  currentChange: number | null
  drawnTick: number
  revert: DiffRevertControl | null
  partial: DiffPartialControl | null
}) {
  const { t } = useTranslation('files')
  const [bands, setBands] = useState<ChangeBand[]>([])
  const bandsRef = useRef<ChangeBand[]>([])
  const actionsRef = useRef<HTMLDivElement>(null)
  const hoveredRef = useRef<number | null>(null)
  const currentRef = useRef(currentChange)
  const busyRef = useRef(revert?.busyIndex ?? null)
  const excludedRef = useRef<ReadonlySet<number> | null>(partial?.excluded ?? null)

  const syncVisibility = useCallback(() => {
    const container = actionsRef.current
    if (!container) return
    const revertButtons = container.querySelectorAll<HTMLButtonElement>('[data-unified-revert-idx]')
    for (let i = 0; i < revertButtons.length; i++) {
      const button = revertButtons[i]!
      const idx = Number(button.dataset.unifiedRevertIdx)
      const show =
        idx === currentRef.current || idx === hoveredRef.current || idx === busyRef.current
      button.toggleAttribute('data-visible', show)
    }
    const checkButtons = container.querySelectorAll<HTMLButtonElement>('[data-unified-check-idx]')
    for (let i = 0; i < checkButtons.length; i++) {
      const button = checkButtons[i]!
      const idx = Number(button.dataset.unifiedCheckIdx)
      const isExcluded = excludedRef.current?.has(idx) ?? false
      const show = idx === currentRef.current || idx === hoveredRef.current || isExcluded
      button.toggleAttribute('data-visible', show)
    }
  }, [])

  useLayoutEffect(() => {
    currentRef.current = currentChange
    busyRef.current = revert?.busyIndex ?? null
    excludedRef.current = partial?.excluded ?? null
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
    const isDeletedFile = scroller.querySelector('.files-diff--deleted') !== null
    const next: ChangeBand[] = []
    for (let i = 0; i < changes.length; i++) {
      const sides = rowsOfChange(shadowRoot, changes[i]!)
      if (sides.length === 0) continue
      let top = Infinity
      let bottom = -Infinity
      let topRowType: string | undefined
      for (const { first, last } of sides) {
        const firstRect = first.getBoundingClientRect()
        const lastRect = last.getBoundingClientRect()
        if (firstRect.top < top) {
          top = firstRect.top
          topRowType = first.dataset.lineType
        }
        if (lastRect.bottom > bottom) bottom = lastRect.bottom
      }
      if (!Number.isFinite(top) || !Number.isFinite(bottom)) continue
      const tone: UnifiedBandTone = isDeletedFile
        ? 'gone'
        : topRowType === 'change-deletion'
          ? 'del'
          : 'add'
      next.push({
        index: i,
        top: Math.round(top - scrollerTop + scrollTop),
        bottom: Math.round(bottom - scrollerTop + scrollTop),
        tone,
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
      const direct = target?.closest<HTMLElement>('[data-unified-change-idx]')
      let next: number | null = null
      if (direct) {
        const parsed = Number(direct.dataset.unifiedChangeIdx)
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
      if (!revert || revert.disabled || revert.busyIndex !== null) return
      revert.onRevert(changeIndex, scrollTop)
    },
    [revert],
  )

  if (bands.length === 0 || (!revert && !partial)) return null

  const defaultLabel = t('diff.revertChange')
  const isDisabled = revert?.disabled ?? false
  const tooltipText = isDisabled && revert?.disabledReason ? revert.disabledReason : defaultLabel
  const checkLabel = t('diff.includeInCommit')

  return (
    <div ref={actionsRef} className="kp-diff-uni-actions" data-unified-diff-actions="">
      {bands.map((band) => {
        const isBusy = revert?.busyIndex === band.index
        const anyBusy = revert ? revert.busyIndex !== null : false
        const checked = partial ? !partial.excluded.has(band.index) : true
        return (
          <div
            key={band.index}
            className="kp-diff-uni-group"
            style={{ top: band.top }}
            data-tone={band.tone}
            data-unified-change-idx={band.index}
          >
            {revert && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      className="kp-diff-uni-revert"
                      data-unified-revert-idx={band.index}
                      data-disabled={isDisabled ? '' : undefined}
                      data-busy={isBusy ? '' : undefined}
                      aria-label={tooltipText}
                      aria-disabled={isDisabled || anyBusy || undefined}
                      onClick={(event) => {
                        event.stopPropagation()
                        const scrollTop =
                          event.currentTarget.closest<HTMLElement>('[data-diff-scroller]')
                            ?.scrollTop ?? 0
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
            )}
            {partial && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      aria-label={checkLabel}
                      aria-disabled={partial.busy || undefined}
                      className="kp-diff-uni-check"
                      data-unified-check-idx={band.index}
                      data-checked={checked ? '' : undefined}
                      data-excluded={!checked ? '' : undefined}
                      onClick={(event) => {
                        event.stopPropagation()
                        if (partial.busy) return
                        partial.onToggle(band.index)
                      }}
                    />
                  }
                >
                  <span className="ksd__check-box" aria-hidden>
                    <HugeiconsIcon icon={Tick02Icon} size={11} strokeWidth={1.9} />
                  </span>
                </TooltipTrigger>
                <TooltipContent side="left">{checkLabel}</TooltipContent>
              </Tooltip>
            )}
          </div>
        )
      })}
    </div>
  )
}
