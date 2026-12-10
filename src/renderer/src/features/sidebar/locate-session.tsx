import { Gps01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import {
  locateCurrentSession,
  locateUnavailableMessage,
  useActiveSessionLocateState,
} from './reveal-session'

/**
 * Restrained icon button in the sidebar Projects section header that reveals and scrolls to the
 * currently active session row, even when Auto-follow is disabled.
 */
export function LocateCurrentSessionButton({
  variant = 'default',
  className,
}: {
  /** `'default'` matches single-host Projects header tools; `'nested'` matches multi-host subsections. */
  variant?: 'default' | 'nested'
  className?: string
}) {
  const { t } = useTranslation('sidebar')
  const { availability } = useActiveSessionLocateState()
  const enabled = availability === 'ok'
  const label = enabled ? t('nav.locateSession') : locateUnavailableMessage(availability)

  return (
    <Tooltip>
      <TooltipTrigger
        delay={400}
        render={
          <button
            type="button"
            data-locate-session=""
            aria-label={label}
            aria-disabled={!enabled || undefined}
            data-disabled={!enabled ? '' : undefined}
            onClick={() => {
              if (!enabled) return
              locateCurrentSession()
            }}
            className={cn(
              'ui-as-chat-row__tool kettu-locate-session',
              variant === 'nested' && 'kettu-locate-session--nested',
              className,
            )}
          />
        }
      >
        <Glyph icon={Gps01Icon} size={variant === 'nested' ? 13.5 : 14} />
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  )
}
