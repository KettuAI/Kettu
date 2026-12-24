import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from 'react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BranchGraphCommit, BranchList, GitStatus, StashEntry } from '@shared/git'
import type { HistoryScope } from '@shared/git-history-graph'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Glyph } from '@renderer/features/shell/glyph'
import { useUiScale } from '@renderer/lib/ui-scale'
import { cn } from '@renderer/lib/utils'
import {
  setMaximizedSplit,
  SPLIT_BOUNDS,
  type HistoryTableSort,
  type MaximizedGitPrefs,
} from '../pane/maximized-prefs'
import { GitIconButton } from '../parts/button'
import {
  EMPTY_LIST_SELECTION,
  orderedSelection,
  pruneListSelection,
  singleListSelection,
  type ListSelectionState,
} from '../parts/list-selection'
import { GitSplitDivider } from '../parts/split-divider'
import { HistoryDetailsPanel } from './history-details-panel'
import type { HistorySearchController } from './history-search'
import { HistorySourcesList } from './history-sources'
import { historySourceKey, type HistorySource } from './history-sources-model'
import { HistoryTable } from './history-table'
import type { HistoryGraphData } from './use-history-graph'

/** Below this logical width (px at 100% scale), the toolbar search field collapses to a button. */
const HISTORY_COMPACT_SEARCH_WIDTH = 720
/** Below this logical width (px at 100% scale), the left Sources column folds into the toolbar. */
export const HISTORY_FOLD_LEFT_WIDTH = 920
/** Below this logical width (px at 100% scale), Details moves below the commit table. */
export const HISTORY_STACK_DETAILS_WIDTH = 680
const MIN_TABLE_WIDTH = 300
const MIN_TABLE_HEIGHT = 150

function focusColumn(
  container: HTMLElement | null,
  col: 'sources' | 'commits' | 'details',
): boolean {
  if (!container) return false
  const region = container.querySelector<HTMLElement>(`[data-git-col="${col}"]`)
  if (!region) return false
  const target =
    region.querySelector<HTMLElement>('.kg-row[data-selected] .kg-row__main') ??
    region.querySelector<HTMLElement>('.kg-row__main[tabindex="0"]') ??
    region.querySelector<HTMLElement>('.kg-row__main') ??
    region.querySelector<HTMLElement>('button, [tabindex]') ??
    region
  target.focus({ preventScroll: true })
  return true
}

export interface MaximizedHistoryProps {
  status: GitStatus
  panelProjectPath?: string
  scope: HistoryScope
  graph: HistoryGraphData
  search: HistorySearchController
  prefs: MaximizedGitPrefs
  branchList: BranchList | null
  stashes: readonly StashEntry[]
  source: HistorySource
  onSelectSource: (source: HistorySource) => void
  onStashChanged: () => void
  sort: HistoryTableSort
  onSortChange: (next: HistoryTableSort) => void
  selection: ListSelectionState
  onSelectionChange: (next: ListSelectionState) => void
  getInitialScrollTop: () => number
  onScrollTopChange: (scrollTop: number) => void
  onOpenChanges: () => void
  onFocusSearch: () => void
  onLeftFoldedChange: (folded: boolean) => void
  onCompactSearchChange?: (compact: boolean) => void
  onCommitContextMenu?: (event: MouseEvent<HTMLElement>, commit: BranchGraphCommit) => void
}

/**
 * Full-window three-column History view: left Sources, middle virtualized Commit Table, and right
 * Details + file diff preview. Folds the left column first and moves details under the table on
 * narrow maximized windows; Tab / Shift+Tab move focus between the active columns.
 */
