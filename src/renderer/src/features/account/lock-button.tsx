import { SquareLock02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { formatShortcut, isWeb } from '@renderer/lib/platform'
import { barTipOffset } from '@renderer/lib/ui-scale'
import { triggerWebLock, useWebLockStore } from '@renderer/stores/web-lock'

/** One-click lock button in the sidebar footer when browser password lock is enabled on Web. */
export function LockButton({
  placement = 'footer',
  tabIndex,
}: {
  placement?: 'footer' | 'activity-bar'
  tabIndex?: number
} = {}) {
  const { t } = useTranslation('sidebar')
  const enabled = useWebLockStore((s) => s.enabled)
  if (!isWeb || !enabled) return null
  const shortcut = formatShortcut('Mod+Shift+L')
  const label = t('account.lockWebWithShortcut', { shortcut })
  if (placement === 'activity-bar') {
    return (
      <Tooltip>
        <TooltipTrigger
          delay={500}
          render={
            <button
              type="button"
              data-ab-item="lockWeb"
              tabIndex={tabIndex}
              aria-label={label}
              onClick={triggerWebLock}
              className="kettu-ab-btn"
            />
          }
        >
          <Icon icon={SquareLock02Icon} size={20} stroke={1.65} />
        </TooltipTrigger>
        <TooltipContent side="right" sideOffset={barTipOffset}>
          <span>{t('account.lockWeb')}</span>
          <span className="opacity-60">{shortcut}</span>
        </TooltipContent>
      </Tooltip>
    )
  }
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={triggerWebLock}
      className="ui-as-icon-btn ui-as-user-action"
    >
      <Icon icon={SquareLock02Icon} size={16} />
    </button>
  )
}
