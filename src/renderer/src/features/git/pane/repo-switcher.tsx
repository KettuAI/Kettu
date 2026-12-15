import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  Add01Icon,
  ArrowDown01Icon,
  Book02Icon,
  Cancel01Icon,
  FolderAddIcon,
  RefreshIcon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ProjectDeepScanResult } from '@shared/agent-host'
import { Button } from '@renderer/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { toast } from '@renderer/components/ui/toast'
import { HostFolderDialog } from '@renderer/features/session/new-session/host-folder-dialog'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import {
  addProjectRepository,
  cancelProjectDeepScan,
  deepScanProjectRepositories,
  loadProjectRepositories,
  rescanProjectRepositories,
  selectProjectRepository,
  useGitStore,
} from '@renderer/stores/git'
import {
  filterAndGroupRepositories,
  repoPathBasename,
  sameRepoPath,
  summarizeProjectRepositories,
  type MergedRepositoryItem,
} from '@renderer/stores/project-repos'
import { formatDeepScanProgress, notifyDeepScanResult } from './repo-discovery'
import { RepoRow } from './repo-row'

const REPO_SWITCHER_GLIDE: GlideFillOptions = {
  resolve: (target) => {
    const row = target.closest('[data-repo-row], [data-add-worktree-repo]')
    if (row) {
      return row.matches(':disabled, [aria-disabled="true"]') ? null : row
    }
    return undefined
  },
  rest: () => null,
  followFocus: true,
}

/** Minimum repository count at which a non-discoverable switcher reveals its live filter input. */
export const REPO_SEARCH_THRESHOLD = 8

/** A project repository not yet added to the focused session's task-folder worktree. */
export interface AddableWorktreeRepo {
  path: string
  name: string
  locationText: string
}

/**
 * Leading repository segment of the Git pane's breadcrumb capsule:
 * - Interactive popover switcher with filtering, on-demand deep search, manual folder selection,
 *   and rescanning;
 * - Static non-interactive label only when explicitly disabled (e.g. single-repo task worktree).
 */
