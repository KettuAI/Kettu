import {
  ArrowDown02Icon,
  ArrowUp02Icon,
  GitBranchIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import type { MergedRepositoryItem } from '@renderer/stores/project-repos'

/**
 * Shared repository row used in both the Git pane repository switcher popover (with check column)
 * and the sidebar project hover card (without check column).
 */
export function RepoRow({
  item,
  selected = false,
  highlighted = false,
  showCheck = true,
  id,
  role,
  onSelect,
  onHighlight,
}: {
  item: MergedRepositoryItem
  selected?: boolean
  highlighted?: boolean
  /** Shows the leading checkmark column for the Git pane switcher. */
  showCheck?: boolean
  id?: string
  role?: 'option'
  onSelect?: (item: MergedRepositoryItem) => void
  onHighlight?: () => void
}) {
  const { t } = useTranslation('git')
  const disabled = item.missing || item.failed
  const locationText = item.location.kind === 'root' ? t('repos.projectRoot') : item.location.text
  const branchText = item.missing ? '—' : (item.branch ?? t('popover.detached'))

  return (
    <div
      id={id}
      role={role ?? 'button'}
      tabIndex={role === 'option' ? undefined : disabled ? -1 : 0}
      aria-selected={role === 'option' ? selected : undefined}
      aria-disabled={disabled || undefined}
      data-repo-row={item.root}
      data-highlighted={highlighted ? '' : undefined}
      onMouseDown={(event) => {
        if (role === 'option') event.preventDefault()
      }}
      onMouseMove={() => {
        if (!disabled) onHighlight?.()
      }}
      onClick={() => {
        if (!disabled) onSelect?.(item)
      }}
      onKeyDown={(event) => {
        if (disabled || role === 'option') return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onSelect?.(item)
        }
      }}
      title={item.root}
      className={cn(
        'group/repo grid items-center gap-x-2 gap-y-0.5 rounded-lg px-2 py-1.5 text-left transition-colors duration-(--duration-fast) outline-none select-none',
        showCheck ? 'grid-cols-[14px_minmax(0,1fr)_auto]' : 'grid-cols-[minmax(0,1fr)_auto]',
        disabled
          ? 'cursor-not-allowed opacity-50'
          : 'cursor-pointer hover:bg-selected focus-visible:bg-selected data-highlighted:bg-selected',
      )}
    >
      {showCheck && (
        <span className="row-span-2 grid place-items-center text-primary">
          {selected && <Glyph icon={Tick02Icon} size={13} />}
        </span>
      )}
      <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
        <span className="max-w-[58%] shrink-0 truncate text-control font-medium text-primary">
          {item.name}
        </span>
        {locationText && (
          <span className="min-w-0 truncate text-hint text-tertiary">{locationText}</span>
        )}
        {item.isSessionRepo && !item.missing && (
          <span className="inline-flex h-4 shrink-0 items-center rounded bg-control-on-tint px-1.25 text-caption leading-none font-semibold text-control-on">
            {t('repos.sessionTag')}
          </span>
        )}
        {item.missing && (
          <span className="inline-flex h-4 shrink-0 items-center rounded bg-danger/12 px-1.25 text-caption leading-none font-semibold text-danger">
            {t('repos.missingTag')}
          </span>
        )}
      </span>
      <span
        className={cn(
          'row-span-2 flex shrink-0 items-center gap-1.75 text-hint text-tertiary tabular',
          showCheck ? 'col-start-3' : 'col-start-2',
        )}
      >
        {!item.missing && item.ahead > 0 && (
          <span
            className="inline-flex items-center gap-px"
            aria-label={t('status.ahead', { count: item.ahead })}
          >
            <Glyph icon={ArrowUp02Icon} size={11} />
            {item.ahead}
          </span>
        )}
        {!item.missing && item.behind > 0 && (
          <span
            className="inline-flex items-center gap-px"
            aria-label={t('status.behind', { count: item.behind })}
          >
            <Glyph icon={ArrowDown02Icon} size={11} />
            {item.behind}
          </span>
        )}
        {!item.missing && item.changed > 0 && (
          <span
            className="inline-flex h-4.5 min-w-5 items-center justify-center rounded-full bg-subtle px-1.5 text-caption font-semibold text-secondary group-hover/repo:bg-surface group-data-highlighted/repo:bg-surface"
            aria-label={t('repos.changesCount', { count: item.changed })}
          >
            {item.changed}
          </span>
        )}
      </span>
      <span
        className={cn(
          'flex min-w-0 items-center gap-1 text-caption whitespace-nowrap text-tertiary',
          showCheck ? 'col-start-2' : 'col-start-1',
        )}
      >
        <Glyph icon={GitBranchIcon} size={11} className="shrink-0 text-placeholder" />
        <span className="min-w-0 truncate font-mono">{branchText}</span>
      </span>
    </div>
  )
}
