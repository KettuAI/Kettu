import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowDown01Icon, Book02Icon, RefreshIcon, Search01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Spinner } from '@renderer/components/ui/spinner'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import {
  loadProjectRepositories,
  rescanProjectRepositories,
  selectProjectRepository,
  useGitStore,
} from '@renderer/stores/git'
import {
  filterAndGroupRepositories,
  sameRepoPath,
  summarizeProjectRepositories,
  type MergedRepositoryItem,
} from '@renderer/stores/project-repos'
import { RepoRow } from './repo-row'

/** Minimum repository count at which the switcher popover reveals its live filter input. */
export const REPO_SEARCH_THRESHOLD = 8

/**
 * Leading repository segment of the Git pane's breadcrumb capsule:
 * - Interactive popover switcher when the project has multiple repositories;
 * - Static non-interactive label when a non-repo root contains exactly one discovered sub-repo.
 */
export function RepoSwitcher({
  projectPath,
  activeRepoRoot,
  items,
  interactive,
}: {
  projectPath: string
  activeRepoRoot: string
  items: readonly MergedRepositoryItem[]
  /** False for a single sub-repository inside a plain folder root (static label, no dropdown). */
  interactive: boolean
}) {
  const { t } = useTranslation('git')
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [rescanning, setRescanning] = useState(false)
  const [highlightState, setHighlightState] = useState<{ key: string; index: number }>({
    key: '',
    index: 0,
  })
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const loading = useGitStore((s) => !!s.repositoriesLoading[projectPath])

  const current = items.find((item) => sameRepoPath(item.root, activeRepoRoot)) ?? items[0] ?? null
  const summary = useMemo(
    () => summarizeProjectRepositories(items, activeRepoRoot),
    [items, activeRepoRoot],
  )
  const showSearch = items.length >= REPO_SEARCH_THRESHOLD
  const grouped = useMemo(
    () => filterAndGroupRepositories(items, showSearch ? query : ''),
    [items, showSearch, query],
  )

  const highlightKey = `${open ? '1' : '0'}:${query}:${grouped.selectable.length}`
  const defaultIndex = useMemo(() => {
    const selectedIdx = grouped.selectable.findIndex((item) =>
      sameRepoPath(item.root, activeRepoRoot),
    )
    return selectedIdx >= 0 ? selectedIdx : 0
  }, [grouped.selectable, activeRepoRoot])
  const activeIndex =
    grouped.selectable.length === 0
      ? -1
      : highlightState.key === highlightKey
        ? Math.min(highlightState.index, grouped.selectable.length - 1)
        : defaultIndex

  // Refresh summaries whenever the popover opens so counts stay accurate.
  useEffect(() => {
    if (!open) return
    void loadProjectRepositories(projectPath).catch(() => {})
  }, [open, projectPath])

  // Keep the highlighted option scrolled into view during keyboard navigation.
  useEffect(() => {
    if (!open || activeIndex < 0) return
    const option = document.getElementById(`${listId}-opt-${activeIndex}`)
    option?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex, listId])

  if (!current) return null

  // Non-repo root with exactly 1 sub-repository: render a static, non-clickable repository label.
  if (!interactive) {
    const locationText =
      current.location.kind === 'root' ? t('repos.projectRoot') : current.location.text
    return (
      <span
        data-repo-static=""
        title={locationText ? `${current.name} (${locationText})` : current.name}
        className="inline-flex h-full max-w-38 shrink-0 cursor-default items-center gap-1.25 rounded-l-lg pr-2 pl-2.25 text-control font-medium text-primary select-none"
      >
        <Glyph icon={Book02Icon} size={13} className="shrink-0 text-tertiary" />
        <span className="min-w-0 truncate">{current.name}</span>
      </span>
    )
  }

  const selectItem = (item: MergedRepositoryItem): void => {
    if (item.missing || item.failed) return
    setOpen(false)
    setQuery('')
    if (!sameRepoPath(item.root, activeRepoRoot)) {
      selectProjectRepository(projectPath, item.root)
    }
  }

  const handleRescan = async (): Promise<void> => {
    if (rescanning) return
    setRescanning(true)
    try {
      await rescanProjectRepositories(projectPath)
    } catch {
      // Errors are stored on `repositoriesError` and handled silently here.
    } finally {
      setRescanning(false)
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const count = grouped.selectable.length
    if (event.key === 'Escape') {
      event.preventDefault()
      setOpen(false)
      setQuery('')
      return
    }
    if (count === 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      const next = activeIndex < 0 ? 0 : (activeIndex + 1) % count
      setHighlightState({ key: highlightKey, index: next })
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      const next = activeIndex <= 0 ? count - 1 : activeIndex - 1
      setHighlightState({ key: highlightKey, index: next })
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      setHighlightState({ key: highlightKey, index: 0 })
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      setHighlightState({ key: highlightKey, index: count - 1 })
      return
    }
    if (event.key === 'Enter') {
      const target = grouped.selectable[activeIndex]
      if (target) {
        event.preventDefault()
        selectItem(target)
      }
      return
    }
    // First-letter jump navigation when the search input is not shown.
    if (
      !showSearch &&
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      /^[a-z0-9]$/i.test(event.key)
    ) {
      const letter = event.key.toLowerCase()
      const start = activeIndex >= 0 ? (activeIndex + 1) % count : 0
      for (let offset = 0; offset < count; offset++) {
        const idx = (start + offset) % count
        if (grouped.selectable[idx]!.name.toLowerCase().startsWith(letter)) {
          event.preventDefault()
          setHighlightState({ key: highlightKey, index: idx })
          return
        }
      }
    }
  }

  const selectableIndexOf = (root: string): number =>
    grouped.selectable.findIndex((candidate) => sameRepoPath(candidate.root, root))

  const renderRow = (item: MergedRepositoryItem) => {
    const idx = selectableIndexOf(item.root)
    const highlighted = idx >= 0 && idx === activeIndex
    return (
      <RepoRow
        key={item.root}
        id={idx >= 0 ? `${listId}-opt-${idx}` : undefined}
        role="option"
        item={item}
        selected={sameRepoPath(item.root, activeRepoRoot)}
        highlighted={highlighted}
        showCheck
        onHighlight={() => {
          if (idx >= 0 && idx !== activeIndex) {
            setHighlightState({ key: highlightKey, index: idx })
          }
        }}
        onSelect={selectItem}
      />
    )
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setQuery('')
      }}
    >
      <PopoverTrigger
        data-repo-switcher=""
        aria-label={t('repos.switchRepository')}
        aria-expanded={open}
        aria-haspopup="listbox"
        className={cn(
          'inline-flex h-full max-w-38 shrink-0 items-center gap-1.25 rounded-l-lg pr-2 pl-2.25 text-control font-medium text-primary outline-none transition-colors duration-(--duration-fast) hover:bg-selected focus-ring',
          open && 'bg-selected',
        )}
      >
        <Glyph icon={Book02Icon} size={13} className="shrink-0 text-tertiary" />
        <span className="min-w-0 truncate">{current.name}</span>
        {summary.hasOtherChanges && (
          <span
            aria-label={t('repos.otherChanges')}
            title={t('repos.otherChanges')}
            className="size-1.25 shrink-0 rounded-full bg-limit-warn"
          />
        )}
        <Glyph icon={ArrowDown01Icon} size={12} className="shrink-0 text-placeholder" />
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={6}
        initialFocus={() => (showSearch ? searchRef.current : listRef.current)}
        onKeyDown={handleKeyDown}
        className="w-[326px] max-w-[calc(100vw-24px)] gap-0 p-1.25"
      >
        <div className="flex h-6.5 items-center justify-between px-2 text-hint font-semibold text-tertiary">
          <span>{t('repos.heading')}</span>
          <span className="font-normal tabular">
            {showSearch && query.trim()
              ? t('repos.filteredCount', { shown: grouped.matchedCount, total: grouped.totalCount })
              : grouped.totalCount}
          </span>
        </div>
        {showSearch && (
          <div className="mx-0.75 mt-0.5 mb-1.25 flex h-7.5 items-center gap-1.75 rounded-lg bg-app px-2.25 shadow-[inset_0_0_0_var(--hairline)_var(--border-strong)] focus-within:focus-ring">
            <Glyph icon={Search01Icon} size={13} className="shrink-0 text-placeholder" />
            <input
              ref={searchRef}
              type="text"
              value={query}
              spellCheck={false}
              placeholder={t('repos.searchPlaceholder')}
              aria-label={t('repos.searchLabel')}
              onChange={(event) => setQuery(event.target.value)}
              className="w-full min-w-0 bg-transparent text-control text-primary outline-none placeholder:text-placeholder"
            />
          </div>
        )}
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          tabIndex={showSearch ? -1 : 0}
          aria-label={t('repos.listLabel')}
          aria-activedescendant={activeIndex >= 0 ? `${listId}-opt-${activeIndex}` : undefined}
          className="max-h-74 overflow-y-auto overscroll-contain outline-none"
        >
          {grouped.matchedCount === 0 ? (
            <div className="px-3 py-5 text-center text-small text-tertiary">
              {t('repos.noMatch')}
            </div>
          ) : grouped.hasAddedGroup ? (
            <>
              {grouped.inProject.length > 0 && (
                <>
                  <div className="flex h-5.5 items-center px-2 text-caption font-semibold text-tertiary">
                    {t('repos.inThisProject')}
                  </div>
                  {grouped.inProject.map(renderRow)}
                </>
              )}
              {grouped.added.length > 0 && (
                <>
                  <div
                    className={cn(
                      'flex h-5.5 items-center px-2 text-caption font-semibold text-tertiary',
                      grouped.inProject.length > 0 &&
                        'mx-1 mt-1 border-t border-subtle px-1 pt-1.5 h-6.5',
                    )}
                  >
                    {t('repos.addedFolders')}
                  </div>
                  {grouped.added.map(renderRow)}
                </>
              )}
            </>
          ) : (
            grouped.inProject.map(renderRow)
          )}
        </div>
        <div className="mx-1 mt-1 flex items-center justify-between border-t border-subtle px-1 pt-1.5 pb-0.5 text-hint text-tertiary">
          <span className="flex items-center gap-2.5">
            <span>{t('repos.keysMove')}</span>
            <span>{t('repos.keysSwitch')}</span>
          </span>
          <button
            type="button"
            disabled={rescanning || loading}
            onClick={() => void handleRescan()}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-hint font-medium text-secondary transition-colors duration-(--duration-fast) outline-none hover:bg-hover hover:text-primary focus-visible:focus-ring disabled:opacity-50"
          >
            {rescanning || loading ? (
              <Spinner className="size-3" />
            ) : (
              <Glyph icon={RefreshIcon} size={12} />
            )}
            <span>{t('repos.rescan')}</span>
          </button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
