import { useState } from 'react'
import { FilterIcon, SlidersHorizontalIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { PROJECT_SORT_MODES } from '@shared/project-sort'
import {
  formatSidebarFilterBarText,
  hasActiveSidebarViewOptions,
  SIDEBAR_STATUS_FILTERS,
  type SidebarStatusFilter,
} from '@shared/sidebar-view'
import {
  DropdownMenuCheckboxItem,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '@renderer/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Switch } from '@renderer/components/ui/switch'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import {
  clearSessionStatusFilters,
  setActiveSessionsFirst,
  setProjectSort,
  toggleSessionStatusFilter,
  useViewStore,
} from '@renderer/stores/view'

/**
 * Header View button (24x24 tool with 14px sliders icon) opening the ~236px View popover:
 * 1. Project sort (Manual order / Active & recent)
 * 2. Switch "Show active sessions first"
 * 3. "Only show" multi-select OR toggle chips (Running / Needs you / Unread)
 *
 * Hover-only at rest; stays visible in --control-on on --control-on-tint whenever any non-default
 * option is active.
 */
export function SidebarViewButton({
  onOpenChange,
  className,
}: {
  onOpenChange?: (open: boolean) => void
  className?: string
}) {
  const { t } = useTranslation('sidebar')
  const projectSort = useViewStore((s) => s.projectSort)
  const activeSessionsFirst = useViewStore((s) => s.activeSessionsFirst)
  const sessionStatusFilters = useViewStore((s) => s.sessionStatusFilters)
  const [open, setOpen] = useState(false)
  const [mounted, setMounted] = useState(false)
  if (open && !mounted) setMounted(true)

  const active = hasActiveSidebarViewOptions({
    projectSort,
    activeSessionsFirst,
    sessionStatusFilters,
  })
  const label = active ? t('view.activeLabel') : t('view.label')

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        onOpenChange?.(next)
      }}
      onOpenChangeComplete={(next) => {
        if (!next) setMounted(false)
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            tabIndex={-1}
            aria-label={label}
            title={label}
            data-sidebar-view-trigger=""
            data-active={active ? '' : undefined}
            className={cn('ui-as-chat-row__tool kettu-projects-view', className)}
          />
        }
      >
        <Glyph icon={SlidersHorizontalIcon} size={14} />
      </PopoverTrigger>
      {mounted && (
        <PopoverContent
          align="end"
          side="bottom"
          sideOffset={6}
          className="kettu-view-popover"
          aria-label={t('view.label')}
        >
          <div
            className="kettu-view-popover__section"
            role="radiogroup"
            aria-label={t('projectSort.label')}
          >
            <div className="kettu-view-popover__label">{t('projectSort.label')}</div>
            {PROJECT_SORT_MODES.map((mode) => {
              const checked = projectSort === mode
              return (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  data-checked={checked ? '' : undefined}
                  onClick={() => setProjectSort(mode)}
                  className="kettu-view-popover__radio"
                >
                  <span className="min-w-0 flex-1 truncate text-left">
                    {t(`projectSort.${mode}`)}
                  </span>
                  {checked && (
                    <span className="kettu-view-popover__check" aria-hidden>
                      <Glyph icon={Tick02Icon} size={12} />
                    </span>
                  )}
                </button>
              )
            })}
          </div>

          <div className="kettu-view-popover__sep" role="separator" />

          <div className="kettu-view-popover__section">
            <div
              role="presentation"
              className="kettu-view-popover__switch-row"
              onClick={() => setActiveSessionsFirst(!activeSessionsFirst)}
            >
              <span className="kettu-view-popover__switch-label">
                {t('view.activeSessionsFirst')}
              </span>
              <span
                className="flex shrink-0 items-center"
                onClick={(event) => event.stopPropagation()}
              >
                <Switch
                  size="sm"
                  checked={activeSessionsFirst}
                  onCheckedChange={setActiveSessionsFirst}
                  aria-label={t('view.activeSessionsFirst')}
                />
              </span>
            </div>
          </div>

          <div className="kettu-view-popover__sep" role="separator" />

          <div className="kettu-view-popover__section" role="group" aria-label={t('view.onlyShow')}>
            <div className="kettu-view-popover__label">{t('view.onlyShow')}</div>
            <div className="kettu-view-popover__chips">
              {SIDEBAR_STATUS_FILTERS.map((filter) => {
                const on = sessionStatusFilters.includes(filter)
                return (
                  <button
                    key={filter}
                    type="button"
                    aria-pressed={on}
                    data-active={on ? '' : undefined}
                    data-status-filter={filter}
                    onClick={() => toggleSessionStatusFilter(filter)}
                    className="kettu-view-chip"
                  >
                    {t(`view.filters.${filter}`)}
                  </button>
                )
              })}
            </div>
          </div>
        </PopoverContent>
      )}
    </Popover>
  )
}

/**
 * 26px active status filter summary bar rendered directly beneath the Projects header (or above
 * host sections in Classic multi-host view) while any status filter is enabled.
 */
export function SidebarFilterBar({ className }: { className?: string }) {
  const { t } = useTranslation('sidebar')
  const sessionStatusFilters = useViewStore((s) => s.sessionStatusFilters)
  const summary = formatSidebarFilterBarText(sessionStatusFilters, {
    names: {
      running: t('view.filters.running'),
      waiting: t('view.filters.waiting'),
      unread: t('view.filters.unread'),
    },
    separator: t('view.filterSeparator'),
    format: (joined) => t('view.filterBar', { filters: joined }),
  })
  if (!summary) return null

  return (
    <div role="status" data-sidebar-filter-bar="" className={cn('kettu-filter-bar', className)}>
      <Glyph icon={FilterIcon} size={12.5} className="kettu-filter-bar__icon" />
      <span className="kettu-filter-bar__text" title={summary}>
        {summary}
      </span>
      <button type="button" onClick={clearSessionStatusFilters} className="kettu-filter-bar__clear">
        {t('view.clear')}
      </button>
    </div>
  )
}

/**
 * Menu items for toggling active-first ordering and status filters from host context/more menus
 * (used in multi-host views where no standalone Projects header bar exists in Classic mode).
 */
export function SidebarViewMenuItems() {
  const { t } = useTranslation('sidebar')
  const activeSessionsFirst = useViewStore((s) => s.activeSessionsFirst)
  const sessionStatusFilters = useViewStore((s) => s.sessionStatusFilters)

  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuCheckboxItem
        checked={activeSessionsFirst}
        closeOnClick={false}
        onCheckedChange={(checked) => setActiveSessionsFirst(Boolean(checked))}
      >
        {t('view.activeSessionsFirst')}
      </DropdownMenuCheckboxItem>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuLabel>{t('view.onlyShow')}</DropdownMenuLabel>
        {SIDEBAR_STATUS_FILTERS.map((filter: SidebarStatusFilter) => (
          <DropdownMenuCheckboxItem
            key={filter}
            checked={sessionStatusFilters.includes(filter)}
            closeOnClick={false}
            onCheckedChange={() => toggleSessionStatusFilter(filter)}
          >
            {t(`view.filters.${filter}`)}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuGroup>
    </>
  )
}
