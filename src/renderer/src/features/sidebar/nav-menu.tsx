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
import { MarketplaceSignalMark } from './nav-ends'
import { customizeSidebar, hidePage, OPEN_PAGE, PAGE_ICON } from './sidebar-pages'

/** A row's menu: Hide from sidebar for a page, then Customize sidebar, which opens its settings. */
export function NavMenu({
  row,
  page,
  tooltip,
}: {
  row: ReactElement
  page?: SidebarPage
  tooltip?: ReactNode
}) {
  const { t } = useTranslation('sidebar')
  return (
    <ContextMenu>
      {tooltip ? (
        <Tooltip key={drawnKey(row)}>
          <TooltipTrigger render={<ContextMenuTrigger render={row} />} delay={700} />
          <TooltipContent side="right">{tooltip}</TooltipContent>
        </Tooltip>
      ) : (
        <ContextMenuTrigger render={row} />
      )}
      <ContextMenuContent>
        {page && (
          <ContextMenuItem onClick={() => hidePage(page)}>
            <MenuGlyph icon={ViewOffSlashIcon} />
            {t('nav.hidePage')}
          </ContextMenuItem>
        )}
        <ContextMenuItem onClick={() => customizeSidebar(page)}>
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
  labels,
  activePage,
  marketplaceSignal,
  onOpenMarketplace,
  onOpenChange,
}: {
  row: ReactElement
  pages: readonly SidebarPage[]
  labels: Record<SidebarPage, string>
  activePage: SidebarPage | null
  marketplaceSignal?: SidebarMarketplaceSignal
  onOpenMarketplace?: () => void
  onOpenChange?: (open: boolean) => void
}) {
  const { t } = useTranslation('sidebar')
  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger render={row} />
      <DropdownMenuContent side="right" align="start" sideOffset={6} className="min-w-44">
        {pages.map((page) => (
          <DropdownMenuItem
            key={page}
            data-sidebar-hidden-page={page}
            onClick={() =>
              page === 'marketplace' && onOpenMarketplace ? onOpenMarketplace() : OPEN_PAGE[page]()
            }
          >
            <MenuGlyph icon={PAGE_ICON[page]} />
            <span className="min-w-0 flex-1 truncate">{labels[page]}</span>
            {page === 'marketplace' && marketplaceSignal && (
              <MarketplaceSignalMark signal={marketplaceSignal} />
            )}
            {activePage === page && (
              <Glyph icon={Tick02Icon} size={14} className="ml-auto opacity-70" />
            )}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => customizeSidebar(pages[0])}>
          <MenuGlyph icon={SlidersHorizontalIcon} />
          {t('nav.customize')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
