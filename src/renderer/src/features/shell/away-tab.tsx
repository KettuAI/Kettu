import { LinkSquare02Icon, PictureInPictureExitIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { ContextMenuItem } from '@renderer/components/ui/context-menu'
import { windowOfTab } from '@renderer/stores/tab-windows'
import { PaneIcon } from './panel-button'

// What a row of tabs draws for a tab that is in a window of its own, and the way there.

function putBackTab(panel: string, tabKey: string): void {
  const key = windowOfTab(panel, tabKey)
  if (key !== null) window.kettu.tabWindows?.putBack(key)
}

/** Stands where the tab's close button would: the tab shows in its own window. */
export function AwayMark({ name, onShow }: { name: string; onShow: () => void }) {
  const { t } = useTranslation('shell')
  const label = t('tabWindow.mark', { name })
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      data-tab-away=""
      onClick={(event) => {
        event.stopPropagation()
        onShow()
      }}
      className="kp-stab__x kp-stab__away"
    >
      <PaneIcon icon={LinkSquare02Icon} size={12} />
    </button>
  )
}

/** The menu of such a tab: to its window, or back from there. */
export function AwayTabItems({
  panel,
  tabKey,
  onShow,
}: {
  panel: string
  tabKey: string
  onShow: () => void
}) {
  const { t } = useTranslation('shell')
  return (
    <>
      <ContextMenuItem onClick={onShow}>
        <PaneIcon icon={LinkSquare02Icon} size={16} />
        {t('tabWindow.show')}
      </ContextMenuItem>
      <ContextMenuItem onClick={() => putBackTab(panel, tabKey)}>
        <PaneIcon icon={PictureInPictureExitIcon} size={16} />
        {t('tabWindow.putBack')}
      </ContextMenuItem>
    </>
  )
}

/** Moves the tab to a window of its own. */
export function PopOutItem({ onPopOut }: { onPopOut: () => void }) {
  const { t } = useTranslation('shell')
  return (
    <ContextMenuItem onClick={onPopOut}>
      <PaneIcon icon={LinkSquare02Icon} size={16} />
      {t('tabWindow.open')}
    </ContextMenuItem>
  )
}

/** Says in a list or on a card that what it stands for is in a window of its own. */
export function AwayNote({ className }: { className: string }) {
  const { t } = useTranslation('shell')
  return (
    <span role="img" aria-label={t('tabWindow.away')} className={className}>
      <PaneIcon icon={LinkSquare02Icon} size={12} />
    </span>
  )
}
