// Per-change revert buttons (left) and partial-commit checkboxes (right) mounted in the 40 px
// split-diff center band.

import type { RefObject } from 'react'
import { ArrowRightDoubleIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { SplitChangeSegment } from '@shared/split-diff'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import type { DiffPartialControl, DiffRevertControl } from './split-diff-metrics'

export function SplitGutterActions({
  actionsRef,
  visibleChanges,
  revert,
  partial,
  onRevertClick,
  onTogglePartial,
}: {
  actionsRef: RefObject<HTMLDivElement | null>
  visibleChanges: readonly SplitChangeSegment[]
  revert: DiffRevertControl | null
  partial: DiffPartialControl | null
  onRevertClick: (changeIndex: number, scrollTop: number) => void
  onTogglePartial: (changeIndex: number) => void
}) {
  const { t } = useTranslation('files')
  const checkLabel = t('diff.includeInCommit')
  return (
    <div ref={actionsRef} className="ksd__actions" data-split-gutter-actions="">
      {revert &&
        visibleChanges.map((seg) => {
          const isDisabled = revert.disabled
          const isBusy = revert.busyIndex === seg.changeIndex
          const anyBusy = revert.busyIndex !== null
          const tooltipText =
            isDisabled && revert.disabledReason ? revert.disabledReason : t('diff.revertChange')
          return (
            <Tooltip key={`rv:${seg.changeIndex}`}>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="ksd__revert"
                    data-split-revert-idx={seg.changeIndex}
                    data-disabled={isDisabled ? '' : undefined}
                    data-busy={isBusy ? '' : undefined}
                    aria-label={tooltipText}
                    aria-disabled={isDisabled || anyBusy || undefined}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation()
                      const scrollTop =
                        event.currentTarget.closest<HTMLElement>('[data-diff-scroller]')
                          ?.scrollTop ?? 0
                      onRevertClick(seg.changeIndex, scrollTop)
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
              <TooltipContent side="top">{tooltipText}</TooltipContent>
            </Tooltip>
          )
        })}
      {partial &&
        visibleChanges.map((seg) => {
          const checked = !partial.excluded.has(seg.changeIndex)
          return (
            <Tooltip key={`ck:${seg.changeIndex}`}>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    aria-label={checkLabel}
                    aria-disabled={partial.busy || undefined}
                    className="ksd__check"
                    data-split-check-idx={seg.changeIndex}
                    data-checked={checked ? '' : undefined}
                    data-excluded={!checked ? '' : undefined}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation()
                      if (partial.busy) return
                      onTogglePartial(seg.changeIndex)
                    }}
                  />
                }
              >
                <span className="ksd__check-box" aria-hidden>
                  <HugeiconsIcon icon={Tick02Icon} size={11} strokeWidth={1.9} />
                </span>
              </TooltipTrigger>
              <TooltipContent side="top">{checkLabel}</TooltipContent>
            </Tooltip>
          )
        })}
    </div>
  )
}
