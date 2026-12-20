import { SquareLock02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { formatShortcut, isWeb } from '@renderer/lib/platform'
import { triggerWebLock, useWebLockStore } from '@renderer/stores/web-lock'

/** One-click lock button in the sidebar footer when browser password lock is enabled on Web. */
export function LockButton() {
  const { t } = useTranslation('sidebar')
  const enabled = useWebLockStore((s) => s.enabled)
  if (!isWeb || !enabled) return null
  const shortcut = formatShortcut('Mod+Shift+L')
  const label = t('account.lockWebWithShortcut', { shortcut })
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