export function MaximizedHistory({
  status,
  panelProjectPath,
  scope,
  graph,
  search,
  prefs,
  branchList,
  stashes,
  source,
  onSelectSource,
  onStashChanged,
  sort,
  onSortChange,
  selection,
  onSelectionChange,
  getInitialScrollTop,
  onScrollTopChange,
  onOpenChanges,
  onFocusSearch,
  onLeftFoldedChange,
  onCompactSearchChange,
  onCommitContextMenu,
}: MaximizedHistoryProps) {
  const { t } = useTranslation('git')
  const scale = useUiScale()
  const rootRef = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 1120, height: 640 })

  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const measure = () => {
      const w = el.clientWidth
      const h = el.clientHeight
      if (w <= 0 || h <= 0) return
      setSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const logicalWidth = size.width / (scale > 0 ? scale : 1)
  const logicalHeight = size.height / (scale > 0 ? scale : 1)
  const leftFolded = logicalWidth < HISTORY_FOLD_LEFT_WIDTH
  const compactSearch = logicalWidth < HISTORY_COMPACT_SEARCH_WIDTH
  const stackDetails = logicalWidth < HISTORY_STACK_DETAILS_WIDTH

  useEffect(() => {
    onLeftFoldedChange(leftFolded)
  }, [leftFolded, onLeftFoldedChange])

  useEffect(() => {
    onCompactSearchChange?.(compactSearch)
  }, [compactSearch, onCompactSearchChange])

  // Clamp persisted pane widths to the current viewport so the commit table always stays readable.
  const maxLeftForViewport = Math.max(
    SPLIT_BOUNDS.historyLeft.min,
    Math.min(
      SPLIT_BOUNDS.historyLeft.max,
      Math.floor(logicalWidth - MIN_TABLE_WIDTH - SPLIT_BOUNDS.historyRight.min),
    ),
  )
  const effectiveLeft = Math.min(prefs.splits.historyLeft, maxLeftForViewport)
  const maxRightForViewport = Math.max(
    SPLIT_BOUNDS.historyRight.min,
    Math.min(
      SPLIT_BOUNDS.historyRight.max,
      Math.floor(logicalWidth - MIN_TABLE_WIDTH - (leftFolded ? 0 : effectiveLeft)),
    ),
  )
  const effectiveRight = Math.min(prefs.splits.historyRight, maxRightForViewport)
  const maxBottomForViewport = Math.max(
    SPLIT_BOUNDS.historyBottom.min,
    Math.min(SPLIT_BOUNDS.historyBottom.max, Math.floor(logicalHeight - MIN_TABLE_HEIGHT)),
  )
  const effectiveBottom = Math.min(prefs.splits.historyBottom, maxBottomForViewport)

  useLayoutEffect(() => {
    const el = rootRef.current
    if (!el) return
    el.style.setProperty('--kg-h-left', `${effectiveLeft * scale}px`)
    el.style.setProperty('--kg-h-right', `${effectiveRight * scale}px`)
    el.style.setProperty('--kg-h-bottom', `${effectiveBottom * scale}px`)
  }, [effectiveBottom, effectiveLeft, effectiveRight, scale])

  const liveResizeLeft = useCallback(
    (next: number) => {
      rootRef.current?.style.setProperty('--kg-h-left', `${next * scale}px`)
    },
    [scale],
  )
  const commitLeft = useCallback((next: number) => setMaximizedSplit('historyLeft', next), [])

  const liveResizeRight = useCallback(
    (next: number) => {
      rootRef.current?.style.setProperty('--kg-h-right', `${next * scale}px`)
    },
    [scale],
  )
  const commitRight = useCallback((next: number) => setMaximizedSplit('historyRight', next), [])

  const liveResizeBottom = useCallback(
    (next: number) => {
      rootRef.current?.style.setProperty('--kg-h-bottom', `${next * scale}px`)
    },
    [scale],
  )
  const commitBottom = useCallback((next: number) => setMaximizedSplit('historyBottom', next), [])

  const validCommitOids = useMemo<ReadonlySet<string>>(
    () => new Set(graph.commitsByOid.keys()),
    [graph.commitsByOid],
  )
  const prunedSelection = useMemo(
    () => pruneListSelection(selection, validCommitOids),
    [selection, validCommitOids],
  )
  const effectiveSelection = useMemo<ListSelectionState>(() => {
    if (source.kind === 'stash') return EMPTY_LIST_SELECTION
    if (prunedSelection.selected.size > 0) return prunedSelection
    const newest = graph.commits[0]?.oid
    return newest ? singleListSelection(newest) : EMPTY_LIST_SELECTION
  }, [graph.commits, prunedSelection, source.kind])

  const selectedCommits = useMemo<BranchGraphCommit[]>(() => {
    if (source.kind === 'stash') return []
    return orderedSelection(graph.commits, (commit) => commit.oid, effectiveSelection.selected)
  }, [effectiveSelection.selected, graph.commits, source.kind])

  // Resolve the commit displayed in Details: selected stash, selected commit, or the newest commit.
  const activeCommit = useMemo<BranchGraphCommit | null>(() => {
    if (source.kind === 'stash') {
      const { entry } = source
      return {
        oid: entry.oid,
        shortOid: entry.oid.slice(0, 7),
        parents: [],
        subject: entry.message || entry.ref,
        authorName: '',
        authorEmail: '',
        authoredAt: entry.createdAt,
        refs: [],
        onRemote: false,
      }
    }
    if (selectedCommits.length === 1) return selectedCommits[0]!
    if (effectiveSelection.focus) {
      const focused = graph.commitsByOid.get(effectiveSelection.focus)
      if (focused) return focused
    }
    return selectedCommits[0] ?? graph.commits[0] ?? null
  }, [effectiveSelection.focus, graph.commits, graph.commitsByOid, selectedCommits, source])

  // Tab and Shift+Tab jump cleanly between the visible columns so focus and the blue selection
  // follow the user without stepping through thousands of rows one by one.
  const handleContainerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      const target = event.target instanceof Element ? event.target : null
      const colEl = target?.closest<HTMLElement>('[data-git-col]')
      const col = colEl?.dataset.gitCol as 'sources' | 'commits' | 'details' | undefined
      if (!col) return

      const order: Array<'sources' | 'commits' | 'details'> = leftFolded
        ? ['commits', 'details']
        : ['sources', 'commits', 'details']
      const idx = order.indexOf(col)
      if (idx < 0) return

      const nextIdx = event.shiftKey ? idx - 1 : idx + 1
      if (nextIdx < 0 || nextIdx >= order.length) return
      event.preventDefault()
      focusColumn(rootRef.current, order[nextIdx]!)
    },
    [leftFolded],
  )

  const containerStyle = {
    '--kg-h-left': `${effectiveLeft * scale}px`,
    '--kg-h-right': `${effectiveRight * scale}px`,
    '--kg-h-bottom': `${effectiveBottom * scale}px`,
  } as CSSProperties

  const sourceKey = `${status.projectPath}\0${historySourceKey(source)}`

  return (
    <div
      ref={rootRef}
      data-git-maximized-history=""
      data-history-layout={stackDetails ? 'stacked' : leftFolded ? 'two-col' : 'three-col'}
      style={containerStyle}
      onKeyDown={handleContainerKeyDown}
      className={cn('flex min-h-0 flex-1 overflow-hidden', stackDetails ? 'flex-col' : 'flex-row')}
    >
      {!leftFolded && (
        <>
          <aside
            data-git-col="sources"
            className="kg-src flex min-h-0 shrink-0 flex-col overflow-hidden"
          >
            <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain p-1.5">
              <HistorySourcesList
                status={status}
                branchList={branchList}
                stashes={stashes}
                selected={source}
                onSelect={onSelectSource}
                onStashChanged={onStashChanged}
              />
            </div>
          </aside>
          <GitSplitDivider
            orientation="vertical"
            edge="prev"
            size={effectiveLeft}
            min={SPLIT_BOUNDS.historyLeft.min}
            max={maxLeftForViewport}
            defaultSize={SPLIT_BOUNDS.historyLeft.defaultSize}
            scale={scale}
            onLiveResize={liveResizeLeft}
            onCommit={commitLeft}
            aria-label={t('pane.maximized.resizeSources')}
          />
        </>
      )}

      <HistoryTable
        status={status}
        panelProjectPath={panelProjectPath}
        scope={scope}
        graph={graph}
        search={search}
        prefs={prefs}
        sort={sort}
        onSortChange={onSortChange}
        selection={effectiveSelection}
        onSelectionChange={(next) => {
          if (source.kind === 'stash') onSelectSource({ kind: 'all' })
          onSelectionChange(next)
        }}
        getInitialScrollTop={getInitialScrollTop}
        onScrollTopChange={onScrollTopChange}
        onOpenChanges={onOpenChanges}
        onFocusSearch={onFocusSearch}
        onCommitContextMenu={onCommitContextMenu}
        sourceKey={sourceKey}
      />

      <GitSplitDivider
        orientation={stackDetails ? 'horizontal' : 'vertical'}
        edge="next"
        size={stackDetails ? effectiveBottom : effectiveRight}
        min={stackDetails ? SPLIT_BOUNDS.historyBottom.min : SPLIT_BOUNDS.historyRight.min}
        max={stackDetails ? maxBottomForViewport : maxRightForViewport}
        defaultSize={
          stackDetails
            ? SPLIT_BOUNDS.historyBottom.defaultSize
            : SPLIT_BOUNDS.historyRight.defaultSize
        }
        scale={scale}
        onLiveResize={stackDetails ? liveResizeBottom : liveResizeRight}
        onCommit={stackDetails ? commitBottom : commitRight}
        aria-label={t('pane.maximized.resizeDetails')}
      />

      <HistoryDetailsPanel
        projectPath={status.projectPath}
        panelProjectPath={panelProjectPath}
        status={status}
        commit={activeCommit}
        selectedCommits={selectedCommits}
        layout={stackDetails ? 'bottom' : 'side'}
        containerWidth={logicalWidth}
        className={stackDetails ? 'kg-det--bottom shrink-0' : 'kg-det--side shrink-0'}
      />
    </div>
  )
}

