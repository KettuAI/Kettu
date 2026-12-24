// Per-change revert buttons mounted in the left half of the 40 px split-diff center band.

import type { RefObject } from 'react'
import { ArrowRightDoubleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SplitChangeSegment } from '@shared/split-diff'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import type { DiffRevertControl } from './split-diff-metrics'

export function SplitGutterActions({
  actionsRef,
  visibleChanges,
  revert,
  onRevertClick,
}: {
  actionsRef: RefObject<HTMLDivElement | null>
  visibleChanges: readonly SplitChangeSegment[]
  revert: DiffRevertControl | null
  onRevertClick: (changeIndex: number, scrollTop: number) => void
}) {
  const { t } = useTranslation('files')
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
            <Tooltip key={seg.changeIndex}>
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
    </div>
  )
}
