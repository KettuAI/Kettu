import { useContext } from 'react'
import { PinIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { TablePinsContext } from './table-slide'

/** Pins a column of a table that slides, from beside the column's name. */
export function PinButton({ column }: { column: number }) {
  const { t } = useTranslation('session')
  const pins = useContext(TablePinsContext)
  if (!pins?.slide.pinnable[column]) return null
  const isPinned = pins.slide.pinned === column
  const label = isPinned ? t('block.unpinColumn') : t('block.pinColumn')
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-table-pin=""
            aria-label={label}
            aria-pressed={isPinned}
            onClick={() => pins.pin(isPinned ? null : column)}
          />
        }
      >
        <HugeiconsIcon icon={PinIcon} strokeWidth={1.9} aria-hidden />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}
