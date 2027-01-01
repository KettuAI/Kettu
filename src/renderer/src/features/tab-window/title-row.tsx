import { useEffect, type ReactNode } from 'react'
import { MoreHorizontalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { usePaneMenu } from '@renderer/features/shell/pane-title'
import { TopBar } from '@renderer/features/shell/top-bar'
import { useSessionItems, useWindowItems } from './window-items'
import { PutBackButton, SessionHeading } from './window-menu'

/**
 * The title row of a tab's window: the tab's own tools, then More and Put back, which stand at the
 * right end whatever the tab is.
 */
export function TabTitleRow({
  children,
  tools = [],
  ending = null,
}: {
  children: ReactNode
  /** What the tab itself adds to More. */
  tools?: MenuItem[]
  /** What ends the tab for good, last in More. */
  ending?: {
    label: string
    /** What becomes of it then. */
    description?: string
    icon: MenuItem['icon']
    run: () => void
  } | null
}) {
  const pane = usePaneMenu((s) => s.items)
  const session = useSessionItems()
  const window = useWindowItems()
  const end: MenuItem[] = ending
    ? [
        {
          label: ending.label,
          description: ending.description,
          icon: ending.icon,
          danger: true,
          divider: true,
          onSelect: ending.run,
        },
      ]
    : []
  return (
    <TopBar className="gap-0.5 pr-2">
      {children}
      <span aria-hidden className="k-tw-line" />
      <MoreMenu items={[...session, ...tools, ...pane, ...window, ...end]} />
      <PutBackButton className="kp-tool k-tw-back" />
    </TopBar>
  )
}

function MoreMenu({ items }: { items: MenuItem[] }) {
  return (
    <Dropdown
      align="end"
      className="app-region-no-drag"
      header={<SessionHeading />}
      items={items}
      trigger={(menu) => <MoreButton {...menu} />}
    />
  )
}

function MoreButton({ open, toggle }: { open: boolean; toggle: () => void }) {
  const { t } = useTranslation('shell')
  useEffect(() => {
    if (open) usePaneMenu.getState().onOpen?.()
  }, [open])
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={t('tabWindow.more')}
            aria-haspopup="menu"
            aria-expanded={open}
            data-tab-window-more=""
            onClick={toggle}
            className="kp-tool"
          />
        }
      >
        <Icon icon={MoreHorizontalIcon} size={16} />
      </TooltipTrigger>
      <TooltipContent>{t('tabWindow.more')}</TooltipContent>
    </Tooltip>
  )
}
