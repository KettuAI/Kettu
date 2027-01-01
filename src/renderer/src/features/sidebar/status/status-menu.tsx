import { Gps01Icon, InboxDownloadIcon, LayoutGridIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { SIDEBAR_GROUPINGS, type SidebarGrouping } from '@shared/sidebar-grouping'
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import { openSessionImportDialog } from '@renderer/stores/session-import'
import { locateCurrentSession, useActiveSessionLocateState } from '../reveal-session'
import { HeadingShowOnlySubMenu } from '../sidebar-menu-parts'
import { setSidebarGrouping, useSidebarGrouping } from './status-prefs'

/** Group sessions ›: by project or by status, the same choice as in Settings › Appearance. */
export function GroupingSubMenu() {
  const { t } = useTranslation('sidebar')
  const grouping = useSidebarGrouping()
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-sidebar-grouping-menu="">
        <MenuGlyph icon={LayoutGridIcon} />
        {t('grouping.label')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('grouping.label')}</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={grouping}
            onValueChange={(next) => setSidebarGrouping(next as SidebarGrouping)}
          >
            {SIDEBAR_GROUPINGS.map((mode) => (
              <DropdownMenuRadioItem
                key={mode}
                value={mode}
                closeOnClick
                data-sidebar-grouping={mode}
              >
                {t(`grouping.${mode}`)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}

/**
 * The status list heading's More menu: Locate, Group sessions ›, Show only › and Import sessions…,
 * which reads every computer as the flat project list's does.
 */
export function StatusHeadingMenuItems() {
  const { t } = useTranslation('sidebar')
  const { availability } = useActiveSessionLocateState()
  return (
    <>
      <DropdownMenuItem disabled={availability !== 'ok'} onClick={() => locateCurrentSession()}>
        <MenuGlyph icon={Gps01Icon} />
        {t('nav.locateSession')}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <GroupingSubMenu />
      <HeadingShowOnlySubMenu />
      <DropdownMenuSeparator />
      <DropdownMenuItem
        data-import-sessions-trigger=""
        onClick={() => openSessionImportDialog({ scope: 'all', hostId: null })}
      >
        <MenuGlyph icon={InboxDownloadIcon} />
        {t('rowMenu.importSessions')}
      </DropdownMenuItem>
    </>
  )
}
