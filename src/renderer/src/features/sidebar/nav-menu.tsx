import type { ReactElement, ReactNode } from 'react'
import { SlidersHorizontalIcon, Tick02Icon, ViewOffSlashIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SidebarPage } from '@shared/settings'
import type { SidebarMarketplaceSignal } from '@shared/marketplace-updates'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { drawnKey } from '@renderer/features/theme-components/hooks'
import type { SidebarPageEntry } from '@renderer/features/slots/sidebar-slot'
import { PluginHomeItem } from '@renderer/features/slots/slot-menu'
import { MarketplaceSignalMark } from './nav-ends'
import { customizeSidebar, hidePage } from './sidebar-pages'

/** A row's menu: Hide from sidebar for a page, then Customize sidebar, which opens its settings. */
export function NavMenu({
  row,
  page,
  tooltip,
}: {
  row: ReactElement
  page?: SidebarPageEntry
  tooltip?: ReactNode
}) {
  const { t } = useTranslation('sidebar')
  return (
    <ContextMenu>
      {tooltip ? (
        <Tooltip key={drawnKey(row)}>
          <TooltipTrigger
            render={<ContextMenuTrigger render={row} data-opens={page?.part} />}
            delay={700}
          />
          <TooltipContent side="right">{tooltip}</TooltipContent>
        </Tooltip>
      ) : (
        <ContextMenuTrigger render={row} data-opens={page?.part} />
      )}
      <ContextMenuContent>
        {page && (
          <ContextMenuItem onClick={() => hidePage(page.key)}>
            <MenuGlyph icon={ViewOffSlashIcon} />
            {t('nav.hidePage')}
          </ContextMenuItem>
        )}
        {page?.plugin && <PluginHomeItem plugin={page.plugin} />}
        <ContextMenuItem onClick={() => customizeSidebar(page?.key)}>
          <MenuGlyph icon={SlidersHorizontalIcon} />
          {t('nav.customize')}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

/**
 * Restrained "More" overflow popover listing pages hidden via `appearance.sidebarHidden` for
 * temporary access without changing the user's hidden settings.
 */
export function HiddenPagesMenu({
  row,
  pages,
  activePage,
  marketplaceSignal,
  onOpen,
  onOpenChange,
}: {
  row: ReactElement
  pages: readonly SidebarPageEntry[]
  activePage: SidebarPage | null
  marketplaceSignal?: SidebarMarketplaceSignal
  onOpen: (page: SidebarPageEntry) => void
  onOpenChange?: (open: boolean) => void
}) {
  const { t } = useTranslation('sidebar')
  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger render={row} />
      <DropdownMenuContent side="right" align="start" sideOffset={6} className="min-w-44">
        {pages.map((page) => (
          <DropdownMenuItem
            key={page.key}
            data-sidebar-hidden-page={page.key}
            data-opens={page.part}
            onClick={() => onOpen(page)}
          >
            <MenuGlyph icon={page.icon} />
            <span className="min-w-0 flex-1 truncate" title={page.title ?? page.label}>
              {page.title ?? page.label}
            </span>
            {page.key === 'marketplace' && marketplaceSignal && (
              <MarketplaceSignalMark signal={marketplaceSignal} />
            )}
            {activePage === page.key && (
              <Glyph icon={Tick02Icon} size={14} className="ml-auto opacity-70" />
            )}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => customizeSidebar(pages[0]?.key)}>
          <MenuGlyph icon={SlidersHorizontalIcon} />
          {t('nav.customize')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