export function RepoSwitcher({
  projectPath,
  activeRepoRoot,
  items,
  interactive,
  canDiscover = false,
  addableRepos,
  onAddRepo,
  onRescan,
  onDeepScan,
  onCancelDeepScan,
  onChooseFolder,
}: {
  projectPath: string
  activeRepoRoot: string
  items: readonly MergedRepositoryItem[]
  /** False renders a static label without a dropdown popover. */
  interactive: boolean
  /** Enables on-demand deep search and manual folder selection inside the switcher. */
  canDiscover?: boolean
  /** Project repositories that can be added into a running task-folder worktree. */
  addableRepos?: readonly AddableWorktreeRepo[]
  onAddRepo?: (repositoryPath: string) => Promise<void>
  onRescan?: () => Promise<void>
  onDeepScan?: () => Promise<ProjectDeepScanResult | null>
  onCancelDeepScan?: () => Promise<void>
  onChooseFolder?: (folderPath: string) => Promise<void>
}) {
  const { t } = useTranslation('git')
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [rescanning, setRescanning] = useState(false)
  const [deepScanPending, setDeepScanPending] = useState(false)
  const [cancellingDeepScan, setCancellingDeepScan] = useState(false)
  const [pickingFolder, setPickingFolder] = useState(false)
  const [browsingRemote, setBrowsingRemote] = useState(false)
  const [addingPath, setAddingPath] = useState<string | null>(null)
  const [highlightState, setHighlightState] = useState<{ key: string; index: number }>({
    key: '',
    index: 0,
  })
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const attachListRef = useCallback((el: HTMLDivElement | null) => {
    listRef.current = el
    if (!el || !supportsFineHover()) return
    return attachGlideFill(el, {
      ...REPO_SWITCHER_GLIDE,
      rest: () => el.querySelector('[data-repo-row][data-highlighted]'),
    })
  }, [])
  const listId = useId()
  const loading = useGitStore((s) => !!s.repositoriesLoading[projectPath])
  const deepScanProgress = useGitStore((s) => s.deepScan[projectPath] ?? null)
  const remoteHostId = hostOfPath(projectPath)
  const isDeepScanning = deepScanPending || deepScanProgress !== null

  const current = items.find((item) => sameRepoPath(item.root, activeRepoRoot)) ?? items[0] ?? null
  const summary = useMemo(
    () => summarizeProjectRepositories(items, activeRepoRoot),
    [items, activeRepoRoot],
  )
  const showSearch =
    canDiscover || items.length + (addableRepos?.length ?? 0) >= REPO_SEARCH_THRESHOLD
  const grouped = useMemo(
    () => filterAndGroupRepositories(items, showSearch ? query : ''),
    [items, showSearch, query],
  )
  const filteredAddable = useMemo(() => {
    const list = addableRepos ?? []
    const q = showSearch ? query.trim().toLowerCase() : ''
    if (!q) return list
    return list.filter(
      (item) => item.name.toLowerCase().includes(q) || item.locationText.toLowerCase().includes(q),
    )
  }, [addableRepos, showSearch, query])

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
    if (rescanning || isDeepScanning) return
    setRescanning(true)
    try {
      if (onRescan) await onRescan()
      else await rescanProjectRepositories(projectPath)
    } catch {
      // Errors are stored on `repositoriesError` and handled silently here.
    } finally {
      setRescanning(false)
    }
  }

  const handleDeepScan = async (): Promise<void> => {
    if (!canDiscover || isDeepScanning) return
    setDeepScanPending(true)
    setCancellingDeepScan(false)
    try {
      const result = onDeepScan
        ? await onDeepScan()
        : await deepScanProjectRepositories(projectPath)
      if (result) notifyDeepScanResult(t, result)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setDeepScanPending(false)
      setCancellingDeepScan(false)
    }
  }

  const handleCancelDeepScan = async (): Promise<void> => {
    if (!isDeepScanning || cancellingDeepScan) return
    setCancellingDeepScan(true)
    try {
      if (onCancelDeepScan) await onCancelDeepScan()
      else await cancelProjectDeepScan(projectPath)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
      setCancellingDeepScan(false)
    }
  }

  const addChosenFolder = async (folderPath: string): Promise<void> => {
    setPickingFolder(true)
    try {
      if (onChooseFolder) {
        await onChooseFolder(folderPath)
      } else {
        const result = await addProjectRepository(projectPath, folderPath)
        if (!result.alreadyPresent) {
          toast(
            t('repos.folderAdded', { name: repoPathBasename(result.repositoryPath) }),
            undefined,
            { tone: 'success' },
          )
        }
      }
      setOpen(false)
      setQuery('')
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setPickingFolder(false)
    }
  }

  const handleChooseFolder = async (): Promise<void> => {
    if (!canDiscover || pickingFolder) return
    if (remoteHostId !== null) {
      setOpen(false)
      setBrowsingRemote(true)
      return
    }
    setPickingFolder(true)
    try {
      const picked = await window.kettu.dialogs.chooseRepository(hostPath(projectPath))
      if (!picked) return
      await addChosenFolder(picked)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setPickingFolder(false)
    }
  }

  const handleAddRepo = async (repoPath: string): Promise<void> => {
    if (!onAddRepo || addingPath !== null) return
    setAddingPath(repoPath)
    try {
      await onAddRepo(repoPath)
      setOpen(false)
      setQuery('')
    } finally {
      setAddingPath(null)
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

  const progressText = deepScanProgress
    ? formatDeepScanProgress(t, deepScanProgress)
    : t('repos.deepSearching', { scanned: 0, max: 500 })

  return (
    <>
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
                ? t('repos.filteredCount', {
                    shown: grouped.matchedCount,
                    total: grouped.totalCount,
                  })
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
            ref={attachListRef}
            id={listId}
            role="listbox"
            tabIndex={showSearch ? -1 : 0}
            aria-label={t('repos.listLabel')}
            aria-activedescendant={activeIndex >= 0 ? `${listId}-opt-${activeIndex}` : undefined}
            className="relative isolate max-h-74 overflow-x-hidden overflow-y-auto overscroll-contain outline-none [--glide-fill-bg:var(--bg-selected)]"
          >
            {grouped.matchedCount === 0 && filteredAddable.length === 0 ? (
              <div
                data-repo-empty-state=""
                className="flex flex-col items-center gap-2 px-3 py-5 text-center"
              >
                {canDiscover && isDeepScanning ? (
                  <>
                    <div className="flex items-center gap-2 text-small text-secondary tabular">
                      <TurnDots phase="working" className="size-3.5" />
                      <span>{progressText}</span>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      data-repo-empty-cancel-deep-scan=""
                      disabled={cancellingDeepScan}
                      onClick={() => void handleCancelDeepScan()}
                      className="h-6.5 gap-1 px-2 text-hint"
                    >
                      <Glyph icon={Cancel01Icon} size={12} />
                      <span>{t('repos.cancelSearch')}</span>
                    </Button>
                  </>
                ) : (
                  <>
                    <div className="text-small font-medium text-secondary">
                      {t('repos.noMatch')}
                    </div>
                    {canDiscover && (
                      <>
                        <div className="text-hint text-tertiary">{t('repos.noMatchHint')}</div>
                        <div className="mt-0.5 flex flex-wrap items-center justify-center gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            data-repo-empty-deep-scan=""
                            disabled={pickingFolder}
                            onClick={() => void handleDeepScan()}
                            className="h-6.5 gap-1 px-2 text-hint"
                          >
                            <Glyph icon={Search01Icon} size={12} />
                            <span>{t('repos.deepSearch')}</span>
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            data-repo-empty-choose-folder=""
                            disabled={pickingFolder}
                            onClick={() => void handleChooseFolder()}
                            className="h-6.5 gap-1 px-2 text-hint"
                          >
                            {pickingFolder ? (
                              <TurnDots phase="working" className="size-3" />
                            ) : (
                              <Glyph icon={FolderAddIcon} size={12} />
                            )}
                            <span>{t('repos.chooseFolder')}</span>
                          </Button>
                        </div>
                      </>
                    )}
                  </>
                )}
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
                          'mx-1 mt-1 h-6.5 border-t border-subtle px-1 pt-1.5',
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
            {filteredAddable.length > 0 && onAddRepo && (
              <div data-worktree-add-repos="">
                <div
                  className={cn(
                    'flex h-5.5 items-center px-2 text-caption font-semibold text-tertiary',
                    grouped.matchedCount > 0 &&
                      'mx-1 mt-1 h-6.5 border-t border-subtle px-1 pt-1.5',
                  )}
                >
                  {t('repos.otherRepositories')}
                </div>
                {filteredAddable.map((repo) => {
                  const busy = addingPath !== null && sameRepoPath(addingPath, repo.path)
                  return (
                    <button
                      key={repo.path}
                      type="button"
                      data-add-worktree-repo={repo.path}
                      disabled={addingPath !== null}
                      aria-label={t('repos.addToWorktree', { name: repo.name })}
                      onClick={() => void handleAddRepo(repo.path)}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-control text-secondary transition-colors duration-(--duration-fast) outline-none select-none hover:bg-selected hover:text-primary focus-visible:bg-selected disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <span className="grid size-3.5 shrink-0 place-items-center text-tertiary">
                        {busy ? (
                          <TurnDots phase="working" className="size-3" />
                        ) : (
                          <Glyph icon={Add01Icon} size={13} />
                        )}
                      </span>
                      <span className="min-w-0 truncate font-medium text-primary">{repo.name}</span>
                      {repo.locationText && (
                        <span className="min-w-0 truncate text-hint text-tertiary">
                          {repo.locationText}
                        </span>
                      )}
                      {busy && (
                        <span className="ml-auto shrink-0 text-hint text-tertiary">
                          {t('repos.addingToWorktree')}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
          {canDiscover && (
            <div className="mx-1 mt-1 border-t border-subtle px-1 pt-1.5">
              {isDeepScanning ? (
                <div
                  data-repo-deep-scan-progress=""
                  className="flex items-center justify-between gap-2 py-0.5 text-hint text-secondary"
                >
                  <span className="flex min-w-0 items-center gap-1.5 tabular">
                    <TurnDots phase="working" className="size-3 shrink-0" />
                    <span className="truncate">{progressText}</span>
                  </span>
                  <button
                    type="button"
                    data-repo-cancel-deep-scan=""
                    disabled={cancellingDeepScan}
                    onClick={() => void handleCancelDeepScan()}
                    className="inline-flex shrink-0 items-center gap-0.75 rounded-md px-1.5 py-0.5 text-hint font-medium text-secondary transition-colors duration-(--duration-fast) outline-none hover:bg-hover hover:text-primary focus-visible:focus-ring disabled:opacity-50"
                  >
                    <Glyph icon={Cancel01Icon} size={11} />
                    <span>{t('repos.cancelSearch')}</span>
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    data-repo-deep-scan=""
                    disabled={pickingFolder}
                    onClick={() => void handleDeepScan()}
                    className="inline-flex flex-1 items-center justify-center gap-1.25 rounded-md px-2 py-1 text-hint font-medium text-secondary transition-colors duration-(--duration-fast) outline-none hover:bg-hover hover:text-primary focus-visible:focus-ring disabled:opacity-50"
                  >
                    <Glyph icon={Search01Icon} size={12} />
                    <span>{t('repos.deepSearch')}</span>
                  </button>
                  <button
                    type="button"
                    data-repo-choose-folder=""
                    disabled={pickingFolder}
                    onClick={() => void handleChooseFolder()}
                    className="inline-flex flex-1 items-center justify-center gap-1.25 rounded-md px-2 py-1 text-hint font-medium text-secondary transition-colors duration-(--duration-fast) outline-none hover:bg-hover hover:text-primary focus-visible:focus-ring disabled:opacity-50"
                  >
                    {pickingFolder ? (
                      <TurnDots phase="working" className="size-3" />
                    ) : (
                      <Glyph icon={FolderAddIcon} size={12} />
                    )}
                    <span>{t('repos.chooseFolder')}</span>
                  </button>
                </div>
              )}
            </div>
          )}
          <div className="mx-1 mt-1 flex items-center justify-between border-t border-subtle px-1 pt-1.5 pb-0.5 text-hint text-tertiary">
            <span className="flex items-center gap-2.5">
              <span>{t('repos.keysMove')}</span>
              <span>{t('repos.keysSwitch')}</span>
            </span>
            <button
              type="button"
              data-repo-rescan=""
              disabled={rescanning || loading || isDeepScanning}
              onClick={() => void handleRescan()}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-hint font-medium text-secondary transition-colors duration-(--duration-fast) outline-none hover:bg-hover hover:text-primary focus-visible:focus-ring disabled:opacity-50"
            >
              {rescanning || loading ? (
                <TurnDots phase="working" className="size-3" />
              ) : (
                <Glyph icon={RefreshIcon} size={12} />
              )}
              <span>{t('repos.rescan')}</span>
            </button>
          </div>
        </PopoverContent>
      </Popover>
      {remoteHostId !== null && (
        <HostFolderDialog
          hostId={remoteHostId}
          initialFolder={hostPath(projectPath)}
          open={browsingRemote}
          onOpenChange={setBrowsingRemote}
          pickOnly
          onOpened={(openedPath) => {
            setBrowsingRemote(false)
            void addChosenFolder(openedPath)
          }}
        />
      )}
    </>
  )
}
