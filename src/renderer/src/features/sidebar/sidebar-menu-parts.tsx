import { FilterHorizontalIcon, SortingAZ02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  PINNED_SESSION_SORT_MODES,
  SESSION_SORT_MODES,
  type PinnedSessionSortMode,
  type Project,
  type SessionSortMode,
} from '@shared/agent-host'
import { PROJECT_SORT_MODES, type ProjectSortMode } from '@shared/project-sort'
import { SIDEBAR_STATUS_FILTERS } from '@shared/sidebar-view'
import {
  DropdownMenuCheckboxItem,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { useHomeHost, useOtherHost, useOtherHosts } from '@renderer/stores/hosts'
import {
  canSortProjectSessions,
  noProjectKey,
  noProjectSessionSort,
  projectSessionSort,
  useProjectsStore,
} from '@renderer/stores/projects'
import {
  setActiveSessionsFirst,
  setProjectSort,
  toggleSessionStatusFilter,
  useViewStore,
} from '@renderer/stores/view'

/**
 * A row menu's first line (R3): the thing's name and the computer it is on, faint and inert. Touch
 * and keyboard users have no hover card, so this line is how they tell which computer a row is on.
 */
export function MenuWhat({
  name,
  hostId,
  hostIds,
}: {
  name: string
  hostId: string | null
  /** Every computer it is on, for a row that stands for something on several. */
  hostIds?: readonly (string | null)[]
}) {
  const { t, i18n } = useTranslation('sidebar')
  const host = useOtherHost(hostId)
  const others = useOtherHosts()
  const homeName = useHomeHost()?.name
  const several = hostIds && hostIds.length > 1 ? hostIds : null
  const where = several
    ? t('rowMenu.onHost', {
        name: new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(
          several.map((id) =>
            id === null
              ? (homeName ?? t('rowMenu.thisComputer'))
              : (others.find((other) => other.id === id)?.name ?? t('hosts.unknown')),
          ),
        ),
      })
    : hostId === null && !homeName
      ? t('rowMenu.thisComputer')
      : t('rowMenu.onHost', {
          name: (hostId === null ? homeName : host?.name) ?? t('hosts.unknown'),
        })
  return (
    <div role="presentation" data-menu-what="" className="kettu-menu-what">
      <span className="kettu-menu-what__name">{name}</span>
      <span className="kettu-menu-what__where">{where}</span>
    </div>
  )
}

/** The projects and No project groups a heading's Sort › reaches. */
export interface SortScope {
  projects: readonly Project[]
  /** Hosts whose No project group is listed under the heading. */
  noProjectHosts: readonly (string | null)[]
  /** Whether pinned rows are listed under the heading, so their order can be chosen too. */
  pinned?: boolean
}

/**
 * A heading's Sort ›: how projects are ordered, how sessions inside every project under the heading
 * are ordered, and whether running sessions come first. Session sorting writes each project's own
 * sort, so the check shows only while they all agree.
 */
export function HeadingSortSubMenu({ scope }: { scope: SortScope }) {
  const { t } = useTranslation('sidebar')
  const projectSort = useViewStore((s) => s.projectSort)
  const activeSessionsFirst = useViewStore((s) => s.activeSessionsFirst)
  const noProjects = useProjectsStore((s) => s.noProjects)
  const sortable = scope.projects.filter(canSortProjectSessions)
  const modes = new Set<SessionSortMode>([
    ...sortable.map(projectSessionSort),
    ...scope.noProjectHosts.map((hostId) => noProjectSessionSort(noProjects, hostId)),
  ])
  const sessionSort = modes.size === 1 ? [...modes][0] : ''
  const canSortSessions = sortable.length > 0 || scope.noProjectHosts.length > 0
  const applySessionSort = (next: SessionSortMode) => {
    const store = useProjectsStore.getState()
    for (const project of sortable) {
      if (projectSessionSort(project) !== next) {
        void store.setProjectSessionSort(project.path, next).catch(() => undefined)
      }
    }
    for (const hostId of scope.noProjectHosts) {
      if (noProjectSessionSort(store.noProjects, hostId) !== next) {
        void store.setNoProjectSessionSort(hostId, next).catch(() => undefined)
      }
    }
  }
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <MenuGlyph icon={SortingAZ02Icon} />
        {t('rowMenu.sort')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('rowMenu.sortProjects')}</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={projectSort}
            onValueChange={(next) => setProjectSort(next as ProjectSortMode)}
          >
            {PROJECT_SORT_MODES.map((mode) => (
              <DropdownMenuRadioItem key={mode} value={mode} closeOnClick>
                {t(`projectSort.${mode}`)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        {canSortSessions && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>{t('rowMenu.sortSessions')}</DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={sessionSort}
                onValueChange={(next) => applySessionSort(next as SessionSortMode)}
              >
                {SESSION_SORT_MODES.map((mode) => (
                  <DropdownMenuRadioItem key={mode} value={mode} closeOnClick>
                    {t(`sort.${mode}`)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
          </>
        )}
        {scope.pinned && <PinnedSortGroup />}
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem
          checked={activeSessionsFirst}
          onCheckedChange={(checked) => setActiveSessionsFirst(Boolean(checked))}
        >
          {t('rowMenu.runningFirst')}
        </DropdownMenuCheckboxItem>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}

/** How pinned rows sort: one choice for every computer's pins. */
function PinnedSortGroup() {
  const { t } = useTranslation('sidebar')
  const value = useProjectsStore(
    (s) => s.noProjects[noProjectKey(null)]?.pinnedSessionSort ?? 'pin',
  )
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuLabel>{t('pinned.label')}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={value}
          onValueChange={(next) =>
            useProjectsStore
              .getState()
              .setPinnedSessionSort(next as PinnedSessionSortMode)
              .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
          }
        >
          {PINNED_SESSION_SORT_MODES.map((mode) => (
            <DropdownMenuRadioItem key={mode} value={mode} closeOnClick>
              {t(`sort.${mode}`)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuGroup>
    </>
  )
}

/** A heading's Show only ›: Running, Waiting, Unread, combined with OR, kept open while toggled. */
export function HeadingShowOnlySubMenu() {
  const { t } = useTranslation('sidebar')
  const filters = useViewStore((s) => s.sessionStatusFilters)
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <MenuGlyph icon={FilterHorizontalIcon} />
        {t('rowMenu.showOnly')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {SIDEBAR_STATUS_FILTERS.map((filter) => (
          <DropdownMenuCheckboxItem
            key={filter}
            checked={filters.includes(filter)}
            closeOnClick={false}
            onCheckedChange={() => toggleSessionStatusFilter(filter)}
          >
            {t(`view.filters.${filter}`)}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}
