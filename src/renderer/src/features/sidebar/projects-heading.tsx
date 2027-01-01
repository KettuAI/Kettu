import { lazySoon } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { useState, type ReactNode } from 'react'
import {
  Add01Icon,
  Cancel01Icon,
  FolderAddIcon,
  Gps01Icon,
  InboxDownloadIcon,
  MinusSignSquareIcon,
  MoreHorizontalIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { formatSidebarFilterBarText } from '@shared/sidebar-view'
import { newSession, openProjectDialog } from '@renderer/app/actions'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { hostPlatform } from '@renderer/lib/platform'
import { isAway, useOtherHosts } from '@renderer/stores/hosts'
import { openSessionImportDialog } from '@renderer/stores/session-import'
import { clearSessionStatusFilters, useViewStore } from '@renderer/stores/view'
import { HostStateText } from './host-groups'
import { useHostLabel } from './host-label'
import { locateCurrentSession, useActiveSessionLocateState } from './reveal-session'
import { setAllGroupsCollapsed } from './sidebar-group-actions'
import { HeadingShowOnlySubMenu, HeadingSortSubMenu, type SortScope } from './sidebar-menu-parts'
import { GroupingSubMenu } from './status/status-menu'

const HostFolderDialog = lazySoon(() =>
  import('@renderer/features/session/new-session/host-folder-dialog').then((module) => ({
    default: module.HostFolderDialog,
  })),
)

/** Locate the session in front; off while the list cannot show it. */
function LocateItem() {
  const { t } = useTranslation('sidebar')
  const { availability } = useActiveSessionLocateState()
  return (
    <DropdownMenuItem disabled={availability !== 'ok'} onClick={() => locateCurrentSession()}>
      <MenuGlyph icon={Gps01Icon} />
      {t('nav.locateSession')}
    </DropdownMenuItem>
  )
}

/** What a heading's list can fold: its collapsible keys and whether any is open. */
export interface CollapseScope {
  keys: readonly string[]
  anyOpen: boolean
}

/**
 * The view part every list heading's More menu shares (Projects heading and computer heading):
 * Locate, Sort ›, Show only ›, Collapse all projects and New project group….
 */
export function HeadingViewMenuItems({
  sort,
  collapse,
  onNewGroup,
  separateCollapse = true,
}: {
  sort: SortScope
  collapse: CollapseScope
  /** Absent while the heading's computer cannot hold project groups. */
  onNewGroup?: () => void
  /** The Projects heading sets its collapse items apart; the computer heading runs them on. */
  separateCollapse?: boolean
}) {
  const { t } = useTranslation('sidebar')
  return (
    <>
      <LocateItem />
      <DropdownMenuSeparator />
      <GroupingSubMenu />
      <HeadingSortSubMenu scope={sort} />
      <HeadingShowOnlySubMenu />
      {separateCollapse && <DropdownMenuSeparator />}
      <DropdownMenuItem
        disabled={collapse.keys.length === 0 || !collapse.anyOpen}
        onClick={() => setAllGroupsCollapsed(collapse.keys, true)}
      >
        <MenuGlyph icon={MinusSignSquareIcon} />
        {t('rowMenu.collapseAllProjects')}
      </DropdownMenuItem>
      {onNewGroup && (
        <DropdownMenuItem onClick={onNewGroup}>
          <MenuGlyph icon={FolderAddIcon} />
          {t('rowMenu.newProjectGroup')}
        </DropdownMenuItem>
      )}
    </>
  )
}

/** The Projects heading's More menu, the same on right-click. */
export function ProjectsHeadingMenuItems({
  sort,
  collapse,
  onNewGroup,
  importHostId,
}: {
  sort: SortScope
  collapse: CollapseScope
  onNewGroup?: () => void
  /** The computer Import sessions… reads; undefined while that computer is away. */
  importHostId?: string | null
}) {
  const { t } = useTranslation('sidebar')
  return (
    <>
      <HeadingViewMenuItems sort={sort} collapse={collapse} onNewGroup={onNewGroup} />
      {importHostId !== undefined && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            data-import-sessions-trigger=""
            onClick={() => openSessionImportDialog({ scope: 'all', hostId: importHostId })}
          >
            <MenuGlyph icon={InboxDownloadIcon} />
            {t('rowMenu.importSessions')}
          </DropdownMenuItem>
        </>
      )}
    </>
  )
}

/** One computer in the Open project picker, with how it is reached at the end. */
function PickHostItem({ hostId, onPick }: { hostId: string | null; onPick: () => void }) {
  const name = useHostLabel(hostId)
  const host = useOtherHosts().find((h) => h.id === hostId) ?? null
  const away = host !== null && isAway(host.connection)
  const platform = hostId === null ? hostPlatform() : (host?.platform ?? 'linux')
  return (
    <DropdownMenuItem disabled={away} onClick={onPick}>
      <HostIcon platform={platform} className="size-3.5" />
      <span className="min-w-0 truncate">{name}</span>
      {host && (
        <span className="ml-auto pl-4 text-small text-(--shell-faint)">
          <HostStateText host={host} />
        </span>
      )}
    </DropdownMenuItem>
  )
}