/**
 * Compact 232 px search input rendered inside the maximized toolbar on the History tab. Typing
 * dims non-matching rows, shows `1 / 3` match navigation inside the field, and steps on Enter.
 */
export function MaximizedHistorySearchField({
  inputRef,
  search,
  compact = false,
}: {
  inputRef: RefObject<HTMLInputElement | null>
  search: HistorySearchController
  /** Collapses to an icon trigger + popover on narrow maximized toolbars to avoid overflow. */
  compact?: boolean
}) {
  const { t } = useTranslation('git')
  const [popoverOpen, setPopoverOpen] = useState(false)
  const hasQuery = search.query.trim().length > 0
  const hasMatches = search.matches.length > 0
  const counterText = hasQuery
    ? `${hasMatches ? search.activeMatchPosition + 1 : 0} / ${search.matches.length}`
    : null

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      search.closeSearch()
      setPopoverOpen(false)
      event.currentTarget.blur()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (event.shiftKey) search.prevMatch()
      else search.nextMatch()
    }
  }

  const field = (
    <label
      data-git-maximized-search=""
      className={cn('kg-field text-small', compact ? 'w-full' : 'kg-max-search')}
    >
      <Glyph icon={Search01Icon} size={13} className="shrink-0 text-tertiary" />
      <input
        ref={inputRef}
        type="text"
        value={search.query}
        aria-label={t('pane.history.searchCommits')}
        placeholder={t('pane.history.searchPlaceholder')}
        onChange={(event) => {
          const next = event.target.value
          if (next === '') {
            search.closeSearch()
          } else {
            if (!search.open) search.openSearch()
            search.setQuery(next)
          }
        }}
        onKeyDown={handleKeyDown}
        className="min-w-0 flex-1 bg-transparent text-small text-primary outline-none placeholder:text-placeholder"
      />
      {counterText && (
        <span
          data-history-search-count=""
          className="shrink-0 text-caption whitespace-nowrap text-tertiary tabular"
        >
          {counterText}
        </span>
      )}
      {hasQuery && (
        <span className="-mr-1 flex shrink-0 items-center">
          <GitIconButton
            inRow
            icon={ArrowUp01Icon}
            label={t('pane.history.previousMatch')}
            disabled={!hasMatches}
            onClick={search.prevMatch}
            className="size-5"
          />
          <GitIconButton
            inRow
            icon={ArrowDown01Icon}
            label={t('pane.history.nextMatch')}
            disabled={!hasMatches}
            onClick={search.nextMatch}
            className="size-5"
          />
          <GitIconButton
            inRow
            icon={Cancel01Icon}
            label={t('pane.history.closeSearch')}
            onClick={() => {
              search.closeSearch()
              inputRef.current?.focus()
            }}
            className="size-5"
          />
        </span>
      )}
    </label>
  )

  if (!compact) return field

  return (
    <Popover
      open={popoverOpen}
      onOpenChange={(next) => {
        setPopoverOpen(next)
        if (next) requestAnimationFrame(() => inputRef.current?.focus())
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            data-git-maximized-search-btn=""
            aria-label={t('pane.history.searchCommits')}
            title={t('pane.history.searchCommits')}
            className={cn(
              'inline-flex size-(--control-height) shrink-0 items-center justify-center rounded-(--git-button-radius) text-tertiary transition-colors hover:bg-hover hover:text-primary focus-visible:focus-ring',
              hasQuery && 'bg-(--git-select) text-primary',
            )}
          />
        }
      >
        <Glyph icon={Search01Icon} size={15} />
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} className="w-64 p-1.5">
        {field}
      </PopoverContent>
    </Popover>
  )
}