/**
 * A heading's two hover tools (R1): More, then Open project…. With several computers in the list,
 * Open project… first asks which computer; another computer's folders open in its folder browser.
 */
export function ProjectsHeadingTools({
  hosts,
  menu,
  onOpenChange,
  toolClassName,
}: {
  /** The computers the heading lists; one opens there at once. Empty hides Open project…. */
  hosts: readonly (string | null)[]
  menu: () => ReactNode
  onOpenChange?: (open: boolean) => void
  toolClassName?: string
}) {
  const { t } = useTranslation('sidebar')
  const [moreOpen, setMoreOpen] = useState(false)
  const [moreMounted, setMoreMounted] = useState(false)
  if (moreOpen && !moreMounted) setMoreMounted(true)
  const [pickOpen, setPickOpen] = useState(false)
  const [pickMounted, setPickMounted] = useState(false)
  if (pickOpen && !pickMounted) setPickMounted(true)
  // The other computer whose folders are browsed; null until one is picked.
  const [browsing, setBrowsing] = useState<string | null>(null)
  const openOn = (hostId: string | null) => {
    if (hostId === null) void openProjectDialog()
    else setBrowsing(hostId)
  }
  const toolClass = cn('ui-as-chat-row__tool kettu-heading-tool', toolClassName)
  const openLabel = t('rowMenu.openProject')
  const plusButton = (
    <button
      type="button"
      tabIndex={-1}
      aria-label={openLabel}
      title={openLabel}
      data-heading-add=""
      className={toolClass}
    />
  )
  return (
    <>
      <DropdownMenu
        open={moreOpen}
        onOpenChange={(next) => {
          setMoreOpen(next)
          onOpenChange?.(next || pickOpen)
        }}
        onOpenChangeComplete={(next) => {
          if (!next) setMoreMounted(false)
        }}
      >
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              tabIndex={-1}
              aria-label={t('rowMenu.more')}
              title={t('rowMenu.more')}
              data-heading-more=""
              className={toolClass}
            />
          }
        >
          <Glyph icon={MoreHorizontalIcon} size={15} />
        </DropdownMenuTrigger>
        {moreMounted && <DropdownMenuContent align="start">{menu()}</DropdownMenuContent>}
      </DropdownMenu>
      {hosts.length === 1 && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={openLabel}
          title={openLabel}
          data-heading-add=""
          onClick={() => openOn(hosts[0]!)}
          className={toolClass}
        >
          <Glyph icon={Add01Icon} size={14} />
        </button>
      )}
      {hosts.length > 1 && (
        <DropdownMenu
          open={pickOpen}
          onOpenChange={(next) => {
            setPickOpen(next)
            onOpenChange?.(next || moreOpen)
          }}
          onOpenChangeComplete={(next) => {
            if (!next) setPickMounted(false)
          }}
        >
          <DropdownMenuTrigger render={plusButton}>
            <Glyph icon={Add01Icon} size={14} />
          </DropdownMenuTrigger>
          {pickMounted && (
            <DropdownMenuContent align="end">
              <DropdownMenuGroup>
                <DropdownMenuLabel>{t('rowMenu.pickHost')}</DropdownMenuLabel>
                {hosts.map((hostId) => (
                  <PickHostItem key={hostId ?? ''} hostId={hostId} onPick={() => openOn(hostId)} />
                ))}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          )}
        </DropdownMenu>
      )}
      {browsing !== null && (
        <PartBoundary>
          <HostFolderDialog
            hostId={browsing}
            open
            onOpenChange={(next) => {
              if (!next) setBrowsing(null)
            }}
            onOpened={(path) => {
              setBrowsing(null)
              newSession(path)
            }}
            onNoProject={() => {
              const hostId = browsing
              setBrowsing(null)
              newSession(null, true, hostId)
            }}
          />
        </PartBoundary>
      )}
    </>
  )
}

/** While Show only is on, a faint chip after the heading's count names the filter, × clears it. */
export function FilterChip() {
  const { t } = useTranslation('sidebar')
  const filters = useViewStore((s) => s.sessionStatusFilters)
  const text = formatSidebarFilterBarText(filters, {
    names: {
      running: t('view.filters.running'),
      waiting: t('view.filters.waiting'),
      unread: t('view.filters.unread'),
    },
    separator: t('view.filterSeparator'),
    format: (joined) => joined,
  })
  if (!text) return null
  return (
    <span className="kettu-filter-chip" data-filter-chip="">
      <span className="kettu-filter-chip__text" title={text}>
        {text}
      </span>
      <button
        type="button"
        tabIndex={-1}
        aria-label={t('rowMenu.clearFilter')}
        title={t('rowMenu.clearFilter')}
        onClick={(event) => {
          event.stopPropagation()
          clearSessionStatusFilters()
        }}
        className="kettu-filter-chip__clear"
      >
        <Glyph icon={Cancel01Icon} size={10} />
      </button>
    </span>
  )
}
